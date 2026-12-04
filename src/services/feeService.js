// src/services/feeService.js
import { getSupabaseClient } from './supabaseAuth';
import { getMemory, setMemory } from './cache';
import { normalizeAdmissionNumber } from './admissionNumberService';
import { getCachedStudentRoster } from './studentRosterService';

/* ============================================================
   Tables (mapped from Firestore collections)
   ============================================================ */
const STUDENTS_TABLE = 'edupriva_students';
const SCHOOLS_TABLE = 'edupriva_schools';
const BALANCES_TABLE = 'edupriva_student_balances';
const INVOICES_TABLE = 'edupriva_invoices';
const INVOICE_ITEMS_TABLE = 'edupriva_invoice_items';
const FEE_TXNS_TABLE = 'edupriva_fee_transactions';
const FEE_STRUCTURES_TABLE = 'edupriva_fee_structures';
const FEE_AUDIT_TABLE = 'edupriva_fee_audit_log';
const TERM_LOCKS_TABLE = 'edupriva_term_locks';
const SOURCE_PROJECT = 'ku';

/* ---------- Tenant guard ---------- */
export function requireSchoolId(userData) {
  const schoolId = userData?.schoolId;
  if (!schoolId) throw new Error('School context missing. Please re-login.');
  return schoolId;
}

/* ---------- Deterministic IDs ---------- */
const slug = (s) =>
  String(s).trim().replace(/\s+/g, '_').replace(/[/#$[\]]/g, '');

export function makeInvoiceId(schoolId, studentId, term, year, suffix = '') {
  return `${slug(schoolId)}__${slug(studentId)}__${slug(term)}__${slug(year)}${suffix ? '__' + slug(suffix) : ''}`;
}
export function makeBalanceId(studentId, term, year) {
  return `${slug(studentId)}__${slug(term)}__${slug(year)}`;
}
export function makeFeeStructureId(schoolId, targetKey, year, term = 'all') {
  return `${slug(schoolId)}__${slug(targetKey)}__${slug(year)}${term && term !== 'all' ? '__' + slug(term) : ''}`;
}
export function makeIdempotencyKey(schoolId, studentId, amount, date) {
  return `${slug(schoolId)}__${slug(studentId)}__${slug(amount)}__${slug(date)}`;
}

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/* ---------- Supabase helpers ---------- */
function db() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}
const nowIso = () => new Date().toISOString();

function docToRow(row) {
  return { id: row.firestore_id, ...(row.document || {}) };
}

/** Generic paginated JSON document fetcher. */
async function fetchDocPage(table, schoolId, opts) {
  const {
    pageSize = DEFAULT_PAGE_SIZE,
    cursor = null,
    direction = 'first',
    filters = {},
    sortPath = 'document->>createdAt',
    sortDirection = 'desc',
  } = opts;

  const safeSize = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);

  let q = db()
    .from(table)
    .select('firestore_id, document')
    .eq('school_id', schoolId);

  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') {
      q = q.eq(`document->>${key}`, String(value));
    }
  }

  q = q.order(sortPath, { ascending: sortDirection === 'asc' }).limit(safeSize + 1);

  if (cursor && cursor.sortValue) {
    q = sortDirection === 'asc'
      ? q.gt(sortPath, cursor.sortValue)
      : q.lt(sortPath, cursor.sortValue);
  }

  const { data, error } = await q;
  if (error) throw error;

  const rows = data || [];
  const hasMore = rows.length > safeSize;
  const slice = rows.slice(0, safeSize);
  const items = slice.map(docToRow);
  const last = items[items.length - 1];

  return {
    items,
    cursor: last ? { id: last.id, sortValue: last[sortFieldFromPath(sortPath)] ?? last.id } : null,
    cursorPrev: items[0] ? { id: items[0].id, sortValue: items[0][sortFieldFromPath(sortPath)] ?? items[0].id } : null,
    hasMore,
    hasPrev: direction !== 'first' && items.length > 0,
  };
}

