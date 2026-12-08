// src/services/firestore.js
import { normalizeAdmissionNumber } from './admissionNumberService';
import {
    makeScoreId,
    makeAssessmentConfigId,
    makePaperConfigId,
} from '../utils/scoreId';
import {
    withMemoryCache, getMemory, setMemory, idbGet, idbSet,
} from './cache';
import { computeScorePercentage } from '../utils/constants';
import { getSupabaseClient } from './supabaseAuth';

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const ASSESSMENT_CONFIGS_TABLE = 'edupriva_assessment_configs';
const PAPER_CONFIGS_TABLE = 'edupriva_paper_configs';
const STUDENTS_TABLE = 'edupriva_students';
const SCORES_TABLE = 'edupriva_student_scores';
const CLASS_SUMMARIES_TABLE = 'edupriva_class_summaries';
const SOURCE_PROJECT = 'ku';

// ─────────────────────────────────────────────────────────────
// Cache plumbing (unchanged from original)
// ─────────────────────────────────────────────────────────────
const pendingReads = new Map();
const readVersions = new Map();
const knownReadKeys = new Set();

async function readCached(cacheKey, ttlMs, fetcher) {
    knownReadKeys.add(cacheKey);
    const cached = getMemory(cacheKey);
    if (cached !== null && cached !== undefined) return cached;
    if (pendingReads.has(cacheKey)) return pendingReads.get(cacheKey);

    const version = readVersions.get(cacheKey) || 0;
    const request = (async () => {
        const value = await fetcher();
        if ((readVersions.get(cacheKey) || 0) === version) setMemory(cacheKey, value, ttlMs);
        return value;
    })();
    pendingReads.set(cacheKey, request);
    try {
        return await request;
    } finally {
        if (pendingReads.get(cacheKey) === request) pendingReads.delete(cacheKey);
    }
}

function invalidateRead(cacheKey) {
    readVersions.set(cacheKey, (readVersions.get(cacheKey) || 0) + 1);
    pendingReads.delete(cacheKey);
    setMemory(cacheKey, null, 0);
}

function invalidateReadsForPrefix(prefix) {
    knownReadKeys.forEach((cacheKey) => {
        if (cacheKey.startsWith(prefix)) invalidateRead(cacheKey);
    });
}

function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

function flattenRow(row) {
    return { id: row.firestore_id, ...(row.document || {}) };
}

// ============================================================
// TENANT GUARD
// ============================================================
export function requireSchoolId(userData) {
    const schoolId = userData?.schoolId;
    if (!schoolId) {
        throw new Error('School context missing. Please re-login.');
    }
    return schoolId;
}

// ============================================================
// ASSESSMENT CONFIGS
// ============================================================
export async function getAssessmentConfigs(schoolId, { level, cls, subject } = {}) {
    const cacheKey = `configs_${schoolId}_${level || 'all'}_${cls || 'all'}_${subject || 'all'}`;
    return readCached(cacheKey, 30 * 60 * 1000, async () => {
        const supabase = requireClient();
        let q = supabase
            .from(ASSESSMENT_CONFIGS_TABLE)
            .select('firestore_id, document')
            .eq('school_id', schoolId);
        if (level) q = q.eq('document->>level', level);
        if (cls) q = q.eq('document->>class', cls);
        if (subject) q = q.eq('document->>subject', subject);

        const { data, error } = await q;
        if (error) throw error;
        return (data || []).map(flattenRow);
    });
}

export async function saveAssessmentConfig(
    schoolId,
    { level, cls, subject, assessmentType, term, deadline, createdBy }
) {
    const id = makeAssessmentConfigId(schoolId, level, cls, subject, assessmentType, term);
    const supabase = requireClient();
    const now = new Date().toISOString();

    const { data: existing } = await supabase
        .from(ASSESSMENT_CONFIGS_TABLE)
        .select('document')
        .eq('firestore_id', id)
        .maybeSingle();

    const merged = {
        ...(existing?.document || {}),
        schoolId,
        level,
        class: cls,
        subject,
        assessmentType,
        term,
        deadline:
            deadline instanceof Date ? deadline.toISOString() : deadline,
        createdBy: createdBy || '',
        createdAt: existing?.document?.createdAt || now,
        isActive: true,
        updatedAt: now,
    };

    const { error } = await supabase
        .from(ASSESSMENT_CONFIGS_TABLE)
        .upsert(
            {
                source_project: SOURCE_PROJECT,
                firestore_id: id,
                school_id: schoolId,
                document: merged,
            },
            { onConflict: 'source_project,firestore_id' }
        );
    if (error) throw error;

    invalidateReadsForPrefix(`configs_${schoolId}_`);
    return id;
}

