// src/services/admissionNumberService.js
import { getSupabaseClient } from './supabaseAuth';

const SCHOOLS_TABLE = 'edupriva_schools';
const STUDENTS_TABLE = 'edupriva_students';
const PAD = 4;

/* ---------- Pure helpers (unchanged) ---------- */

export function formatAdmissionNumber(n, padding = PAD) {
  return normalizeAdmissionNumber(n, padding);
}

export function normalizeAdmissionNumber(value, padding = PAD) {
  const admission = String(value ?? '').trim();
  return /^\d+$/.test(admission)
    ? admission.padStart(padding, '0')
    : admission.toUpperCase();
}

export function maxNumericId(ids) {
  let max = 0;
  for (const id of ids) {
    if (/^\d+$/.test(String(id))) {
      const n = parseInt(id, 10);
      if (n > max) max = n;
    }
  }
  return max;
}

/* ---------- Supabase helpers ---------- */

function requireClient() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}

async function readSchoolDoc(schoolId) {
  const supabase = requireClient();
  const { data, error } = await supabase
    .from(SCHOOLS_TABLE)
    .select('document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('School not found');
  return data.document || {};
}

async function writeSchoolCounter(schoolId, nextAdmissionNumber) {
  const supabase = requireClient();
  const current = await readSchoolDoc(schoolId);
  const nextDocument = {
    ...current,
    nextAdmissionNumber,
    admissionNumberUpdatedAt: new Date().toISOString(),
  };
  const { error } = await supabase
    .from(SCHOOLS_TABLE)
    .update({ document: nextDocument })
    .eq('firestore_id', schoolId);
  if (error) throw error;
}

/**
 * Fallback seed: scan existing students to find the highest numeric ID.
 * Only runs once per school (or after a reset).
 */
async function seedFromExistingStudents(schoolId) {
  const supabase = requireClient();
  const { data, error } = await supabase
    .from(STUDENTS_TABLE)
    .select('document')
    .eq('school_id', schoolId)
    .limit(1000);
  if (error) throw error;

  let max = 0;
  for (const row of data || []) {
    const sid = String(row.document?.studentId || '');
    if (/^\d+$/.test(sid)) {
      const n = parseInt(sid, 10);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

/* ---------- Public API ---------- */

/**
 * Atomically reserve `count` admission numbers for a school.
 *
 * Uses a lightweight "read → validate → write" pattern with optimistic
 * conflict detection. If two admins reserve simultaneously, only one of
 * them will get the numbers; the other will receive an updated counter
 * on retry and re-resolve.
 */
export async function reserveAdmissionNumbers(schoolId, count = 1) {
  if (!schoolId) throw new Error('schoolId required');
  if (count < 1 || count > 500) throw new Error('count must be 1..500');

  const supabase = requireClient();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await readSchoolDoc(schoolId);
    const start = Number.isFinite(Number(current.nextAdmissionNumber))
      ? Number(current.nextAdmissionNumber)
      : await seedFromExistingStudents(schoolId);
    const end = start + count - 1;

    const nextDocument = {
      ...current,
      nextAdmissionNumber: end + 1,
      admissionNumberUpdatedAt: new Date().toISOString(),
    };

    // Optimistic update: only succeed if the previous counter value still
    // matches what we read (prevents double-reservation).
    const { data: updated, error: upErr } = await supabase
      .from(SCHOOLS_TABLE)
      .update({ document: nextDocument })
      .eq('firestore_id', schoolId)
      .eq('document->>nextAdmissionNumber', String(current.nextAdmissionNumber ?? null))
      .select('firestore_id');

    if (upErr) throw upErr;

    if (updated && updated.length > 0) {
      const ids = [];
      for (let n = start; n <= end; n++) ids.push(formatAdmissionNumber(n));
      return ids;
    }

    // Someone else won the race; loop and retry with the newer counter.
  }

  throw new Error('Could not reserve admission numbers — please retry.');
}

/**
 * Check whether a list of candidate IDs collide with existing students.
 * Returns { duplicates: string[], available: string[] }.
 */
export async function checkAdmissionNumberCollisions(schoolId, candidateIds) {
  if (!candidateIds || candidateIds.length === 0) {
    return { duplicates: [], available: [] };
  }
  const normalized = [...new Set(candidateIds.map((s) => String(s)))];

  if (normalized.length !== candidateIds.length) {
    return {
      duplicates: candidateIds.filter(
        (id, i) => candidateIds.indexOf(id) !== i
      ),
      available: normalized,
    };
  }

  const supabase = requireClient();
  const { data, error } = await supabase
    .from(STUDENTS_TABLE)
    .select('document')
    .eq('school_id', schoolId);
  if (error) throw error;

  const used = new Set(
    (data || [])
      .map((row) => String(row.document?.studentId || ''))
      .filter(Boolean)
  );
  return {
    duplicates: normalized.filter((id) => used.has(id)),
    available: normalized.filter((id) => !used.has(id)),
  };
}

/**
 * Ensure the school counter is at least `value`. No-ops if already >= value.
 */
export async function ensureSchoolCounterAtLeast(schoolId, value) {
  if (!schoolId || !Number.isFinite(value) || value < 1) return;
  const current = await readSchoolDoc(schoolId);
  const currentCounter = Number(current.nextAdmissionNumber) || 0;
  if (currentCounter < value) {
    await writeSchoolCounter(schoolId, value);
  }
}