function sortFieldFromPath(sortPath) {
  // 'document->>createdAt' → 'createdAt'
  return sortPath.replace(/^document->>/, '');
}

/* ============================================================
   PAGINATED STUDENT QUERIES
   ============================================================ */

export async function getStudentsPage(schoolId, opts = {}) {
  const {
    pageSize = DEFAULT_PAGE_SIZE,
    cursor = null,
    direction = 'first',
    level,
    cls,
    sortField = 'firstName',
    sortDirection = 'asc',
  } = opts;

  const cachedRoster = await getCachedStudentRoster(schoolId);
  if (cachedRoster) {
    let all = cachedRoster.filter(
      (s) => (!level || s.level === level) && (!cls || s.class === cls)
    );
    const dir = sortDirection === 'desc' ? -1 : 1;
    all.sort((a, b) => {
      const av = a[sortField] ?? '';
      const bv = b[sortField] ?? '';
      return String(av).localeCompare(String(bv), undefined, { numeric: true }) * dir;
    });
    const idx = cursor ? all.findIndex((s) => s.id === cursor.id) : -1;
    const start = direction === 'prev' && idx >= 0 ? Math.max(0, idx - pageSize)
      : direction === 'next' && idx >= 0 ? idx + 1 : 0;
    const items = all.slice(start, start + pageSize);
    return {
      items,
      cursor: items.length ? { id: items[items.length - 1].id, sortValue: items[items.length - 1][sortField] } : null,
      cursorPrev: items.length ? { id: items[0].id, sortValue: items[0][sortField] } : null,
      hasMore: start + items.length < all.length,
      hasPrev: start > 0,
      total: all.length,
    };
  }

  return fetchDocPage(STUDENTS_TABLE, schoolId, {
    pageSize, cursor, direction,
    filters: { level, class: cls },
    sortPath: `document->>${sortField}`,
    sortDirection,
  });
}

export async function getStudentsCount(schoolId, { level, cls } = {}) {
  const cached = await getCachedStudentRoster(schoolId);
  if (cached) {
    return cached.filter((s) =>
      (!level || s.level === level) && (!cls || s.class === cls)
    ).length;
  }
  let q = db().from(STUDENTS_TABLE).select('firestore_id', { count: 'exact', head: true }).eq('school_id', schoolId);
  if (level) q = q.eq('document->>level', level);
  if (cls) q = q.eq('document->>class', cls);
  const { count, error } = await q;
  if (error) { console.warn('getStudentsCount failed:', error); return null; }
  return count;
}

/* ============================================================
   PAGINATED BALANCE QUERIES
   ============================================================ */

export async function getBalancesPage(schoolId, opts = {}) {
  const { term, year, level, cls, status, sortField = 'studentName', sortDirection = 'asc' } = opts;
  return fetchDocPage(BALANCES_TABLE, schoolId, {
    pageSize: opts.pageSize,
    cursor: opts.cursor,
    direction: opts.direction,
    filters: { term, year: year != null ? String(year) : undefined, level, studentClass: cls, status },
    sortPath: `document->>${sortField}`,
    sortDirection,
  });
}

export async function getBalancesCount(schoolId, { term, year, level, cls, status } = {}) {
  let q = db().from(BALANCES_TABLE).select('firestore_id', { count: 'exact', head: true }).eq('school_id', schoolId);
  if (term) q = q.eq('document->>term', term);
  if (year) q = q.eq('document->>year', String(year));
  if (level) q = q.eq('document->>level', level);
  if (cls) q = q.eq('document->>studentClass', cls);
  if (status) q = q.eq('document->>status', status);
  const { count, error } = await q;
  if (error) { console.warn('getBalancesCount failed:', error); return null; }
  return count;
}

/* ============================================================
   PAGINATED INVOICE QUERIES
   ============================================================ */

