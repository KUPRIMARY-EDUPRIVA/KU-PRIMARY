// src/services/SchoolExitService.js
import { getSupabaseClient } from './supabaseAuth';

const STUDENTS_TABLE = 'edupriva_students';
const TEACHERS_TABLE = 'edupriva_teachers';
const EXITS_TABLE = 'edupriva_school_exits';
const SOURCE_PROJECT = 'ku';

/* ---------- Exit reasons (unchanged) ---------- */
export const EXIT_REASONS = {
  TRANSFER: 'transfer',
  GRADUATION: 'graduation',
  WITHDRAWAL: 'withdrawal',
  WITHDRAWAL_MEDICAL: 'withdrawal_medical',
  WITHDRAWAL_FINANCIAL: 'withdrawal_financial',
  DISMISSAL: 'dismissal',
  DECEASED: 'deceased',
  OTHER: 'other',
};

export const EXIT_REASON_LABELS = {
  [EXIT_REASONS.TRANSFER]: 'Transferred to another school',
  [EXIT_REASONS.GRADUATION]: 'Graduated',
  [EXIT_REASONS.WITHDRAWAL]: 'Withdrawn by parent/guardian',
  [EXIT_REASONS.WITHDRAWAL_MEDICAL]: 'Withdrawn (medical)',
  [EXIT_REASONS.WITHDRAWAL_FINANCIAL]: 'Withdrawn (financial)',
  [EXIT_REASONS.DISMISSAL]: 'Dismissed',
  [EXIT_REASONS.DECEASED]: 'Deceased',
  [EXIT_REASONS.OTHER]: 'Other',
};

/* ---------- Internal helpers ---------- */
function db() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}
const nowIso = () => new Date().toISOString();
const genId = (prefix) =>
  `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

async function getDoc(table, id) {
  const { data, error } = await db()
    .from(table)
    .select('firestore_id, document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function updateDocPartial(table, id, partial) {
  const current = await getDoc(table, id);
  if (!current) throw new Error(`Record ${id} not found in ${table}`);
  const { id: _id, ...docData } = current;
  const merged = { ...docData, ...partial };
  const { error } = await db()
    .from(table)
    .update({ document: merged })
    .eq('firestore_id', id);
  if (error) throw error;
  return { id, ...merged };
}

async function insertDoc(table, schoolId, id, document) {
  const { error } = await db().from(table).upsert(
    {
      source_project: SOURCE_PROJECT,
      firestore_id: id,
      school_id: schoolId || 'global',
      document,
    },
    { onConflict: 'source_project,firestore_id' }
  );
  if (error) throw error;
}

/* ============================================================
   Student exit
   ============================================================ */
export async function recordStudentExit({
  schoolId,
  studentId,
  reason,
  exitDate,
  notes = '',
  destinationSchool = '',
  recordedBy,
  recordedByName = '',
}) {
  if (!schoolId) throw new Error('schoolId is required');
  if (!studentId) throw new Error('studentId is required');
  if (!reason) throw new Error('reason is required');

  const student = await getDoc(STUDENTS_TABLE, studentId);
  if (!student) throw new Error('Student not found');
  if (student.schoolId !== schoolId) throw new Error('Student does not belong to this school');

  const exitDateIso = exitDate instanceof Date
    ? exitDate.toISOString()
    : new Date(exitDate || Date.now()).toISOString();

  // 1. Soft-delete + tag exit metadata on the student
  await updateDocPartial(STUDENTS_TABLE, studentId, {
    isActive: false,
    status: 'exited',
    exitReason: reason,
    exitDate: exitDateIso,
    exitNotes: notes,
    destinationSchool,
    exitedAt: nowIso(),
    exitedBy: recordedBy || '',
  });

  // 2. Audit record
  const auditId = genId('exit');
  await insertDoc(EXITS_TABLE, schoolId, auditId, {
    schoolId,
    studentId,
    studentName: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
    admissionNumber: student.admissionNumber || student.studentId || '',
    level: student.level || '',
    class: student.class || '',
    reason,
    reasonLabel: EXIT_REASON_LABELS[reason] || reason,
    exitDate: exitDateIso,
    notes,
    destinationSchool,
    recordedBy: recordedBy || '',
    recordedByName,
    createdAt: nowIso(),
  });

  return { studentId, auditId };
}

/* ============================================================
   Reverse exit
   ============================================================ */
export async function reverseStudentExit({ schoolId, studentId, reversedBy }) {
  const student = await getDoc(STUDENTS_TABLE, studentId);
  if (!student) throw new Error('Student not found');
  if (student.schoolId !== schoolId) throw new Error('Tenant mismatch');
  if (student.isActive !== false) throw new Error('Student is not marked as exited');

  await updateDocPartial(STUDENTS_TABLE, studentId, {
    isActive: true,
    status: 'active',
    exitReason: null,
    exitDate: null,
    exitNotes: '',
    reversedAt: nowIso(),
    reversedBy: reversedBy || '',
  });

  return { studentId };
}

/* ============================================================
   Staff exit
   ============================================================ */
export async function recordStaffExit({
  schoolId,
  teacherId,
  reason,
  exitDate,
  notes = '',
  recordedBy,
  recordedByName = '',
}) {
  if (!schoolId || !teacherId) throw new Error('schoolId and teacherId are required');

  const teacher = await getDoc(TEACHERS_TABLE, teacherId);
  if (!teacher) throw new Error('Teacher not found');
  if (teacher.schoolId !== schoolId) throw new Error('Tenant mismatch');

  const exitDateIso = exitDate instanceof Date
    ? exitDate.toISOString()
    : new Date(exitDate || Date.now()).toISOString();

  await updateDocPartial(TEACHERS_TABLE, teacherId, {
    isActive: false,
    status: 'exited',
    exitReason: reason,
    exitDate: exitDateIso,
    exitNotes: notes,
    exitedAt: nowIso(),
    exitedBy: recordedBy || '',
  });

  const auditId = genId('exit');
  await insertDoc(EXITS_TABLE, schoolId, auditId, {
    schoolId,
    teacherId,
    teacherName: `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim(),
    role: 'teacher',
    reason,
    reasonLabel: EXIT_REASON_LABELS[reason] || reason,
    exitDate: exitDateIso,
    notes,
    recordedBy: recordedBy || '',
    recordedByName,
    createdAt: nowIso(),
  });

  return { teacherId, auditId };
}

