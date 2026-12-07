// src/services/supabaseSchoolData.js
import { getSupabaseClient } from './supabaseAuth';

const TABLES = {
    exams: 'edupriva_exams',
    schools: 'edupriva_schools',
    student_scores: 'edupriva_student_scores',
    students: 'edupriva_students',
    teachers: 'edupriva_teachers',
    invoices: 'edupriva_invoices',
    fee_transactions: 'edupriva_fee_transactions',
    mpesa_pending_transactions: 'edupriva_mpesa_pending_transactions',
    student_balances: 'edupriva_student_balances',
};
const PAGE_SIZE = 500;

export function isSupabaseAdminReadEnabled() {
    return Boolean(
        process.env.REACT_APP_SUPABASE_URL
        && process.env.REACT_APP_SUPABASE_ANON_KEY
        && process.env.REACT_APP_SUPABASE_ADMIN_READ !== 'false'
    );
}

function getClient(client) {
    const supabase = client || getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured for school data.');
    return supabase;
}

function mapDocument(row) {
    if (!row.document || typeof row.document !== 'object' || Array.isArray(row.document)) {
        throw new Error(`Imported document ${row.firestore_id} is malformed.`);
    }
    return {
        ...row.document,
        id: row.firestore_id,
        schoolId: row.document?.schoolId || row.school_id,
    };
}

export async function getImportedSchool({ client, sourceProject, schoolId }) {
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');
    const { data, error } = await getClient(client)
        .from(TABLES.schools)
        .select('firestore_id, school_id, document')
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId)
        .maybeSingle();
    if (error) throw error;
    return data
        ? { ...mapDocument(data), id: data.school_id, firestoreId: data.firestore_id }
        : null;
}

/**
 * School context for the Attendance page.
 *
 * Historically this called `edupriva_attendance_context` RPC, but that
 * function isn't present in this project. The context is just a row
 * lookup against edupriva_schools, so we read it directly.
 */
export async function getSupabaseAttendanceContext({ client, sourceProject, schoolId }) {
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');

    const { data, error } = await getClient(client)
        .from(TABLES.schools)
        .select('firestore_id, school_id, document')
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId)
        .maybeSingle();

    if (error) throw error;
    if (!data) return null;

    const doc = data.document || {};

    return {
        id: data.firestore_id || data.school_id,
        firestoreId: data.firestore_id,
        schoolId: data.school_id,
        sourceProject,
        name: doc.schoolName || doc.name || '',
        schoolName: doc.schoolName || doc.name || '',
        motto: doc.motto || '',
        address: doc.address || '',
        phone: doc.phone || '',
        email: doc.email || '',
        logoUrl: doc.logoUrl || doc.schoolLogo || '',
        stampUrl: doc.stampUrl || doc.schoolStamp || '',
        principalSignatureUrl: doc.principalSignatureUrl || doc.principalSignature || '',
        currentTerm: doc.currentTerm || 1,
        termStart: doc.termStart || null,
        currentTermEnd: doc.currentTermEnd || null,
        nextTermStart: doc.nextTermStart || null,
        academicYear: doc.academicYear || null,
        highestLevel: doc.highestLevel || 'senior-school',
        useCustomClasses: doc.useCustomClasses === true,
        customClasses: Array.isArray(doc.customClasses) ? doc.customClasses : [],
        customSubjects: Array.isArray(doc.customSubjects) ? doc.customSubjects : [],
    };
}

/**
 * Classes assigned to the calling teacher.
 *
 * Historically this called `edupriva_my_class_teacher_classes` RPC.
 * Now we read the classTeachers map off the school document and
 * filter down to the entries whose value is the current auth.uid().
 */
export async function getSupabaseClassTeacherClasses({ client, sourceProject, schoolId }) {
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');

    const supabase = getClient(client);

    // 1. Get the current user's auth UUID
    const { data: { user }, error: authErr } = await supabase.auth.getUser();
    if (authErr) throw authErr;
    if (!user) return [];

    // 2. Read the school document (contains classTeachers: { "Grade 3": "<uid>", ... })
    const { data, error } = await supabase
        .from(TABLES.schools)
        .select('document')
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId)
        .maybeSingle();

    if (error) throw error;
    if (!data?.document) return [];

    const classTeachers = data.document.classTeachers || {};

    // 3. Return the classes whose mapped teacher is the current user
    return Object.entries(classTeachers)
        .filter(([, teacherUid]) => teacherUid === user.id)
        .map(([className]) => className);
}

export async function countImportedRecords({
    client,
    sourceProject,
    schoolId,
    collectionName,
}) {
    const table = TABLES[collectionName];
    if (!table || collectionName === 'schools') {
        throw new Error(`Unsupported imported dashboard collection: ${collectionName}`);
    }
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');
    const { count, error } = await getClient(client)
        .from(table)
        .select('firestore_id', { count: 'exact', head: true })
        .eq('source_project', sourceProject)
        .eq('school_id', schoolId);
    if (error) throw error;
    if (!Number.isInteger(count)) throw new Error(`Supabase returned an invalid ${collectionName} count.`);
    return count;
}

export async function listImportedRecords({
    client,
    sourceProject,
    schoolId,
    collectionName,
    max = 5000,
}) {
    const table = TABLES[collectionName];
    if (!table || collectionName === 'schools') {
        throw new Error(`Unsupported imported dashboard collection: ${collectionName}`);
    }
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');
    if (!Number.isInteger(max) || max < 1 || max > 20000) {
        throw new Error('Imported dashboard record limit must be between 1 and 20,000.');
    }

    const supabase = getClient(client);
    const records = [];
    for (let offset = 0; offset < max; offset += PAGE_SIZE) {
        const pageSize = Math.min(PAGE_SIZE, max - offset);
        const { data, error } = await supabase
            .from(table)
            .select('firestore_id, school_id, document')
            .eq('source_project', sourceProject)
            .eq('school_id', schoolId)
            .range(offset, offset + pageSize - 1);
        if (error) throw error;
        const page = (data || []).map(mapDocument);
        records.push(...page);
        if (!data || data.length < pageSize) return records;
    }
    if (records.length === max) {
        throw new Error(`Imported ${collectionName} records exceed the ${max} record dashboard limit.`);
    }
    return records;
}

export async function listImportedStudents({
    client,
    sourceProject,
    schoolId,
    cls,
    level,
}) {
    if (!sourceProject || !schoolId) throw new Error('Active school membership is required.');
    const supabase = getClient(client);
    const students = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
        let request = supabase
            .from(TABLES.students)
            .select('firestore_id, school_id, document')
            .eq('source_project', sourceProject)
            .eq('school_id', schoolId);
        if (cls) request = request.filter('document->>class', 'eq', cls);
        if (level) request = request.filter('document->>level', 'eq', level);
        const { data, error } = await request.range(offset, offset + PAGE_SIZE - 1);
        if (error) throw error;
        const page = (data || [])
            .map(mapDocument)
            .filter((student) => !student.isDeleted);
        students.push(...page);
        if (!data || data.length < PAGE_SIZE) break;
    }
    return students;
}
