const { withCors } = require('./_lib/cors');
const { requireAuth } = require('./_lib/chatbotAuth');
const { createClient } = require('@supabase/supabase-js');

let _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase credentials not configured.');
  _supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return _supabase;
}

async function handler(event) {
  if (event.httpMethod !== 'POST') return json(405, { success: false, error: 'Method not allowed' });

  try {
    const actor = await requireAuth(event, { healProfile: false });
    const actorRole = String(actor.role || '').toLowerCase().replace(/[\s_]+/g, '-');
    if (!['admin', 'headteacher', 'super-admin', 'platform-admin'].includes(actorRole)) {
      return json(403, { success: false, error: 'Not authorized.' });
    }

    const body = JSON.parse(event.body || '{}');
    const { email, password, fullName, schoolId } = body;
    if (!email || !password || !schoolId) {
      return json(400, { success: false, error: 'email, password, and schoolId are required.' });
    }

    const supabase = getSupabase();

    // Try to create the account; if the email exists, return the existing user
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName, role: 'teacher', school_id: schoolId },
    });

    if (createErr) {
      if (/already registered|already been registered|email.*exists/i.test(createErr.message)) {
        // Look them up and return the existing ID
        const { data: list } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
        const found = (list?.users || []).find((u) => (u.email || '').toLowerCase() === email.toLowerCase());
        if (found) return json(200, { success: true, uid: found.id, existing: true });
      }
      throw createErr;
    }

    return json(200, { success: true, uid: created.user.id, existing: false });
  } catch (err) {
    console.error('[provision-teacher-account]', err.message);
    return json(500, { success: false, error: err.message });
  }
}

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

exports.handler = withCors(handler);
