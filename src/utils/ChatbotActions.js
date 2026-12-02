// src/utils/ChatbotActions.js
import { getSupabaseClient } from '../services/supabaseAuth';
import { getImportedSchool, listImportedRecords, listImportedStudents } from '../services/supabaseSchoolData';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import { normalizeAdmissionNumber } from '../services/admissionNumberService';
import { openDB } from 'idb';
import { getExpectedSubjects } from './constants';

const CHATBOT_CACHE_TTL = {
    balance: 10_000,
    dailyCollections: 60_000,
    studentCount: 5 * 60_000,
    classTeacher: 15 * 60_000,
};
const responseCache = new Map();
let studentCacheDbPromise;

async function getCachedResponse(key, ttlMs, fetcher) {
    const cached = responseCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const pending = fetcher();
    responseCache.set(key, { value: pending, expiresAt: Date.now() + ttlMs });
    try {
        const value = await pending;
        if (value?.success === false) responseCache.delete(key);
        else responseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
        return value;
    } catch (error) {
        responseCache.delete(key);
        throw error;
    }
}

async function getCachedStudentRoster(schoolId, sourceProject) {
    try {
        studentCacheDbPromise ||= openDB('toplink_sync', 1, {
            upgrade(db) {
                if (!db.objectStoreNames.contains('sync_queue')) {
                    const queue = db.createObjectStore('sync_queue', {
                        keyPath: 'id',
                        autoIncrement: true,
                    });
                    queue.createIndex('by-createdAt', 'createdAt');
                }
                if (!db.objectStoreNames.contains('kv')) {
                    db.createObjectStore('kv');
                }
            },
        });
        const idb = await studentCacheDbPromise;
        const roster = await idb.get('kv', `students_${sourceProject}_${schoolId}`);
        return Array.isArray(roster) ? roster : [];
    } catch (error) {
        console.warn('Chatbot could not read the offline student roster:', error);
        return [];
    }
}

/**
 * The chatbot reads tenant-scoped data from Supabase using the active
 * school membership. Netlify remains the boundary for payment initiation.
 */

function getClient() {
    const client = getSupabaseClient();
    if (!client) throw new Error('Supabase is not configured for the chatbot.');
    return client;
}

async function getAccessToken() {
    const { data, error } = await getClient().auth.getSession();
    if (error) throw error;
    if (!data.session?.access_token) throw new Error('Sign in to use the chatbot.');
    return data.session.access_token;
}

/* ============================================================
   Student lookup (client-side, unchanged)
   ============================================================ */

export const findStudentByAdmissionNumber = async (admissionNumber, schoolId, sourceProject) => {
    const normalizedAdmission = normalizeAdmissionNumber(admissionNumber);
    if (!schoolId || !sourceProject || !/^[A-Za-z0-9][A-Za-z0-9/-]{0,39}$/.test(normalizedAdmission)) {
        return null;
    }
    const cacheKey = `chatbot:student:${sourceProject}:${schoolId}:${normalizedAdmission}`;
    return getCachedResponse(cacheKey, 2 * 60_000, async () => {
    const candidates = [...new Set([
        normalizedAdmission,
        String(admissionNumber || '').trim().toUpperCase(),
    ])];
    const roster = await getCachedStudentRoster(schoolId, sourceProject);
    const cachedStudent = roster.find((student) => {
        if (student.isDeleted) return false;
        return candidates.includes(normalizeAdmissionNumber(
            student.admissionNumber || student.studentId || ''
        ));
    });
    if (cachedStudent) return cachedStudent;

    const students = await listImportedStudents({ sourceProject, schoolId });
    return students.find((student) => candidates.includes(
        normalizeAdmissionNumber(student.admissionNumber || student.studentId || '')
    )) || null;
    });
};

/* ============================================================
   Payments
   ============================================================ */

