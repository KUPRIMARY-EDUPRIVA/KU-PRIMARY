// netlify/functions/mpesa-callback.js
const { withCors } = require('./_lib/cors');
const { verifyMpesaCallback } = require('./_lib/mpesaAuth');
const { createClient } = require('@supabase/supabase-js');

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
   Canonical statuses + result code map (unchanged)
   ============================================================ */
const TXN_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMEOUT: 'timeout',
  INSUFFICIENT: 'insufficient_funds',
  INVALID_ACCOUNT: 'invalid_account',
  WRONG_PIN: 'wrong_pin',
  SYSTEM_ERROR: 'system_error',
  DUPLICATE: 'duplicate',
});

const RESULT_CODE_MAP = Object.freeze({
  0:    { status: TXN_STATUS.COMPLETED,    label: 'Success' },
  1:    { status: TXN_STATUS.INSUFFICIENT, label: 'Insufficient funds' },
  1001: { status: TXN_STATUS.FAILED,       label: 'Unable to lock subscriber' },
  1002: { status: TXN_STATUS.CANCELLED,    label: 'Request cancelled by user' },
  1019: { status: TXN_STATUS.TIMEOUT,      label: 'Transaction expired' },
  1032: { status: TXN_STATUS.CANCELLED,    label: 'Request cancelled by user' },
  1037: { status: TXN_STATUS.TIMEOUT,      label: 'DS timeout' },
  1038: { status: TXN_STATUS.FAILED,       label: 'Request rejected by subscriber' },
  1039: { status: TXN_STATUS.FAILED,       label: 'Invalid PIN' },
  1040: { status: TXN_STATUS.FAILED,       label: 'Rejected by initiator' },
  1041: { status: TXN_STATUS.FAILED,       label: 'Unable to lock subscriber' },
  2001: { status: TXN_STATUS.WRONG_PIN,    label: 'Wrong PIN entered' },
  2002: { status: TXN_STATUS.FAILED,       label: 'Invalid parameters' },
  2003: { status: TXN_STATUS.FAILED,       label: 'Invalid amount' },
  2004: { status: TXN_STATUS.SYSTEM_ERROR, label: 'System error' },
  2005: { status: TXN_STATUS.FAILED,       label: 'Duplicate request' },
  2006: { status: TXN_STATUS.FAILED,       label: 'Transaction already in progress' },
  5001: { status: TXN_STATUS.SYSTEM_ERROR, label: 'System error' },
  9999: { status: TXN_STATUS.SYSTEM_ERROR, label: 'Unknown error' },
});

const USER_CANCELLED_CODES = new Set([1002, 1032]);

const canonicalStatusForResultCode = (code) => {
  const n = Number(code);
  return RESULT_CODE_MAP[n] || { status: TXN_STATUS.FAILED, label: `Unknown result code ${code}` };
};

const getCallbackItem = (items, name) => items.find((i) => i.Name === name)?.Value;

const ok = (body) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

/* ============================================================
   Pending transaction lookup (with bounded retry)
   ============================================================ */
async function loadPending(supabase, checkoutRequestId) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { data, error } = await supabase
      .from('edupriva_mpesa_pending_transactions')
      .select('firestore_id, document')
      .eq('firestore_id', checkoutRequestId)
      .maybeSingle();
    if (error) throw error;
    if (data) return data.document || null;
    await new Promise((r) => setTimeout(r, 600));
  }
  return null;
}

async function loadTxn(supabase, txnId) {
  const { data, error } = await supabase
    .from('edupriva_fee_transactions')
    .select('firestore_id, document')
    .eq('firestore_id', txnId)
    .maybeSingle();
  if (error) throw error;
  return data?.document || null;
}

/* ============================================================
   Orphan writer — used when the callback cannot be auto-routed
   ============================================================ */
async function writeOrphan(supabase, checkoutRequestId, payload) {
  const { error } = await supabase
    .from('edupriva_mpesa_orphan_callbacks')
    .upsert(
      {
        source_project: 'ku',
        firestore_id: checkoutRequestId,
        school_id: payload.schoolId || 'global',
        document: { ...payload, CheckoutRequestID: checkoutRequestId, receivedAt: new Date().toISOString() },
      },
      { onConflict: 'source_project,firestore_id' }
    );
  if (error) console.error('[mpesa-callback] orphan write failed:', error.message);
}

/* ============================================================
   Handler
   ============================================================ */
