// netlify/functions/send-invoice-reminder.js
const axios = require('axios');
const nodemailer = require('nodemailer');
const { requireAuth, json, errorResponse } = require('./_lib/chatbotAuth');
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

const REMINDER_ROLES = new Set([
  'admin', 'school-admin', 'school_admin', 'user', 'principal',
  'finance', 'accountant', 'headteacher', 'deputy-headteacher',
]);

const INVOICES_TABLE = 'edupriva_invoices';
const SCHOOLS_TABLE = 'edupriva_schools';
const STUDENTS_TABLE = 'edupriva_students';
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

/* ---- Helpers ---- */
async function readDoc(supabase, table, id) {
  const { data, error } = await supabase
    .from(table)
    .select('firestore_id, document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function updateDocJson(supabase, table, id, patch) {
  const { data: existing, error: readErr } = await supabase
    .from(table)
    .select('document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error(`${table} record ${id} not found.`);

  const merged = { ...(existing.document || {}), ...patch };
  const { error } = await supabase
    .from(table)
    .update({ document: merged })
    .eq('firestore_id', id);
  if (error) throw error;
}

async function verifyTenantAccess(supabase, userId, schoolId) {
  const { data, error } = await supabase
    .from(MEMBERSHIPS_TABLE)
    .select('role')
    .eq('auth_user_id', userId)
    .eq('school_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  return !!data;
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
    if (!REMINDER_ROLES.has(normalizedRole)) {
      return json(403, { success: false, error: 'Administrator access is required.' });
    }

    const body = JSON.parse(event.body || '{}');
    if (!body.invoiceId || typeof body.invoiceId !== 'string') {
      return json(400, { success: false, error: 'invoiceId is required.' });
    }

    const supabase = getSupabase();

    /* ---- Load invoice ---- */
    const invoice = await readDoc(supabase, INVOICES_TABLE, body.invoiceId);
    if (!invoice) {
      return json(404, { success: false, error: 'Invoice not found.' });
    }

    /* ---- Tenant isolation ---- */
    if (invoice.schoolId !== user.schoolId) {
      return json(403, { success: false, error: 'School access denied.' });
    }

    // Double-check membership — reject if the JWT is stale after a revocation.
    const isPlatformAdmin = ['super-admin', 'platform-admin'].includes(normalizedRole);
    if (!isPlatformAdmin) {
      const hasMembership = await verifyTenantAccess(supabase, user.uid, user.schoolId);
      if (!hasMembership) {
        return json(403, { success: false, error: 'School access denied.' });
      }
    }

    /* ---- Load school + student ---- */
    const [school, student] = await Promise.all([
      readDoc(supabase, SCHOOLS_TABLE, user.schoolId),
      readDoc(supabase, STUDENTS_TABLE, invoice.studentId),
    ]);

    if (!student) {
      return json(404, { success: false, error: 'Student not found.' });
    }

    const schoolDoc = school || {};
    const balance = Number(
      invoice.remainingBalance ??
      (Number(invoice.total) - Number(invoice.paidAmount || 0))
    );

    const message =
      `Dear parent, fee balance for ${invoice.studentName || 'your child'} ` +
      `(${invoice.admissionNumber || ''}) is KES ${Math.max(0, balance).toLocaleString()}. ` +
      `Invoice ${invoice.invoiceNumber || body.invoiceId}, due ${invoice.dueDate || 'as advised'}.`;

    const results = { sms: null, email: null };
    const phone =
      student.parentPhone || student.guardianPhone || student.parentPhoneNumber || '';
    const email = student.parentEmail || student.guardianEmail || '';

    /* ---- SMS (Africa's Talking) ---- */
    if (phone && process.env.AT_API_KEY && process.env.AT_USERNAME) {
      const response = await axios.post(
        'https://api.africastalking.com/version1/messaging',
        new URLSearchParams({
          username: process.env.AT_USERNAME,
          to: phone,
          message,
          from: process.env.AT_SENDER_ID || schoolDoc.smsSenderId || 'EDUPRIVA',
        }).toString(),
        {
          headers: {
            apiKey: process.env.AT_API_KEY,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          timeout: 15000,
        }
      );
      results.sms = response.data;
    }

    /* ---- Email (Gmail) ---- */
    if (email && process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: process.env.GMAIL_USER,
          pass: process.env.GMAIL_APP_PASSWORD,
        },
      });

      results.email = await transporter.sendMail({
        from: process.env.TEACHER_WELCOME_FROM || process.env.GMAIL_USER,
        to: email,
        subject: `Fee Reminder — ${invoice.studentName || 'Student'}`,
        text: message,
      });
    }

    /* ---- Neither channel succeeded ---- */
    if (!results.sms && !results.email) {
      return json(503, {
        success: false,
        error: 'No parent contact or SMS/email provider is configured for this invoice.',
      });
    }

    /* ---- Stamp lastReminderAt ---- */
    await updateDocJson(supabase, INVOICES_TABLE, body.invoiceId, {
      lastReminderAt: new Date().toISOString(),
    });

    return json(200, { success: true, results });
  } catch (error) {
    console.error('send-invoice-reminder failed:', error.message);
    return errorResponse(error);
  }
}

exports.handler = withCors(handler);
