// src/pages/Results.jsx
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { useSchool } from '../context/SchoolContext';
import { normalizeRole, isSchoolAdminRole } from '../utils/roles';
import {
    getStudents, getScores, saveScoresBatch, publishScoresBatch,
    saveAssessmentConfig, requireSchoolId, findStudentByAdmission,
    getPaperConfig, savePaperConfig, getAllPaperConfigsForLevel
} from '../services/firestore';
import { idbGet, idbSet } from '../services/cache';
import { getCachedStudentRoster } from '../services/studentRosterService';
import { downloadStudentReportCardPDF, downloadStudentReportPDF, downloadRankingPDF } from '../services/pdf';
import { getSupabaseClient } from '../services/supabaseAuth';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import { normalizeAdmissionNumber } from '../services/admissionNumberService';
import { AuditLogService, AUDIT_ACTIONS } from '../services/auditService';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { showAppNotice } from '../utils/appNotice';
import ResultsTable from '../components/Results/ResultsTable';
import ReportModal from '../components/Results/ReportsModal';
import RankingModal from '../components/Results/RankingModal';
import ScoreHistoryModal from '../components/Results/ScoreHistoryModal';
import PaperConfigModal from '../components/Results/PaperConfigModal';
import {
    LEVEL_CLASSES, LEVEL_DISPLAY_NAMES, LEVEL_ORDER, getExpectedSubjects, getCBCGrade, ASSESSMENT_TYPES,
    computeScorePercentage
} from '../utils/constants';
// ─────────────────────────────────────────────────────────────
// Supabase tables + helpers
// ─────────────────────────────────────────────────────────────
const LEVEL_PERMISSIONS_TABLE = 'edupriva_level_permissions';

function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

const MAX_IMPORT_SIZE = 5 * 1024 * 1024;
const EMPTY_LEVELS = [];

async function invalidatePerformanceCache({ schoolId }) {
    try {
        if (!schoolId) return;
        const supabase = requireClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        await fetchNetlifyFunction('chatbot-cache-invalidate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
            body: JSON.stringify({ prefixes: [`perf:${schoolId}:`] })
        });
    } catch (e) { console.warn('Performance cache invalidation failed:', e); }
}

