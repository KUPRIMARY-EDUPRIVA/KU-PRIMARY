// netlify/functions/mpesa-timeout-sweep.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

const STUCK_MINUTES = 15;
const MAX_PER_RUN = 200;
const SOURCE_PROJECT = 'ku';

/* ---- Supabase admin client ---- */
let _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase credentials not configured.');
  _supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

async function handler() {
  let supabase;
  try {
    supabase = getSupabase();
  } catch (e) {
    console.error('[mpesa-timeout-sweep] Supabase init failed:', e.message);
    return { statusCode: 500, body: 'Server not ready' };
  }

  const cutoffIso = new Date(Date.now() - STUCK_MINUTES * 60 * 1000).toISOString();

  /* ---- 1. Query pending docs older than the cutoff ---- */
  let rows;
  try {
    const { data, error } = await supabase
      .from('edupriva_mpesa_pending_transactions')
      .select('firestore_id, document')
      .eq('document->>status', 'pending')
      .lt('document->>createdAt', cutoffIso)
      .limit(MAX_PER_RUN);
    if (error) throw error;
    rows = data || [];
  } catch (err) {
    console.error('[mpesa-timeout-sweep] Expired-payment query failed:', err.message);
    return {
      statusCode: 500,
      body: 'Expired-payment query failed; verify the index on document->>status, document->>createdAt.',
    };
  }

  // Filter client-side too, in case the DB interpreted an ISO string differently
  const cutoffMs = Date.now() - STUCK_MINUTES * 60 * 1000;
  const candidates = rows
    .map((row) => ({ id: row.firestore_id, ...(row.document || {}) }))
    .filter((p) => {
      const ts = p.createdAt ? new Date(p.createdAt).getTime() : 0;
      return ts > 0 && ts < cutoffMs;
    });

  if (candidates.length === 0) {
    console.log('[mpesa-timeout-sweep] nothing to sweep');
    return { statusCode: 200, body: JSON.stringify({ swept: 0 }) };
  }

  /* ---- 2. Sweep each candidate via the atomic RPC ---- */
  let swept = 0;
  const errors = [];

  for (const pending of candidates) {
    try {
      const { data: rpcData, error: rpcErr } = await supabase.rpc(
        'sweep_mpesa_pending_timeout',
        {
          p_checkout_request_id: pending.id,
          p_school_id: pending.schoolId || 'global',
          p_student_id: pending.studentId || 'unknown',
          p_term: pending.term || 'Term 1',
          p_year: Number(pending.year) || new Date().getFullYear(),
          p_amount: Number(pending.amount) || 0,
          p_stuck_minutes: STUCK_MINUTES,
          p_student_name: pending.studentName || '',
          p_admission_number: pending.admissionNumber || '',
          p_student_class: pending.class || '',
          p_student_level: pending.level || '',
          p_phone_number: pending.phoneNumber || '',
          p_invoice_id: pending.invoiceId || null,
        }
      );

      if (rpcErr) throw rpcErr;

      if (rpcData?.swept) {
        swept += 1;
      } else {
        console.log(
          `[mpesa-timeout-sweep] skipped ${pending.id}: ${rpcData?.reason || 'unknown'}`
        );
      }
    } catch (err) {
      console.error(`[mpesa-timeout-sweep] failed for ${pending.id}:`, err.message);
      errors.push({ id: pending.id, error: err.message });
    }
  }

  console.log(`[mpesa-timeout-sweep] swept ${swept}/${candidates.length}`);
  return {
    statusCode: 200,
    body: JSON.stringify({
      swept,
      errors,
      cutoff: cutoffIso,
      candidates: candidates.length,
    }),
  };
}

exports.handler = withCors(handler);
