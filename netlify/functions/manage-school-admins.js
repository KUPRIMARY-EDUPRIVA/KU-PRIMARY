// netlify/functions/manage-school-admins.js
const { requireAuth, json, errorResponse } = require('./_lib/chatbotAuth');
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

/* ============================================================
   Constants (unchanged)
   ============================================================ */
const ROLE_LIMITS = {
  admin: 1,
  headteacher: 1,
  'deputy-headteacher': 2,
  accountant: 2,
};
const ROLE_ALIASES = {
  user: 'admin',
  school_admin: 'admin',
  principal: 'admin',
  finance: 'accountant',
};
const MANAGED_ROLES = new Set(Object.keys(ROLE_LIMITS));

const USERS_TABLE = 'edupriva_users';
const SCHOOLS_TABLE = 'edupriva_schools';
const DELETION_REQUESTS_TABLE = 'edupriva_school_admin_deletion_requests';
const SOURCE_PROJECT = 'ku';

/* ============================================================
   Supabase admin client
   ============================================================ */
let _supabase = null;
function getSupabaseAdmin() {
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase credentials are not configured.');
  _supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

/* ============================================================
   Helpers (unchanged logic, Supabase I/O)
   ============================================================ */
const nowIso = () => new Date().toISOString();
const genId = (prefix) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

function normalizeRole(role) {
  const normalized = String(role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ROLE_ALIASES[normalized] || normalized.replace(/_/g, '-');
}

function requireProfileManager(user) {
  const role = String(user.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!['admin', 'headteacher'].includes(role)) {
    throw Object.assign(
      new Error('Only an Admin or HeadTeacher can manage school administrators.'),
      { statusCode: 403 }
    );
  }
}

function requirePlatformAdmin(user) {
  const role = String(user.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (role !== 'super-admin') {
    throw Object.assign(new Error('Platform administrator access is required.'), {
      statusCode: 403,
    });
  }
}

/* ---- User lookup by email or UID ---- */
async function findUserByEmail(supabase, email) {
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select('firestore_id, school_id, document')
    .eq('document->>email', email)
    .limit(5);
  if (error) throw error;
  return (data || []).map((r) => ({ id: r.firestore_id, ...(r.document || {}) }));
}

async function findUserById(supabase, uid) {
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', uid)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function readSchool(supabase, schoolId) {
  const { data, error } = await supabase
    .from(SCHOOLS_TABLE)
    .select('document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  return data?.document || null;
}

async function updateSchoolDoc(supabase, schoolId, patch) {
  const current = await readSchool(supabase, schoolId);
  if (!current) throw Object.assign(new Error('School not found.'), { statusCode: 404 });
  const merged = { ...current, ...patch };
  const { error } = await supabase
    .from(SCHOOLS_TABLE)
    .update({ document: merged })
    .eq('firestore_id', schoolId);
  if (error) throw error;
}

async function updateUserDoc(supabase, uid, patch) {
  const current = await findUserById(supabase, uid);
  if (!current) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
  const { id, ...rest } = current;
  const merged = { ...rest, ...patch };
  const { error } = await supabase
    .from(USERS_TABLE)
    .update({ document: merged })
    .eq('firestore_id', uid);
  if (error) throw error;
  return { id, ...merged };
}

async function insertDoc(supabase, table, schoolId, id, document) {
  const { error } = await supabase.from(table).upsert(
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

async function countManagedRoles(supabase, schoolId) {
  const counts = Object.fromEntries(Object.keys(ROLE_LIMITS).map((r) => [r, 0]));
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select('document')
    .eq('school_id', schoolId);
  if (error) throw error;
  (data || []).forEach((row) => {
    const doc = row.document || {};
    if (doc.schoolId !== schoolId) return;
    const role = normalizeRole(doc.role);
    if (Object.hasOwn(counts, role)) counts[role] += 1;
  });
  return counts;
}

/* ============================================================
   Actions
   ============================================================ */

async function addAdmin({ supabase, user, body, platformAdmin = false }) {
  if (platformAdmin) requirePlatformAdmin(user);
  else requireProfileManager(user);

  const email = String(body.email || '').trim().toLowerCase();
  const role = normalizeRole(body.role);
  const schoolId = platformAdmin ? String(body.schoolId || '').trim() : user.schoolId;

  if (!email || !MANAGED_ROLES.has(role)) {
    throw Object.assign(new Error('A valid email and administrator role are required.'), {
      statusCode: 400,
    });
  }
  if (!schoolId) {
    throw Object.assign(new Error('The target school is required.'), { statusCode: 400 });
  }

  const matches = await findUserByEmail(supabase, email);
  const target = matches.find((t) => !t.schoolId || t.schoolId === schoolId);

  if (!target) {
    if (matches.length > 0) {
      throw Object.assign(
        new Error('This account already belongs to another school.'),
        { statusCode: 409 }
      );
    }
    throw Object.assign(
      new Error('User not found. Ensure the person has registered first.'),
      { statusCode: 404 }
    );
  }

  // Role-count enforcement
  const school = await readSchool(supabase, schoolId);
  if (!school) throw Object.assign(new Error('School not found.'), { statusCode: 404 });

  const initialCounts = await countManagedRoles(supabase, schoolId);
  const counts = school.adminRoleCountsInitialized
    ? { ...(school.adminRoleCounts || {}) }
    : { ...initialCounts };

  Object.keys(ROLE_LIMITS).forEach((roleKey) => {
    counts[roleKey] = Number.isFinite(Number(counts[roleKey]))
      ? Number(counts[roleKey])
      : 0;
  });

  const oldRole = target.schoolId === schoolId ? normalizeRole(target.role) : '';
  if (oldRole !== role && counts[role] >= ROLE_LIMITS[role]) {
    throw Object.assign(
      new Error(
        `The ${role.replace(/-/g, ' ')} role is already at its limit (${ROLE_LIMITS[role]}).`
      ),
      { statusCode: 409 }
    );
  }
  if (MANAGED_ROLES.has(oldRole) && oldRole !== role) {
    counts[oldRole] = Math.max(0, counts[oldRole] - 1);
  }
  if (oldRole !== role) counts[role] += 1;

  // Write user + school (sequential, idempotent)
  const now = nowIso();
  const userPatch = {
    role,
    schoolId,
    ...(body.firstName ? { firstName: String(body.firstName).trim() } : {}),
    ...(body.lastName ? { lastName: String(body.lastName).trim() } : {}),
    ...(body.phone ? { phone: String(body.phone).trim() } : {}),
    ...(body.firstName || body.lastName
      ? { fullName: [body.firstName, body.lastName].filter(Boolean).join(' ').trim() }
      : {}),
    updatedAt: now,
  };
  await updateUserDoc(supabase, target.id, userPatch);
  await updateSchoolDoc(supabase, schoolId, {
    adminRoleCounts: counts,
    adminRoleCountsInitialized: true,
    adminsUpdatedAt: now,
  });

  return { success: true };
}

async function requestDeletion({ supabase, user, body, platformAdmin = false }) {
  if (platformAdmin) requirePlatformAdmin(user);
  else requireProfileManager(user);

  const targetUid = String(body.targetUid || '').trim();
  if (!targetUid) {
    throw Object.assign(new Error('Choose an administrator account to remove.'), {
      statusCode: 400,
    });
  }

  const target = await findUserById(supabase, targetUid);
  if (!target) {
    throw Object.assign(new Error('Administrator account not found.'), {
      statusCode: 404,
    });
  }

  const targetRole = normalizeRole(target.role);
  const schoolId = platformAdmin ? target.schoolId : user.schoolId;
  if (!schoolId || target.schoolId !== schoolId || !MANAGED_ROLES.has(targetRole)) {
    throw Object.assign(
      new Error('This account is not a managed administrator in your school.'),
      { statusCode: 403 }
    );
  }

  // Idempotency: reuse existing pending request
  const { data: existing, error: existingErr } = await supabase
    .from(DELETION_REQUESTS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId);
  if (existingErr) throw existingErr;

  const match = (existing || []).find((r) => {
    const d = r.document || {};
    return d.targetUid === targetUid && ['pending', 'deleting'].includes(d.status);
  });
  if (match) {
    return { success: true, requestId: match.firestore_id };
  }

  const requestId = genId('delreq');
  await insertDoc(supabase, DELETION_REQUESTS_TABLE, schoolId, requestId, {
    schoolId,
    targetUid,
    targetRole,
    targetName:
      target.fullName ||
      [target.firstName, target.lastName].filter(Boolean).join(' '),
    targetEmail: target.email || '',
    requestedBy: user.uid,
    requestedByName: user.fullName || user.email,
    status: 'pending',
    requestedAt: nowIso(),
  });
  return { success: true, requestId };
}

async function setPlatformRole({ supabase, user, body }) {
  requirePlatformAdmin(user);

  const targetUid = String(body.targetUid || '').trim();
  const role = normalizeRole(body.role);
  if (!targetUid || role !== 'admin') {
    throw Object.assign(
      new Error('Only assigning the Admin role is supported here.'),
      { statusCode: 400 }
    );
  }

  const target = await findUserById(supabase, targetUid);
  if (!target) {
    throw Object.assign(new Error('User not found.'), { statusCode: 404 });
  }
  if (!target.schoolId || !target.email) {
    throw Object.assign(
      new Error('The user must have a school and email before assigning Admin.'),
      { statusCode: 400 }
    );
  }

  const oldRole = normalizeRole(target.role);
  if (MANAGED_ROLES.has(oldRole) && oldRole !== role) {
    throw Object.assign(
      new Error(
        'Managed administrator accounts must be deleted through the approval process, not reassigned.'
      ),
      { statusCode: 409 }
    );
  }
  if (oldRole === role) return { success: true };

  return addAdmin({
    supabase,
    user,
    platformAdmin: true,
    body: { email: target.email, role, schoolId: target.schoolId },
  });
}

async function listApprovalRequests({ supabase, user }) {
  const { data, error } = await supabase
    .from(DELETION_REQUESTS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', user.schoolId);
  if (error) throw error;

  return {
    success: true,
    requests: (data || [])
      .filter((r) => {
        const d = r.document || {};
        return d.targetUid === user.uid && ['pending', 'deleting'].includes(d.status);
      })
      .map((r) => ({ id: r.firestore_id, ...(r.document || {}) })),
  };
}

async function approveDeletion({ supabase, user, body }) {
  const requestId = String(body.requestId || '').trim();
  if (!requestId) {
    throw Object.assign(new Error('requestId is required.'), { statusCode: 400 });
  }

  const { data: reqRow, error: reqErr } = await supabase
    .from(DELETION_REQUESTS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', requestId)
    .maybeSingle();
  if (reqErr) throw reqErr;
  if (!reqRow) {
    throw Object.assign(new Error('Deletion request not found.'), { statusCode: 404 });
  }

  const request = reqRow.document || {};
  if (request.targetUid !== user.uid || request.schoolId !== user.schoolId) {
    throw Object.assign(
      new Error('Only the account being removed can approve this request.'),
      { statusCode: 403 }
    );
  }
  if (!['pending', 'deleting'].includes(request.status)) {
    throw Object.assign(
      new Error('This deletion request is no longer active.'),
      { statusCode: 409 }
    );
  }

  // Mark as 'deleting' before the destructive action
  await insertDoc(supabase, DELETION_REQUESTS_TABLE, user.schoolId, requestId, {
    ...request,
    status: 'deleting',
    approvedAt: nowIso(),
  });

  // Delete the user from Supabase Auth (idempotent — 404 treated as success)
  try {
    const { error: delErr } = await supabase.auth.admin.deleteUser(user.uid);
    if (delErr && !/user.*not.*found/i.test(delErr.message)) {
      throw delErr;
    }
  } catch (error) {
    await insertDoc(supabase, DELETION_REQUESTS_TABLE, user.schoolId, requestId, {
      ...request,
      status: 'pending',
      deletionError: error.message,
    });
    throw error;
  }

  // Remove user document + decrement role counter + close request
  const target = await findUserById(supabase, user.uid);
  const school = await readSchool(supabase, user.schoolId);

  const targetRole = target
    ? normalizeRole(target.role)
    : normalizeRole(request.targetRole);

  if (target && target.schoolId !== user.schoolId) {
    throw Object.assign(
      new Error('Administrator school membership changed.'),
      { statusCode: 409 }
    );
  }

  if (target) {
    const { error: removeErr } = await supabase
      .from(USERS_TABLE)
      .delete()
      .eq('firestore_id', user.uid);
    if (removeErr) throw removeErr;
  }

  if (school?.adminRoleCountsInitialized) {
    const counts = { ...(school.adminRoleCounts || {}) };
    if (MANAGED_ROLES.has(targetRole)) {
      counts[targetRole] = Math.max(0, Number(counts[targetRole] || 0) - 1);
    }
    await updateSchoolDoc(supabase, user.schoolId, {
      adminRoleCounts: counts,
      adminsUpdatedAt: nowIso(),
    });
  }

  await insertDoc(supabase, DELETION_REQUESTS_TABLE, user.schoolId, requestId, {
    ...request,
    status: 'completed',
    completedAt: nowIso(),
  });

  return { success: true };
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return json(405, { success: false, error: 'Method not allowed' });
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const platformAction = ['platform-request-deletion', 'platform-set-role'].includes(
      body.action
    );
    const user = await requireAuth(event, {
      healProfile: false,
      allowNoSchool: platformAction,
    });
    const supabase = getSupabaseAdmin();

    let result;
    switch (body.action) {
      case 'add-admin':
        result = await addAdmin({ supabase, user, body });
        break;
      case 'request-deletion':
        result = await requestDeletion({ supabase, user, body });
        break;
      case 'platform-request-deletion':
        result = await requestDeletion({ supabase, user, body, platformAdmin: true });
        break;
      case 'platform-set-role':
        result = await setPlatformRole({ supabase, user, body });
        break;
      case 'list-approval-requests':
        result = await listApprovalRequests({ supabase, user });
        break;
      case 'approve-deletion':
        result = await approveDeletion({ supabase, user, body });
        break;
      default:
        return json(400, { success: false, error: 'Unsupported administrator action.' });
    }
    return json(200, result);
  } catch (error) {
    console.error('manage-school-admins failed:', error.message);
    return errorResponse(error);
  }
}

exports.handler = withCors(handler);
