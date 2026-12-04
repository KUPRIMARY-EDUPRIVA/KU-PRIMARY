// src/services/auditService.js
import { getSupabaseClient } from './supabaseAuth';

/* ============================================================
   Constants (unchanged)
   ============================================================ */

export const AUDIT_ACTIONS = Object.freeze({
  LOGIN: 'LOGIN',
  LOGOUT: 'LOGOUT',
  LOGIN_FAILED: 'LOGIN_FAILED',
  PASSWORD_RESET: 'PASSWORD_RESET',
  STUDENT_CREATED: 'STUDENT_CREATED',
  STUDENT_UPDATED: 'STUDENT_UPDATED',
  STUDENT_ARCHIVED: 'STUDENT_ARCHIVED',
  STUDENT_RESTORED: 'STUDENT_RESTORED',
  STUDENT_PROMOTED: 'STUDENT_PROMOTED',
  STUDENT_REPEATED: 'STUDENT_REPEATED',
  STUDENT_TRANSFERRED: 'STUDENT_TRANSFERRED',
  STUDENT_GRADUATED: 'STUDENT_GRADUATED',
  STUDENT_YEAR_END_ROLLED_BACK: 'STUDENT_YEAR_END_ROLLED_BACK',
  STUDENTS_IMPORTED: 'STUDENTS_IMPORTED',
  TEACHER_CREATED: 'TEACHER_CREATED',
  TEACHER_UPDATED: 'TEACHER_UPDATED',
  TEACHER_ARCHIVED: 'TEACHER_ARCHIVED',
  SCORES_SAVED: 'SCORES_SAVED',
  SCORES_PUBLISHED: 'SCORES_PUBLISHED',
  SCORES_IMPORTED: 'SCORES_IMPORTED',
  LEVEL_ENTRY_OPENED: 'LEVEL_ENTRY_OPENED',
  LEVEL_ENTRY_CLOSED: 'LEVEL_ENTRY_CLOSED',
  FEE_PAYMENT: 'FEE_PAYMENT',
  FEE_INVOICE_CREATED: 'FEE_INVOICE_CREATED',
  FEE_INVOICE_VOIDED: 'FEE_INVOICE_VOIDED',
  SCHOOL_SETTINGS_UPDATED: 'SCHOOL_SETTINGS_UPDATED',
  SUBSCRIPTION_UPDATED: 'SUBSCRIPTION_UPDATED',
  OTHER: 'OTHER',
});

export const ACTION_CATEGORY = Object.freeze({
  LOGIN: 'auth', LOGOUT: 'auth', LOGIN_FAILED: 'auth', PASSWORD_RESET: 'auth',
  STUDENT_CREATED: 'students', STUDENT_UPDATED: 'students', STUDENT_ARCHIVED: 'students',
  STUDENT_RESTORED: 'students', STUDENT_PROMOTED: 'students', STUDENTS_IMPORTED: 'students',
  STUDENT_REPEATED: 'students', STUDENT_TRANSFERRED: 'students',
  STUDENT_GRADUATED: 'students', STUDENT_YEAR_END_ROLLED_BACK: 'students',
  TEACHER_CREATED: 'teachers', TEACHER_UPDATED: 'teachers', TEACHER_ARCHIVED: 'teachers',
  SCORES_SAVED: 'results', SCORES_PUBLISHED: 'results', SCORES_IMPORTED: 'results',
  LEVEL_ENTRY_OPENED: 'results', LEVEL_ENTRY_CLOSED: 'results',
  FEE_PAYMENT: 'finance', FEE_INVOICE_CREATED: 'finance', FEE_INVOICE_VOIDED: 'finance',
  INVOICES_CREATED: 'finance',
  SCHOOL_SETTINGS_UPDATED: 'settings', SUBSCRIPTION_UPDATED: 'settings',
  OTHER: 'other',
});

export const categoryForAction = (action) => ACTION_CATEGORY[action] || 'other';

/* ============================================================
   Internal helpers (unchanged)
   ============================================================ */

const MAX_DETAIL_LENGTH = 500;
const MAX_ACTION_LENGTH = 80;

