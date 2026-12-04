// netlify/functions/get-student-balance.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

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

const STUDENTS_TABLE = 'edupriva_students';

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
      body: JSON.stringify({ success: false, message: 'Invalid JSON body' }),
    };
  }

  const { admissionNumber, schoolId } = body || {};

  if (
    typeof schoolId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(schoolId) ||
    !/^[A-Za-z0-9][A-Za-z0-9/-]{0,39}$/.test(String(admissionNumber || ''))
  ) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        success: false,
        message: 'Invalid admission number or school.',
      }),
    };
  }

  try {
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from(STUDENTS_TABLE)
      .select('firestore_id, document')
      .eq('school_id', schoolId)
      .eq('document->>admissionNumber', String(admissionNumber))
      .limit(1);

    if (error) throw error;

    if (!data || data.length === 0) {
      return {
        statusCode: 404,
        body: JSON.stringify({ success: false, message: 'Student not found' }),
      };
    }

    const row = data[0];
    const studentData = row.document || {};

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        balance: studentData.feeBalance || 0,
        studentId: row.firestore_id,
        class: studentData.class || '',
        level: studentData.level || '',
        admissionNumber: studentData.admissionNumber || '',
      }),
    };
  } catch (error) {
    return {
      statusCode: 500,
      body: JSON.stringify({ success: false, message: error.message }),
    };
  }
}

exports.handler = withCors(handler);
