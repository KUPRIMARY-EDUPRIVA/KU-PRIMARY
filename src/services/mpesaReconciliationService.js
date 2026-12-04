// src/services/mpesaReconciliationService.js
import { getSupabaseClient } from './supabaseAuth';

const ORPHANS_TABLE = 'edupriva_mpesa_orphan_callbacks';
const ERRORS_TABLE = 'edupriva_mpesa_callback_errors';
const PENDING_TABLE = 'edupriva_mpesa_pending_transactions';
const BALANCES_TABLE = 'edupriva_student_balances';
const TXNS_TABLE = 'edupriva_fee_transactions';
const RECEIPTS_TABLE = 'edupriva_receipts';
const AUDIT_TABLE = 'edupriva_fee_audit_log';
const SOURCE_PROJECT = 'ku';

export const RECON_TYPES = Object.freeze({
  ORPHAN: 'orphan',
  ERROR: 'error',
  STUCK: 'stuck',
});

/* ---------- internal helpers ---------- */

function db() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}
const nowIso = () => new Date().toISOString();
const slug = (s) =>
  String(s || '').trim().replace(/\s+/g, '_').replace(/[/#$[\]\\]/g, '');

function docToRow(row) {
  return { id: row.firestore_id, ...(row.document || {}) };
}

async function insertDoc(table, schoolId, id, document) {
  const { error } = await db().from(table).upsert(
    {
      source_project: SOURCE_PROJECT,
      firestore_id: id,
      school_id: schoolId || 'global',
      document,
    },
    { onConflict: 'source_project,firestore_id' }
  );
  if (error) throw error;
}

async function updateDoc(table, id, partial) {
  const { data: existing, error: readErr } = await db()
    .from(table)
    .select('document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error(`Record ${id} not found in ${table}`);
  const merged = { ...(existing.document || {}), ...partial };
  const { error } = await db()
    .from(table)
    .update({ document: merged })
    .eq('firestore_id', id);
  if (error) throw error;
}

/* ============================================================
   Reads
   ============================================================ */

export async function listOrphans(schoolId, { max = 200 } = {}) {
  if (!schoolId) return [];
  const { data, error } = await db()
    .from(ORPHANS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('document->>receivedAt', { ascending: false })
    .limit(max);
  if (error) {
    console.warn('listOrphans failed:', error);
    return [];
  }
  return (data || []).map((r) => ({
    ...docToRow(r),
    _type: RECON_TYPES.ORPHAN,
  }));
}

export async function listErrors(schoolId, { max = 200 } = {}) {
  if (!schoolId) return [];
  const { data, error } = await db()
    .from(ERRORS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .order('document->>receivedAt', { ascending: false })
    .limit(max);
  if (error) {
    console.warn('listErrors failed:', error);
    return [];
  }
  return (data || []).map((r) => ({
    ...docToRow(r),
    _type: RECON_TYPES.ERROR,
  }));
}

export async function listStuck(schoolId, { olderThanMinutes = 15, max = 200 } = {}) {
  if (!schoolId) return [];
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000).toISOString();
  const { data, error } = await db()
    .from(PENDING_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .eq('document->>status', 'pending')
    .lt('document->>createdAt', cutoff)
    .order('document->>createdAt', { ascending: false })
    .limit(max);
  if (error) {
    console.warn('listStuck failed:', error);
    return [];
  }
  return (data || []).map((r) => ({
    ...docToRow(r),
    _type: RECON_TYPES.STUCK,
  }));
}

export async function listAll(schoolId, opts = {}) {
  const [orphans, errors, stuck] = await Promise.all([
    listOrphans(schoolId, opts),
    listErrors(schoolId, opts),
    listStuck(schoolId, opts),
  ]);
  return { orphans, errors, stuck };
}

/* ============================================================
   Resolution actions
   ============================================================ */

export async function resolveOrphan({
  orphan,
  schoolId,
  studentId,
  studentName = '',
  admissionNumber = '',
  studentClass = '',
  level = '',
  term,
  year,
  amount,
  userId,
  userName = '',
  note = '',
}) {
  if (!schoolId || !studentId || !term || !year || !amount) {
    throw new Error('Missing required fields for resolution');
  }

  const receiptNumber =
    orphan.receiptNumber || orphan.CheckoutRequestID || orphan.id;
  const deterministicTxnId = `MPESA_${orphan.CheckoutRequestID || orphan.id}`;
  const balanceId = `${slug(studentId)}__${slug(term)}__${slug(year)}`;
  const receiptDocId = `RCP_MPESA_${receiptNumber}`;

  // Guard: don't re-resolve
  const { data: orphanRow, error: orphanErr } = await db()
    .from(ORPHANS_TABLE)
    .select('document')
    .eq('firestore_id', orphan.id)
    .maybeSingle();
  if (orphanErr) throw orphanErr;
  if (orphanRow?.document?.resolved) {
    throw new Error('Orphan has already been resolved');
  }

  // Read current balance doc
  const { data: balRow, error: balErr } = await db()
    .from(BALANCES_TABLE)
    .select('document')
    .eq('firestore_id', balanceId)
    .maybeSingle();
  if (balErr) throw balErr;

  const curBal = balRow?.document || {
    studentId, studentName, admissionNumber, studentClass, level,
    term, year, schoolId,
    totalInvoiced: 0, totalPaid: 0, totalDiscount: 0, totalWaived: 0,
    balance: 0, status: 'no_invoice',
  };

  const totalInvoiced = curBal.totalInvoiced || 0;
  const totalPaid = (curBal.totalPaid || 0) + amount;
  const totalDiscount = curBal.totalDiscount || 0;
  const totalWaived = curBal.totalWaived || 0;
  const newBalance = totalInvoiced - totalPaid - totalDiscount - totalWaived;
  const balStatus =
    totalInvoiced === 0 ? 'no_invoice'
    : newBalance <= 0 ? 'paid'
    : totalPaid + totalDiscount + totalWaived > 0 ? 'partial'
    : 'pending';

  // 1. fee_transactions
  await insertDoc(TXNS_TABLE, schoolId, deterministicTxnId, {
    idempotencyKey: deterministicTxnId,
    reference: receiptNumber,
    mpesaReceiptNumber: receiptNumber,
    schoolId, studentId, studentName, admissionNumber,
    class: studentClass, level,
    term, year,
    amount,
    type: 'payment',
    status: 'completed',
    paymentMethod: 'mpesa',
    source: 'mpesa_manual_reconciliation',
    checkoutRequestID: orphan.CheckoutRequestID || orphan.id,
    merchantRequestID: orphan.MerchantRequestID || '',
    phoneNumber: orphan.paidPhone || '',
    description: `Manual reconciliation${note ? ` — ${note}` : ''}`,
    actor: { uid: userId || 'admin', name: userName || 'Admin', source: 'mpesa_reconciliation' },
    recordedBy: userId || 'admin',
    recordedByName: userName || 'Admin',
    reconciled: true,
    reconciledAt: nowIso(),
    completedAt: nowIso(),
    updatedAt: nowIso(),
  });

  // 2. Balance
  await insertDoc(BALANCES_TABLE, schoolId, balanceId, {
    ...curBal, schoolId, studentId, studentName, admissionNumber,
    studentClass, level, term, year,
    totalInvoiced, totalPaid, totalDiscount, totalWaived,
    balance: newBalance, status: balStatus,
    lastPaymentDate: new Date().toISOString().split('T')[0],
    lastPaymentAmount: amount,
    lastPaymentMethod: 'mpesa',
    lastTransactionId: deterministicTxnId,
    lastTransactionAt: nowIso(),
    updatedAt: nowIso(),
  });

  // 3. Receipt
  await insertDoc(RECEIPTS_TABLE, schoolId, receiptDocId, {
    receiptNumber: `RCP-${receiptNumber}`,
    schoolId, studentId, studentName, admissionNumber,
    studentClass, level,
    amount, paymentMethod: 'mpesa',
    reference: receiptNumber,
    mpesaReceiptNumber: receiptNumber,
    transactionId: deterministicTxnId,
    term, year,
    status: 'valid',
    issuedBy: userId || 'admin',
    issuedByName: userName || 'Admin',
    issuedAt: nowIso(),
    createdAt: nowIso(),
    reconciled: true,
  });

  // 4. Audit
  await insertDoc(
    AUDIT_TABLE, schoolId,
    `AUDIT_MPESA_${orphan.CheckoutRequestID || orphan.id}_RESOLVED`,
    {
      schoolId, action: 'MPESA_ORPHAN_RESOLVED',
      transactionId: deterministicTxnId,
      receiptNumber: `RCP-${receiptNumber}`,
      studentId, amount,
      previousBalance: curBal.balance || 0,
      newBalance,
      actor: { uid: userId || 'admin', name: userName || 'Admin', source: 'mpesa_reconciliation' },
      source: 'mpesa_reconciliation',
      status: 'completed',
      metadata: {
        orphanDocId: orphan.id,
        checkoutRequestId: orphan.CheckoutRequestID || orphan.id,
        note,
      },
      timestamp: nowIso(),
    }
  );

  // 5. Mark orphan resolved
  await updateDoc(ORPHANS_TABLE, orphan.id, {
    resolved: true,
    resolvedAt: nowIso(),
    resolvedBy: userId || 'admin',
    resolvedByName: userName || 'Admin',
    resolvedStudentId: studentId,
    resolvedTerm: term,
    resolvedYear: year,
    resolutionNote: note || '',
  });
}

export async function ignoreOrphan({ orphan, reason, userId, userName = '' }) {
  await updateDoc(ORPHANS_TABLE, orphan.id, {
    ignored: true,
    ignoredAt: nowIso(),
    ignoredBy: userId || 'admin',
    ignoredByName: userName || 'Admin',
    ignoredReason: reason || '',
  });

  await insertDoc(
    AUDIT_TABLE, 'global',
    `AUDIT_ORPHAN_IGNORED_${orphan.id}_${Date.now()}`,
    {
      action: 'MPESA_ORPHAN_IGNORED',
      orphanDocId: orphan.id,
      actor: { uid: userId || 'admin', name: userName || 'Admin' },
      metadata: { reason: reason || '' },
      timestamp: nowIso(),
    }
  );
}

export async function markStuckAsTimeout({ pending, userId, userName = '' }) {
  const txnId = `MPESA_${pending.id}`;

  await insertDoc(TXNS_TABLE, pending.schoolId, txnId, {
    idempotencyKey: txnId,
    schoolId: pending.schoolId,
    studentId: pending.studentId || 'unknown',
    studentName: pending.studentName || '',
    admissionNumber: pending.admissionNumber || '',
    class: pending.class || '',
    level: pending.level || '',
    term: pending.term || 'Term 1',
    year: Number(pending.year) || new Date().getFullYear(),
    amount: pending.amount || 0,
    expectedAmount: pending.amount || 0,
    type: 'payment',
    status: 'timeout',
    paymentMethod: 'mpesa',
    source: 'mpesa_stk',
    checkoutRequestID: pending.id,
    phoneNumber: pending.phoneNumber || '',
    mpesaResultCode: 'SWEEP',
    mpesaResultDesc: 'No callback received within timeout window',
    failedAt: nowIso(),
    updatedAt: nowIso(),
  });

  await updateDoc(PENDING_TABLE, pending.id, {
    status: 'timeout',
    sweptAt: nowIso(),
    sweptBy: userId || 'system',
    mpesaResultDesc: 'No callback received within timeout window',
    updatedAt: nowIso(),
  });

  await insertDoc(
    AUDIT_TABLE, pending.schoolId,
    `AUDIT_MPESA_${pending.id}_TIMEOUT`,
    {
      schoolId: pending.schoolId,
      action: 'MPESA_PAYMENT_TIMEOUT',
      transactionId: txnId,
      studentId: pending.studentId || 'unknown',
      amount: pending.amount || 0,
      status: 'timeout',
      source: 'mpesa_sweep',
      actor: { uid: userId || 'system', name: userName || 'Timeout Sweep' },
      timestamp: nowIso(),
    }
  );
}

export async function dismissError({ errorDoc, userId, userName = '' }) {
  await updateDoc(ERRORS_TABLE, errorDoc.id, {
    dismissed: true,
    dismissedAt: nowIso(),
    dismissedBy: userId || 'admin',
    dismissedByName: userName || 'Admin',
  });
}