function sanitize(value, maxLen) {
  if (value == null) return '';
  const str = String(value).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function resolveDisplayName(user) {
  if (!user) return 'System';
  return (
    user.fullName ||
    [user.firstName, user.lastName].filter(Boolean).join(' ') ||
    user.displayName ||
    user.email ||
    user.uid ||
    'System'
  );
}

function millisOf(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  const n = new Date(ts).getTime();
  return Number.isFinite(n) ? n : 0;
}

/* ============================================================
   Supabase-backed implementation
   ============================================================ */

const AUDIT_TABLE = 'firebase_migration_audit_logs';

export const AuditLogService = {
  /**
   * Write an audit entry. Never throws. Supports both legacy and
   * new call signatures (detected by the 2nd argument's shape).
   */
  async logAction(a, b, c, d = {}) {
    let schoolId, user, action, entityId, details;

    if (typeof b === 'object' && b !== null) {
      // Legacy: (schoolId, user, action, details)
      schoolId = a;
      user = b;
      action = c;
      details = typeof d === 'string' ? { message: d } : (d || {});
      entityId = details?.entityId || '';
    } else {
      // New: (userId, action, entityId, details)
      user = { uid: a };
      action = b;
      entityId = c;
      details = d || {};
      schoolId = details?.schoolId || user?.schoolId || 'global';
    }

    const payload = {
      schoolId: schoolId || 'global',
      userId: user?.uid || 'system',
      userName: sanitize(resolveDisplayName(user), 120),
      userEmail: sanitize(user?.email || '', 160),
      userRole: sanitize(user?.role || 'admin', 40),
      action: sanitize(action || AUDIT_ACTIONS.OTHER, MAX_ACTION_LENGTH),
      entityId: sanitize(entityId || '', 120),
      details: sanitize(
        typeof details === 'string'
          ? details
          : details?.message
            || details?.details
            || Object.entries(details || {})
              .filter(([key]) => !['entityId', 'schoolId'].includes(key))
              .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
              .join(', '),
        MAX_DETAIL_LENGTH
      ),
      meta: typeof details === 'object' && details !== null
        ? Object.fromEntries(
            Object.entries(details)
              .filter(([k]) => !['message', 'details', 'entityId', 'schoolId'].includes(k))
              .slice(0, 12)
          )
        : {},
      timestamp: new Date().toISOString(),
    };

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      // firestore_id must be unique — generate a stable one
      const firestoreId = `log_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

      const { error } = await supabase.from(AUDIT_TABLE).insert({
        source_project: 'ku',                 // ← change to 'kiwanja' if needed
        firestore_id: firestoreId,
        school_id: schoolId || 'global',
        document: payload,
      });

      if (error) throw error;
      return true;
    } catch (error) {
      console.error('[AuditLogService] failed to write log:', {
        action: payload.action,
        error,
      });
      return false;
    }
  },

  /**
   * Fetch a page of audit logs for a school, sorted by timestamp desc.
   * Cursor is the *timestamp* of the last item of the previous page —
   * we use it to skip past rows already returned.
   */
  async listForSchool(schoolId, opts = {}) {
    const pageSize = Math.min(Math.max(opts.pageSize || 100, 1), 500);
    if (!schoolId) return { items: [], nextCursor: null, hasMore: false };

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      let query = supabase
        .from(AUDIT_TABLE)
        .select('firestore_id, document')
        .eq('school_id', schoolId)
        .order('document->>timestamp', { ascending: false })
        .limit(pageSize + 1);

      // If a cursor (ISO timestamp) is provided, fetch items strictly older
      if (opts.cursor) {
        query = query.lt('document->>timestamp', opts.cursor);
      }

      const { data, error } = await query;
      if (error) throw error;

      const rows = data || [];
      const hasMore = rows.length > pageSize;
      const slice = rows.slice(0, pageSize);

      const items = slice.map((row) => {
        const doc = row.document || {};
        return {
          id: row.firestore_id,
          ...doc,
        };
      });

      const nextCursor = hasMore && items.length
        ? items[items.length - 1].timestamp
        : null;

      return { items, nextCursor, hasMore };
    } catch (err) {
      console.error('[AuditLogService] listForSchool failed:', err);
      throw err;
    }
  },

  /**
   * Fetch every log for a school up to a hard cap (default 500),
   * sorted desc by timestamp. Used by the AuditLogs page for
   * in-memory filtering.
   */
  async listAllForSchool(schoolId, cap = 500) {
    const all = [];
    let cursor = null;
    let safety = 0;
    while (all.length < cap && safety < 10) {
      // eslint-disable-next-line no-await-in-loop
      const { items, nextCursor, hasMore } = await this.listForSchool(schoolId, {
        pageSize: Math.min(200, cap - all.length),
        cursor,
      });
      all.push(...items);
      if (!hasMore || !nextCursor) break;
      cursor = nextCursor;
      safety += 1;
    }
    return all
      .sort((a, b) => millisOf(b.timestamp) - millisOf(a.timestamp))
      .slice(0, cap);
  },
};

/* ============================================================
   Misc exports (unchanged public API)
   ============================================================ */

export function formatAuditTimestamp(ts) {
  if (!ts) return '—';
  try {
    if (typeof ts.toDate === 'function') return ts.toDate().toLocaleString();
    if (ts instanceof Date) return ts.toLocaleString();
    const d = new Date(ts);
    return Number.isFinite(d.getTime()) ? d.toLocaleString() : '—';
  } catch {
    return '—';
  }
}

export const logAuditAction = (schoolId, user, action, details) =>
  AuditLogService.logAction(schoolId, user, action, details);
