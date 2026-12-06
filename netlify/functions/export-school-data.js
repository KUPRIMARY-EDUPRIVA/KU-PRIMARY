// netlify/functions/export-school-data.js
//
// Exports every tenant table for one school as a ZIP of CSVs.
// Auth: caller must be a platform admin (super-admin or platform-admin).
// Access: uses the service role key so it can read all rows.

const JSZip = require('jszip');
const { withCors } = require('./_lib/cors');
const { requireAuth } = require('./_lib/chatbotAuth');
const { createClient } = require('@supabase/supabase-js');

const SCHOOLS_TABLE = 'edupriva_schools';

// Every table we want in the export, in a sensible order.
// Missing tables are skipped silently.
const TENANT_TABLES = [
  'edupriva_students',
  'edupriva_teachers',
  'edupriva_users',
  'edupriva_user_tenant_memberships',
  'edupriva_platform_admin_memberships',
  'edupriva_exams',
  'edupriva_exam_results',
  'edupriva_student_scores',
  'edupriva_student_scores_nested_values',
  'edupriva_student_score_papers',
  'edupriva_attendance',
  'edupriva_attendance_counts',
  'edupriva_attendance_entries',
  'edupriva_student_balances',
  'edupriva_invoices',
  'edupriva_invoice_items',
  'edupriva_fee_transactions',
  'edupriva_fee_structures',
  'edupriva_fee_structure_items',
  'edupriva_fee_audit_log',
  'edupriva_receipts',
  'edupriva_audit_logs',
  'edupriva_school_class_teachers',
  'edupriva_school_custom_classes',
  'edupriva_school_subject_options',
  'edupriva_school_timetables',
  'edupriva_school_timetable_slots',
  'edupriva_level_permissions',
  'edupriva_paper_configs',
  'edupriva_subject_paper_configs',
  'edupriva_user_roles',
  'edupriva_sms_jobs',
  'edupriva_sms_outbox',
  'edupriva_sms_job_students',
  'edupriva_sms_history',
  'edupriva_sms_templates',
  'edupriva_mpesa_pending_transactions',
  'edupriva_mpesa_orphan_callbacks',
  'edupriva_mpesa_callback_errors',
  'edupriva_student_transfers',
  'edupriva_transfer_packages',
  'edupriva_notifications',
  'edupriva_transcript_archive',
  'edupriva_aging_reports',
  'edupriva_reminder_queue',
  'edupriva_school_exits',
  'edupriva_archived_students',
  'edupriva_school_daraja',
];

/* ============================================================
   Supabase admin client
   ============================================================ */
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

/* ============================================================
   CSV serialization
   ============================================================ */
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let str;
  if (typeof value === 'object') {
    str = JSON.stringify(value);
  } else {
    str = String(value);
  }
  // Wrap in quotes if it contains a quote, comma, newline, or CR
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Convert an array of flat row objects into a CSV string.
 * Columns are the union of all keys, sorted alphabetically so the
 * output is deterministic across runs.
 */
function rowsToCsv(rows) {
  if (!rows || rows.length === 0) return '';
  const columns = new Set();
  for (const row of rows) {
    Object.keys(row).forEach((k) => columns.add(k));
  }
  const sortedCols = [...columns].sort();
  const header = sortedCols.map(csvEscape).join(',');
  const body = rows.map((row) =>
    sortedCols.map((col) => csvEscape(row[col])).join(',')
  );
  return [header, ...body].join('\r\n');
}

/**
 * Flatten a { firestore_id, document } row into a flat object.
 * `firestore_id` and `school_id` become first-class columns; everything
 * in `document` gets spread in. If a `document` key collides with the
 * outer columns, it wins (document is the source of truth).
 */