// ============================================================
// PAPER CONFIGS — multi-paper subject support
// ============================================================
export async function getPaperConfig(schoolId, level, subject) {
    if (!schoolId || !level || !subject) return { papers: [] };

    const cacheKey = `papercfg_${schoolId}_${level}_${subject}`;
    return readCached(cacheKey, 10 * 60 * 1000, async () => {
        const id = makePaperConfigId(schoolId, level, subject);
        const supabase = requireClient();
        const { data, error } = await supabase
            .from(PAPER_CONFIGS_TABLE)
            .select('document')
            .eq('firestore_id', id)
            .maybeSingle();
        if (error) throw error;
        if (!data?.document) return { papers: [] };
        return { papers: Array.isArray(data.document.papers) ? data.document.papers : [] };
    });
}

export async function getAllPaperConfigsForLevel(schoolId, level) {
    const supabase = requireClient();
    const { data, error } = await supabase
        .from(PAPER_CONFIGS_TABLE)
        .select('firestore_id, document')
        .eq('school_id', schoolId)
        .eq('document->>level', level);
    if (error) throw error;

    const out = {};
    (data || []).forEach((row) => {
        const d = row.document || {};
        if (!d.subject) return;
        out[d.subject] = {
            papers: d.papers || [],
            showBranchesOnReport: !!d.showBranchesOnReport,
        };
    });
    return out;
}

export async function savePaperConfig(schoolId, level, subject, papers, userId, options = {}) {
    const { showBranchesOnReport = false } = options;
    const id = `${schoolId}_${level}_${subject}`.replace(/[^\w-]/g, '_');
    const supabase = requireClient();
    const now = new Date().toISOString();

    const { data: existing } = await supabase
        .from(PAPER_CONFIGS_TABLE)
        .select('document')
        .eq('firestore_id', id)
        .maybeSingle();

    const merged = {
        ...(existing?.document || {}),
        schoolId,
        level,
        subject,
        papers: (papers || []).map((p) => ({
            name: p.name,
            maxScore: Number(p.maxScore) || 100,
            weight: Number(p.weight) || 0,
        })),
        showBranchesOnReport: !!showBranchesOnReport,
        updatedBy: userId || '',
        updatedAt: now,
    };

    const { error } = await supabase
        .from(PAPER_CONFIGS_TABLE)
        .upsert(
            {
                source_project: SOURCE_PROJECT,
                firestore_id: id,
                school_id: schoolId,
                document: merged,
            },
            { onConflict: 'source_project,firestore_id' }
        );
    if (error) throw error;

    invalidateRead(`papercfg_${schoolId}_${level}_${subject}`);
}

// ============================================================
// STUDENTS
// ============================================================
export async function getStudents(schoolId, level, cls, { maxResults = 500 } = {}) {
    const supabase = requireClient();
    let q = supabase
        .from(STUDENTS_TABLE)
        .select('firestore_id, document')
        .eq('school_id', schoolId)
        .eq('document->>level', level)
        .eq('document->>class', cls)
        .limit(maxResults);

    const { data, error } = await q;
    if (error) throw error;

    const students = (data || []).map(flattenRow);
    // Sort by firstName client-side to preserve old orderBy('firstName')
    students.sort((a, b) =>
        String(a.firstName || '').localeCompare(String(b.firstName || ''))
    );
    return students;
}

/**
 * subscribeStudentsPage — onSnapshot replaced by polling.
 * Returns an unsubscribe function identical to onSnapshot's contract.
 */