async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return ok({ message: 'Method not allowed' });
  }

  const auth = verifyMpesaCallback(event);
  if (!auth.ok) {
    console.warn('[mpesa-callback] Unauthenticated callback rejected:', auth.reason);
    return ok({ message: 'Callback authentication failed' });
  }
  if (process.env.MPESA_REQUIRE_CALLBACK_AUTH === 'true' && auth.skipped) {
    console.error('[mpesa-callback] Strict auth required but not configured.');
    return ok({ message: 'Callback auth not configured' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return ok({ message: 'Invalid JSON' });
  }

  const stk = body?.Body?.stkCallback;
  if (!stk) return ok({ message: 'Ignored — malformed payload' });

  const {
    MerchantRequestID = '',
    CheckoutRequestID,
    ResultCode,
    ResultDesc = '',
  } = stk;

  if (!CheckoutRequestID) return ok({ message: 'Missing CheckoutRequestID' });

  const resultInfo = canonicalStatusForResultCode(ResultCode);
  const supabase = getSupabase();
  const deterministicTxnId = `MPESA_${CheckoutRequestID}`;

  try {
    /* ---- Load pending + existing txn ---- */
    const pending = await loadPending(supabase, CheckoutRequestID);
    const existingTxn = await loadTxn(supabase, deterministicTxnId);

    /* ---- Idempotency ---- */
    const isLateSuccessAfterTimeout =
      Number(ResultCode) === 0 && existingTxn?.status === TXN_STATUS.TIMEOUT;

    if (
      existingTxn?.status &&
      existingTxn.status !== TXN_STATUS.PENDING &&
      existingTxn.status !== TXN_STATUS.PROCESSING &&
      !isLateSuccessAfterTimeout
    ) {
      console.log(`[mpesa-callback][idempotency] txn already ${existingTxn.status}`);
      return ok({ message: 'Already processed', duplicate: true, status: existingTxn.status });
    }

    const isLatePendingSuccess =
      Number(ResultCode) === 0 && pending?.status === TXN_STATUS.TIMEOUT;

    if (
      pending &&
      (pending.status === TXN_STATUS.COMPLETED ||
        pending.status === TXN_STATUS.CANCELLED ||
        pending.status === TXN_STATUS.FAILED ||
        (pending.status === TXN_STATUS.TIMEOUT && !isLatePendingSuccess) ||
        pending.status === TXN_STATUS.INSUFFICIENT)
    ) {
      return ok({ message: 'Already processed', duplicate: true, status: pending.status });
    }

    /* ---- Resolve context ---- */
    const schoolId = pending?.schoolId || existingTxn?.schoolId || null;
    const studentId = pending?.studentId || existingTxn?.studentId || null;
    const term = pending?.term || existingTxn?.term || 'Term 1';
    const year = Number(pending?.year || existingTxn?.year || new Date().getFullYear());
    const studentName = pending?.studentName || existingTxn?.studentName || '';
    const admissionNumber = pending?.admissionNumber || existingTxn?.admissionNumber || '';
    const studentClass = pending?.class || existingTxn?.class || '';
    const studentLevel = pending?.level || existingTxn?.level || '';
    const invoiceId = pending?.invoiceId || existingTxn?.invoiceId || null;
    const expectedAmount = Number(pending?.amount ?? existingTxn?.amount ?? 0);
    const requestedPhone = String(pending?.phoneNumber || existingTxn?.phoneNumber || '');

    /* ============================================================
       SUCCESS PATH
       ============================================================ */
    if (Number(ResultCode) === 0) {
      const items = stk.CallbackMetadata?.Item || [];
      const receiptNumber = String(getCallbackItem(items, 'MpesaReceiptNumber') || '').trim();
      const paidAmount = Number(getCallbackItem(items, 'Amount') ?? expectedAmount);
      const paidPhone = String(getCallbackItem(items, 'PhoneNumber') ?? requestedPhone);
      const txnDate = getCallbackItem(items, 'TransactionDate')
        ? String(getCallbackItem(items, 'TransactionDate'))
        : null;

      /* ---- Orphan: invalid amount ---- */
      if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
        await writeOrphan(supabase, CheckoutRequestID, {
          schoolId,
          MerchantRequestID,
          expectedAmount,
          paidAmount,
          reason: 'invalid_confirmed_amount',
          payload: stk,
        });
        return ok({ message: 'Recorded invalid-amount callback' });
      }

      /* ---- Orphan: missing context (critical tenant guard) ---- */
      if (!schoolId || !studentId) {
        console.error(`[mpesa-callback][orphan] missing tenant context for ${CheckoutRequestID}`);
        await writeOrphan(supabase, CheckoutRequestID, {
          schoolId,
          MerchantRequestID,
          receiptNumber,
          paidAmount,
          paidPhone,
          transactionDate: txnDate,
          reason: 'missing_school_or_student_context',
          payload: stk,
        });
        return ok({ message: 'Recorded orphan success callback' });
      }

      /* ---- Orphan: amount mismatch (real-money safety) ---- */
      const amountMismatch =
        expectedAmount > 0 && Math.abs(paidAmount - expectedAmount) > 0.5;

      if (amountMismatch) {
        console.error(
          `[mpesa-callback][orphan] amount mismatch for ${CheckoutRequestID}: ` +
          `expected ${expectedAmount}, received ${paidAmount}`
        );
        await writeOrphan(supabase, CheckoutRequestID, {
          schoolId,
          MerchantRequestID,
          receiptNumber,
          paidAmount,
          paidPhone,
          transactionDate: txnDate,
          expectedAmount,
          reason: 'amount_mismatch',
          payload: stk,
        });
        return ok({ message: 'Recorded amount-mismatch callback for manual review' });
      }

      /* ---- Atomic write via Postgres RPC ---- */
      const { data: rpcData, error: rpcErr } = await supabase.rpc(
        'apply_mpesa_success_callback',
        {
          p_checkout_request_id: CheckoutRequestID,
          p_school_id: schoolId,
          p_student_id: studentId,
          p_term: term,
          p_year: year,
          p_amount: paidAmount,
          p_expected_amount: expectedAmount,
          p_receipt_number: receiptNumber,
          p_merchant_request_id: MerchantRequestID,
          p_result_code: Number(ResultCode),
          p_result_desc: ResultDesc,
          p_phone_number: paidPhone,
          p_transaction_date: txnDate,
          p_invoice_id: invoiceId,
          p_student_name: studentName,
          p_admission_number: admissionNumber,
          p_student_class: studentClass,
          p_student_level: studentLevel,
          p_description:
            pending?.description ||
            `M-Pesa Fee Payment (Ref: ${receiptNumber || CheckoutRequestID})`,
          p_amount_mismatch: false,
        }
      );

      if (rpcErr) throw rpcErr;

      if (!rpcData?.applied) {
        return ok({ message: 'Already processed', duplicate: true });
      }

      console.log(
        `[mpesa-callback][success] ${receiptNumber || CheckoutRequestID} ` +
        `KES ${paidAmount} for student ${studentId}`
      );
      return ok({ message: 'Callback processed successfully', status: TXN_STATUS.COMPLETED });
    }

    /* ============================================================
       FAILURE PATH
       ============================================================ */
    const { status: terminalStatus, label: statusLabel } = resultInfo;
    const isUserCancelled = USER_CANCELLED_CODES.has(Number(ResultCode));

    // Tenant guard: if we don't know the school, we still want to record
    // the failure, but under 'global' rather than a fabricated schoolId.
    const effectiveSchoolId = schoolId || 'global';
    const effectiveStudentId = studentId || 'unknown';

    const { data: rpcData, error: rpcErr } = await supabase.rpc(
      'apply_mpesa_failure_callback',
      {
        p_checkout_request_id: CheckoutRequestID,
        p_school_id: effectiveSchoolId,
        p_student_id: effectiveStudentId,
        p_term: term,
        p_year: year,
        p_expected_amount: expectedAmount,
        p_merchant_request_id: MerchantRequestID,
        p_result_code: Number(ResultCode),
        p_result_desc: ResultDesc,
        p_terminal_status: terminalStatus,
        p_status_label: statusLabel,
        p_is_user_cancelled: isUserCancelled,
        p_phone_number: requestedPhone,
        p_invoice_id: invoiceId,
        p_student_name: studentName,
        p_admission_number: admissionNumber,
        p_student_class: studentClass,
        p_student_level: studentLevel,
      }
    );

    if (rpcErr) throw rpcErr;

    console.log(`[mpesa-callback][${terminalStatus}] ${CheckoutRequestID}: ${ResultDesc}`);
    return ok({ message: 'Callback processed successfully', status: terminalStatus });

  } catch (err) {
    // Always return 200 so Safaricom stops retrying.
    console.error('[mpesa-callback] Unexpected error:', err);

    try {
      const supabase2 = getSupabase();
      await supabase2.from('edupriva_mpesa_callback_errors').insert({
        source_project: 'ku',
        firestore_id: `err_${CheckoutRequestID}_${Date.now()}`,
        school_id: 'global',
        document: {
          checkoutRequestID: CheckoutRequestID,
          merchantRequestID: MerchantRequestID,
          resultCode: ResultCode,
          resultDesc: ResultDesc,
          canonicalStatus: resultInfo.status,
          errorMessage: err.message,
          errorStack: err.stack,
          receivedAt: new Date().toISOString(),
        },
      });
    } catch (logErr) {
      console.error('[mpesa-callback] Failed to persist error record:', logErr);
    }

    return ok({ message: 'Logged error' });
  }
}

exports.handler = withCors(handler);