export const triggerSTKPush = async (phone, amount, student, schoolId) => {
    try {
        if (!/^(?:(?:\+?254)|0)?[17]\d{8}$/.test(String(phone).replace(/[\s-]/g, ''))) {
            return { success: false, message: 'Enter a valid Kenyan mobile number.' };
        }
        const numericAmount = Number(amount);
        if (!Number.isInteger(numericAmount) || numericAmount <= 10) {
            return { success: false, message: 'The payment amount must be a whole number greater than KES 10.' };
        }
        if (!student?.id || !schoolId) {
            return { success: false, message: 'Select a valid student before sending the payment request.' };
        }

        const token = await getAccessToken();
        const response = await fetchNetlifyFunction('mpesa-stk-push', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
            },
            body: JSON.stringify({
                phoneNumber: phone.replace(/[\s-]/g, ''),
                amount: numericAmount,
                studentId: student.id,
                studentName: `${student.firstName || ''} ${student.lastName || ''}`.trim()
                    || student.fullName || student.name || '',
                admissionNumber: student.admissionNumber || student.studentId || '',
                studentClass: student.class || '',
                level: student.level || '',
                schoolId,
            }),
        });
        const data = await response.json();
        return {
            success: response.ok && data.success,
            message: data.message || 'STK Push sent.',
            checkoutRequestID: data.checkoutRequestID || data.CheckoutRequestID || null,
            merchantRequestID: data.merchantRequestID || data.MerchantRequestID || null,
        };
    } catch (err) {
        return { success: false, message: 'Failed to initiate payment: ' + err.message };
    }
};

/**
 * Listen to the pending transaction document that mpesa-callback.js updates.
 * A document listener avoids repeatedly reading the same pending record.
 *
 * Terminal statuses:
 *   completed | failed | cancelled | timeout | insufficient_funds |
 *   invalid_account | wrong_pin | system_error | duplicate
 */
export const checkMpesaStatus = async (checkoutRequestID, {
    timeoutMs = 90_000,
} = {}) => {
    if (!checkoutRequestID) {
        return { success: false, status: 'unknown', message: 'Missing CheckoutRequestID.' };
    }

    const terminalStatuses = new Set([
        'completed', 'failed', 'cancelled', 'timeout',
        'insufficient_funds', 'invalid_account', 'wrong_pin',
        'system_error', 'duplicate',
    ]);

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        const { data, error } = await getClient()
            .from('edupriva_mpesa_pending_transactions')
            .select('document')
            .eq('firestore_id', checkoutRequestID)
            .maybeSingle();
        if (error) throw error;
        const transaction = data?.document || {};
        const status = String(transaction.status || 'pending').toLowerCase();
        if (terminalStatuses.has(status)) {
            return {
                success: status === 'completed',
                status,
                receipt: transaction.mpesaReceiptNumber || '',
                amountPaid: Number(transaction.amountPaid || transaction.amount || 0),
                mpesaResultCode: transaction.mpesaResultCode ?? null,
                mpesaResultDesc: transaction.mpesaResultDesc || '',
                isUserCancelled: !!transaction.isUserCancelled,
            };
        }
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
    }
    return { success: false, status: 'pending', message: 'Timed out waiting for M-Pesa confirmation.' };
};

export const fetchFeeBalance = async (admissionNumber, schoolId, sourceProject) => {
    const key = `chatbot:balance:${sourceProject}:${schoolId}:${normalizeAdmissionNumber(admissionNumber)}`;
    return getCachedResponse(key, CHATBOT_CACHE_TTL.balance, async () => {
    try {
        if (!sourceProject) throw new Error('Active Supabase school membership is required.');
        const student = await findStudentByAdmissionNumber(admissionNumber, schoolId, sourceProject);
        if (!student) return { success: false, balance: 'Student not found' };
        const balances = await listImportedRecords({
            sourceProject, schoolId, collectionName: 'student_balances', max: 10000,
        });
        const studentBalances = balances.filter((balance) =>
            balance.studentId === student.id || balance.studentFirestoreId === student.id
        );
        const storedBalance = student.feeBalance ?? student.balance;
        if (!studentBalances.length && storedBalance == null) {
            throw new Error('No current fee balance record is available for this student.');
        }
        const balance = studentBalances.length
            ? studentBalances.reduce((sum, item) => sum + Number(item.balance || 0), 0)
            : Number(storedBalance);
        if (!Number.isFinite(balance)) throw new Error('Supabase returned an invalid student balance.');
        return { success: true, balance: `KES ${Math.max(0, balance).toLocaleString()}` };
    } catch (error) {
        console.error('fetchFeeBalance failed:', error);
        return { success: false, balance: error.message || 'Unable to load the balance from Supabase.' };
    }
    });
};