/* ============================================================
   Audit view
   ============================================================ */
export async function getSchoolExits(schoolId, { limit: maxResults = 100 } = {}) {
  if (!schoolId) throw new Error('schoolId is required');

  const { data, error } = await db()
    .from(EXITS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('document->>createdAt', { ascending: false })
    .limit(maxResults);
  if (error) throw error;

  return (data || []).map((row) => ({
    id: row.firestore_id,
    ...(row.document || {}),
  }));
}

/* ============================================================
   Soft-toggle helpers
   ============================================================ */
export async function markStudentInactive(schoolId, studentId) {
  const student = await getDoc(STUDENTS_TABLE, studentId);
  if (!student) throw new Error('Student not found');
  if (student.schoolId !== schoolId) throw new Error('Tenant mismatch');
  await updateDocPartial(STUDENTS_TABLE, studentId, {
    isActive: false,
    status: 'inactive',
    updatedAt: nowIso(),
  });
}

export async function markStudentActive(schoolId, studentId) {
  const student = await getDoc(STUDENTS_TABLE, studentId);
  if (!student) throw new Error('Student not found');
  if (student.schoolId !== schoolId) throw new Error('Tenant mismatch');
  await updateDocPartial(STUDENTS_TABLE, studentId, {
    isActive: true,
    status: 'active',
    updatedAt: nowIso(),
  });
}

/* ============================================================
   Default export
   ============================================================ */
const SchoolExitService = {
  EXIT_REASONS,
  EXIT_REASON_LABELS,
  recordStudentExit,
  reverseStudentExit,
  recordStaffExit,
  getSchoolExits,
  markStudentInactive,
  markStudentActive,
};

export default SchoolExitService;
