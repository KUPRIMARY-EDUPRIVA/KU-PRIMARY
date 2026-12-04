// src/services/studentService.js
import { getSupabaseClient } from './supabaseAuth';

const TABLE = 'edupriva_students';
const SCHOOLS_TABLE = 'edupriva_schools';
const AUDIT_TABLE = 'edupriva_audit_logs';
const DEFAULT_PAGE = 100;
const SOURCE_PROJECT = 'ku'; // change per school if you support multiple

const nowIso = () => new Date().toISOString();
const randomStudentId = () =>
  `stu_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

function rowToStudent(row) {
  return { id: row.firestore_id, ...(row.document || {}) };
}

function requireClient() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}

/* ---------- Read ---------- */

export async function loadStudentsPage(
  schoolId,
  { pageSize = DEFAULT_PAGE, cursor = null } = {}
) {
  if (!schoolId) throw new Error('School ID is required to load students.');
  const supabase = requireClient();

  let q = supabase
    .from(TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('document->>createdAt', { ascending: false })
    .limit(pageSize + 1);

  if (cursor) q = q.lt('document->>createdAt', cursor);

  const { data, error } = await q;
  if (error) throw error;

  const rows = data || [];
  const hasMore = rows.length > pageSize;
  const slice = rows.slice(0, pageSize);
  const students = slice.map(rowToStudent);
  const lastCursor =
    hasMore && students.length
      ? students[students.length - 1].createdAt
      : null;

  return { students, lastCursor, hasMore };
}

export async function getStudent(studentId) {
  const supabase = requireClient();
  const { data, error } = await supabase
    .from(TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', studentId)
    .maybeSingle();
  if (error) throw error;
  return data ? rowToStudent(data) : null;
}

export async function loadAllStudents(schoolId, assignedClasses = []) {
  if (!schoolId) throw new Error('School ID is required to load students.');
  const supabase = requireClient();

  const { data, error } = await supabase
    .from(TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('document->>createdAt', { ascending: false })
    .limit(5000);
  if (error) throw error;

  const all = (data || []).map(rowToStudent);
  if (!assignedClasses || assignedClasses.length === 0) return all;
  const set = new Set(assignedClasses);
  return all.filter((s) => set.has(s.class));
}

/* ---------- Write ---------- */

export async function createStudent(payload) {
  const supabase = requireClient();

  const firestoreId = randomStudentId();
  const document = {
    ...payload,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    isDeleted: false,
    deletedAt: null,
    deletedBy: null,
  };

  const { data, error } = await supabase
    .from(TABLE)
    .insert({
      source_project: SOURCE_PROJECT,
      firestore_id: firestoreId,
      school_id: payload.schoolId,
      document,
    })
    .select('firestore_id, document')
    .single();

  if (error) throw error;
  return rowToStudent(data);
}

export async function updateStudent(studentId, updates, currentUser) {
  const supabase = requireClient();

  const { studentId: _s, schoolId: _sc, id: _i, ...safe } = updates;

  const { data: existing, error: readErr } = await supabase
    .from(TABLE)
    .select('document')
    .eq('firestore_id', studentId)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error('Student not found.');

  const nextDocument = {
    ...(existing.document || {}),
    ...safe,
    updatedAt: nowIso(),
    updatedBy: currentUser?.uid || null,
  };

  const { error } = await supabase
    .from(TABLE)
    .update({ document: nextDocument })
    .eq('firestore_id', studentId);
  if (error) throw error;
  return { id: studentId, ...nextDocument };
}

export async function softDeleteStudent(studentId, actorUid) {
  return updateStudent(studentId, {
    isDeleted: true,
    status: 'deleted',
    deletedAt: nowIso(),
    deletedBy: actorUid || null,
  });
}

export async function restoreStudent(studentId) {
  return updateStudent(studentId, {
    isDeleted: false,
    status: 'active',
    deletedAt: null,
    deletedBy: null,
    deletionReason: null,
    archivedAt: null,
    archivedBy: null,
  });
}

export async function bulkUpdateStudents(updates) {
  if (!Array.isArray(updates) || updates.length === 0) return;
  const supabase = requireClient();

  const ids = updates.map((u) => u.id);

  const { data, error } = await supabase
    .from(TABLE)
    .select('firestore_id, document')
    .in('firestore_id', ids);
  if (error) throw error;

  const byId = new Map((data || []).map((r) => [r.firestore_id, r.document]));

  const rows = updates.map((u) => {
    const current = byId.get(u.id) || {};
    return {
      source_project: SOURCE_PROJECT,
      firestore_id: u.id,
      school_id: current.schoolId || '',
      document: {
        ...current,
        ...u.data,
        updatedAt: nowIso(),
      },
    };
  });

  const { error: upErr } = await supabase
    .from(TABLE)
    .upsert(rows, { onConflict: 'source_project,firestore_id' });
  if (upErr) throw upErr;
}

/* ---------- Archive helpers ---------- */

export async function archiveStudent(archivePayload) {
  const supabase = requireClient();
  const firestoreId =
    `arch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const { error } = await supabase.from(AUDIT_TABLE).insert({
    source_project: SOURCE_PROJECT,
    firestore_id: firestoreId,
    school_id: archivePayload.schoolId,
    document: archivePayload,
  });
  if (error) throw error;
  return { id: firestoreId, ...archivePayload };
}

export async function deleteArchiveRecord(archiveId) {
  const supabase = requireClient();
  const { error } = await supabase
    .from(AUDIT_TABLE)
    .delete()
    .eq('firestore_id', archiveId);
  if (error) throw error;
}

export async function listArchivedStudents(schoolId, limitCount = 50) {
  const supabase = requireClient();
  const { data, error } = await supabase
    .from(AUDIT_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('firestore_id', { ascending: false })
    .limit(limitCount);
  if (error) throw error;

  return (data || [])
    .map((r) => ({ id: r.firestore_id, ...r.document }))
    .filter((d) => d.originalId && d.reason !== undefined);
}

/* ---------- School helper (used by admissionNumberService) ---------- */

export async function getSchoolDocument(schoolId) {
  const supabase = requireClient();
  const { data, error } = await supabase
    .from(SCHOOLS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

export async function updateSchoolDocument(schoolId, updates) {
  const supabase = requireClient();
  const { data: existing, error: readErr } = await supabase
    .from(SCHOOLS_TABLE)
    .select('document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error('School not found.');

  const nextDocument = { ...(existing.document || {}), ...updates };
  const { error } = await supabase
    .from(SCHOOLS_TABLE)
    .update({ document: nextDocument })
    .eq('firestore_id', schoolId);
  if (error) throw error;
  return { id: schoolId, ...nextDocument };
}
