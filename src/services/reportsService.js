// src/services/reportsService.js
import { getSupabaseClient } from './supabaseAuth';
import { getMemory, setMemory } from './cache';

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const SNAPSHOTS_TABLE = 'edupriva_report_snapshots';
const LATEST_POINTER_TABLE = 'edupriva_report_latest';
const SOURCE_PROJECT = 'ku';

function requireClient() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}

/**
 * Load the most recent snapshot for a school.
 * Reads: up to 2 rows (report_latest pointer + report_snapshots row).
 * Falls back to the newest snapshot by date if the pointer is missing.
 */
export async function getLatestSnapshot(schoolId) {
  if (!schoolId) return null;

  const cacheKey = `snapshot_${schoolId}`;
  const cached = getMemory(cacheKey);
  if (cached) return cached;

  const supabase = requireClient();

  /* ---- 1. Read the pointer row ---- */
  const { data: pointerRow, error: pointerErr } = await supabase
    .from(LATEST_POINTER_TABLE)
    .select('document')
    .eq('firestore_id', schoolId)
    .maybeSingle();

  if (pointerErr) {
    console.warn('[reportsService] pointer read failed:', pointerErr.message);
  }

  let snapshotId = pointerRow?.document?.snapshotId || null;

  /* ---- 2. Fallback: newest snapshot by date ---- */
  if (!snapshotId) {
    const { data: newestRows, error: newestErr } = await supabase
      .from(SNAPSHOTS_TABLE)
      .select('firestore_id, document')
      .eq('school_id', schoolId)
      .order('document->>date', { ascending: false })
      .limit(1);

    if (newestErr) {
      console.warn('[reportsService] fallback scan failed:', newestErr.message);
      return null;
    }
    if (!newestRows || newestRows.length === 0) return null;
    snapshotId = newestRows[0].firestore_id;
  }

  /* ---- 3. Read the snapshot row ---- */
  const { data: snapshotRow, error: snapErr } = await supabase
    .from(SNAPSHOTS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', snapshotId)
    .maybeSingle();

  if (snapErr) {
    console.warn('[reportsService] snapshot read failed:', snapErr.message);
    return null;
  }
  if (!snapshotRow) return null;

  const data = { id: snapshotRow.firestore_id, ...(snapshotRow.document || {}) };
  setMemory(cacheKey, data, CACHE_TTL);
  return data;
}
