// netlify/functions/bulk-fee-entry.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('./_lib/chatbotAuth');

const MAX_STUDENTS = 2000;

const FEE_ROLES = new Set([
  'admin', 'school-admin', 'school_admin', 'user', 'principal',
  'finance', 'accountant', 'headteacher', 'deputy-headteacher',
  'super-admin', 'platform-admin',
]);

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

async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return json(405, { success: false, error: 'Method not allowed' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { success: false, error: 'Invalid JSON body' });
  }

  const {
    schoolId, studentIds, amount, description, paymentMethod,
    term, year, recordedByName,
  } = body || {};

  if (!schoolId || !Array.isArray(studentIds) || !amount) {
    return json(400, { success: false, error: 'schoolId, studentIds, amount required' });
  }
  if (studentIds.length === 0) {
    return json(400, { success: false, error: 'studentIds cannot be empty' });
  }
  if (studentIds.length > MAX_STUDENTS) {
    return json(400, { success: false, error: `Max ${MAX_STUDENTS} students` });
  }

  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return json(400, { success: false, error: 'amount must be a positive number' });
  }

  /* ---------- Auth + tenant check ---------- */
  let actor;
  try {
    actor = await requireAuth(event, { healProfile: false });
  } catch (error) {
    return json(error.statusCode || 401, {
      success: false,
      error: error.message || 'Authentication required.',
    });
  }

  const actorRole = String(actor.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  const isPlatformAdmin = ['super-admin', 'platform-admin'].includes(actorRole);

  if (!FEE_ROLES.has(actorRole)) {
    return json(403, { success: false, error: 'Not authorized to post fee payments.' });
  }
  if (!isPlatformAdmin && actor.schoolId !== schoolId) {
    return json(403, { success: false, error: 'Not authorized for this school.' });
  }

  const supabase = getSupabase();

  /* ---- Verify membership (stale-JWT guard) ---- */
  if (!isPlatformAdmin) {
    const { data: membership } = await supabase
      .from('edupriva_user_tenant_memberships')
      .select('role')
      .eq('auth_user_id', actor.uid)
      .eq('school_id', schoolId)
      .maybeSingle();
    if (!membership) {
      return json(403, { success: false, error: 'You are no longer a member of this school.' });
    }
  }

  const reference = `BULK-${Date.now()}`;
  const targetTerm = String(term || 'Term 1').trim();
  const targetYear = Number(year) || new Date().getFullYear();
  if (!['Term 1', 'Term 2', 'Term 3'].includes(targetTerm)) {
    return json(400, { success: false, error: 'Invalid term.' });
  }
  if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) {
    return json(400, { success: false, error: 'Invalid academic year.' });
  }

  /* ---- Call the bulk RPC ---- */
  try {
    const { data, error } = await supabase.rpc('bulk_post_fee_payments', {
      p_school_id: schoolId,
      p_student_ids: studentIds,
      p_amount: amountNum,
      p_description: description || 'Bulk fee entry',
      p_payment_method: paymentMethod || 'bulk',
      p_term: targetTerm,
      p_year: targetYear,
      p_reference: reference,
      p_recorded_by: actor.uid || '',
      p_recorded_name: recordedByName || actor.fullName || actor.email || 'System',
    });

    if (error) throw error;

    return json(200, data || { success: 0, failed: 0, errors: [] });
  } catch (err) {
    console.error('[bulk-fee-entry] rpc failed:', err.message);
    return json(500, { success: false, error: err.message });
  }
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

exports.handler = withCors(handler);
