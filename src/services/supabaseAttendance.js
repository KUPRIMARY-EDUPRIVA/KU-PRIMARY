import { getSupabaseClient } from './supabaseAuth';

const TABLE = 'edupriva_attendance';

export function attendanceRowFromRecord({
    sourceProject,
    schoolId,
    cls,
    level,
    date,
    session = 'full',
    entries,
    takenBy,
    takenByName,
    schoolName,
    createdAt,
}) {
    if (!sourceProject || !schoolId || !cls || !date || !Array.isArray(entries)) {
        throw new Error('Attendance requires an active school membership and complete record data.');
    }

    const now = new Date().toISOString();
    const counts = entries.reduce((result, entry) => {
        const status = entry.status || 'present';
        result[status] = (result[status] || 0) + 1;
        return result;
    }, {});
    const firestoreId = `${schoolId}__${String(cls).replace(/[/\s]+/g, '_')}__${date}__${session}`;

    return {
        source_project: sourceProject,
        firestore_id: firestoreId,
        school_id: schoolId,
        document: {
            schoolId,
            schoolName: schoolName || '',
            class: cls,
            level: level || '',
            date,
            session,
            entries,
            counts,
            takenBy,
            takenByName,
            createdAt: createdAt || now,
            updatedAt: now,
            updatedAtIso: now,
        },
    };
}

function mapAttendanceRow(row) {
    if (!row.document || typeof row.document !== 'object' || Array.isArray(row.document)) {
        throw new Error(`Attendance record ${row.firestore_id} is malformed.`);
    }
    return {
        ...row.document,
        id: row.firestore_id,
        schoolId: row.document?.schoolId || row.school_id,
    };
}

function requireClient(client) {
    const supabase = client || getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured for attendance.');
    return supabase;
}

export async function getSupabaseAttendanceRecord({
    client,
    sourceProject,
    schoolId,
    id,
}) {
    if (!sourceProject || !schoolId || !id) return null;
    const supabase = requireClient(client);
    const { data, error } = await supabase
        .from(TABLE)
        .select('firestore_id, school_id, document')
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId)
        .eq('firestore_id', id)
        .maybeSingle();
    if (error) throw error;
    return data ? mapAttendanceRow(data) : null;
}

export async function listSupabaseAttendanceRecords({
    client,
    sourceProject,
    schoolId,
    cls,
    fromDate,
    toDate,
    max = 500,
}) {
    if (!sourceProject || !schoolId) return [];
    const supabase = requireClient(client);
    let request = supabase
        .from(TABLE)
        .select('firestore_id, school_id, document')
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId);
    if (cls) request = request.filter('document->>class', 'eq', cls);
    if (fromDate) request = request.filter('document->>date', 'gte', fromDate);
    if (toDate) request = request.filter('document->>date', 'lte', toDate);

    const { data, error } = await request.limit(max);
    if (error) throw error;
    return (data || [])
        .map(mapAttendanceRow)
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .slice(0, max);
}

export async function listSupabaseOwnAttendanceRecords({
    client,
    sourceProject,
    schoolId,
    fromDate,
    toDate,
    max = 500,
}) {
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');
    if (!Number.isInteger(max) || max < 1 || max > 2000) {
        throw new Error('Student attendance record limit must be between 1 and 2,000.');
    }
    const { data, error } = await requireClient(client).rpc('edupriva_my_attendance', {
        p_source_project: sourceProject,
        p_school_id: schoolId,
        p_from_date: fromDate || null,
        p_to_date: toDate || null,
        p_limit: max,
    });
    if (error) throw error;
    if (!Array.isArray(data)) {
        throw new Error('Supabase returned an invalid student attendance list.');
    }
    return data.map(mapAttendanceRow);
}

export async function saveSupabaseAttendanceRecord({
    client,
    sourceProject,
    schoolId,
    cls,
    level,
    date,
    session = 'full',
    entries,
    takenBy,
    takenByName,
    schoolName,
}) {
    const supabase = requireClient(client);
    const firestoreId = `${schoolId}__${String(cls).replace(/[/\s]+/g, '_')}__${date}__${session}`;
    const existing = await getSupabaseAttendanceRecord({
        client: supabase,
        sourceProject,
        schoolId,
        id: firestoreId,
    });
    const row = attendanceRowFromRecord({
        sourceProject,
        schoolId,
        cls,
        level,
        date,
        session,
        entries,
        takenBy,
        takenByName,
        schoolName,
        createdAt: existing?.createdAt,
    });
    const { error } = await supabase
        .from(TABLE)
        .upsert(row, { onConflict: 'source_project,firestore_id' });
    if (error) throw error;
    return row.firestore_id;
}
