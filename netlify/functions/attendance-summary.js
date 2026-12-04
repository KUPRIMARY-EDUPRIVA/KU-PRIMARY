// netlify/functions/attendance-summary.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

/* ---- Supabase admin (service-role) client, lazily created ---- */
let _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase credentials are not configured.');
  _supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

const ATTENDANCE_TABLE = 'edupriva_attendance';

async function handler(event) {
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  const { schoolId, cls, from, to } = event.queryStringParameters || {};
  if (!schoolId) {
    return { statusCode: 400, body: 'schoolId is required' };
  }

  try {
    const supabase = getSupabase();

    let q = supabase
      .from(ATTENDANCE_TABLE)
      .select('firestore_id, document')
      .eq('school_id', schoolId);

    if (cls) q = q.eq('document->>class', cls);
    if (from) q = q.gte('document->>date', from);
    if (to) q = q.lte('document->>date', to);
    q = q.order('document->>date', { ascending: true });

    const { data, error } = await q;
    if (error) throw error;

    const records = (data || []).map((row) => ({
      id: row.firestore_id,
      ...(row.document || {}),
    }));

    const totals = { present: 0, absent: 0, late: 0, excused: 0, marks: 0 };
    const byClass = {};
    const byStudent = {};

    records.forEach((rec) => {
      byClass[rec.class] = byClass[rec.class] || { present: 0, absent: 0, late: 0, excused: 0, days: 0 };
      byClass[rec.class].days++;

      (rec.entries || []).forEach((e) => {
        const st = e.status || 'present';
        if (totals[st] !== undefined) totals[st]++;
        totals.marks++;
        if (byClass[rec.class][st] !== undefined) byClass[rec.class][st]++;

        byStudent[e.studentId] = byStudent[e.studentId] || {
          name: e.name || '',
          admissionNumber: e.admissionNumber || '',
          present: 0, absent: 0, late: 0, excused: 0, total: 0,
        };
        const row = byStudent[e.studentId];
        if (row[st] !== undefined) row[st]++;
        row.total++;
      });
    });

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        totals,
        byClass,
        byStudent,
        recordCount: records.length,
      }),
    };
  } catch (e) {
    console.error('attendance-summary failed:', e);
    return { statusCode: 500, body: `Error: ${e.message}` };
  }
}

exports.handler = withCors(handler);