export function subscribeStudentsPage(schoolId, level, cls, pageSize = 10, callback) {
    const supabase = requireClient();
    let cancelled = false;

    const fetchOnce = async () => {
        try {
            const { data, error } = await supabase
                .from(STUDENTS_TABLE)
                .select('firestore_id, document')
                .eq('school_id', schoolId)
                .eq('document->>level', level)
                .eq('document->>class', cls)
                .limit(pageSize);

            if (error || cancelled) return;
            const list = (data || []).map(flattenRow);
            list.sort((a, b) =>
                String(a.firstName || '').localeCompare(String(b.firstName || ''))
            );
            callback(list);
        } catch (err) {
            console.warn('[subscribeStudentsPage] poll failed:', err.message);
        }
    };

    fetchOnce();
    const interval = setInterval(fetchOnce, 30000);

    // Unsubscribe function — matches onSnapshot's contract
    return () => {
        cancelled = true;
        clearInterval(interval);
    };
}

// ============================================================
// SCORES
// ============================================================
export async function getScores(schoolId, level, cls, subject, term, assessmentType) {
    const cacheKey = `scores_${schoolId}_${level}_${cls}_${subject}_${term}_${assessmentType}`;
    return readCached(cacheKey, 2 * 60 * 1000, async () => {
        const supabase = requireClient();
        const { data, error } = await supabase
            .from(SCORES_TABLE)
            .select('firestore_id, document')
            .eq('school_id', schoolId)
            .eq('document->>level', level)
            .eq('document->>class', cls)
            .eq('document->>subject', subject)
            .eq('document->>term', term)
            .eq('document->>assessmentType', assessmentType);
        if (error) throw error;

        const scores = {};
        (data || []).forEach((row) => {
            const doc = row.document || {};
            const enriched = {
                id: row.firestore_id,
                ...doc,
                computedPercentage:
                    doc.computedPercentage != null
                        ? doc.computedPercentage
                        : computeScorePercentage(doc),
            };
            if (!scores[doc.studentId]) scores[doc.studentId] = [];
            scores[doc.studentId].push(enriched);
        });
        return scores;
    });
}

/**
 * Normalise a raw entry into the storage payload.
 * Accepts either:
 *   { studentId, score, maxScore? }                -> single score
 *   { studentId, papers: { 'P1': {...}, ... } }    -> multi-paper
 */
function normalizeScoreEntry(entry) {
    const { studentId } = entry;

    if (entry.papers && typeof entry.papers === 'object' && Object.keys(entry.papers).length > 0) {
        const cleaned = {};
        let weighted = 0;
        let weightSum = 0;
        let valid = 0;

        Object.entries(entry.papers).forEach(([name, p]) => {
            const score = Number(p?.score);
            const max = Number(p?.max ?? p?.maxScore);
            const weight = Number(p?.weight) || 0;
            const hasValue = Number.isFinite(score);
            cleaned[name] = {
                score: hasValue ? score : null,
                max: Number.isFinite(max) && max > 0 ? max : 100,
                weight,
            };
            if (hasValue && cleaned[name].max > 0) {
                const raw = (score / cleaned[name].max) * 100;
                weighted += raw * (weight / 100);
                weightSum += weight;
                valid++;
            }
        });

        let computed = null;
        if (valid > 0) {
            computed =
                weightSum > 0 && Math.abs(weightSum - 100) > 0.01
                    ? Math.round((weighted / weightSum) * 100)
                    : Math.round(weighted);
        }

        return {
            studentId,
            papers: cleaned,
            score: computed,
            maxScore: 100,
            computedPercentage: computed,
        };
    }

    const score = Number(entry.score);
    const maxScore = Number(entry.maxScore) > 0 ? Number(entry.maxScore) : 100;
    if (!Number.isFinite(score)) {
        return { studentId, score: null, maxScore, computedPercentage: null };
    }
    const computed = Math.round((score / maxScore) * 100);
    return { studentId, score, maxScore, computedPercentage: computed };
}

