// netlify/functions/mpesa-stk-push.js
const { withCors } = require('./_lib/cors');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('./_lib/chatbotAuth');

/* ============================================================
   Constants
   ============================================================ */
const FEE_MANAGER_ROLES = new Set([
  'admin', 'user', 'school-admin', 'school_admin', 'principal',
  'headteacher', 'deputy-headteacher', 'finance', 'accountant',
  'super-admin', 'super_admin', 'platform-admin', 'platform_admin',
]);

const TRANSACTION_TYPE = {
  paybill: 'CustomerPayBillOnline',
  till: 'CustomerBuyGoodsOnline',
};

const SOURCE_PROJECT = 'ku';
const DARAJA_TABLE = 'edupriva_school_daraja';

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

const normalizeAdmissionNumber = (value) => {
  const admission = String(value || '').trim();
  return /^\d+$/.test(admission) ? admission.padStart(4, '0') : admission.toUpperCase();
};

/* ============================================================
   Supabase read helpers
   ============================================================ */
async function readStudent(supabase, studentId) {
  const { data, error } = await supabase
    .from('edupriva_students')
    .select('firestore_id, document')
    .eq('firestore_id', studentId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function readSchool(supabase, schoolId) {
  const { data, error } = await supabase
    .from('edupriva_schools')
    .select('firestore_id, document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

async function readInvoice(supabase, invoiceId) {
  const { data, error } = await supabase
    .from('edupriva_invoices')
    .select('firestore_id, document')
    .eq('firestore_id', invoiceId)
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.firestore_id, ...(data.document || {}) } : null;
}

/**
 * Load the school's Daraja credentials.
 *
 * Prefers the locked-down `edupriva_school_daraja` table (service-role only,
 * never readable by clients). Falls back to `school.document.daraja` during
 * the migration window — once every school has been moved to the new table,
 * the fallback can be deleted.
 */
async function readDarajaConfig(supabase, schoolId, school) {
  const { data, error } = await supabase
    .from(DARAJA_TABLE)
    .select('document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) {
    console.warn('[mpesa-stk-push] Daraja table read failed:', error.message);
  }
  if (data?.document) return data.document;

  // Fallback: legacy in-document blob
  if (school && school.daraja) {
    console.warn(
      '[mpesa-stk-push] Using legacy school.document.daraja — migrate to',
      DARAJA_TABLE,
      'for school',
      schoolId
    );
    return school.daraja;
  }

  return {};
}

/* ============================================================
   Persistent upsert (shared by fee_transactions + pending)
   ============================================================ */
async function upsertDoc(supabase, table, schoolId, id, document) {
  const { error } = await supabase.from(table).upsert(
    {
      source_project: SOURCE_PROJECT,
      firestore_id: id,
      school_id: schoolId,
      document,
    },
    { onConflict: 'source_project,firestore_id' }
  );
  if (error) throw error;
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return json(405, { success: false, message: 'Method not allowed' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { success: false, message: 'Invalid JSON body' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json(400, { success: false, message: 'Invalid request body' });
  }

  const {
    phoneNumber, amount, studentId, studentName, description, schoolId,
    admissionNumber, studentClass, level, term, year, invoiceId,
  } = body;

  /* ---------- Input validation ---------- */
  if (
    typeof phoneNumber !== 'string' ||
    typeof studentId !== 'string' ||
    typeof schoolId !== 'string' ||
    !phoneNumber.trim() ||
    !studentId.trim() ||
    !schoolId.trim() ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(studentId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(schoolId) ||
    !/^[A-Za-z0-9][A-Za-z0-9/-]{0,39}$/.test(String(admissionNumber || ''))
  ) {
    return json(400, {
      success: false,
      message: 'Invalid or missing phone number, student, admission number, or school.',
    });
  }

  const numericAmount = Number(amount);
  if (!Number.isSafeInteger(numericAmount) || numericAmount <= 10) {
    return json(400, {
      success: false,
      message: 'Amount must be a whole number greater than KES 10.',
    });
  }

  const submittedPhone = phoneNumber.trim().replace(/[\s-]/g, '');
  if (!/^(?:(?:\+?254)|0)?[17]\d{8}$/.test(submittedPhone)) {
    return json(400, { success: false, message: 'Invalid Kenyan mobile phone number.' });
  }

  /* ---------- Auth + tenant check ---------- */
  let actor;
  try {
    actor = await requireAuth(event, { healProfile: false });
  } catch (error) {
    return json(error.statusCode || 401, {
      success: false,
      message: error.message || 'Authentication is required to initiate an M-Pesa payment.',
    });
  }

  const actorRole = String(actor.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  const isPlatformAdmin = ['super-admin', 'platform-admin'].includes(actorRole);

  if (!FEE_MANAGER_ROLES.has(actorRole)) {
    return json(403, {
      success: false,
      message: 'You are not authorized to initiate payments for this school.',
    });
  }

  if (!isPlatformAdmin && actor.schoolId !== schoolId) {
    return json(403, {
      success: false,
      message: 'You are not authorized to initiate payments for this school.',
    });
  }

  const paymentTerm = String(term || 'Term 1').trim();
  if (!['Term 1', 'Term 2', 'Term 3'].includes(paymentTerm)) {
    return json(400, { success: false, message: 'Select a valid school term.' });
  }
  const paymentYear = Number(year) || new Date().getFullYear();
  if (!Number.isInteger(paymentYear) || paymentYear < 2000 || paymentYear > 2100) {
    return json(400, { success: false, message: 'Select a valid academic year.' });
  }

  const supabase = getSupabase();

  try {
    /* ---------- 1. Verify the student ---------- */
    const student = await readStudent(supabase, studentId);
    if (!student) {
      return json(404, { success: false, message: 'Student not found.' });
    }

    const verifiedAdmission = normalizeAdmissionNumber(
      student.admissionNumber || student.studentId || ''
    );
    if (
      student.schoolId !== schoolId ||
      verifiedAdmission !== normalizeAdmissionNumber(admissionNumber)
    ) {
      return json(400, { success: false, message: 'Student admission details do not match.' });
    }

    const verifiedStudentName =
      `${student.firstName || ''} ${student.lastName || ''}`.trim() ||
      student.fullName ||
      student.name ||
      '';

    /* ---------- 2. Verify the school ---------- */
    const school = await readSchool(supabase, schoolId);
    if (!school) {
      return json(404, { success: false, message: 'School not found.' });
    }

    const schoolNameFromDb = school.name || school.schoolName || body.schoolName || 'School';

    /* ---------- 3. Verify the invoice (if any) ---------- */
    if (invoiceId) {
      const invoice = await readInvoice(supabase, String(invoiceId));
      if (!invoice || invoice.schoolId !== schoolId || invoice.studentId !== studentId) {
        return json(400, {
          success: false,
          message: 'The selected invoice does not belong to this student and school.',
        });
      }
    }

    /* ---------- 4. Daraja credentials ---------- */
    // Read from the locked-down table first; fall back to the legacy
    // school.document.daraja blob during migration.
    const daraja = await readDarajaConfig(supabase, schoolId, school);

    const consumerKey = daraja.consumerKey || process.env.MPESA_CONSUMER_KEY;
    const consumerSecret =
      daraja.consumerSecret || process.env.MPESA_CONSUMER_SECRET || process.env.MPESA_SECRET_KEY;
    const shortcode = daraja.shortcode || process.env.MPESA_SHORTCODE;
    const tillNumber = daraja.tillNumber || process.env.MPESA_TILL_NUMBER;
    const passkey = daraja.passkey || process.env.MPESA_PASSKEY;
    const environment = daraja.environment || process.env.MPESA_ENVIRONMENT || 'sandbox';
    const schoolCallbackUrl = daraja.callbackUrl || process.env.MPESA_CALLBACK_URL;

    const rawPaymentType = String(daraja.paymentType || 'paybill').toLowerCase();
    const paymentType = rawPaymentType === 'till' ? 'till' : 'paybill';
    const transactionType = TRANSACTION_TYPE[paymentType];

    if (!consumerKey || !consumerSecret || !shortcode || !passkey) {
      return json(400, {
        success: false,
        message:
          'M-Pesa credentials are not configured. Please configure M-Pesa in School Settings or environment variables.',
      });
    }

    if (paymentType === 'till') {
      if (!tillNumber) {
        return json(400, {
          success: false,
          message:
            'Till Number is not configured for this school. Ask an administrator to add it in School Settings → Finance.',
        });
      }
      if (String(tillNumber) === String(shortcode)) {
        return json(400, {
          success: false,
          message:
            'Till Number and Store / Head Office Number are identical. For a Till setup, the Store number and Till number must be different. Please update School Settings → Finance.',
        });
      }
    }

    const totalAmount = numericAmount;

    /* ---------- 5. Normalize phone ---------- */
    let formattedPhone = submittedPhone.replace(/^\+/, '');
    if (formattedPhone.startsWith('0')) {
      formattedPhone = '254' + formattedPhone.slice(1);
    } else if (!formattedPhone.startsWith('254')) {
      formattedPhone = '254' + formattedPhone;
    }
    if (formattedPhone.length !== 12) {
      return json(400, { success: false, message: 'Invalid phone number' });
    }

    /* ---------- 6. Daraja OAuth ---------- */
    const baseUrl =
      environment === 'production'
        ? 'https://api.safaricom.co.ke'
        : 'https://sandbox.safaricom.co.ke';

    const basicAuth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

    let accessToken;
    try {
      const tokenRes = await axios.get(
        `${baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
        { headers: { Authorization: `Basic ${basicAuth}` }, timeout: 15000 }
      );
      accessToken = tokenRes.data?.access_token;
    } catch (err) {
      console.error('Daraja OAuth failed:', err.response?.data || err.message);
      return json(502, {
        success: false,
        message: 'Failed to authenticate with M-Pesa. Please try again later.',
      });
    }

    if (!accessToken) {
      return json(502, {
        success: false,
        message: 'M-Pesa did not return an access token.',
      });
    }

    /* ---------- 7. STK payload ---------- */
    const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

    const callbackUrl =
      schoolCallbackUrl ||
      process.env.MPESA_CALLBACK_URL ||
      (process.env.URL
        ? `${process.env.URL}/.netlify/functions/mpesa-callback`
        : 'https://main.edupriva.top/.netlify/functions/mpesa-callback');

    const rawSchoolName = (schoolNameFromDb || 'School').trim();
    const schoolFirstName = rawSchoolName.split(/\s+/)[0] || 'School';
    const cleanSchoolFirst = schoolFirstName.replace(/[^a-zA-Z0-9]/g, '');
    const accountRef = `${admissionNumber || studentId}-${cleanSchoolFirst}`
      .substring(0, 12)
      .replace(/[^a-zA-Z0-9-]/g, '');

    const partyB = paymentType === 'till' ? tillNumber : shortcode;

    const payload = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: transactionType,
      Amount: totalAmount,
      PartyA: formattedPhone,
      PartyB: partyB,
      PhoneNumber: formattedPhone,
      CallBackURL: callbackUrl,
      AccountReference: accountRef,
      TransactionDesc: description || 'School Fees Payment',
    };

    /* ---------- 8. Send STK ---------- */
    let stkRes;
    try {
      stkRes = await axios.post(
        `${baseUrl}/mpesa/stkpush/v1/processrequest`,
        payload,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      );
    } catch (err) {
      console.error('STK push failed:', err.response?.data || err.message);
      return json(502, {
        success: false,
        message:
          err.response?.data?.errorMessage ||
          err.response?.data?.ResponseDescription ||
          'Failed to send STK push',
      });
    }

    const checkoutRequestId = stkRes.data?.CheckoutRequestID;
    const merchantRequestId = stkRes.data?.MerchantRequestID;

    if (!checkoutRequestId) {
      return json(502, {
        success: false,
        message: 'M-Pesa did not return a CheckoutRequestID',
      });
    }

    /* ---------- 9. Persist pending transaction ---------- */
    const txnId = `MPESA_${checkoutRequestId}`;
    const now = new Date().toISOString();

    const transactionData = {
      idempotencyKey: txnId,
      studentId,
      studentName: verifiedStudentName || studentName || '',
      admissionNumber: verifiedAdmission,
      class: student.class || studentClass || '',
      level: student.level || level || '',
      term: paymentTerm,
      year: paymentYear,
      invoiceId: invoiceId || null,
      schoolId,
      amount: totalAmount,
      phoneNumber: formattedPhone,
      description: description || 'School Fees Payment',
      status: 'pending',
      type: 'payment',
      paymentMethod: 'mpesa',
      paymentType,
      transactionType,
      checkoutRequestID: checkoutRequestId,
      merchantRequestID: merchantRequestId || '',
      shortcode,
      tillNumber: paymentType === 'till' ? tillNumber : null,
      environment,
      createdAt: now,
      recordedBy: actor.uid,
      recordedByName: actor.fullName || actor.email || 'School Fee Manager',
      initiatedBy: actor.uid,
    };

    let persistError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await upsertDoc(supabase, 'edupriva_fee_transactions', schoolId, txnId, transactionData);
        await upsertDoc(supabase, 'edupriva_mpesa_pending_transactions', schoolId, checkoutRequestId, {
          ...transactionData,
          timestamp,
        });
        persistError = null;
        break;
      } catch (err) {
        persistError = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
        }
      }
    }

    if (persistError) {
      console.error('STK sent but persistence failed:', persistError);
      return json(200, {
        success: true,
        trackingPersisted: false,
        message:
          'M-Pesa accepted the request, but payment tracking could not be saved. Do not retry this payment; contact the school office with the CheckoutRequestID.',
        checkoutRequestID: checkoutRequestId,
        merchantRequestID: merchantRequestId,
        CheckoutRequestID: checkoutRequestId,
        MerchantRequestID: merchantRequestId,
      });
    }

    console.log(
      `STK Push sent [${paymentType}] → ${studentId} (${formattedPhone}) KES ${totalAmount} ` +
      `[BCS=${shortcode} PartyB=${partyB}] [${checkoutRequestId}]`
    );

    return json(200, {
      success: true,
      message: 'STK push sent successfully',
      paymentType,
      transactionType,
      checkoutRequestID: checkoutRequestId,
      merchantRequestID: merchantRequestId,
      CheckoutRequestID: checkoutRequestId,
      MerchantRequestID: merchantRequestId,
      ResponseCode: stkRes.data?.ResponseCode,
      ResponseDescription: stkRes.data?.ResponseDescription,
    });
  } catch (err) {
    console.error('Unexpected error in mpesa-stk-push:', err);
    return json(500, {
      success: false,
      message: 'Unexpected server error. Please try again.',
    });
  }
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

exports.handler = withCors(handler);