/* ============================================================
   School information
   ============================================================ */

export const fetchSchoolInfo = async (topic = 'overview', schoolId, sourceProject) => {
    try {
        const school = await getImportedSchool({ sourceProject, schoolId });
        if (!school) return { success: false, summary: 'School not found in Supabase.' };
        const [students, teachers] = await Promise.all([
            listImportedStudents({ sourceProject, schoolId }),
            listImportedRecords({ sourceProject, schoolId, collectionName: 'teachers', max: 10000 }),
        ]);
        const classes = Array.isArray(school.customClasses)
            ? school.customClasses.map((item) => item.className).filter(Boolean)
            : [];
        const subjects = Array.isArray(school.customSubjects)
            ? school.customSubjects.map((item) => item.name).filter(Boolean)
            : [];
        const contact = [
            school.phone && `Phone: ${school.phone}`,
            school.email && `Email: ${school.email}`,
            school.address && `Address: ${school.address}`,
            school.website && `Website: ${school.website}`,
        ].filter(Boolean).join('\n') || 'No contact details are on file.';
        const summaryByTopic = {
            overview: `${school.name || school.schoolName || 'Your school'} has ${students.length} enrolled students and ${teachers.length} teachers.${school.motto ? ` Its motto is "${school.motto}".` : ''}`,
            classes: classes.length ? `Classes in use: ${classes.join(', ')}.` : 'Class details are managed in School Profile.',
            subjects: subjects.length ? `Subjects on file: ${[...new Set(subjects)].join(', ')}.` : 'Subject details are managed in School Profile.',
            teachers: `${teachers.length} teachers are on the roster.`,
            contact,
            levels: school.highestLevel ? `The school serves levels up to ${school.highestLevel}.` : 'School levels are not configured.',
        };
        return { success: true, summary: summaryByTopic[topic] || summaryByTopic.overview, data: { school, studentCount: students.length, teacherCount: teachers.length, classes, subjects } };
    } catch (err) {
        console.error('fetchSchoolInfo failed:', err);
        return { success: false, summary: `Could not load school information: ${err.message}` };
    }
};

/* ============================================================
   Performance
   ============================================================ */