export async function saveScoresBatch(
    schoolId, level, cls, subject, term, assessmentType,
    entries, teacherMeta = {}
) {
    if (!entries || entries.length === 0) return { count: 0 };
    if (entries.length > 500) throw new Error('Batch exceeds 500 operations');

    const supabase = requireClient();
    const now = new Date().toISOString();
    const rows = [];

    for (const raw of entries) {
        const norm = normalizeScoreEntry(raw);
        if (norm.score == null && !norm.papers) continue;

        const id = makeScoreId(norm.studentId, subject, term, assessmentType);

        // Read existing so we don't clobber createdAt
        const { data: existing } = await supabase
            .from(SCORES_TABLE)
            .select('document')
            .eq('firestore_id', id)
            .maybeSingle();

        const merged = {
            ...(existing?.document || {}),
            studentId: norm.studentId,
            schoolId,
            level,
            class: cls,
            subject,
            term,
            assessmentType,
            score: norm.score,
            maxScore: norm.maxScore,
            computedPercentage: norm.computedPercentage,
            teacherId: teacherMeta.teacherId || '',
            teacherName: teacherMeta.teacherName || '',
            status: 'pending',
            papers: norm.papers || null,
            recordedAt: existing?.document?.recordedAt || now,
            updatedAt: now,
        };

        rows.push({
            source_project: SOURCE_PROJECT,
            firestore_id: id,
            school_id: schoolId,
            document: merged,
        });
    }

    if (rows.length === 0) return { count: 0 };

    const { error } = await supabase
        .from(SCORES_TABLE)
        .upsert(rows, { onConflict: 'source_project,firestore_id' });
    if (error) throw error;

    invalidateRead(`scores_${schoolId}_${level}_${cls}_${subject}_${term}_${assessmentType}`);
    return { count: entries.length };
}

export async function publishScoresBatch(
    schoolId, level, cls, subject, term, assessmentType, studentIds
) {
    const supabase = requireClient();
    const now = new Date().toISOString();

    const ids = studentIds.map((studentId) =>
        makeScoreId(studentId, subject, term, assessmentType)
    );

    const { data, error } = await supabase
        .from(SCORES_TABLE)
        .select('firestore_id, document')
        .in('firestore_id', ids);
    if (error) throw error;

    const rows = (data || []).map((row) => {
        const merged = {
            ...(row.document || {}),
            status: 'published',
            publishedAt: now,
            updatedAt: now,
        };
        return {
            source_project: SOURCE_PROJECT,
            firestore_id: row.firestore_id,
            school_id: schoolId,
            document: merged,
        };
    });

    if (rows.length > 0) {
        const { error: upErr } = await supabase
            .from(SCORES_TABLE)
            .upsert(rows, { onConflict: 'source_project,firestore_id' });
        if (upErr) throw upErr;
    }

    invalidateRead(`scores_${schoolId}_${level}_${cls}_${subject}_${term}_${assessmentType}`);
}

// ============================================================
// CLASS SUMMARIES
// ============================================================
export async function getClassSummary(schoolId, level, cls, subject, term) {
    const cacheKey = `summary_${schoolId}_${level}_${cls}_${subject}_${term}`;
    return readCached(cacheKey, 5 * 60 * 1000, async () => {
        const id = `${schoolId}__${level}__${cls}__${subject}__${term}`.replace(/\s+/g, '_');
        const supabase = requireClient();
        const { data, error } = await supabase
            .from(CLASS_SUMMARIES_TABLE)
            .select('document')
            .eq('firestore_id', id)
            .maybeSingle();
        if (error) return null;
        return data?.document || null;
    });
}

// ============================================================
// TENANT-SAFE STUDENT FETCH
// ============================================================
export async function findStudentByAdmission(schoolId, level, cls, admissionNumber) {
    const normalized = normalizeAdmissionNumber(admissionNumber);
    const candidates = [...new Set([
        normalized,
        String(admissionNumber ?? '').trim().toUpperCase(),
    ])];

    const supabase = requireClient();

    for (const candidate of candidates) {
        for (const field of ['admissionNumber', 'studentId']) {
            const { data, error } = await supabase
                .from(STUDENTS_TABLE)
                .select('firestore_id, document')
                .eq('school_id', schoolId)
                .eq('document->>level', level)
                .eq('document->>class', cls)
                .eq(`document->>${field}`, candidate)
                .limit(1);
            if (error) continue;
            if (data && data.length > 0) return flattenRow(data[0]);
        }
    }
    return null;
}