export async function getInvoicesPage(schoolId, opts = {}) {
  const { term, year, status, studentId, sortDirection = 'desc' } = opts;
  return fetchDocPage(INVOICES_TABLE, schoolId, {
    pageSize: opts.pageSize,
    cursor: opts.cursor,
    direction: opts.direction,
    filters: { term, academicYear: year != null ? String(year) : undefined, status, studentId },
    sortPath: 'document->>createdAt',
    sortDirection,
  });
}

export async function getInvoicesCount(schoolId, { term, year, status, studentId } = {}) {
  let q = db().from(INVOICES_TABLE).select('firestore_id', { count: 'exact', head: true }).eq('school_id', schoolId);
  if (term) q = q.eq('document->>term', term);
  if (year) q = q.eq('document->>academicYear', String(year));
  if (status) q = q.eq('document->>status', status);
  if (studentId) q = q.eq('document->>studentId', studentId);
  const { count, error } = await q;
  if (error) { console.warn('getInvoicesCount failed:', error); return null; }
  return count;
}

/* ============================================================
   PAGINATED TRANSACTION QUERIES
   ============================================================ */

export async function getFeeTransactionsPage(schoolId, opts = {}) {
  const { term, year, studentId, type, sortDirection = 'desc' } = opts;
  return fetchDocPage(FEE_TXNS_TABLE, schoolId, {
    pageSize: opts.pageSize,
    cursor: opts.cursor,
    direction: opts.direction,
    filters: { term, year: year != null ? String(year) : undefined, studentId, type },
    sortPath: 'document->>createdAt',
    sortDirection,
  });
}

/* ============================================================
   LEGACY (non-paginated) — kept for backwards compatibility
   ============================================================ */

export async function getStudents(schoolId, { level, cls, maxResults = 1000 } = {}) {
  const cacheKey = `students_${schoolId}_${level || 'all'}_${cls || 'all'}`;
  const cached = getMemory(cacheKey);
  if (cached) return cached;
  const roster = await getCachedStudentRoster(schoolId);
  if (roster) {
    const list = roster
      .filter((s) => (!level || s.level === level) && (!cls || s.class === cls))
      .sort((a, b) => (a.firstName || '').localeCompare(b.firstName || ''))
      .slice(0, maxResults);
    setMemory(cacheKey, list, 5 * 60 * 1000);
    return list;
  }
  let q = db().from(STUDENTS_TABLE).select('firestore_id, document').eq('school_id', schoolId).limit(maxResults);
  if (level) q = q.eq('document->>level', level);
  if (cls) q = q.eq('document->>class', cls);
  const { data, error } = await q;
  if (error) throw error;
  const list = (data || []).map(docToRow).sort((a, b) => (a.firstName || '').localeCompare(b.firstName || ''));
  setMemory(cacheKey, list, 5 * 60 * 1000);
  return list;
}