export const fetchPerformance = async ({ scope = 'school', className, level, term = 'Term 1', year = new Date().getFullYear(), schoolId, sourceProject } = {}) => {
    try {
        if (!schoolId || !sourceProject) throw new Error('Active Supabase school membership is required.');
        const [scores, students, school] = await Promise.all([
            listImportedRecords({ sourceProject, schoolId, collectionName: 'student_scores', max: 20000 }),
            listImportedStudents({ sourceProject, schoolId }),
            getImportedSchool({ sourceProject, schoolId }),
        ]);
        const expectedSubjectsFor = (studentLevel) =>
            getExpectedSubjects(studentLevel, school?.customSubjects);
        const scopedScores = scores.filter((score) =>
            score.term === term
            && (!className || (score.class || score.className) === className)
            && (!level || score.level === level)
            && (!score.recordedAt || new Date(
                score.recordedAt.seconds ? score.recordedAt.seconds * 1000 : score.recordedAt
            ).getFullYear() === Number(year))
            && (score.recordedAt || score.year == null || Number(score.year) === Number(year))
        );
        const groups = new Map();
        scopedScores.forEach((score) => {
            if (!score.studentId || !score.subject) return;
            const percentage = score.computedPercentage != null
                ? Number(score.computedPercentage)
                : Number(score.score) / (Number(score.maxScore) || 100) * 100;
            if (!Number.isFinite(percentage)) return;
            const item = groups.get(score.studentId) || {
                studentId: score.studentId,
                studentName: score.studentName || score.name || '',
                className: score.class || score.className || '',
                level: score.level || '',
                scoresBySubject: new Map(),
            };
            const values = item.scoresBySubject.get(score.subject) || [];
            values.push(percentage);
            item.scoresBySubject.set(score.subject, values);
            groups.set(score.studentId, item);
        });
        const studentMap = new Map(students.map((student) => [student.id, student]));
        const ranked = [...groups.values()].map((item) => {
            const student = studentMap.get(item.studentId);
            const expectedSubjects = expectedSubjectsFor(item.level || student?.level);
            const configuredCount = expectedSubjects.length;
            const assessedTotal = [...item.scoresBySubject.values()].reduce(
                (sum, values) => sum + (values.reduce((a, b) => a + b, 0) / values.length),
                0
            );
            return {
                studentId: item.studentId,
                studentName: item.studentName || [student?.firstName, student?.lastName].filter(Boolean).join(' ') || student?.fullName || 'Student',
                className: item.className || student?.class || 'N/A',
                level: item.level,
                totalScore: assessedTotal,
                subjectCount: item.scoresBySubject.size,
                expectedSubjects: configuredCount || item.scoresBySubject.size,
                average: (configuredCount || item.scoresBySubject.size)
                    ? Math.round((assessedTotal / (configuredCount || item.scoresBySubject.size)) * 100) / 100
                    : 0,
            };
        }).sort((a, b) => b.average - a.average);
        if (scope === 'top') {
            const top = ranked.slice(0, 5);
            return {
                success: true,
                summary: top.length
                    ? `Top performers for ${term} ${year}: ${top.map((item, index) => `${index + 1}. ${item.studentName} (${item.className}) — ${item.average}%`).join('\n')}`
                    : `No scores are available for ${term} ${year}.`,
                data: { top, studentsCount: ranked.length, term, year, className, level },
            };
        }
        const average = ranked.length
            ? Math.round((ranked.reduce((sum, student) => sum + student.average, 0) / ranked.length) * 100) / 100
            : 0;
        const scopeName = className ? `class ${className}` : level ? `level ${level}` : 'the whole school';
        const top = ranked[0];
        return {
            success: true,
            summary: ranked.length
                ? `Performance for ${scopeName}, ${term} ${year}: ${ranked.length} students have scores, with an average of ${average}%.${top ? ` Highest: ${top.studentName} (${top.average}%).` : ''}`
                : `No scores are available for ${scopeName}, ${term} ${year}.`,
            data: { overallAverage: average, studentsCount: ranked.length, best: top || null, ranked: ranked.slice(0, 10), term, year, className, level },
        };
    } catch (err) {
        console.error('fetchPerformance failed:', err);
        return { success: false, summary: `Could not load performance data: ${err.message}` };
    }
};

/* ============================================================
   Daily collections (admin only)
   ============================================================ */

export const fetchDailyCollections = async (schoolId, sourceProject) => {
    const key = `chatbot:daily-collections:${sourceProject}:${schoolId}:${new Date().toISOString().slice(0, 10)}`;
    return getCachedResponse(key, CHATBOT_CACHE_TTL.dailyCollections, async () => {
    try {
        if (!sourceProject) throw new Error('Active Supabase school membership is required.');
        const transactions = await listImportedRecords({
            sourceProject, schoolId, collectionName: 'fee_transactions', max: 20000
        });
        const todayKey = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(new Date());
        const today = new Date(`${todayKey}T00:00:00+03:00`);
        const weekStart = new Date(today);
        weekStart.setDate(today.getDate() - 6);
        const weekStartKey = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(weekStart);
        const paid = transactions.filter((item) =>
            ['paid', 'completed', 'success', 'succeeded'].includes(String(item.status || '').toLowerCase())
            && (!item.type || item.type === 'payment')
        );
        const amountWithin = (from) => paid.reduce((sum, item) => {
            const date = String(item.paymentDate || item.date || item.paidAt || '').slice(0, 10);
            const amount = Number(item.amount || 0);
            return date >= from && date <= todayKey && Number.isFinite(amount) && amount > 0
                ? sum + amount
                : sum;
        }, 0);
        return {
            success: true,
            today: `KES ${amountWithin(todayKey).toLocaleString()}`,
            week: `KES ${amountWithin(weekStartKey).toLocaleString()}`,
        };
    } catch (error) {
        console.error('fetchDailyCollections failed:', error);
        return { success: false, error: error.message, today: error.message, week: error.message };
    }
    });
};

/* ============================================================
   Student count + class teacher
   ============================================================ */