export default function Results() {
    const navigate = useNavigate();
    const location = useLocation();
    const { currentUser, userData, userRole } = useAuth();
    const { isOnline, addToSyncQueue } = useSync();
    const {
        configs: assessmentConfigs,
        isDeadlinePassed: checkSchoolDeadline,
        getLevelClasses,
        schoolData: schoolProfileData,
        loaded: schoolProfileLoaded,
        refresh: refreshConfigs
    } = useSchool();

    const schoolData = {
        name: userData?.schoolName || userData?.school?.name || 'TOPLINK EDU',
        motto: userData?.schoolMotto || userData?.school?.motto || 'Powering Modern Education',
        address: userData?.schoolAddress || userData?.school?.address || '',
        phone: userData?.schoolPhone || userData?.school?.phone || '',
        email: userData?.schoolEmail || userData?.school?.email || ''
    };
    const schoolName = schoolData.name;
    const schoolMotto = schoolData.motto;

    // Year stamped on every score write so Reports page can filter cleanly.
    const ACADEMIC_YEAR = new Date().getFullYear();

    const [students, setStudents] = useState([]);
    const [studentScores, setStudentScores] = useState({});
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [publishingAll, setPublishingAll] = useState(false);

    const [selectedLevel, setSelectedLevel] = useState('');
    const [selectedClass, setSelectedClass] = useState('');
    const [selectedSubject, setSelectedSubject] = useState('');
    const [selectedTerm, setSelectedTerm] = useState('Term 1');
    const [assessmentType, setAssessmentType] = useState('Assessment 1');

    const [paperConfig, setPaperConfig] = useState([]);
    const [allPaperConfigs, setAllPaperConfigs] = useState({});
    const [showPaperConfigModal, setShowPaperConfigModal] = useState(false);
    const [showBranchesOnReport, setShowBranchesOnReport] = useState(false);
    const [allPaperFlags, setAllPaperFlags] = useState({});

    const [assessmentDeadline, setAssessmentDeadline] = useState('');
    const [deadlineAssessmentType, setDeadlineAssessmentType] = useState('Assessment 1');
    const [controlAssessmentType, setControlAssessmentType] = useState('Assessment 1');

    const [teacherAccess, setTeacherAccess] = useState({
        level: '', levels: [], subjects: [], classes: []
    });

    const [isAdmin, setIsAdmin] = useState(false);
    const [levelPermissions, setLevelPermissions] = useState({});

useEffect(() => {
    async function fetchLevelPermissions() {
        const schoolId = userData?.schoolId || userData?.school?.id;
        if (!schoolId) return;
        try {
            const supabase = requireClient();
            const { data, error } = await supabase
                .from(LEVEL_PERMISSIONS_TABLE)
                .select('firestore_id, document')
                .eq('school_id', schoolId);

            if (error) throw error;

            const perms = {};
            (data || []).forEach((row) => {
                const d = row.document || {};
                if (!d.level) return;
                if (!perms[d.level]) perms[d.level] = {};
                const atype = d.assessmentType || 'Assessment 1';
                perms[d.level][atype] = d.isOpen;
            });
            setLevelPermissions(perms);
        } catch (e) { console.error('Failed to load level permissions:', e); }
    }
    fetchLevelPermissions();
}, [userData]);

    const handleToggleLevelPermission = async (level, isOpen) => {
        const schoolId = userData?.schoolId || userData?.school?.id;
        if (!schoolId) { showNotification('School ID missing', 'error'); return; }
        try {
            const docId = `${schoolId}_${level}_${controlAssessmentType}`;
const supabase = requireClient();

// Read existing doc so we merge rather than overwrite
const { data: existing } = await supabase
    .from(LEVEL_PERMISSIONS_TABLE)
    .select('document')
    .eq('firestore_id', docId)
    .maybeSingle();

const merged = {
    ...(existing?.document || {}),
    schoolId,
    level,
    assessmentType: controlAssessmentType,
    isOpen,
    updatedAt: new Date().toISOString(),
};

await supabase
    .from(LEVEL_PERMISSIONS_TABLE)
    .upsert(
        {
            source_project: 'ku',
            firestore_id: docId,
            school_id: schoolId,
            document: merged,
        },
        { onConflict: 'source_project,firestore_id' }
    );
            setLevelPermissions(prev => ({
                ...prev,
                [level]: { ...(prev[level] || {}), [controlAssessmentType]: isOpen }
            }));
            showNotification(
                `${LEVEL_DISPLAY_NAMES[level] || level} (${controlAssessmentType}) entry ${isOpen ? 'opened' : 'closed'} successfully`,
                'success'
            );
        } catch (e) {
            console.error('Failed to update level permission:', e);
            showNotification('Failed to update permission', 'error');
        }
    };

    const [pendingInputs, setPendingInputs] = useState({});
    const [currentPage, setCurrentPage] = useState(1);
    const pageSize = 10;

    const [showHistoryModal, setShowHistoryModal] = useState(false);
    const [showReportModal, setShowReportModal] = useState(false);
    const [showRankingModal, setShowRankingModal] = useState(false);
    const [showCombinedRankingModal, setShowCombinedRankingModal] = useState(false);
    const [selectedStudent, setSelectedStudent] = useState(null);
    const [reportStudent, setReportStudent] = useState(null);

    const [combinedRankingData, setCombinedRankingData] = useState(null);
    const [combinedRankingLoading, setCombinedRankingLoading] = useState(false);

    const [combinedPreviewScores, setCombinedPreviewScores] = useState({});

    const showNotification = useCallback((message, type = 'info') => {
        showAppNotice(message, type);
    }, []);

    useEffect(() => {
        const role = normalizeRole(userRole || userData?.role || 'teacher');
        setIsAdmin(isSchoolAdminRole(role));
        if (role === 'teacher' && currentUser?.uid) loadTeacherAccess();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [userData, userRole, currentUser]);

    useEffect(() => {
        const params = new URLSearchParams(location.search);
        const examId = params.get('examId');
        if (examId) console.log('Loading results for exam:', examId);
    }, [location]);

    const loadTeacherAccess = async () => {
    // Custom claims are no longer used — read assignment data from edupriva_users instead.
try {
    const supabase = requireClient();
    const uid = currentUser.uid;
    const { data: userRow } = await supabase
        .from('edupriva_users')
        .select('document')
        .eq('firestore_id', uid)
        .maybeSingle();

    if (userRow?.document) {
        const d = userRow.document;
        const assignments = Array.isArray(d.assignments) ? d.assignments : [];
        const claimsClasses = Array.isArray(d.classes) && d.classes.length > 0
            ? d.classes
            : [...new Set(assignments.flatMap((a) => (Array.isArray(a.classes) ? a.classes : [])))];
        const claimsSubjects = Array.isArray(d.subjects) && d.subjects.length > 0
            ? d.subjects
            : [...new Set(assignments.map((a) => a.subject).filter(Boolean))];
        const claimsLevels = Array.isArray(d.levels) && d.levels.length > 0
            ? d.levels
            : (d.level ? [d.level] : []);

        if (claimsClasses.length || claimsSubjects.length || claimsLevels.length) {
            setTeacherAccess({
                level: d.level || claimsLevels[0] || '',
                levels: claimsLevels,
                subjects: claimsSubjects,
                classes: claimsClasses,
            });
            if (d.level) setSelectedLevel(d.level);
            if (claimsSubjects.length === 1) setSelectedSubject(claimsSubjects[0]);
            if (claimsClasses.length === 1) setSelectedClass(claimsClasses[0]);
            return;
        }
    }
} catch (e) {
    console.warn('teacher access read from edupriva_users failed, falling back to userData:', e);
}

        if (!userData) return;

        const assignments = Array.isArray(userData.assignments) ? userData.assignments : [];
        const classesFromAssignments = [...new Set(assignments.flatMap(a => Array.isArray(a.classes) ? a.classes : []))];
        const subjectsFromAssignments = [...new Set(assignments.map(a => a.subject).filter(Boolean))];

        const legacyClasses = Array.isArray(userData.classes) ? userData.classes : (userData.class ? [userData.class] : []);
        const legacySubjects = Array.isArray(userData.subjects) ? userData.subjects : (userData.subject ? [userData.subject] : []);
        const legacyLevels = Array.isArray(userData.levels) ? userData.levels : (userData.level ? [userData.level] : []);

        const effectiveClasses = classesFromAssignments.length > 0 ? classesFromAssignments : legacyClasses;
        const effectiveSubjects = subjectsFromAssignments.length > 0 ? subjectsFromAssignments : legacySubjects;

        let effectiveLevels = legacyLevels;
        if (effectiveLevels.length === 0 && effectiveClasses.length > 0) {
            const set = new Set();
            effectiveClasses.forEach((cls) => {
                Object.entries(LEVEL_CLASSES).forEach(([lvl, list]) => {
                    if (list.includes(cls)) set.add(lvl);
                });
            });
            effectiveLevels = [...set];
        }

        const primaryLevel = userData.level || effectiveLevels[0] || '';

        setTeacherAccess({ level: primaryLevel, levels: effectiveLevels, subjects: effectiveSubjects, classes: effectiveClasses });
        if (primaryLevel) setSelectedLevel(primaryLevel);
        if (effectiveSubjects.length === 1) setSelectedSubject(effectiveSubjects[0]);
        if (effectiveClasses.length === 1) setSelectedClass(effectiveClasses[0]);
    };

    const hasClassAccess = useCallback(
        (cls) => isAdmin || teacherAccess.classes.includes(cls),
        [isAdmin, teacherAccess]
    );
    const hasSubjectAccess = useCallback(
        (s) => isAdmin || teacherAccess.subjects.includes(s),
        [isAdmin, teacherAccess]
    );
    const hasLevelAccess = useCallback(
        (l) => isAdmin || (teacherAccess.levels && teacherAccess.levels.length
            ? teacherAccess.levels.includes(l)
            : teacherAccess.level === l),
        [isAdmin, teacherAccess]
    );

    const schoolLevelAliases = {
        'lower-secondary': 'junior-school',
        'upper-secondary': 'senior-school',
        senior: 'senior-school',
    };
    const configuredHighestLevel = schoolProfileData?.highestLevel
        || userData?.highestLevel
        || userData?.school?.highestLevel;
    const highestSchoolLevel = schoolLevelAliases[configuredHighestLevel]
        || configuredHighestLevel;
    const schoolLevelIndex = LEVEL_ORDER.indexOf(highestSchoolLevel);
    const schoolLevels = schoolLevelIndex < 0
        ? (schoolProfileLoaded ? LEVEL_ORDER : EMPTY_LEVELS)
        : LEVEL_ORDER.slice(0, schoolLevelIndex + 1);

    const availableLevels = useMemo(() => (
        isAdmin
            ? schoolLevels
            : (teacherAccess.levels && teacherAccess.levels.length
                ? teacherAccess.levels.filter((level) => schoolLevels.includes(level))
                : [teacherAccess.level].filter((level) => schoolLevels.includes(level)))
    ), [isAdmin, teacherAccess, schoolLevels]);

    useEffect(() => {
        if (selectedLevel && !availableLevels.includes(selectedLevel)) {
            setSelectedLevel('');
            setSelectedClass('');
            setSelectedSubject('');
            setStudents([]);
            setStudentScores({});
        }
    }, [availableLevels, selectedLevel]);

    const availableClasses = useMemo(() => {
        const levelClasses = getLevelClasses ? getLevelClasses(selectedLevel) : (LEVEL_CLASSES[selectedLevel] || []);
        return isAdmin ? levelClasses : (teacherAccess.classes || []);
    }, [isAdmin, selectedLevel, teacherAccess.classes, getLevelClasses]);

    const availableSubjects = useMemo(() => (
        isAdmin
            ? getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects)
            : (teacherAccess.subjects || [])
    ), [isAdmin, selectedLevel, teacherAccess.subjects, schoolProfileData?.customSubjects]);

    const isLevelOpen = selectedLevel ? (levelPermissions[selectedLevel]?.[assessmentType] !== false) : true;
    const isReadOnly = !isLevelOpen && !isAdmin;

    useEffect(() => {
        const schoolId = userData?.schoolId || userData?.school?.id;
        if (!schoolId || !selectedLevel) {
            setAllPaperConfigs({});
            setAllPaperFlags({});
            return;
        }
        (async () => {
            try {
                const raw = (await getAllPaperConfigsForLevel(schoolId, selectedLevel)) || {};
                const papersMap = {};
                const flagsMap = {};
                Object.entries(raw).forEach(([subj, val]) => {
                    if (Array.isArray(val)) {
                        papersMap[subj] = val;
                        flagsMap[subj] = false;
                    } else if (val && typeof val === 'object') {
                        papersMap[subj] = Array.isArray(val.papers) ? val.papers : [];
                        flagsMap[subj] = !!val.showBranchesOnReport;
                    }
                });
                setAllPaperConfigs(papersMap);
                setAllPaperFlags(flagsMap);
            } catch (e) {
                console.warn('Failed to load paper configs:', e);
                setAllPaperConfigs({});
                setAllPaperFlags({});
            }
        })();
    }, [userData, selectedLevel]);

    useEffect(() => {
        if (!selectedSubject) {
            setPaperConfig([]);
            setShowBranchesOnReport(false);
            return;
        }
        setPaperConfig(allPaperConfigs[selectedSubject] || []);
        setShowBranchesOnReport(!!allPaperFlags[selectedSubject]);
    }, [selectedSubject, allPaperConfigs, allPaperFlags]);

    const handleLevelChange = (e) => {
        const level = e.target.value;
        setSelectedLevel(level);
        setSelectedClass(''); setSelectedSubject('');
        setStudents([]); setStudentScores({}); setPendingInputs({});
        setCombinedRankingData(null);
        setCombinedPreviewScores({});
    };

    const handleClassChange = (e) => {
        const cls = e.target.value;
        if (!hasClassAccess(cls) && !isAdmin) {
            showNotification('You do not have access to this class', 'warning');
            return;
        }
        setSelectedClass(cls);
        setStudents([]); setStudentScores({}); setPendingInputs({});
        setCombinedRankingData(null);
        setCombinedPreviewScores({});
    };

    const handleSubjectChange = (e) => {
        const subj = e.target.value;
        if (!hasSubjectAccess(subj) && !isAdmin) {
            showNotification('You do not have access to this subject', 'warning');
            return;
        }
        setSelectedSubject(subj);
        setPendingInputs({});
    };

    const handleTermChange = (e) => {
        setSelectedTerm(e.target.value);
        setCombinedRankingData(null);
        setCombinedPreviewScores({});
    };
    const handleAssessmentTypeChange = (e) => setAssessmentType(e.target.value);
    const handleDeadlineChange = (e) => setAssessmentDeadline(e.target.value);

    const loadStudents = async () => {
        if (!selectedLevel || !selectedClass || !selectedSubject) {
            showNotification('Please select level, class, and subject', 'warning'); return;
        }
        if (!hasLevelAccess(selectedLevel) || !hasClassAccess(selectedClass) || !hasSubjectAccess(selectedSubject)) {
            showNotification('You do not have access to this selection', 'warning'); return;
        }

        let schoolId;
        try { schoolId = requireSchoolId(userData); }
        catch (e) { showNotification(e.message, 'error'); return; }

        setLoading(true);
        setPendingInputs({});
        setCurrentPage(1);

        try {
            const cacheKey = `students_${schoolId}_${selectedLevel}_${selectedClass}_${selectedTerm}_${assessmentType}`;
            let cached = await idbGet(cacheKey);
            if (!cached?.length) {
                const roster = await getCachedStudentRoster(schoolId);
                cached = roster?.filter((student) =>
                    student.level === selectedLevel && student.class === selectedClass
                );
            }
            if (cached && cached.length) { setStudents(cached); }

            const expectedSubjects = getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects);
            const [studentsData, scoresMap, expectedSubjectMaps] = await Promise.all([
                cached?.length
                    ? Promise.resolve(cached)
                    : getStudents(schoolId, selectedLevel, selectedClass),
                getScores(schoolId, selectedLevel, selectedClass, selectedSubject, selectedTerm, assessmentType),
                Promise.all(expectedSubjects.map((subject) => getScores(
                    schoolId, selectedLevel, selectedClass, subject, selectedTerm, assessmentType
                )))
            ]);

            if (studentsData.length === 0) {
                showNotification('No students found for this class', 'warning');
                setStudents([]); setStudentScores({}); setLoading(false); return;
            }

            const totalsByStudent = new Map(studentsData.map((student) => [student.id, 0]));
            expectedSubjectMaps.forEach((subjectMap) => {
                studentsData.forEach((student) => {
                    const score = (subjectMap[student.id] || []).find((item) =>
                        item.term === selectedTerm && item.assessmentType === assessmentType
                    );
                    const percentage = score?.computedPercentage != null
                        ? Number(score.computedPercentage)
                        : score?.score != null
                            ? (Number(score.score) / (Number(score.maxScore) || 100)) * 100
                            : 0;
                    if (Number.isFinite(percentage)) {
                        totalsByStudent.set(student.id, totalsByStudent.get(student.id) + percentage);
                    }
                });
            });

            const enriched = studentsData.map(s => {
                const scores = scoresMap[s.id] || [];
                const average = expectedSubjects.length
                    ? Math.round(totalsByStudent.get(s.id) / expectedSubjects.length)
                    : 0;
                const status = scores.some(sc => sc.status === 'published') ? 'published' : 'pending';
                const currentRecord = scores.find(sc =>
                    sc.subject === selectedSubject &&
                    sc.term === selectedTerm &&
                    sc.assessmentType === assessmentType
                ) || null;
                return { ...s, average, status, currentRecord };
            });

            setStudents(enriched);
            setStudentScores(scoresMap);
            await idbSet(cacheKey, enriched);
            showNotification(`Loaded ${enriched.length} students`, 'success');
        } catch (err) {
            console.error('loadStudents failed:', err);
            showNotification('Failed to load students', 'error');
        } finally { setLoading(false); }
    };

    const saveAllScores = async () => {
        if (isReadOnly) { showNotification('Deadline passed — read-only', 'warning'); return; }

        const year = ACADEMIC_YEAR;
        const rawEntries = Object.entries(pendingInputs).map(([studentId, val]) => {
            if (val && typeof val === 'object' && val.papers) {
                return { studentId, papers: val.papers, year };
            }
            const score = parseInt(val?.score ?? val, 10);
            const maxScore = parseInt(val?.maxScore ?? 100, 10);
            if (isNaN(score) || score < 0) return null;
            if (maxScore <= 0) return null;
            return { studentId, score, maxScore, year };
        }).filter(Boolean);

        if (rawEntries.length === 0) { showNotification('No valid pending scores', 'info'); return; }
        if (!window.confirm(`Save ${rawEntries.length} scores?`)) return;

        setSaving(true);
        try {
            const schoolId = requireSchoolId(userData);
            const teacherMeta = {
                teacherId: currentUser?.uid,
                teacherName: userData?.fullName || userData?.firstName || ''
            };

            if (!isOnline) {
                for (const e of rawEntries) {
                    await addToSyncQueue('student_scores', 'set', {
                        schoolId, level: selectedLevel, class: selectedClass,
                        subject: selectedSubject, term: selectedTerm,
                        assessmentType, year, ...e, ...teacherMeta
                    });
                }
                showNotification(`${rawEntries.length} scores queued offline`, 'info');
            } else {
                await saveScoresBatch(
                    schoolId, selectedLevel, selectedClass, selectedSubject,
                    selectedTerm, assessmentType, rawEntries,
                    { ...teacherMeta, year }
                );
                await AuditLogService.logAction(
                    schoolId,
                    { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
                    AUDIT_ACTIONS.SCORES_SAVED,
                    {
                        entityId: `${selectedClass}-${selectedSubject}-${assessmentType}`,
                        message: `Saved ${rawEntries.length} ${selectedSubject} score(s) for ${selectedClass}, ${selectedTerm} ${assessmentType} (${year}).`
                    }
                );
                invalidatePerformanceCache({ schoolId });
                showNotification(`Saved ${rawEntries.length} scores`, 'success');
            }

            await loadStudents();
            setPendingInputs({});
        } catch (err) {
            console.error('saveAllScores failed:', err);
            showNotification('Failed to save scores', 'error');
        } finally { setSaving(false); }
    };

    const publishAllResults = async () => {
        if (isReadOnly) { showNotification('Deadline passed — read-only', 'warning'); return; }
        if (students.length === 0) { showNotification('No students loaded', 'warning'); return; }
        if (!window.confirm(`Publish results for ${students.length} student(s) in ${selectedClass}?`)) return;

        setPublishingAll(true);
        try {
            const schoolId = requireSchoolId(userData);
            const year = ACADEMIC_YEAR;
            const ids = students.map((s) => s.id);

            if (!isOnline) {
                for (const id of ids) {
                    await addToSyncQueue('student_scores', 'publish', {
                        schoolId, level: selectedLevel, class: selectedClass,
                        subject: selectedSubject, term: selectedTerm,
                        assessmentType, studentId: id, year
                    });
                }
                showNotification(`${ids.length} results queued to publish offline`, 'info');
            } else {
                await publishScoresBatch(
                    schoolId, selectedLevel, selectedClass, selectedSubject,
                    selectedTerm, assessmentType, ids
                );
                await AuditLogService.logAction(
                    schoolId,
                    { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
                    AUDIT_ACTIONS.SCORES_PUBLISHED,
                    {
                        entityId: `${selectedClass}-${selectedSubject}-${assessmentType}`,
                        message: `Published ${ids.length} ${selectedSubject} result(s) for ${selectedClass}, ${selectedTerm} ${assessmentType} (${year}).`
                    }
                );
                invalidatePerformanceCache({ currentUser, schoolId });
                showNotification(`Published ${ids.length} results`, 'success');
            }

            setStudents((prev) => prev.map((s) => ({ ...s, status: 'published' })));
        } catch (err) {
            console.error('publishAllResults failed:', err);
            showNotification('Failed to publish results: ' + err.message, 'error');
        } finally {
            setPublishingAll(false);
        }
    };

    const saveScore = async (studentId) => {
        if (isReadOnly) { showNotification('Deadline passed — read-only', 'warning'); return; }
        const val = pendingInputs[studentId];
        if (!val) return;

        const year = ACADEMIC_YEAR;

        let entry;
        if (val && typeof val === 'object' && val.papers) {
            entry = { studentId, papers: val.papers, year };
        } else {
            const score = parseInt(val?.score ?? val, 10);
            const maxScore = parseInt(val?.maxScore ?? 100, 10);
            if (isNaN(score) || score < 0) { showNotification('Invalid score', 'warning'); return; }
            if (maxScore <= 0) { showNotification('Invalid max score', 'warning'); return; }
            entry = { studentId, score, maxScore, year };
        }

        setSaving(true);
        try {
            const schoolId = requireSchoolId(userData);
            const teacherMeta = {
                teacherId: currentUser?.uid,
                teacherName: userData?.fullName || userData?.firstName || ''
            };
            if (!isOnline) {
                await addToSyncQueue('student_scores', 'set', {
                    schoolId, level: selectedLevel, class: selectedClass,
                    subject: selectedSubject, term: selectedTerm,
                    assessmentType, year, ...entry, ...teacherMeta
                });
                showNotification('Score queued offline', 'info');
            } else {
                await saveScoresBatch(
                    schoolId, selectedLevel, selectedClass, selectedSubject,
                    selectedTerm, assessmentType, [entry],
                    { ...teacherMeta, year }
                );
                await AuditLogService.logAction(
                    schoolId,
                    { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
                    AUDIT_ACTIONS.SCORES_SAVED,
                    { entityId: `${studentId}-${selectedSubject}-${assessmentType}`, message: `Saved ${selectedSubject} score for ${selectedClass} (${year}).` }
                );
                invalidatePerformanceCache({ currentUser, schoolId });
                showNotification('Score saved', 'success');
            }
            await loadStudents();
            setPendingInputs(prev => { const n = { ...prev }; delete n[studentId]; return n; });
        } catch (err) {
            console.error('saveScore failed:', err);
            showNotification('Failed to save score', 'error');
        } finally { setSaving(false); }
    };

    const publishResult = async (studentId) => {
        try {
            const schoolId = requireSchoolId(userData);
            const year = ACADEMIC_YEAR;
            await publishScoresBatch(
                schoolId, selectedLevel, selectedClass, selectedSubject,
                selectedTerm, assessmentType, [studentId]
            );
            await AuditLogService.logAction(
                schoolId,
                { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
                AUDIT_ACTIONS.SCORES_PUBLISHED,
                { entityId: `${studentId}-${selectedSubject}-${assessmentType}`, message: `Published ${selectedSubject} results (${year}).` }
            );
            showNotification('Published', 'success');
            setStudents(prev => prev.map(s => s.id === studentId ? { ...s, status: 'published' } : s));
        } catch (err) {
            console.error(err);
            showNotification('Failed to publish', 'error');
        }
    };

    const handleSaveDeadline = async () => {
        if (!isAdmin) return;
        if (!assessmentDeadline) { showNotification('Please set a deadline date and time', 'warning'); return; }
        if (!selectedLevel || !selectedClass || !selectedSubject) {
            showNotification('Please select level, class and subject first', 'warning'); return;
        }
        try {
            const schoolId = requireSchoolId(userData);
            await saveAssessmentConfig(schoolId, {
                level: selectedLevel, cls: selectedClass, subject: selectedSubject,
                assessmentType: deadlineAssessmentType, term: selectedTerm,
                deadline: new Date(assessmentDeadline),
                createdBy: currentUser?.uid, isActive: true
            });
            if (refreshConfigs) refreshConfigs();
            showNotification(`Deadline set for ${deadlineAssessmentType}`, 'success');
        } catch (err) {
            console.error(err);
            showNotification('Failed to set deadline', 'error');
        }
    };

    const handleSavePaperConfig = async ({ papers, showBranchesOnReport: showFlag }) => {
        try {
            const schoolId = requireSchoolId(userData);
            await savePaperConfig(
                schoolId,
                selectedLevel,
                selectedSubject,
                papers,
                currentUser?.uid,
                { showBranchesOnReport: !!showFlag }
            );
            await AuditLogService.logAction(
                schoolId,
                { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
                'PAPER_CONFIG_UPDATED',
                { entityId: `${selectedLevel}-${selectedSubject}`, message: `Updated paper config: ${papers.length} paper(s), branches ${showFlag ? 'shown' : 'hidden'}.` }
            );
            setAllPaperConfigs(prev => ({ ...prev, [selectedSubject]: papers }));
            setAllPaperFlags(prev => ({ ...prev, [selectedSubject]: !!showFlag }));
            setPaperConfig(papers);
            setShowBranchesOnReport(!!showFlag);
            setShowPaperConfigModal(false);
            showNotification('Paper configuration saved', 'success');
        } catch (e) {
            console.error(e);
            showNotification('Failed to save paper config', 'error');
        }
    };

    const getSubjectScoreForStudent = useCallback((studentId, subject) => {
        const scores = studentScores[studentId] || [];
        const hit = scores.find(s => s.subject === subject);
        if (!hit) return null;
        return hit.computedPercentage != null ? hit.computedPercentage : hit.score;
    }, [studentScores]);

    const classSubjectMean = useMemo(() => {
        if (!selectedSubject) return 0;
        const values = students
            .map(s => getSubjectScoreForStudent(s.id, selectedSubject))
            .filter(v => typeof v === 'number');
        if (values.length === 0) return 0;
        return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    }, [students, selectedSubject, getSubjectScoreForStudent]);

    const buildSubjectRankingRows = useCallback(() => {
        const rows = students.map((s) => {
            const score = getSubjectScoreForStudent(s.id, selectedSubject);
            const grade = getCBCGrade(score ?? 0);
            return {
                ...s,
                subjectScores: { [selectedSubject]: score },
                subjectScore: score,
                totalMarks: score ?? 0,
                average: score ?? 0,
                cbcGrade: grade,
            };
        });
        return [...rows].sort((a, b) => {
            const av = a.subjectScore, bv = b.subjectScore;
            if (av === null && bv === null) return 0;
            if (av === null) return 1;
            if (bv === null) return -1;
            return bv - av;
        });
    }, [students, selectedSubject, getSubjectScoreForStudent]);

    const generateCombinedRanking = useCallback(async () => {
        if (!isAdmin) {
            showNotification('Only admins can view the combined ranking report', 'warning');
            return;
        }
        if (!selectedLevel || !selectedClass) {
            showNotification('Please select level and class first', 'warning');
            return;
        }

        let schoolId;
        try { schoolId = requireSchoolId(userData); }
        catch (e) { showNotification(e.message, 'error'); return; }

        setCombinedRankingLoading(true);
        try {
            const allSubjects = getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects);
            if (allSubjects.length === 0) {
                showNotification('No subjects defined for this level', 'warning');
                setCombinedRankingLoading(false);
                return;
            }

            let classStudents = students;
            if (!classStudents.length) {
                classStudents = await getStudents(schoolId, selectedLevel, selectedClass);
            }
            if (classStudents.length === 0) {
                showNotification('No students found for this class', 'warning');
                setCombinedRankingLoading(false);
                return;
            }

            const perSubjectMaps = await Promise.all(
                allSubjects.map(sub =>
                    getScores(schoolId, selectedLevel, selectedClass, sub, selectedTerm, assessmentType)
                        .then(map => ({ subject: sub, map: map || {} }))
                        .catch(err => {
                            console.warn(`getScores failed for ${sub}:`, err?.message || err);
                            return { subject: sub, map: {} };
                        })
                )
            );

            const perStudent = new Map();
            classStudents.forEach(s => {
                perStudent.set(s.id, {
                    id: s.id,
                    firstName: s.firstName,
                    lastName: s.lastName,
                    admissionNumber: s.admissionNumber,
                    studentId: s.studentId,
                    class: s.class,
                    subjectScores: {},
                    totalMarks: 0,
                    assessedCount: 0,
                    average: 0,
                });
            });

            perSubjectMaps.forEach(({ subject, map }) => {
                classStudents.forEach(s => {
                    const arr = map[s.id] || [];
                    const sc = arr.find(x =>
                        x.subject === subject &&
                        x.term === selectedTerm &&
                        x.assessmentType === assessmentType
                    ) || arr[0];
                    const row = perStudent.get(s.id);
                    if (!row) return;
                    if (sc) {
                        const val = sc.computedPercentage != null
                            ? sc.computedPercentage
                            : sc.score;
                        row.subjectScores[subject] =
                            (val != null && !isNaN(val)) ? Number(val) : null;
                    } else {
                        row.subjectScores[subject] = null;
                    }
                });
            });

            const combined = [...perStudent.values()].map(s => {
                let total = 0;
                let count = 0;
                allSubjects.forEach(sub => {
                    const v = s.subjectScores[sub];
                    if (v != null && !isNaN(v)) {
                        total += v;
                        count++;
                    }
                });
                return {
                    ...s,
                    totalMarks: total,
                    expectedTotalMarks: allSubjects.length * 100,
                    assessedCount: count,
                    average: allSubjects.length ? Math.round(total / allSubjects.length) : 0,
                };
            });

            combined.sort((a, b) => (b.average || 0) - (a.average || 0));

            const previewMap = {};
            combined.forEach(s => {
                const arr = [];
                allSubjects.forEach(subject => {
                    const val = s.subjectScores?.[subject];
                    if (val != null) {
                        arr.push({
                            subject,
                            term: selectedTerm,
                            assessmentType,
                            score: val,
                            computedPercentage: val,
                        });
                    }
                });
                previewMap[s.id] = arr;
            });
            setCombinedPreviewScores(previewMap);

            setCombinedRankingData(combined);
            setShowCombinedRankingModal(true);
        } catch (err) {
            console.error('generateCombinedRanking failed:', err);
            showNotification('Failed to generate combined ranking: ' + err.message, 'error');
        } finally {
            setCombinedRankingLoading(false);
        }
    }, [isAdmin, selectedLevel, selectedClass, selectedTerm, assessmentType, students, userData, showNotification]);

    const handleDownloadReportPDF = async (student) => {
        if (!student) return;
        try {
            const scores = studentScores[student.id] || [];
            const result = await downloadStudentReportPDF(student, scores, {
                schoolName, schoolMotto,
                schoolLogo: userData?.schoolLogo || '',
                schoolAddress: userData?.schoolAddress || '',
                schoolPhone: userData?.schoolPhone || '',
                schoolEmail: userData?.schoolEmail || '',
                level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                cls: selectedClass, term: selectedTerm, year: ACADEMIC_YEAR,
                assessmentType, subjects: getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects)
            });
            showNotification(`Report saved${result?.uri ? ' to Downloads/EduPriva' : ''}${result?.filename ? ` as ${result.filename}` : ''}.`, 'success');
        } catch (e) { console.error(e); showNotification('PDF generation failed', 'error'); }
    };

    const handleDownloadRankingPDF = async () => {
        try {
            const data = buildSubjectRankingRows();
            const result = await downloadRankingPDF(data, {
                schoolName, schoolMotto,
                level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                cls: selectedClass, term: selectedTerm, year: ACADEMIC_YEAR,
                assessmentType,
                subjects: [selectedSubject],
                classSubjectMean,
                scope: 'single-subject',
                scopeSubject: selectedSubject,
            });
            showNotification(`Ranking saved${result?.uri ? ' to Downloads/EduPriva' : ''}${result?.filename ? ` as ${result.filename}` : ''}.`, 'success');
        } catch (e) { console.error(e); showNotification('Ranking PDF failed', 'error'); }
    };

    const handleDownloadCombinedRankingPDF = async () => {
        try {
            if (!combinedRankingData || combinedRankingData.length === 0) {
                showNotification('No combined ranking data to download', 'warning');
                return;
            }
            const allSubjects = getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects);
            const result = await downloadRankingPDF(combinedRankingData, {
                schoolName, schoolMotto,
                level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                cls: selectedClass, term: selectedTerm, year: ACADEMIC_YEAR,
                assessmentType,
                subjects: allSubjects,
                scope: 'all-subjects',
            });
            showNotification(`Combined ranking saved${result?.uri ? ' to Downloads/EduPriva' : ''}${result?.filename ? ` as ${result.filename}` : ''}.`, 'success');
        } catch (e) { console.error(e); showNotification('Combined ranking PDF failed', 'error'); }
    };

    const downloadCSV = (content, filename) => {
        const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename; a.click();
        URL.revokeObjectURL(url);
    };

    const exportResultsCSV = () => {
        if (students.length === 0) { showNotification('No data to export', 'warning'); return; }

        const rows = students.map((s) => {
            const score = getSubjectScoreForStudent(s.id, selectedSubject);
            const grade = getCBCGrade(score ?? 0);
            return {
                Name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
                AdmissionNo: s.admissionNumber || s.studentId || '',
                Subject: selectedSubject, Term: selectedTerm, Assessment: assessmentType, Year: ACADEMIC_YEAR,
                Score: score ?? '', Mean: classSubjectMean,
                Grade: score != null ? grade.code : '',
                Points: score != null ? grade.points : ''
            };
        });
        const ranked = [...rows].map((r, i) => ({ ...r, _orig: i })).sort((a, b) => {
            if (a.Score === '' && b.Score === '') return 0;
            if (a.Score === '') return 1;
            if (b.Score === '') return -1;
            return b.Score - a.Score;
        });
        ranked.forEach((r, i) => { r.Rank = i + 1; });
        ranked.sort((a, b) => a._orig - b._orig);
        const finalRows = ranked.map(({ _orig, ...r }) => r);
        const headers = Object.keys(finalRows[0] || {});
        const csv = [headers.join(','), ...finalRows.map(row => headers.map(h => `"${row[h] ?? ''}"`).join(','))].join('\n');
        downloadCSV(csv, `results_${selectedSubject}_${selectedClass}_${selectedTerm}_${ACADEMIC_YEAR}_${new Date().toISOString().slice(0,10)}.csv`);
        showNotification(`Exported ${finalRows.length} ${selectedSubject} score(s)`, 'success');
    };

    const exportRankingCSV = () => {
        if (!isAdmin) return;
        if (students.length === 0) { showNotification('No data to export', 'warning'); return; }

        const rows = buildSubjectRankingRows().map((student, index) => {
            const avg = student.subjectScore ?? 0;
            const cbcGrade = getCBCGrade(avg);
            return {
                Rank: index + 1,
                Name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
                AdmNo: student.admissionNumber || student.studentId || 'N/A',
                Subject: selectedSubject,
                Score: avg,
                Grade: cbcGrade.code,
            };
        });
        const headers = Object.keys(rows[0] || {});
        const csv = [headers.join(','), ...rows.map(row => headers.map(h => `"${row[h] ?? ''}"`).join(','))].join('\n');
        downloadCSV(csv, `subject_ranking_${selectedSubject}_${selectedClass}_${selectedTerm}_${ACADEMIC_YEAR}_${new Date().toISOString().slice(0,10)}.csv`);
        showNotification('Subject ranking exported', 'success');
    };

    const exportCombinedRankingCSV = () => {
        if (!combinedRankingData || combinedRankingData.length === 0) {
            showNotification('No combined ranking data to export', 'warning');
            return;
        }
        const allSubjects = getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects);
        const data = combinedRankingData.map((student, index) => {
            const subjectScores = {};
            allSubjects.forEach(subject => {
                subjectScores[subject] = student.subjectScores?.[subject] ?? '-';
            });
            const avg = student.average || 0;
            const cbcGrade = getCBCGrade(avg);
            return {
                Rank: index + 1,
                Name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
                AdmNo: student.admissionNumber || student.studentId || 'N/A',
                ...subjectScores,
                Total: student.totalMarks || 0,
                Average: avg,
                Grade: cbcGrade.code
            };
        });
        const headers = Object.keys(data[0] || {});
        const csv = [headers.join(','), ...data.map(row => headers.map(h => `"${row[h]}"`).join(','))].join('\n');
        downloadCSV(csv, `combined_ranking_${selectedLevel}_${selectedClass}_${selectedTerm}_${ACADEMIC_YEAR}_${new Date().toISOString().slice(0,10)}.csv`);
        showNotification('Combined ranking exported', 'success');
    };

    const handleImportResults = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (file.size > MAX_IMPORT_SIZE) { showNotification('File too large (max 5 MB)', 'error'); e.target.value = ''; return; }
        if (!selectedLevel || !selectedClass || !selectedSubject) {
            showNotification('Select level, class, subject first', 'warning'); e.target.value = ''; return;
        }

        const schoolId = requireSchoolId(userData);
        const year = ACADEMIC_YEAR;
        const text = await file.text();
        const lines = text.split('\n').filter(l => l.trim());
        if (lines.length < 2) { showNotification('Invalid CSV', 'warning'); e.target.value = ''; return; }

        const header = lines[0].split(',').map(h => h.trim().toLowerCase());
        const iName = header.findIndex(h => h.includes('name'));
        const iAdm = header.findIndex(h => h.includes('adm'));
        const iScore = header.findIndex(h => h.includes('score'));
        const iMax = header.findIndex(h => h.includes('max') || h.includes('out of'));

        if (iScore === -1 || (iName === -1 && iAdm === -1)) {
            showNotification('CSV must have Name or Adm No plus Score', 'error'); e.target.value = ''; return;
        }

        const classStudents = students.length
            ? students
            : await getStudents(schoolId, selectedLevel, selectedClass);

        const byAdmission = new Map();
        classStudents.forEach(s => {
            const key = normalizeAdmissionNumber(s.admissionNumber || s.studentId || '');
            if (key) byAdmission.set(key, s);
        });

        const entries = [];
        let errors = 0;

        for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(',').map(c => c.trim());
            const admNo = iAdm !== -1 ? normalizeAdmissionNumber(cols[iAdm]) : '';
            const score = parseInt(cols[iScore], 10);
            const maxScore = iMax !== -1 ? parseInt(cols[iMax], 10) : 100;
            if (isNaN(score) || score < 0) { errors++; continue; }
            if (!Number.isFinite(maxScore) || maxScore <= 0) { errors++; continue; }
            const student = admNo ? byAdmission.get(admNo) : null;
            if (!student) { errors++; continue; }
            entries.push({ studentId: student.id, score, maxScore, year });
        }

        if (entries.length === 0) {
            showNotification(`No valid rows (${errors} errors)`, 'error'); e.target.value = ''; return;
        }

        await saveScoresBatch(
            schoolId, selectedLevel, selectedClass, selectedSubject,
            selectedTerm, assessmentType, entries,
            { teacherId: currentUser?.uid, teacherName: userData?.fullName || '', year }
        );
        invalidatePerformanceCache({ currentUser, schoolId });
        showNotification(`Imported ${entries.length} scores, ${errors} errors`, 'success');
        await loadStudents();
        e.target.value = '';
    };

    const generateSingleReport = (studentId) => {
        const student = students.find(s => s.id === studentId);
        if (!student) { showNotification('Student not found', 'error'); return; }
        setReportStudent(student);
        setShowReportModal(true);
    };

    const generateSubjectRanking = () => {
        if (students.length === 0) { showNotification('No students loaded. Please load students first.', 'warning'); return; }
        if (!selectedSubject) { showNotification('Please select a subject first.', 'warning'); return; }
        setShowRankingModal(true);
    };

    const viewStudentScores = (studentId) => {
        const student = students.find(s => s.id === studentId);
        if (!student) return;
        setSelectedStudent(student);
        setShowHistoryModal(true);
    };

    const markScorePending = (studentId, value) => {
        if (isReadOnly) { showNotification('Deadline passed — read-only', 'warning'); return; }
        setPendingInputs(prev => ({ ...prev, [studentId]: value }));
    };

    const stats = useMemo(() => {
        const scored = students.filter(s => s.average !== null && s.average !== undefined);
        const avg = scored.length ? Math.round(scored.reduce((a, s) => a + s.average, 0) / scored.length) : 0;
        const high = scored.length ? Math.max(...scored.map(s => s.average)) : 0;
        const low = scored.length ? Math.min(...scored.map(s => s.average)) : 0;
        return {
            totalStudents: students.length, scored: scored.length,
            notScored: students.length - scored.length,
            avgScore: avg, highest: high, lowest: low
        };
    }, [students]);

    if (loading) return <LoadingSpinner fullScreen text="Loading results..." />;

    return (
        <Layout title="Results (CBC)">
            {!isLevelOpen && (
                <div style={{
                    background: 'var(--surface-subtle)', color: 'var(--danger)', padding: '10px 20px',
                    borderRadius: '8px', marginBottom: '20px', display: 'flex',
                    alignItems: 'center', gap: '10px', fontSize: '14px', border: '1px solid var(--surface-subtle)'
                }}>
                    <i className="fas fa-lock"></i>
                    <span><strong>Level Closed for Entry!</strong> Result entry is currently closed for this level. Scores are read-only.</span>
                </div>
            )}

            <div className="stats-grid">
                <div className="stat-card"><div className="stat-label">Total Students</div><div className="stat-value">{stats.totalStudents}</div></div>
                <div className="stat-card"><div className="stat-label">Scored</div><div className="stat-value">{stats.scored}</div></div>
                <div className="stat-card"><div className="stat-label">Not Scored</div><div className="stat-value">{stats.notScored}</div></div>
                <div className="stat-card"><div className="stat-label">Average Score</div><div className="stat-value">{stats.avgScore}%</div></div>
            </div>

            <div className="selection-area" style={{
                background: 'white', borderRadius: '12px', padding: '25px',
                boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', marginBottom: '25px',
                display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: '15px', alignItems: 'end'
            }}>
                <div className="form-group" style={{ marginBottom: '0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--secondary)', marginBottom: '5px' }}>
                        Select Level <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                    <select value={selectedLevel} onChange={handleLevelChange}
                        style={{ width: '100%', padding: '10px 15px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white' }}>
                        <option value="">Select Level</option>
                        {availableLevels.map(level => (
                            <option key={level} value={level}>{LEVEL_DISPLAY_NAMES[level] || level}</option>
                        ))}
                    </select>
                </div>

                <div className="form-group" style={{ marginBottom: '0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--secondary)', marginBottom: '5px' }}>
                        Select Class <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                    <select value={selectedClass} onChange={handleClassChange}
                        style={{ width: '100%', padding: '10px 15px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white' }}>
                        <option value="">Select Class</option>
                        {availableClasses.map(cls => <option key={cls} value={cls}>{cls}</option>)}
                    </select>
                </div>

                <div className="form-group" style={{ marginBottom: '0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--secondary)', marginBottom: '5px' }}>
                        Select Subject <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                        <select value={selectedSubject} onChange={handleSubjectChange}
                            style={{ flex: 1, padding: '10px 15px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white' }}>
                            <option value="">Select Subject</option>
                            {availableSubjects.map(subject => <option key={subject} value={subject}>{subject}</option>)}
                        </select>
                        {isAdmin && selectedSubject && (
                            <button
                                type="button"
                                onClick={() => setShowPaperConfigModal(true)}
                                title="Configure papers for this subject"
                                style={{
                                    padding: '8px 12px', border: '2px solid var(--primary)',
                                    borderRadius: 8, background: 'var(--border)', color: 'var(--primary)',
                                    cursor: 'pointer', fontWeight: 600, fontSize: 13
                                }}
                            >
                                <i className="fas fa-cog"></i>
                                {paperConfig.length > 0 ? ` ${paperConfig.length}p` : ''}
                            </button>
                        )}
                    </div>
                    {paperConfig.length > 0 && (
                        <div style={{ fontSize: 11, color: 'var(--success)', marginTop: 3, fontWeight: 600 }}>
                            <i className="fas fa-layer-group"></i> Multi-paper:{' '}
                            {paperConfig.map(p => `${p.name} (${p.weight}%)`).join(' • ')}
                            {' '}
                            <span style={{ color: showBranchesOnReport ? 'var(--success)' : 'var(--gray)' }}>
                                {showBranchesOnReport ? '• shown on report' : '• hidden on report'}
                            </span>
                        </div>
                    )}
                </div>

                <div className="form-group" style={{ marginBottom: '0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--secondary)', marginBottom: '5px' }}>
                        Term <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                    <select value={selectedTerm} onChange={handleTermChange}
                        style={{ width: '100%', padding: '10px 15px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white' }}>
                        <option value="Term 1">Term 1</option>
                        <option value="Term 2">Term 2</option>
                        <option value="Term 3">Term 3</option>
                    </select>
                </div>

                <div className="form-group" style={{ marginBottom: '0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--secondary)', marginBottom: '5px' }}>Assessment Type</label>
                    <select value={assessmentType} onChange={handleAssessmentTypeChange}
                        style={{ width: '100%', padding: '10px 15px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white' }}>
                        {ASSESSMENT_TYPES.map(type => <option key={type.value} value={type.value}>{type.label}</option>)}
                    </select>
                </div>

                <button className="btn btn-primary"
                    style={{
                        padding: '10px 20px', border: 'none', borderRadius: '8px',
                        fontWeight: '600', cursor: 'pointer', display: 'inline-flex',
                        alignItems: 'center', gap: '8px', fontSize: '14px',
                        background: 'var(--primary)', color: 'white'
                    }}
                    onClick={loadStudents}
                    disabled={loading || !selectedLevel || !selectedClass || !selectedSubject}
                >
                    <i className="fas fa-users"></i> Load Students
                </button>
            </div>

            {isAdmin && (
                <div style={{
                    background: 'white', borderRadius: '12px', padding: '20px',
                    boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', marginBottom: '25px',
                    border: '2px solid var(--primary)', borderLeft: '4px solid var(--primary)'
                }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '15px', flexWrap: 'wrap', gap: '15px' }}>
                        <div>
                            <h4 style={{ marginBottom: '5px', color: 'var(--secondary)' }}>
                                <i className="fas fa-lock-open"></i> Level & Assessment Entry Controls
                            </h4>
                            <p style={{ fontSize: '13px', color: 'var(--gray)', margin: 0 }}>
                                Select assessment type and toggle result entry open or closed for each school level.
                            </p>
                        </div>
                        <select value={controlAssessmentType} onChange={(e) => setControlAssessmentType(e.target.value)}
                            style={{ padding: '8px 12px', border: '2px solid var(--border)', borderRadius: '8px', fontSize: '14px', background: 'white', fontWeight: '600' }}>
                            {ASSESSMENT_TYPES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
                        </select>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '15px' }}>
                        {schoolLevels.map(lvl => {
                            const isOpen = levelPermissions[lvl]?.[controlAssessmentType] !== false;
                            return (
                                <div key={lvl} style={{
                                    padding: '15px',
                                    background: isOpen ? 'var(--surface-subtle)' : 'var(--surface)',
                                    borderRadius: '10px',
                                    border: `1px solid ${isOpen ? 'var(--surface-subtle)' : 'var(--surface-subtle)'}`,
                                    display: 'flex', flexDirection: 'column',
                                    justifyContent: 'space-between', gap: '10px'
                                }}>
                                    <div>
                                        <div style={{ fontWeight: 'bold', fontSize: '14px', color: 'var(--brand-dark)' }}>
                                            {LEVEL_DISPLAY_NAMES[lvl] || lvl}
                                        </div>
                                        <div style={{ fontSize: '12px', color: isOpen ? 'var(--success)' : 'var(--danger)', marginTop: '2px' }}>
                                            Status: <strong>{isOpen ? 'OPEN FOR ENTRY' : 'CLOSED'}</strong>
                                        </div>
                                    </div>
                                    <button onClick={() => handleToggleLevelPermission(lvl, !isOpen)}
                                        style={{
                                            padding: '8px 12px', border: 'none', borderRadius: '6px',
                                            fontWeight: '600', fontSize: '13px', cursor: 'pointer',
                                            background: isOpen ? 'var(--danger)' : 'var(--success)', color: 'white',
                                            display: 'inline-flex', alignItems: 'center',
                                            justifyContent: 'center', gap: '6px'
                                        }}>
                                        <i className={isOpen ? 'fas fa-lock' : 'fas fa-lock-open'}></i>
                                        {isOpen ? 'Close Level' : 'Open Level'}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {stats.totalStudents > 0 && (
                <div style={{
                    background: 'white', borderRadius: '12px', padding: '15px 20px',
                    boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', marginBottom: '25px',
                    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '15px'
                }}>
                    {[
                        { label: 'Total Students', value: stats.totalStudents, color: 'var(--secondary)' },
                        { label: 'Scored', value: stats.scored, color: 'var(--success)' },
                        { label: 'Not Scored', value: stats.notScored, color: 'var(--danger)' },
                        { label: 'Average', value: `${stats.avgScore}%`, color: 'var(--secondary)' },
                        { label: 'Highest', value: `${stats.highest}%`, color: 'var(--success)' },
                        { label: 'Lowest', value: `${stats.lowest}%`, color: 'var(--danger)' }
                    ].map((item, i) => (
                        <div key={i} style={{ textAlign: 'center' }}>
                            <div style={{ fontSize: '10px', color: 'var(--gray)', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.3px' }}>{item.label}</div>
                            <div style={{ fontSize: '18px', fontWeight: '700', color: item.color, marginTop: '2px' }}>{item.value}</div>
                        </div>
                    ))}
                </div>
            )}

            <div style={{ display: 'flex', gap: '10px', marginBottom: '20px', flexWrap: 'wrap' }}>
                <button className="btn btn-success"
                    style={{
                        padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                        cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                        gap: '8px', fontSize: '14px', background: 'var(--success)', color: 'white'
                    }}
                    onClick={saveAllScores}
                    disabled={saving || students.length === 0 || isReadOnly || Object.keys(pendingInputs).length === 0}
                >
                    <i className="fas fa-save"></i> {saving ? 'Saving...' : `Save All (${Object.keys(pendingInputs).length})`}
                </button>

                <button className="btn btn-primary"
                    style={{
                        padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                        cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                        gap: '8px', fontSize: '14px', background: 'var(--primary)', color: 'white'
                    }}
                    onClick={publishAllResults}
                    disabled={publishingAll || students.length === 0 || isReadOnly}
                >
                    <i className="fas fa-upload"></i> {publishingAll ? 'Publishing...' : 'Publish All'}
                </button>

                <button className="btn btn-warning"
                    style={{
                        padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                        cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                        gap: '8px', fontSize: '14px', background: 'var(--warning)', color: 'white'
                    }}
                    onClick={generateSubjectRanking}
                    disabled={students.length === 0 || !selectedSubject}
                >
                    <i className="fas fa-trophy"></i>{' '}
                    Subject Ranking{selectedSubject ? ` (${selectedSubject})` : ''}
                </button>

                {isAdmin && (
                    <button className="btn btn-warning"
                        style={{
                            padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                            cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                            gap: '8px', fontSize: '14px', background: 'var(--warning)', color: 'white'
                        }}
                        onClick={generateCombinedRanking}
                        disabled={combinedRankingLoading || !selectedLevel || !selectedClass}
                    >
                        <i className="fas fa-layer-group"></i>{' '}
                        {combinedRankingLoading ? 'Loading…' : 'Combined Ranking Report'}
                    </button>
                )}

                <button className="btn btn-info"
                    style={{
                        padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                        cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                        gap: '8px', fontSize: '14px', background: 'var(--info)', color: 'white'
                    }}
                    onClick={handleDownloadRankingPDF}
                    disabled={students.length === 0 || !selectedSubject}
                >
                    <i className="fas fa-file-pdf"></i>{' '}
                    Ranking PDF{selectedSubject ? ` (${selectedSubject})` : ''}
                </button>

                {isAdmin && combinedRankingData && combinedRankingData.length > 0 && (
                    <button className="btn btn-info"
                        style={{
                            padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                            cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                            gap: '8px', fontSize: '14px', background: 'var(--text-secondary)', color: 'white'
                        }}
                        onClick={handleDownloadCombinedRankingPDF}
                    >
                        <i className="fas fa-file-pdf"></i> Combined Ranking PDF
                    </button>
                )}

                {isAdmin && (
                    <button className="btn btn-info"
                        style={{
                            padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                            cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                            gap: '8px', fontSize: '14px', background: 'var(--text-secondary)', color: 'white'
                        }}
                        onClick={exportRankingCSV}
                        disabled={students.length === 0}
                    >
                        <i className="fas fa-download"></i> Export Subject Ranking CSV
                    </button>
                )}

                {isAdmin && combinedRankingData && combinedRankingData.length > 0 && (
                    <button className="btn btn-info"
                        style={{
                            padding: '10px 20px', border: 'none', borderRadius: '8px', fontWeight: '600',
                            cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                            gap: '8px', fontSize: '14px', background: 'var(--text-secondary)', color: 'white'
                        }}
                        onClick={exportCombinedRankingCSV}
                    >
                        <i className="fas fa-download"></i> Export Combined Ranking CSV
                    </button>
                )}

                <button className="btn btn-outline"
                    style={{
                        padding: '10px 20px', border: '2px solid var(--border)', borderRadius: '8px',
                        fontWeight: '600', cursor: 'pointer', display: 'inline-flex',
                        alignItems: 'center', gap: '8px', fontSize: '14px',
                        background: 'transparent', color: 'var(--secondary)'
                    }}
                    onClick={exportResultsCSV}
                    disabled={students.length === 0}
                >
                    <i className="fas fa-file-csv"></i>{' '}
                    Export Score Sheet{selectedSubject ? ` (${selectedSubject})` : ''}
                </button>

                {isAdmin && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <input type="file" accept=".csv" id="importResults"
                            style={{ display: 'none' }} onChange={handleImportResults} />
                        <label htmlFor="importResults"
                            style={{
                                padding: '10px 20px', border: '2px dashed var(--primary)',
                                borderRadius: '8px', fontWeight: '600', cursor: 'pointer',
                                display: 'inline-flex', alignItems: 'center', gap: '8px',
                                fontSize: '14px', background: 'var(--surface)', color: 'var(--primary)'
                            }}>
                            <i className="fas fa-upload"></i> Import Results
                        </label>
                        <span style={{ fontSize: '12px', color: 'var(--gray)' }}>CSV: Name, Adm No, Score, Max</span>
                    </div>
                )}
            </div>

            <ResultsTable
                students={students}
                pendingInputs={pendingInputs}
                setPendingInputs={setPendingInputs}
                onInputChange={markScorePending}
                isReadOnly={isReadOnly}
                saving={saving}
                currentPage={currentPage}
                setCurrentPage={setCurrentPage}
                pageSize={pageSize}
                onSave={saveScore}
                onPublish={publishResult}
                onViewScores={(s) => viewStudentScores(s.id)}
                onGenerateReport={(s) => generateSingleReport(s.id)}
                onDownloadPDF={handleDownloadReportPDF}
                paperConfig={paperConfig}
            />

            {showHistoryModal && selectedStudent && (
                <ScoreHistoryModal
                    student={selectedStudent}
                    scores={studentScores[selectedStudent.id] || []}
                    context={{ cls: selectedClass, subject: selectedSubject, term: selectedTerm }}
                    onClose={() => setShowHistoryModal(false)}
                />
            )}

            {showReportModal && reportStudent && (
                <ReportModal
                    student={reportStudent}
                    scores={studentScores[reportStudent.id] || []}
                    meta={{
                        schoolName, schoolMotto,
                        level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                        cls: selectedClass, term: selectedTerm, assessmentType,
                        subjects: getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects)
                    }}
                    onClose={() => setShowReportModal(false)}
                    onDownloadPDF={() => handleDownloadReportPDF(reportStudent)}
                />
            )}

            {showRankingModal && (
                <RankingModal
                    students={buildSubjectRankingRows()}
                    studentScores={studentScores}
                    meta={{
                        schoolName, schoolMotto,
                        level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                        cls: selectedClass, term: selectedTerm, assessmentType,
                        subjects: [selectedSubject],
                        scope: 'single-subject',
                        scopeSubject: selectedSubject,
                        classSubjectMean,
                    }}
                    onClose={() => setShowRankingModal(false)}
                    onDownloadPDF={handleDownloadRankingPDF}
                />
            )}

            {showCombinedRankingModal && combinedRankingData && (
                <RankingModal
                    students={combinedRankingData}
                    studentScores={combinedPreviewScores}
                    meta={{
                        schoolName, schoolMotto,
                        level: LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel,
                        cls: selectedClass, term: selectedTerm,
                        assessmentType,
                        subjects: getExpectedSubjects(selectedLevel, schoolProfileData?.customSubjects),
                        scope: 'all-subjects',
                        isCombined: true,
                    }}
                    onClose={() => setShowCombinedRankingModal(false)}
                    onDownloadPDF={handleDownloadCombinedRankingPDF}
                />
            )}

            {showPaperConfigModal && selectedSubject && (
                <PaperConfigModal
                    subject={selectedSubject}
                    level={LEVEL_DISPLAY_NAMES[selectedLevel] || selectedLevel}
                    initialPapers={paperConfig}
                    initialShowBranchesOnReport={showBranchesOnReport}
                    onSave={handleSavePaperConfig}
                    onClose={() => setShowPaperConfigModal(false)}
                />
            )}

            <style>{`
                .stat-card { transition: all 0.3s; }
                .stat-card:hover { transform: translateY(-2px); box-shadow: 0 10px 25px color-mix(in srgb, var(--text) 10%, transparent); }
                .score-input:focus { outline: none; border-color: var(--primary) !important; box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand-primary) 10%, transparent); }
                .btn-primary:hover { background: var(--primary-dark) !important; transform: translateY(-2px); }
                .btn-success:hover { opacity: 0.9; transform: translateY(-2px); }
                .btn-warning:hover { opacity: 0.9; transform: translateY(-2px); }
                .btn-info:hover { opacity: 0.9; transform: translateY(-2px); }
                .btn-outline:hover { border-color: var(--primary); color: var(--primary); }
                .modal-close:hover { background: var(--border); }
                select:focus { outline: none; border-color: var(--primary) !important; }
                @media (max-width: 1024px) { .selection-area { grid-template-columns: 1fr 1fr 1fr !important; } }
                @media (max-width: 768px) {
                    .stats-grid { grid-template-columns: repeat(2, 1fr) !important; }
                    .selection-area { grid-template-columns: 1fr !important; }
                }
                @media (max-width: 480px) { .stats-grid { grid-template-columns: 1fr !important; } }
            `}</style>
        </Layout>
    );
}