/* ---------- Helper: read a document row ---------- */
async function getDoc(table, id) {
  const { data, error } = await db()
    .from(table)
    .select('firestore_id, document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (error) throw error;
  return data ? docToRow(data) : null;
}

/* ---------- Helper: upsert a document row (merge semantics) ---------- */
async function upsertDoc(table, schoolId, id, document) {
  const { data: existing, error: readErr } = await db()
    .from(table)
    .select('document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (readErr) throw readErr;
  const merged = { ...(existing?.document || {}), ...document };
  const { error } = await db()
    .from(table)
    .upsert({
      source_project: SOURCE_PROJECT,
      firestore_id: id,
      school_id: schoolId,
      document: merged,
    }, { onConflict: 'source_project,firestore_id' });
  if (error) throw error;
  return { id, ...merged };
}

/* ---------- Idempotent transaction writer ---------- */
export async function postTransaction(schoolId, txn, opts = {}) {
  const idemKey = txn.idempotencyKey || makeIdempotencyKey(
    schoolId, txn.studentId, txn.amount,
    txn.paymentDate || new Date().toISOString().split('T')[0]
  );

  const existing = await getDoc(FEE_TXNS_TABLE, idemKey);
  if (existing) return { id: idemKey, alreadyExisted: true };

  const balanceId = makeBalanceId(txn.studentId, txn.term, txn.year);
  const current = (await getDoc(BALANCES_TABLE, balanceId)) || {
    studentId: txn.studentId, studentName: txn.studentName,
    admissionNumber: txn.admissionNumber, studentClass: txn.class,
    level: txn.level, term: txn.term, year: txn.year, schoolId,
    totalInvoiced: 0, totalPaid: 0, totalDiscount: 0, totalWaived: 0, balance: 0,
    status: 'no_invoice',
  };

  const isPayment = txn.type === 'payment' && (txn.status === 'completed' || txn.status === 'success');
  const deltaPaid = isPayment ? txn.amount
    : txn.type === 'refund' ? -txn.amount
    : txn.type === 'reversal' ? txn.amount : 0;
  const deltaDiscount = txn.type === 'discount' ? txn.amount : 0;
  const deltaWaived = txn.type === 'waiver' ? txn.amount : 0;

  const totalInvoiced = current.totalInvoiced || 0;
  const totalPaid = (current.totalPaid || 0) + deltaPaid;
  const totalDiscount = (current.totalDiscount || 0) + deltaDiscount;
  const totalWaived = (current.totalWaived || 0) + deltaWaived;
  const balance = totalInvoiced - totalPaid - totalDiscount - totalWaived;

  let status = 'pending';
  if (totalInvoiced === 0) status = 'no_invoice';
  else if (balance <= 0) status = 'paid';
  else if (totalPaid + totalDiscount + totalWaived > 0) status = 'partial';

  await upsertDoc(FEE_TXNS_TABLE, schoolId, idemKey, {
    ...txn, schoolId, idempotencyKey: idemKey,
    createdAt: nowIso(), voided: false, voidedAt: null, voidedBy: null, voidReason: null,
  });

  await upsertDoc(BALANCES_TABLE, schoolId, balanceId, {
    ...current, totalInvoiced, totalPaid, totalDiscount, totalWaived, balance, status,
    lastTransactionAt: nowIso(), updatedAt: nowIso(),
  });

  await upsertDoc(
    FEE_AUDIT_TABLE, schoolId,
    `audit_${idemKey}_${Date.now()}`,
    {
      schoolId, action: 'POST_TRANSACTION', transactionId: idemKey,
      studentId: txn.studentId, amount: txn.amount, type: txn.type,
      performedBy: opts.performedBy || txn.recordedBy || 'system',
      performedByName: opts.performedByName || txn.recordedByName || 'System',
      timestamp: nowIso(), ip: opts.ip || null,
    }
  );

  await reconcileStudentBalance(schoolId, txn.studentId, txn.term, txn.year);
  return { id: idemKey, alreadyExisted: false };
}

export async function voidTransaction(schoolId, txnId, reason, performedBy, performedByName) {
  const txn = await getDoc(FEE_TXNS_TABLE, txnId);
  if (!txn) throw new Error('Transaction not found');
  if (txn.voided) throw new Error('Already voided');

  await postTransaction(schoolId, {
    ...txn, amount: -Math.abs(txn.amount), type: 'reversal',
    description: `VOID: ${reason}`, reference: txn.reference,
    idempotencyKey: `${txnId}__VOID__${Date.now()}`,
    recordedBy: performedBy, recordedByName: performedByName, reversalOf: txnId,
  });

  await upsertDoc(FEE_TXNS_TABLE, schoolId, txnId, {
    voided: true, voidedAt: nowIso(), voidedBy: performedBy, voidReason: reason,
  });

  await reconcileStudentBalance(schoolId, txn.studentId, txn.term, txn.year);
  return { success: true };
}

/* ---------- Fee structures ---------- */
export async function getFeeStructure(schoolId, targetKey, year, term = 'all') {
  const withTerm = makeFeeStructureId(schoolId, targetKey, year, term);
  const found = await getDoc(FEE_STRUCTURES_TABLE, withTerm);
  if (found) return found;
  if (term && term !== 'all') {
    const fallback = await getDoc(FEE_STRUCTURES_TABLE, makeFeeStructureId(schoolId, targetKey, year, 'all'));
    if (fallback) return fallback;
  }
  return null;
}

export async function getFeeStructures(schoolId, { year, term } = {}) {
  let q = db().from(FEE_STRUCTURES_TABLE).select('firestore_id, document').eq('school_id', schoolId).limit(100);
  if (year) q = q.eq('document->>year', String(year));
  if (term && term !== 'all') q = q.eq('document->>term', term);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map(docToRow);
}

export async function upsertFeeStructure(schoolId, targetKey, year, structure, meta = {}, term = 'all') {
  const id = makeFeeStructureId(schoolId, targetKey, year, term);
  const items = (structure.items || []).map((i) => ({
    description: i.description || '',
    category: i.category || 'Tuition',
    amount: Number(i.amount) || 0,
    optional: Boolean(i.optional),
  }));
  const totalAmount = items.reduce((s, i) => s + i.amount, 0);
  const mandatoryAmount = items.filter((i) => !i.optional).reduce((s, i) => s + i.amount, 0);
  const optionalAmount = items.filter((i) => i.optional).reduce((s, i) => s + i.amount, 0);

  await upsertDoc(FEE_STRUCTURES_TABLE, schoolId, id, {
    schoolId, targetKey, targetType: structure.targetType || 'level',
    level: structure.level || (structure.targetType === 'level' ? targetKey : null),
    className: structure.className || (structure.targetType === 'class' ? targetKey : null),
    name: structure.name || targetKey, term: term || structure.term || 'all',
    year: Number(year), items, totalAmount, mandatoryAmount, optionalAmount,
    updatedBy: meta.updatedBy || '', updatedByName: meta.updatedByName || 'System',
    updatedAt: nowIso(),
  });
  return { id, totalAmount, mandatoryAmount, optionalAmount };
}

export async function deleteFeeStructure(schoolId, id) {
  const doc = await getDoc(FEE_STRUCTURES_TABLE, id);
  if (!doc) return { success: true };
  if (doc.schoolId !== schoolId) throw new Error('Unauthorized to delete this fee structure');
  const { error } = await db().from(FEE_STRUCTURES_TABLE).delete().eq('firestore_id', id);
  if (error) throw error;
  return { success: true };
}

/* ---------- Authoritative Balance Reconciliation ---------- */
export async function reconcileStudentBalance(schoolId, studentId, term, year) {
  const balanceId = makeBalanceId(studentId, term, year);

  const { data: invRows, error: invErr } = await db()
    .from(INVOICES_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .eq('document->>studentId', studentId)
    .eq('document->>term', term)
    .eq('document->>academicYear', String(year));
  if (invErr) throw invErr;

  const activeInvoices = (invRows || [])
    .map(docToRow)
    .filter((i) => i.status !== 'cancelled');

  const totalInvoiced = activeInvoices.reduce((s, i) => s + (Number(i.total) || 0), 0);

  const { data: txnRows, error: txnErr } = await db()
    .from(FEE_TXNS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .eq('document->>studentId', studentId)
    .eq('document->>term', term)
    .eq('document->>year', String(year));
  if (txnErr) throw txnErr;

  const activeTxns = (txnRows || [])
    .map(docToRow)
    .filter((t) => !t.voided);

  let totalPaid = 0, totalDiscount = 0, totalWaived = 0;
  for (const t of activeTxns) {
    const amt = Number(t.amount) || 0;
    if (t.type === 'payment' && (t.status === 'completed' || t.status === 'success')) totalPaid += amt;
    else if (t.type === 'refund') totalPaid -= amt;
    else if (t.type === 'discount') totalDiscount += amt;
    else if (t.type === 'waiver') totalWaived += amt;
    else if (t.type === 'reversal') totalPaid += amt;
  }

  let remainingPool = totalPaid;
  for (const inv of activeInvoices) {
    const invTotal = Number(inv.total) || 0;
    const paidForInv = Math.max(0, Math.min(remainingPool, invTotal));
    remainingPool -= paidForInv;
    const remainingBal = Math.max(0, invTotal - paidForInv);
    const invStatus = remainingBal <= 0 && invTotal > 0 ? 'paid'
      : paidForInv > 0 ? 'partial' : 'pending';

    await upsertDoc(INVOICES_TABLE, schoolId, inv.id, {
      paidAmount: paidForInv,
      remainingBalance: remainingBal,
      status: invStatus,
      updatedAt: nowIso(),
      ...(invStatus === 'paid' && !inv.paidAt ? { paidAt: nowIso() } : {}),
    });
  }

  const balance = totalInvoiced - totalPaid - totalDiscount - totalWaived;
  let status = 'pending';
  if (totalInvoiced === 0) status = 'no_invoice';
  else if (balance <= 0) status = 'paid';
  else if (totalPaid + totalDiscount + totalWaived > 0) status = 'partial';

  const updated = {
    schoolId, studentId, term, year: Number(year),
    totalInvoiced, totalPaid, totalDiscount, totalWaived, balance, status,
    lastReconciledAt: nowIso(), updatedAt: nowIso(),
  };
  await upsertDoc(BALANCES_TABLE, schoolId, balanceId, updated);
  return { id: balanceId, ...updated };
}

/* ---------- Invoices (batch) ---------- */
export async function createInvoicesBatch(schoolId, entries, meta) {
  if (!entries?.length) return { count: 0 };
  if (entries.length > 250) {
    let count = 0;
    const stamp = Date.now();
    const prepared = entries.map((e, i) => ({ ...e, suffix: e.suffix || `${stamp}_${i}` }));
    for (let i = 0; i < prepared.length; i += 250) {
      const res = await createInvoicesBatch(schoolId, prepared.slice(i, i + 250), meta);
      count += res.count;
    }
    return { count };
  }

  const stamp = Date.now();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const suffix = entry.suffix || `${stamp}_${i}`;
    const id = makeInvoiceId(schoolId, entry.studentId, entry.term, entry.academicYear, suffix);
    await upsertDoc(INVOICES_TABLE, schoolId, id, {
      invoiceNumber: entry.invoiceNumber, studentId: entry.studentId,
      studentName: entry.studentName, studentClass: entry.studentClass,
      studentLevel: entry.studentLevel, admissionNumber: entry.admissionNumber,
      items: (entry.items || []).map((i) => ({
        description: i.description || '', amount: i.amount || 0,
        quantity: i.quantity || 1, unitPrice: i.unitPrice || i.amount || 0,
      })),
      subtotal: entry.subtotal || 0, tax: entry.tax || 0, discount: entry.discount || 0,
      total: entry.total || 0, paidAmount: 0, remainingBalance: entry.total || 0,
      term: entry.term, academicYear: String(entry.academicYear), dueDate: entry.dueDate,
      status: 'pending', notes: entry.notes || '', payments: [], schoolId,
      createdBy: meta.createdBy || '', createdByName: meta.createdByName || '',
      createdAt: nowIso(), updatedAt: nowIso(),
    });
  }

  setMemory(`inv_${schoolId}_all_all_all_all`, null, 0);
  return { count: entries.length };
}

export async function cancelInvoice(schoolId, invoiceId, reason, performedBy, performedByName) {
  const invoice = await getDoc(INVOICES_TABLE, invoiceId);
  if (!invoice) throw new Error('Invoice not found');
  if (invoice.status === 'cancelled') throw new Error('Invoice already cancelled');

  await upsertDoc(INVOICES_TABLE, schoolId, invoiceId, {
    status: 'cancelled', cancelledAt: nowIso(), cancelledBy: performedBy,
    cancelledByName: performedByName, cancelReason: reason, updatedAt: nowIso(),
  });

  await reconcileStudentBalance(schoolId, invoice.studentId, invoice.term, invoice.academicYear);
  return { success: true };
}

/* ---------- Legacy queries ---------- */
export async function getInvoices(schoolId, { term, year, status, studentId, maxResults = 500 } = {}) {
  let q = db().from(INVOICES_TABLE).select('firestore_id, document').eq('school_id', schoolId).limit(maxResults);
  if (term) q = q.eq('document->>term', term);
  if (year) q = q.eq('document->>academicYear', String(year));
  if (status) q = q.eq('document->>status', status);
  if (studentId) q = q.eq('document->>studentId', studentId);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map(docToRow).sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function getFeeTransactions(schoolId, { term, year, studentId, maxResults = 500 } = {}) {
  let q = db().from(FEE_TXNS_TABLE).select('firestore_id, document').eq('school_id', schoolId).limit(maxResults);
  if (term) q = q.eq('document->>term', term);
  if (year) q = q.eq('document->>year', String(year));
  if (studentId) q = q.eq('document->>studentId', studentId);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map(docToRow).sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function getStudentBalance(studentId, term, year) {
  const id = makeBalanceId(studentId, term, year);
  return getDoc(BALANCES_TABLE, id);
}

export async function getBalancesForSchool(schoolId, term, year, { level, cls, maxResults = 1000 } = {}) {
  let q = db().from(BALANCES_TABLE).select('firestore_id, document').eq('school_id', schoolId).limit(maxResults);
  if (term) q = q.eq('document->>term', term);
  if (year) q = q.eq('document->>year', String(year));
  if (level) q = q.eq('document->>level', level);
  if (cls) q = q.eq('document->>studentClass', cls);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map(docToRow).sort((a, b) =>
    String(a.studentName || '').localeCompare(String(b.studentName || '')));
}

/* ---------- Aging report ---------- */
export function computeAging(invoices, asOf = new Date()) {
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, d90plus: 0 };
  for (const inv of invoices) {
    if (inv.status === 'paid' || inv.status === 'cancelled') continue;
    const due = inv.dueDate ? new Date(inv.dueDate) : null;
    const remaining = inv.remainingBalance || (inv.total - (inv.paidAmount || 0));
    if (!due || due >= asOf) { buckets.current += remaining; continue; }
    const days = Math.floor((asOf - due) / 86400000);
    if (days <= 30) buckets.d30 += remaining;
    else if (days <= 60) buckets.d60 += remaining;
    else if (days <= 90) buckets.d90 += remaining;
    else buckets.d90plus += remaining;
  }
  return buckets;
}

/* ---------- Daily collections ---------- */
export async function getDailyCollections(schoolId, date) {
  const start = new Date(date); start.setHours(0, 0, 0, 0);
  const end = new Date(date); end.setHours(23, 59, 59, 999);

  const { data, error } = await db()
    .from(FEE_TXNS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .eq('document->>type', 'payment')
    .gte('document->>createdAt', start.toISOString())
    .lte('document->>createdAt', end.toISOString());
  if (error) throw error;

  const txns = (data || []).map(docToRow);
  const total = txns.reduce((s, t) => s + (t.amount || 0), 0);
  const byMethod = txns.reduce((acc, t) => {
    acc[t.paymentMethod] = (acc[t.paymentMethod] || 0) + t.amount;
    return acc;
  }, {});
  return { total, count: txns.length, byMethod, transactions: txns };
}

/* ---------- Term locking ---------- */
export async function isTermLocked(schoolId, term, year) {
  const id = `${slug(schoolId)}__${slug(term)}__${slug(year)}`;
  const doc = await getDoc(TERM_LOCKS_TABLE, id);
  return doc?.locked === true;
}

export async function lockTerm(schoolId, term, year, performedBy, performedByName) {
  const id = `${slug(schoolId)}__${slug(term)}__${slug(year)}`;
  await upsertDoc(TERM_LOCKS_TABLE, schoolId, id, {
    schoolId, term, year: Number(year), locked: true,
    lockedBy: performedBy, lockedByName: performedByName, lockedAt: nowIso(),
  });
}

/* ---------- Student lookup ---------- */
export async function findStudentByAdmission(schoolId, admissionNumber) {
  return getStudentByAdmission(schoolId, admissionNumber);
}

export async function getSchoolData(schoolId) {
  const cacheKey = `school_${schoolId}`;
  const cached = getMemory(cacheKey);
  if (cached) return cached;
  const doc = await getDoc(SCHOOLS_TABLE, schoolId);
  if (!doc) return null;
  setMemory(cacheKey, doc, 30 * 60 * 1000);
  return doc;
}

export async function getInvoiceSummary(_schoolId, _term, _year) {
  // Optional collection that may not exist — returns null to match old behaviour.
  return null;
}

/* ============================================================
   LIVE STUDENT SEARCH
   ============================================================ */

export async function searchStudentsLive(schoolId, searchTerm, opts = {}) {
  const { limit: maxResults = 15, level, cls, admissionFirst = false, matchType } = opts;
  const term = String(searchTerm || '').trim();
  if (!schoolId || term.length < 2) return [];

  const normalizedUpper = normalizeAdmissionNumber(term);
  const admissionPrefixes = [...new Set([normalizedUpper, term.toUpperCase()])];
  const cachedRoster = await getCachedStudentRoster(schoolId);

  const matchesName = (student) =>
    [student.firstName, student.lastName].some(
      (name) => String(name || '').toLowerCase().startsWith(term.toLowerCase())
    );
  const matchesAdmission = (student) => {
    const adm = normalizeAdmissionNumber(student.admissionNumber || student.studentId || '');
    return admissionPrefixes.some((p) => adm.startsWith(p));
  };

  if (cachedRoster) {
    const matches = cachedRoster.filter((s) => {
      if ((level && s.level !== level) || (cls && s.class !== cls)) return false;
      return (matchType !== 'name' && matchesAdmission(s))
        || (matchType !== 'admission' && matchesName(s));
    });
    matches.sort((a, b) => {
      if (admissionFirst) {
        const aMatch = matchesAdmission(a), bMatch = matchesAdmission(b);
        if (aMatch !== bMatch) return aMatch ? -1 : 1;
      }
      return String(a.firstName || '').localeCompare(String(b.firstName || ''));
    });
    return matches.slice(0, maxResults);
  }

  const { data, error } = await db()
    .from(STUDENTS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId)
    .limit(500);
  if (error) throw error;

  const all = (data || []).map(docToRow);
  const matches = all.filter((s) => {
    if ((level && s.level !== level) || (cls && s.class !== cls)) return false;
    return (matchType !== 'name' && matchesAdmission(s))
      || (matchType !== 'admission' && matchesName(s));
  });
  matches.sort((a, b) => {
    if (admissionFirst) {
      const aMatch = matchesAdmission(a), bMatch = matchesAdmission(b);
      if (aMatch !== bMatch) return aMatch ? -1 : 1;
    }
    return String(a.firstName || '').localeCompare(String(b.firstName || ''));
  });
  return matches.slice(0, maxResults);
}

export async function getStudentByAdmission(schoolId, admissionNumber) {
  if (!schoolId || !admissionNumber) return null;
  const normalized = normalizeAdmissionNumber(admissionNumber);
  const candidates = [...new Set([normalized, String(admissionNumber).trim().toUpperCase()])];
  const roster = await getCachedStudentRoster(schoolId);
  if (roster) {
    return roster.find((s) => candidates.includes(
      normalizeAdmissionNumber(s.admissionNumber || s.studentId || '')
    )) || null;
  }
  const { data, error } = await db()
    .from(STUDENTS_TABLE)
    .select('firestore_id, document')
    .eq('school_id', schoolId);
  if (error) throw error;
  const list = (data || []).map(docToRow);
  return list.find((s) => candidates.includes(
    normalizeAdmissionNumber(s.admissionNumber || s.studentId || '')
  )) || null;
}