export async function fetchStudentCount({ schoolId, cls, sourceProject } = {}) {
    try {
        if (!schoolId) {
            return { success: false, error: 'Missing schoolId.' };
        }
        if (!sourceProject) return { success: false, error: 'Active Supabase school membership is required.' };
        const cacheKey = `chatbot:student-count:${sourceProject}:${schoolId}:${normaliseClassDisplay(cls || 'all').toLowerCase()}`;
        return await getCachedResponse(cacheKey, CHATBOT_CACHE_TTL.studentCount, async () => {
        const students = await listImportedStudents({ sourceProject, schoolId });
        const candidates = cls ? new Set(buildClassCandidates(cls).map((item) => item.toLowerCase())) : null;
        const matched = students.filter((student) =>
            !candidates || candidates.has(String(student.class || '').toLowerCase())
        );
        return {
            success: true,
            count: matched.length,
            displayClass: cls ? normaliseClassDisplay(cls) : 'the whole school'
        };
        });
    } catch (err) {
        console.error('fetchStudentCount failed:', err);
        return { success: false, error: err.message || 'Failed to count students.' };
    }
}

export async function fetchClassTeacher({ schoolId, cls, sourceProject } = {}) {
    try {
        if (!schoolId) {
            return { success: false, error: 'Missing schoolId.' };
        }
        if (!cls) {
            return { success: false, error: 'Please specify a class.' };
        }
        if (!sourceProject) return { success: false, error: 'Active Supabase school membership is required.' };

        const cacheKey = `chatbot:class-teacher:${sourceProject}:${schoolId}:${normaliseClassDisplay(cls).toLowerCase()}`;
        return await getCachedResponse(cacheKey, CHATBOT_CACHE_TTL.classTeacher, async () => {
        const displayClass = normaliseClassDisplay(cls);
        const candidates = buildClassCandidates(cls);

        const school = await getImportedSchool({ sourceProject, schoolId });
        if (!school) {
            return { success: false, error: 'School not found.' };
        }
        const classTeachers = school.classTeachers || {};

        let matchedKey = null;
        for (const key of Object.keys(classTeachers)) {
            if (candidates.some((c) => c.toLowerCase() === key.toLowerCase())) {
                matchedKey = key;
                break;
            }
        }

        if (!matchedKey) {
            return {
                success: true,
                teacher: null,
                displayClass: displayClass || cls
            };
        }

        const teacherUid = classTeachers[matchedKey];
        if (!teacherUid) {
            return {
                success: true,
                teacher: null,
                displayClass: matchedKey
            };
        }

        const teachers = await listImportedRecords({
            sourceProject, schoolId, collectionName: 'teachers', max: 10000
        });
        const profile = teachers.find((teacher) =>
            teacher.id === teacherUid || teacher.uid === teacherUid
        ) || null;

        if (!profile) {
            return {
                success: true,
                teacher: { name: 'a teacher on file' },
                displayClass: matchedKey
            };
        }

        const name =
            profile.fullName
            || [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim()
            || profile.name
            || 'a teacher on file';

        return {
            success: true,
            teacher: {
                name,
                email: profile.email || '',
                phone: profile.phone || profile.phoneNumber || ''
            },
            displayClass: matchedKey
        };
        });
    } catch (err) {
        console.error('fetchClassTeacher failed:', err);
        return { success: false, error: err.message || 'Failed to look up class teacher.' };
    }
}

/* ------------------------------------------------------------
   Small helpers used by both functions above
   ------------------------------------------------------------ */

function normaliseClassDisplay(cls) {
    if (!cls) return '';
    const s = String(cls).trim();
    if (/^(grade|form|pp)\b/i.test(s)) {
        return s.replace(/^(grade|form|pp)\s*/i, (m) => m.trim() + ' ');
    }
    if (/^\d/.test(s)) {
        return `Grade ${s}`;
    }
    return s;
}

function buildClassCandidates(cls) {
    const s = String(cls).trim();
    const set = new Set();
    set.add(s);

    const display = normaliseClassDisplay(s);
    set.add(display);

    const stripped = s.replace(/^(grade|form|pp)\s*/i, '');
    if (stripped) {
        set.add(stripped);
        set.add(`Grade ${stripped}`);
        set.add(`grade ${stripped.toLowerCase()}`);
    }

    set.add(s.toUpperCase());
    set.add(s.toLowerCase());

    return [...set].filter(Boolean);
}
