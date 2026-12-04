// netlify/functions/reports-rollup.js
const { requireAuth, json, errorResponse } = require('./_lib/chatbotAuth');
const { withCors } = require('./_lib/cors');
const { cacheGet, cacheSet } = require('./_lib/blobCache');
const { createClient } = require('@supabase/supabase-js');

const REPORT_ROLES = new Set([
  'admin', 'school-admin', 'school_admin', 'user', 'principal',
  'finance', 'headteacher', 'deputy-headteacher',
]);
const CACHE_TTL_SECONDS = 60;
const FEE_TXNS_TABLE = 'edupriva_fee_transactions';
const MEMBERSHIPS_TABLE = 'edupriva_user_tenant_memberships';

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

/* ---- Date / formatting helpers (unchanged) ---- */
function nairobiDate(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function dateString(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function formatKES(amount) {
  return `KES ${Math.round(amount).toLocaleString('en-KE')}`;
}

/* ---- Tenant membership verification ---- */
async function verifyTenantAccess(supabase, userId, schoolId, role) {
  // Platform admins bypass the per-school membership check.
  const normalizedRole = String(role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (['super-admin', 'platform-admin'].includes(normalizedRole)) {
    return { ok: true, platformAdmin: true };
  }

  const { data, error } = await supabase
    .from(MEMBERSHIPS_TABLE)
    .select('role, school_id')
    .eq('auth_user_id', userId)
    .eq('school_id', schoolId)
    .maybeSingle();
  if (error) throw error;

  if (!data) return { ok: false };
  return { ok: true, membershipRole: data.role };
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return json(405, { success: false, error: 'Method not allowed' });
  }

  try {
    const user = await requireAuth(event);

    const normalizedRole = String(user.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (!REPORT_ROLES.has(normalizedRole)) {
      return json(403, { success: false, error: 'Administrator access is required.' });
    }

    const body = JSON.parse(event.body || '{}');
    if (body.schoolId !== user.schoolId) {
      return json(403, { success: false, error: 'School access denied.' });
    }

    const supabase = getSupabase();

    // Double-check membership — JWT could be stale after a revocation.
    const access = await verifyTenantAccess(supabase, user.uid, user.schoolId, normalizedRole);
    if (!access.ok) {
      return json(403, { success: false, error: 'School access denied.' });
    }

    /* ---- Cache check ---- */
    const todayParts = nairobiDate(new Date());
    const today = dateString(todayParts);
    const cacheKey = `daily_collections:${user.schoolId}:${today}`;
    const cached = await cacheGet(cacheKey);
    if (cached) return json(200, cached);

    /* ---- Compute week window ---- */
    const weekStartDate = new Date(`${today}T00:00:00+03:00`);
    weekStartDate.setDate(weekStartDate.getDate() - 6);
    const weekStart = dateString(nairobiDate(weekStartDate));

    /* ---- Query the fee_transactions table ---- */
    // `paymentDate` is stored in the document JSON; filter on it using the
    // JSONB operator. `school_id` is a real column, which is faster.
    const { data: rows, error: txErr } = await supabase
      .from(FEE_TXNS_TABLE)
      .select('firestore_id, document')
      .eq('school_id', user.schoolId)
      .gte('document->>paymentDate', weekStart)
      .lte('document->>paymentDate', today);
    if (txErr) throw txErr;

    /* ---- Aggregate ---- */
    let todayTotal = 0;
    let weekTotal = 0;

    for (const row of rows || []) {
      const data = row.document || {};
      const status = String(data.status || '').toLowerCase();
      if (!['completed', 'success', 'paid'].includes(status)) continue;
      if (data.type && data.type !== 'payment') continue;

      const amount = Number(data.amount);
      if (!Number.isFinite(amount) || amount <= 0) continue;

      weekTotal += amount;
      if (data.paymentDate === today) todayTotal += amount;
    }

    const payload = {
      success: true,
      today: formatKES(todayTotal),
      week: formatKES(weekTotal),
      asOf: today,
    };

    await cacheSet(cacheKey, payload, CACHE_TTL_SECONDS);
    return json(200, payload);
  } catch (error) {
    console.error('reports-rollup failed:', error.message);
    return errorResponse(error);
  }
}

exports.handler = withCors(handler);
