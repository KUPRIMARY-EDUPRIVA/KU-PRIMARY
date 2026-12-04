// netlify/functions/send-queued-reminders.js
const { withCors } = require('./_lib/cors');
const nodemailer = require('nodemailer');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');

const QUEUE_TABLE = 'edupriva_reminder_queue';
const INVOICES_TABLE = 'edupriva_invoices';
const SCHOOLS_TABLE = 'edupriva_schools';
const STUDENTS_TABLE = 'edupriva_students';
const MAX_PER_RUN = 500;

const DEFAULT_TEMPLATE = {
  sms:
    'Dear parent, fee balance for {{studentName}} ({{admissionNumber}}) is KES {{balance}}. ' +
    'Due {{dueDate}}. Pay via M-Pesa Paybill {{paybill}}, Acc {{admissionNumber}}.',
  emailSubject: 'Fee Reminder — {{studentName}}',
  emailBody:
    'Dear Parent,\n\nOur records show an outstanding balance of KES {{balance}} for ' +
    '{{studentName}} ({{admissionNumber}}), due on {{dueDate}}.\n\n' +
    'Kindly settle at your earliest convenience.\n\nRegards,\n{{schoolName}}',
};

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

let _transporter = null;
function getTransporter() {
  if (_transporter) return _transporter;
  const user = process.env.SMTP_USER || process.env.GMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  _transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass: pass.replace(/\s+/g, '') },
  });
  return _transporter;
}

function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
}

async function sendSMS(to, message) {
  const apiKey = process.env.AT_API_KEY;
  const username = process.env.AT_USERNAME;
  if (!apiKey || !username) return { skipped: true };

  const params = new URLSearchParams({
    username,
    to,
    message,
    from: process.env.AT_SENDER_ID || 'EDUPRIVA',
  });
  const res = await axios.post(
    'https://api.africastalking.com/version1/messaging',
    params.toString(),
    {
      headers: {
        apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      timeout: 15000,
    }
  );
  return res.data;
}

async function handler() {
  const supabase = getSupabase();
  const transporter = getTransporter();

  const { data: queueRows, error: qErr } = await supabase
    .from(QUEUE_TABLE)
    .select('firestore_id, school_id, document')
    .eq('document->>status', 'pending')
    .order('document->>queuedAt', { ascending: true })
    .limit(MAX_PER_RUN);
  if (qErr) {
    return { statusCode: 500, body: JSON.stringify({ error: qErr.message }) };
  }

  if (!queueRows || queueRows.length === 0) {
    return { statusCode: 200, body: JSON.stringify({ sent: 0 }) };
  }

  let sent = 0;
  let failed = 0;

  for (const row of queueRows) {
    const q = row.document || {};
    const schoolId = q.schoolId || row.school_id;

    try {
      /* ---- Load school template ---- */
      const { data: schoolRow, error: sErr } = await supabase
        .from(SCHOOLS_TABLE)
        .select('document')
        .eq('firestore_id', schoolId)
        .maybeSingle();
      if (sErr) throw sErr;
      const school = schoolRow?.document || {};
      const tpl = school.reminderTemplate || DEFAULT_TEMPLATE;

      /* ---- Load student for parent contacts ---- */
      const { data: studentRow, error: stuErr } = await supabase
        .from(STUDENTS_TABLE)
        .select('document')
        .eq('firestore_id', q.studentId)
        .maybeSingle();
      if (stuErr) throw stuErr;
      const student = studentRow?.document || {};
      const parentPhone = student.parentPhone || student.guardianPhone;
      const parentEmail = student.parentEmail || student.guardianEmail;

      /* ---- Render template ---- */
      const vars = {
        studentName: q.studentName || '',
        admissionNumber: q.admissionNumber || '',
        balance: Number(q.balance || 0).toLocaleString(),
        dueDate: q.dueDate || '',
        schoolName: school.schoolName || school.name || 'School',
        invoiceNumber: q.invoiceNumber || '',
        paybill: school.mpesaPaybill || school.paybill || '',
      };

      /* ---- Send both channels ---- */
      let anySent = false;
      if (parentPhone && process.env.AT_API_KEY) {
        try {
          await sendSMS(parentPhone, renderTemplate(tpl.sms, vars));
          anySent = true;
        } catch (e) {
          console.error(`[reminder] SMS fail ${row.firestore_id}:`, e.message);
        }
      }
      if (parentEmail && transporter) {
        try {
          await transporter.sendMail({
            from: process.env.SMTP_USER || process.env.GMAIL_USER,
            to: parentEmail,
            subject: renderTemplate(tpl.emailSubject, vars),
            text: renderTemplate(tpl.emailBody, vars),
          });
          anySent = true;
        } catch (e) {
          console.error(`[reminder] Email fail ${row.firestore_id}:`, e.message);
        }
      }

      /* ---- Stamp reminder + mark queue sent ---- */
      const now = new Date().toISOString();
      if (anySent) {
        // Update the invoice's lastReminderAt
        const { data: invRow } = await supabase
          .from(INVOICES_TABLE)
          .select('document')
          .eq('firestore_id', q.invoiceId)
          .maybeSingle();
        if (invRow) {
          const merged = { ...(invRow.document || {}), lastReminderAt: now };
          await supabase
            .from(INVOICES_TABLE)
            .update({ document: merged })
            .eq('firestore_id', q.invoiceId);
        }
        sent += 1;
      } else {
        failed += 1;
      }

      await supabase
        .from(QUEUE_TABLE)
        .update({
          document: {
            ...q,
            status: anySent ? 'sent' : 'no_channel',
            sentAt: now,
          },
        })
        .eq('firestore_id', row.firestore_id);

    } catch (err) {
      console.error(`[reminder] row ${row.firestore_id} failed:`, err.message);
      failed += 1;
      await supabase
        .from(QUEUE_TABLE)
        .update({
          document: {
            ...q,
            status: 'failed',
            failureReason: err.message,
            failedAt: new Date().toISOString(),
          },
        })
        .eq('firestore_id', row.firestore_id);
    }
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ processed: queueRows.length, sent, failed }),
  };
}

exports.handler = withCors(handler);
