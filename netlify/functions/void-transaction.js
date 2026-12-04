// netlify/functions/void-transaction.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('./_lib/chatbotAuth');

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

  const { schoolId, txnId, reason, performedByName } = body || {};

  if (!schoolId || !txnId || !reason) {
    return json(400, { success: false, error: 'Missing fields' });
  }
  if (typeof reason !== 'string' || reason.trim().length < 3) {
    return json(400, { success: false, error: 'Reason must be at least 3 characters' });
  }

  /* ---- Auth + tenant check ---- */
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
    return json(403, { success: false, error: 'Not authorized to void fee transactions.' });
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

  /* ---- Call the RPC ---- */
  try {
    const { data, error } = await supabase.rpc('void_fee_transaction', {
      p_school_id: schoolId,
      p_txn_id: txnId,
      p_reason: reason.trim(),
      p_actor_uid: actor.uid || '',
      p_actor_name: performedByName || actor.fullName || actor.email || 'System',
    });

    if (error) throw error;

    if (!data?.success) {
      // Translate the RPC's logical errors into HTTP status codes
      const msg = data?.error || 'Void failed';
      if (/not found/i.test(msg)) return json(404, { success: false, error: msg });
      if (/cross-tenant/i.test(msg)) return json(403, { success: false, error: msg });
      if (/already voided/i.test(msg)) return json(409, { success: false, error: msg });
      return json(400, { success: false, error: msg });
    }

    return json(200, {
      success: true,
      reversalId: data.reversalId,
      newBalance: data.newBalance,
    });
  } catch (err) {
    console.error('[void-transaction] rpc failed:', err.message);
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
