// netlify/functions/sweep-deleted-auth-users.js
//
// Runs after sweep_soft_deleted_users(). Finds every user row in
// edupriva_users that is 30+ days past its deletedAt and calls
// supabase.auth.admin.deleteUser() for each one, then removes the
// edupriva_users row. Idempotent — safe to run repeatedly.
//
// Schedule: daily at 04:00 UTC (07:00 EAT), one hour after the SQL sweep.
// Netlify scheduled function, not a webhook — no auth needed.

const { createClient } = require('@supabase/supabase-js');

const USERS_TABLE = 'edupriva_users';
const SOFT_DELETE_DAYS = 30;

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

exports.handler = async () => {
  try {
    const supabase = getSupabase();
    const cutoff = new Date(Date.now() - SOFT_DELETE_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Find every user past the grace period
    const { data: rows, error: readErr } = await supabase
      .from(USERS_TABLE)
      .select('firestore_id, document')
      .eq('document->>status', 'deleted')
      .lt('document->>deletedAt', cutoff);

    if (readErr) throw readErr;
    if (!rows || rows.length === 0) {
      return {
        statusCode: 200,
        body: JSON.stringify({ purged: 0, message: 'Nothing to purge.' }),
      };
    }

    const results = { purged: 0, authDeleted: 0, errors: [] };

    for (const row of rows) {
      const authUid = row.firestore_id;
      try {
        // 1. Delete the Supabase Auth account (this invalidates all sessions)
        const { error: authErr } = await supabase.auth.admin.deleteUser(authUid);
        if (authErr && !/user.*not.*found/i.test(authErr.message)) {
          throw authErr;
        }
        results.authDeleted++;

        // 2. Delete the profile row
        const { error: delErr } = await supabase
          .from(USERS_TABLE)
          .delete()
          .eq('firestore_id', authUid);
        if (delErr) throw delErr;

        results.purged++;
        console.log(`[sweep-deleted-auth-users] purged ${authUid}`);
      } catch (err) {
        console.error(`[sweep-deleted-auth-users] ${authUid} failed:`, err.message);
        results.errors.push({ uid: authUid, error: err.message });
      }
    }

    return {
      statusCode: 200,
      body: JSON.stringify(results),
    };
  } catch (err) {
    console.error('[sweep-deleted-auth-users] fatal:', err.message);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: err.message }),
    };
  }
};