function flattenRow(row) {
  const doc = row.document || {};
  return {
    firestore_id: row.firestore_id,
    school_id: row.school_id,
    ...doc,
  };
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return json(405, { success: false, error: 'Method not allowed' });
  }

  /* ---- Auth: platform admin only ---- */
  let actor;
  try {
    actor = await requireAuth(event, { allowNoSchool: true });
  } catch (error) {
    return json(error.statusCode || 401, {
      success: false,
      error: error.message || 'Authentication required.',
    });
  }

  const actorRole = String(actor.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!['super-admin', 'platform-admin'].includes(actorRole)) {
    return json(403, {
      success: false,
      error: 'Only platform admins can export school data.',
    });
  }

  /* ---- Parse body ---- */
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { success: false, error: 'Invalid JSON body' });
  }

  const { schoolId } = body;
  if (!schoolId || typeof schoolId !== 'string') {
    return json(400, { success: false, error: 'schoolId is required.' });
  }

  const supabase = getSupabase();

  /* ---- Load the school row (for the header file) ---- */
  const { data: schoolRow, error: schoolErr } = await supabase
    .from(SCHOOLS_TABLE)
    .select('firestore_id, document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (schoolErr) {
    console.error('[export-school-data] school read failed:', schoolErr.message);
    return json(500, { success: false, error: 'Failed to read the school record.' });
  }
  if (!schoolRow) {
    return json(404, { success: false, error: 'School not found.' });
  }

  const schoolDoc = schoolRow.document || {};
  const schoolName =
    schoolDoc.schoolName || schoolDoc.name || schoolId;
  const safeName = String(schoolName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60);

  /* ---- Build the ZIP ---- */
  const zip = new JSZip();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const folderName = `edupriva_export_${safeName}_${timestamp}`;
  const folder = zip.folder(folderName);

  /* ---- Manifest ---- */
  const manifest = {
    exported_at: new Date().toISOString(),
    exported_by: actor.email || actor.uid,
    school_id: schoolId,
    school_name: schoolName,
    tables: [],
  };

  /* ---- Iterate every tenant table ---- */
  const errors = [];
  for (const table of TENANT_TABLES) {
    try {
      // Try to query with school_id; if the table has no school_id column,
      // this will return a Postgres error and we'll skip it.
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq('school_id', schoolId);

      if (error) {
        // 42703 = undefined_column → table has no school_id. Skip silently.
        if (
          error.code === '42703' ||
          /column .*school_id.* does not exist/i.test(error.message)
        ) {
          manifest.tables.push({
            table,
            rows: 0,
            skipped: true,
            reason: 'no school_id column',
          });
          continue;
        }
        // 42P01 = undefined_table → table doesn't exist. Skip silently.
        if (
          error.code === '42P01' ||
          /relation .* does not exist/i.test(error.message)
        ) {
          manifest.tables.push({ table, rows: 0, skipped: true, reason: 'table not found' });
          continue;
        }
        throw error;
      }

      const rows = (data || []).map(flattenRow);
      const csv = rowsToCsv(rows);
      const fileName = `${table.replace(/^edupriva_/, '')}.csv`;

      // Empty tables still get a header-only CSV, so the school can see the column names.
      const csvWithFallback = csv || 'no_rows';
      folder.file(fileName, csvWithFallback);

      manifest.tables.push({
        table,
        rows: rows.length,
        file: fileName,
      });
    } catch (err) {
      console.error(`[export-school-data] ${table} failed:`, err.message);
      errors.push({ table, error: err.message });
      manifest.tables.push({ table, rows: 0, error: err.message });
    }
  }

  // Write the manifest + school snapshot
  folder.file('manifest.json', JSON.stringify(manifest, null, 2));
  folder.file(
    'school.json',
    JSON.stringify({ firestore_id: schoolRow.firestore_id, ...schoolDoc }, null, 2)
  );

  /* ---- Generate the ZIP buffer ---- */
  let buffer;
  try {
    buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
  } catch (err) {
    console.error('[export-school-data] zip failed:', err.message);
    return json(500, { success: false, error: 'Failed to build the export ZIP.' });
  }

  /* ---- Return as a base64 payload (binary in Lambda/Netlify is unreliable) ---- */
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify({
      success: true,
      filename: `${folderName}.zip`,
      size: buffer.length,
      tables: manifest.tables.length,
      rows: manifest.tables.reduce((sum, t) => sum + (t.rows || 0), 0),
      errors,
      // The browser decodes this and triggers a download.
      data: buffer.toString('base64'),
    }),
  };
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

exports.handler = withCors(handler);
