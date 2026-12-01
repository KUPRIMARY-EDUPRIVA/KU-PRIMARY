import {
    attendanceRowFromRecord,
    listSupabaseAttendanceRecords,
    listSupabaseOwnAttendanceRecords,
    saveSupabaseAttendanceRecord,
} from './supabaseAttendance';

function createAttendanceClient({ rows = [], existing = null } = {}) {
    const builder = {};
    builder.from = jest.fn(() => builder);
    builder.select = jest.fn(() => builder);
    builder.eq = jest.fn(() => builder);
    builder.filter = jest.fn(() => builder);
    builder.limit = jest.fn().mockResolvedValue({ data: rows, error: null });
    builder.maybeSingle = jest.fn().mockResolvedValue({ data: existing, error: null });
    builder.upsert = jest.fn().mockResolvedValue({ error: null });
    const client = {
        from: jest.fn(() => builder),
        rpc: jest.fn().mockResolvedValue({ data: rows, error: null }),
    };
    return { client, builder };
}

test('builds a scoped, JSON-compatible attendance row with deterministic identity', () => {
    const row = attendanceRowFromRecord({
        sourceProject: 'ku',
        schoolId: 'school-1',
        cls: 'Grade 4',
        date: '2026-11-03',
        entries: [
            { studentId: 's-1', status: 'present' },
            { studentId: 's-2', status: 'absent' },
        ],
    });

    expect(row.source_project).toBe('ku');
    expect(row.school_id).toBe('school-1');
    expect(row.firestore_id).toBe('school-1__Grade_4__2026-11-03__full');
    expect(row.document.counts).toEqual({ present: 1, absent: 1 });
    expect(typeof row.document.updatedAt).toBe('string');
});

test('lists attendance within the selected source and school scope', async () => {
    const { client, builder } = createAttendanceClient({
        rows: [{
            firestore_id: 'att-1',
            school_id: 'school-1',
            document: { class: 'Grade 4', date: '2026-11-03', entries: [] },
        }],
    });

    const records = await listSupabaseAttendanceRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        cls: 'Grade 4',
        fromDate: '2026-11-01',
        toDate: '2026-11-03',
    });

    expect(client.from).toHaveBeenCalledWith('edupriva_attendance');
    expect(builder.eq).toHaveBeenCalledWith('source_project', 'ku');
    expect(builder.eq).toHaveBeenCalledWith('school_id', 'school-1');
    expect(builder.filter).toHaveBeenCalledWith('document->>class', 'eq', 'Grade 4');
    expect(builder.filter).toHaveBeenCalledWith('document->>date', 'gte', '2026-11-01');
    expect(records[0]).toMatchObject({ id: 'att-1', schoolId: 'school-1', class: 'Grade 4' });
});

test('upserts the legacy document shape without replacing its original creation time', async () => {
    const createdAt = '2026-10-01T12:00:00.000Z';
    const { client, builder } = createAttendanceClient({
        existing: {
            firestore_id: 'school-1__Grade_4__2026-11-03__full',
            school_id: 'school-1',
            document: { createdAt },
        },
    });

    await saveSupabaseAttendanceRecord({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        cls: 'Grade 4',
        date: '2026-11-03',
        entries: [{ studentId: 's-1', status: 'present' }],
    });

    expect(builder.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
            source_project: 'ku',
            school_id: 'school-1',
            document: expect.objectContaining({ createdAt }),
        }),
        { onConflict: 'source_project,firestore_id' },
    );
});

test('student attendance uses the redacting RPC rather than reading class records', async () => {
    const { client } = createAttendanceClient({
        rows: [{
            firestore_id: 'att-1',
            school_id: 'school-1',
            document: {
                class: 'Grade 4',
                date: '2026-11-03',
                entries: [{ studentId: 'student-1', status: 'present' }],
            },
        }],
    });

    const records = await listSupabaseOwnAttendanceRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        fromDate: '2026-11-01',
        toDate: '2026-11-03',
        max: 100,
    });

    expect(client.rpc).toHaveBeenCalledWith('edupriva_my_attendance', {
        p_source_project: 'ku',
        p_school_id: 'school-1',
        p_from_date: '2026-11-01',
        p_to_date: '2026-11-03',
        p_limit: 100,
    });
    expect(client.from).not.toHaveBeenCalled();
    expect(records[0]).toMatchObject({ id: 'att-1', schoolId: 'school-1' });
});
