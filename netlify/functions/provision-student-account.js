// netlify/functions/provision-student-account.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('./_lib/chatbotAuth');

const STUDENTS_TABLE = 'edupriva_students';
const SCHOOLS_TABLE = 'edupriva_schools';
const AUTH_USER_MAP = 'edupriva_auth_user_map';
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

/* ---- Helpers ---- */
const nowIso = () => new Date().toISOString();
const normalizeAdmissionNumber = (value) => {
  const admission = String(value || '').trim();
  return /^\d+$/.test(admission) ? admission.padStart(4, '0') : admission.toUpperCase();
};

function deriveEmailDomain(schoolName) {
  if (!schoolName) return '';
  const firstWord = String(schoolName)
    .split(' ')[0]
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return firstWord ? `${firstWord}school.com` : '';
}

/* ---- Data helpers ---- */
async function readSchool(supabase, schoolId) {
  const { data, error } = await supabase
    .from(SCHOOLS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function updateSchoolDoc(supabase, schoolId, currentDoc, patch) {
  const merged = { ...currentDoc, ...patch };
  const { error } = await supabase
    .from(SCHOOLS_TABLE)
    .update({ document: merged })
    .eq('firestore_id', schoolId);
  if (error) throw error;
}

async function findStudentByAdmission(supabase, schoolId, admissionNumber) {
  const { data, error } = await supabase
    .from(STUDENTS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .eq('document->>admissionNumber', String(admissionNumber))
    .limit(1);
  if (error) throw error;
  if (!data || data.length === 0) return null;
  return { id: data[0].firestore_id, ...(data[0].document || {}) };
}

async function updateStudentDoc(supabase, studentId, patch) {
  const { data: existing, error: readErr } = await supabase
    .from(STUDENTS_TABLE)
    .select('document')
    .eq('firestore_id', studentId)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error('Student not found.');

  const merged = { ...(existing.document || {}), ...patch };
  const { error } = await supabase
    .from(STUDENTS_TABLE)
    .update({ document: merged })
    .eq('firestore_id', studentId);
  if (error) throw error;
}

async function upsertAuthMapping(supabase, authUserId, email, firebaseUid) {
  // Keep edupriva_auth_user_map in sync so the migration tooling stays
  // consistent. `firebase_uid` is the natural key; we repurpose it as the
  // canonical student record ID.
  const { error } = await supabase
    .from(AUTH_USER_MAP)
    .upsert(
      {
        source_project: SOURCE_PROJECT,
        firebase_uid: firebaseUid,
        auth_user_id: authUserId,
        email: email.toLowerCase(),
        profile_found: true,
        disabled: false,
        password_migrated_at: nowIso(),
      },
      { onConflict: 'source_project,firebase_uid' }
    );
  if (error) {
    console.warn('[provision-student] auth_user_map upsert failed:', error.message);
    // Non-fatal: the map is a bridge table, not the source of truth.
  }
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      body: JSON.stringify({ success: false, message: 'Method not allowed' }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return {
      statusCode: 400,
      body: JSON.stringify({ success: false, message: 'Invalid JSON' }),
    };
  }

  const { schoolId, admissionNumber } = body || {};
  if (!schoolId || !admissionNumber) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        success: false,
        message: 'schoolId and admissionNumber are required',
      }),
    };
  }

  /* ---------- Tenant isolation: caller must belong to the school ---------- */
  let actor;
  try {
    actor = await requireAuth(event, { healProfile: false });
  } catch (error) {
    return {
      statusCode: error.statusCode || 401,
      body: JSON.stringify({
        success: false,
        message: error.message || 'Authentication is required to provision a student account.',
      }),
    };
  }

  const actorRole = String(actor.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  const isPlatformAdmin = ['super-admin', 'platform-admin'].includes(actorRole);

  if (!isPlatformAdmin && actor.schoolId !== schoolId) {
    return {
      statusCode: 403,
      body: JSON.stringify({
        success: false,
        message: 'You are not authorized to provision accounts for this school.',
      }),
    };
  }

  try {
    const supabase = getSupabase();

    /* ---------- 1. Ensure the school exists + has emailDomain ---------- */
    const school = await readSchool(supabase, schoolId);
    if (!school) {
      return {
        statusCode: 404,
        body: JSON.stringify({ success: false, message: 'School not found' }),
      };
    }

    if (!school.emailDomain) {
      const domain = deriveEmailDomain(school.schoolName || school.name || '');
      if (domain) {
        await updateSchoolDoc(supabase, schoolId, school, {
          emailDomain: domain,
          schoolDomain: domain.replace(/\.com$/, ''),
          updatedAt: nowIso(),
        });
      }
    }

    /* ---------- 2. Look up the student ---------- */
    const student = await findStudentByAdmission(supabase, schoolId, admissionNumber);
    if (!student) {
      return {
        statusCode: 404,
        body: JSON.stringify({ success: false, message: 'Student not found' }),
      };
    }

    const email = student.email;
    if (!email) {
      return {
        statusCode: 400,
        body: JSON.stringify({ success: false, message: 'Student has no email on file' }),
      };
    }

    /* ---------- 3. Create / refresh Supabase Auth user ---------- */
    const password = String(admissionNumber);
    const displayName =
      `${student.firstName || ''} ${student.lastName || ''}`.trim() || email;

    let authUserId;
    let created = false;

    // Try to find an existing auth user with this email
    const { data: existing, error: listErr } = await supabase.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });
    if (listErr) throw listErr;

    const found = (existing.users || []).find(
      (u) => (u.email || '').toLowerCase() === email.toLowerCase()
    );

    if (found) {
      // Refresh password + confirm email so first login works
      const { data: updated, error: updErr } = await supabase.auth.admin.updateUserById(
        found.id,
        {
          password,
          email_confirm: true,
          user_metadata: { display_name: displayName },
        }
      );
      if (updErr) throw updErr;
      authUserId = updated.user.id;
    } else {
      // Create the account
      const { data: createdUser, error: createErr } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { display_name: displayName },
      });
      if (createErr) throw createErr;
      authUserId = createdUser.user.id;
      created = true;
    }

    /* ---------- 4. Stamp the student record ---------- */
    await updateStudentDoc(supabase, student.id, {
      uid: authUserId,
      mustChangePassword: true,
      passwordChangedAt: null,
      authProvisionedAt: nowIso(),
      updatedAt: nowIso(),
    });

    /* ---------- 5. Mirror into the auth-user map (best-effort) ---------- */
    await upsertAuthMapping(supabase, authUserId, email, student.id);

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        uid: authUserId,
        email,
        created,
      }),
    };
  } catch (error) {
    console.error('[provision-student-account] failed:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({ success: false, message: error.message }),
    };
  }
}

exports.handler = withCors(handler);
