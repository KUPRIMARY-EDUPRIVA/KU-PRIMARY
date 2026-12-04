// netlify/functions/_lib/chatbotAuth.js
const { createClient } = require('@supabase/supabase-js');

const ADMIN_ROLES = new Set([
  'admin', 'school-admin', 'school_admin', 'super-admin', 'platform-admin',
  'user', 'headteacher', 'deputy-headteacher',
]);

/* ============================================================
   Supabase admin client (lazy)
   ============================================================ */
let _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('Supabase credentials are not configured.');
  }
  _supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

/* ============================================================
   Profile lookups — mirrored from the 3 Firestore collections
   ============================================================ */
const PROFILE_TABLES = [
  'edupriva_users',
  'edupriva_teachers',
  'edupriva_students',
];

async function readProfileFromTable(supabase, table, uid) {
  const { data, error } = await supabase
    .from(table)
    .select('firestore_id, document')
    .eq('firestore_id', uid)
    .maybeSingle();
  if (error) {
    console.error(`[chatbotAuth] ${table} read failed:`, error.message);
    return null;
  }
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

/**
 * Resolve the caller's school membership. Returns:
 *   { schoolId, role } | { schoolId: null, role: 'user', memberships: [...] }
 *
 * If `preferredSchoolId` is passed (from the request body), we validate
 * it against the caller's actual membership list. If it's not among their
 * memberships, we refuse — this prevents a caller from claiming a school
 * they don't belong to.
 */
async function resolveMembership(supabase, uid, preferredSchoolId = null) {
  const { data, error } = await supabase
    .from('edupriva_user_tenant_memberships')
    .select('school_id, role, source_project')
    .eq('auth_user_id', uid);
  if (error) {
    console.error('[chatbotAuth] membership read failed:', error.message);
    return { schoolId: null, role: 'user', memberships: [] };
  }

  const memberships = data || [];
  if (memberships.length === 0) {
    return { schoolId: null, role: 'user', memberships: [] };
  }

  // If the caller explicitly asked for a school, honor it only if it's a
  // real membership.
  if (preferredSchoolId) {
    const match = memberships.find((m) => m.school_id === preferredSchoolId);
    if (match) {
      return { schoolId: match.school_id, role: match.role, memberships };
    }
    // Not a valid membership — but don't throw here; let the caller see
    // memberships and handle the mismatch. Falls through to default.
  }

  // Default: pick the strongest membership (super-admin > admin > others),
  // then fall back to the first row.
  const rank = (r) => {
    const v = String(r || '').toLowerCase();
    if (v === 'super-admin' || v === 'platform-admin') return 100;
    if (v === 'admin' || v === 'school-admin') return 50;
    if (v === 'headteacher') return 40;
    if (v === 'deputy-headteacher') return 30;
    if (v === 'teacher') return 20;
    return 10;
  };
  const sorted = [...memberships].sort((a, b) => rank(b.role) - rank(a.role));
  return {
    schoolId: sorted[0].school_id,
    role: sorted[0].role,
    memberships,
  };
}

/* ============================================================
   Self-heal: mirror profile into edupriva_users
   ============================================================ */
async function healUserProfile(supabase, uid, profile) {
  const { data: existing, error: readErr } = await supabase
    .from('edupriva_users')
    .select('document')
    .eq('firestore_id', uid)
    .maybeSingle();
  if (readErr) {
    console.warn('[chatbotAuth] heal read failed:', readErr.message);
    return;
  }

  const merged = {
    ...(existing?.document || {}),
    uid,
    email: profile.email || '',
    role: profile.role,
    schoolId: profile.schoolId,
    fullName: profile.fullName,
    updatedAt: new Date().toISOString(),
  };

  // Preserve passthrough fields from the source profile.
  const passthrough = [
    'firstName', 'lastName',
    'assignments', 'classes', 'subjects', 'levels', 'level',
    'status', 'phone', 'qualification', 'address',
    'profileImageUrl',
  ];
  for (const key of passthrough) {
    if (profile.raw[key] !== undefined) merged[key] = profile.raw[key];
  }

  const { error: upErr } = await supabase
    .from('edupriva_users')
    .upsert(
      {
        source_project: 'ku',
        firestore_id: uid,
        school_id: profile.schoolId || null,
        document: merged,
      },
      { onConflict: 'source_project,firestore_id' }
    );
  if (upErr) {
    console.warn('[chatbotAuth] heal upsert failed (non-fatal):', upErr.message);
  }
}

/* ============================================================
   Main auth resolver
   ============================================================ */
async function requireAuth(event, options = {}) {
  const authHeader = event.headers?.authorization || event.headers?.Authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw Object.assign(new Error('Missing Authorization header'), { statusCode: 401 });
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    throw Object.assign(new Error('Empty bearer token'), { statusCode: 401 });
  }

  /* ---- 1. Verify the JWT against Supabase Auth ---- */
  let supabase;
  try {
    supabase = getSupabase();
  } catch (initErr) {
    console.error('[chatbotAuth] Supabase init failed:', initErr.message);
    throw Object.assign(
      new Error('Auth backend unavailable: ' + initErr.message),
      { statusCode: 503 }
    );
  }

  let authUser;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error) throw error;
    authUser = data?.user;
    if (!authUser) throw new Error('No user returned');
  } catch (verifyErr) {
    console.error('[chatbotAuth] token verification failed:', verifyErr.message);
    throw Object.assign(
      new Error(`Auth failed: ${verifyErr.message || 'invalid token'}`),
      { statusCode: 401 }
    );
  }

  const uid = authUser.id;
  const email = authUser.email || '';
  const metaFullName =
    authUser.user_metadata?.full_name ||
    authUser.user_metadata?.display_name ||
    authUser.user_metadata?.name ||
    '';

  /* ---- 2. Resolve the profile from any of the candidate tables ---- */
  let profileData = null;
  let resolvedTable = null;

  for (const table of PROFILE_TABLES) {
    const row = await readProfileFromTable(supabase, table, uid);
    if (row) {
      if (!profileData) {
        profileData = row;
        resolvedTable = table;
      }
      // Prefer a row that has schoolId
      if (row.schoolId || row.school_id) {
        profileData = row;
        resolvedTable = table;
        break;
      }
    }
  }

  /* ---- 3. Resolve tenant membership ---- */
  // If the caller provided a schoolId in the body (as most functions do),
  // validate it against their membership list. Otherwise use the default.
  let preferredSchoolId = options.preferredSchoolId || null;
  if (!preferredSchoolId && event.body) {
    try {
      const parsed = JSON.parse(event.body);
      preferredSchoolId = parsed.schoolId || null;
    } catch {
      // ignore — malformed body will be rejected by the caller
    }
  }

  const membership = await resolveMembership(supabase, uid, preferredSchoolId);

  /* ---- 4. Merge everything into a single auth context ---- */
  const rawProfile = profileData || {};
  const schoolId =
    membership.schoolId ||
    rawProfile.schoolId ||
    rawProfile.school_id ||
    null;
  const role =
    membership.role ||
    rawProfile.role ||
    'user';
  const fullName =
    rawProfile.fullName ||
    [rawProfile.firstName, rawProfile.lastName].filter(Boolean).join(' ').trim() ||
    metaFullName ||
    email ||
    'User';

  /* ---- 5. Enforce school context ---- */
  if (!schoolId && options.allowNoSchool !== true) {
    console.warn('[chatbotAuth] No school membership', {
      uid,
      email,
      resolvedTable,
      membershipCount: membership.memberships?.length || 0,
    });
    throw Object.assign(new Error('No school membership'), { statusCode: 403 });
  }

  /* ---- 6. Validate that the caller's requested schoolId matches ---- */
  // If a preferredSchoolId was provided but it's not in their membership
  // list, refuse. This prevents a revoked user or a cross-tenant attacker
  // from operating on a school they don't belong to.
  if (
    preferredSchoolId &&
    membership.memberships.length > 0 &&
    !membership.memberships.some((m) => m.school_id === preferredSchoolId)
  ) {
    console.warn('[chatbotAuth] Requested school not in memberships', {
      uid,
      requested: preferredSchoolId,
      available: membership.memberships.map((m) => m.school_id),
    });
    throw Object.assign(
      new Error('You are not a member of the requested school.'),
      { statusCode: 403 }
    );
  }

  /* ---- 7. Self-heal (fire-and-forget) ---- */
  const needsHeal =
    resolvedTable !== 'edupriva_users' ||
    !rawProfile.schoolId ||
    !rawProfile.fullName;

  if (needsHeal && options.healProfile !== false && schoolId) {
    setImmediate(() => {
      healUserProfile(supabase, uid, {
        email,
        role,
        schoolId,
        fullName,
        raw: rawProfile,
      }).catch((e) =>
        console.warn('[chatbotAuth] self-heal failed (non-fatal):', e.message)
      );
    });
  }

  /* ---- 8. Return the canonical auth context ---- */
  return {
    uid,
    email,
    role,
    schoolId,
    fullName,
    isAdmin: ADMIN_ROLES.has(role),
    memberships: membership.memberships,
    source: resolvedTable || (membership.schoolId ? 'membership' : 'unknown'),
  };
}

/* ============================================================
   Response helpers (unchanged)
   ============================================================ */
function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function errorResponse(err) {
  const statusCode = err.statusCode || 500;
  return json(statusCode, { success: false, error: err.message || 'Server error' });
}

module.exports = { requireAuth, json, errorResponse, ADMIN_ROLES };
