// src/pages/TeacherReports.jsx
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { getSupabaseClient } from '../../services/supabaseAuth';
import Layout from '../../components/Layout/Layout';
import LoadingSpinner from '../../components/Common/LoadingSpinner';
import { showAppNotice } from '../../utils/appNotice';
import {
    LEVEL_DISPLAY_NAMES,
    LEVEL_BADGE_CLASSES,
    getCBCGrade
} from '../../utils/constants';
import {
    downloadTeacherRecordPDF,
    downloadTeacherReportsAllPDF
} from '../../services/pdf';
import { getCachedStudentRoster } from '../../services/studentRosterService';

// ---- Constants ----
const PAGE_SIZE = 15;
const QUERY_LIMIT = 500;
const MAX_STUDENTS_TO_FETCH = 100;

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const SCORES_TABLE = 'edupriva_student_scores';
const STUDENTS_TABLE = 'edupriva_students';
const TEACHERS_TABLE = 'edupriva_teachers';

function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

function flattenRow(row) {
    return { id: row.firestore_id, ...(row.document || {}) };
}

function userDataDescribesTeacher(ud) {
    if (!ud) return false;
    if (Array.isArray(ud.assignments) && ud.assignments.length > 0) return true;
    if (Array.isArray(ud.classes) && ud.classes.length > 0) return true;
    if (Array.isArray(ud.subjects) && ud.subjects.length > 0) return true;
    if (Array.isArray(ud.levels) && ud.levels.length > 0) return true;
    if (ud.level) return true;
    return false;
}

export default function TeacherReports() {
    const navigate = useNavigate();
    const { currentUser, userData, userRole } = useAuth();

    const [loading, setLoading] = useState(true);
    const [exporting, setExporting] = useState(false);

    const [teacherData, setTeacherData] = useState(null);
    const [students, setStudents] = useState([]);
    const [allScores, setAllScores] = useState([]);

    const [filters, setFilters] = useState({
        level: '',
        subject: '',
        studentId: ''
    });

    const [currentPage, setCurrentPage] = useState(1);

    // ---- Filtered scores ----
    const filteredScores = useMemo(() => {
        const { level, subject, studentId } = filters;
        return allScores.filter((s) => {
            if (level && s.level !== level) return false;
            if (subject && s.subject !== subject) return false;
            if (studentId && s.studentId !== studentId) return false;
            return true;
        });
    }, [allScores, filters]);

    // ---- Stats ----
    const stats = useMemo(() => {
        if (allScores.length === 0) {
            return { totalAssessments: 0, studentsAssessed: 0, subjectsTaught: 0, avgScore: 0 };
        }
        const studentIds = new Set();
        const subjects = new Set();
        let total = 0;
        let count = 0;
        for (const s of allScores) {
            if (s.studentId) studentIds.add(s.studentId);
            if (s.subject) subjects.add(s.subject);
            if (typeof s.score === 'number') {
                total += s.score;
                count++;
            }
        }
        return {
            totalAssessments: allScores.length,
            studentsAssessed: studentIds.size,
            subjectsTaught: subjects.size,
            avgScore: count > 0 ? Math.round(total / count) : 0
        };
    }, [allScores]);

    // ---- Dropdown options ----
    const availableSubjects = useMemo(() => {
        const set = new Set();
        allScores.forEach((s) => { if (s.subject) set.add(s.subject); });
        return [...set].sort();
    }, [allScores]);

    const availableStudents = useMemo(() => {
        return students
            .slice()
            .sort((a, b) => (a.firstName || '').localeCompare(b.firstName || ''))
            .map((s) => ({
                id: s.id,
                name: `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Unknown'
            }));
    }, [students]);

    const showNotification = useCallback((message, type = 'info') => {
        showAppNotice(message, type);
    }, []);

    // ------------------------------------------------------------
    // Resolve the teacher record (Supabase)
    // ------------------------------------------------------------
    const resolveTeacherData = useCallback(async (schoolId) => {
        // 1) Prefer userData when it describes a teacher
        if (userDataDescribesTeacher(userData)) {
            const fullName = userData.fullName
                || `${userData.firstName || ''} ${userData.lastName || ''}`.trim()
                || currentUser?.displayName
                || 'Teacher';
            const parts = fullName.split(/\s+/);
            return {
                id: currentUser.uid,
                firstName: userData.firstName || parts[0] || 'Teacher',
                lastName: userData.lastName || parts.slice(1).join(' ') || '',
                fullName,
                email: userData.email || currentUser.email,
                schoolId,
                profileImageUrl: userData.profileImageUrl || userData.schoolLogo || '',
                assignments: Array.isArray(userData.assignments) ? userData.assignments : [],
                classes: Array.isArray(userData.classes) ? userData.classes : [],
                subjects: Array.isArray(userData.subjects) ? userData.subjects : [],
                level: userData.level || ''
            };
        }

        // 2) Fall back to edupriva_teachers by email
        try {
            const supabase = requireClient();
            const { data, error } = await supabase
                .from(TEACHERS_TABLE)
                .select('firestore_id, document')
                .ilike('document->>email', currentUser.email || '')
                .limit(1);
            if (error) console.warn('teachers lookup failed:', error.message);
            if (data && data.length > 0) {
                return flattenRow(data[0]);
            }
        } catch (err) {
            console.warn('teachers collection lookup failed:', err);
        }

        // 3) Last resort: minimal object
        if (currentUser) {
            const fullName = userData?.fullName
                || currentUser.displayName
                || (userData?.email || currentUser.email || '').split('@')[0];
            const parts = fullName.split(/\s+/);
            return {
                id: currentUser.uid,
                firstName: userData?.firstName || parts[0] || 'Teacher',
                lastName: userData?.lastName || parts.slice(1).join(' ') || '',
                fullName,
                email: userData?.email || currentUser.email,
                schoolId
            };
        }

        return null;
    }, [currentUser, userData]);

    // ---- Load teacher + scores (Supabase) ----
    const loadTeacherData = useCallback(async () => {
        setLoading(true);
        try {
            const schoolId = userData?.schoolId;
            if (!schoolId) {
                showNotification('School ID not found', 'error');
                setLoading(false);
                return;
            }

            // 1. Resolve teacher
            const teacher = await resolveTeacherData(schoolId);
            setTeacherData(teacher);

            // 2. Load scores — one query, sorted client-side
            const supabase = requireClient();
            const { data: scoreRows, error: scoreErr } = await supabase
                .from(SCORES_TABLE)
                .select('firestore_id, document')
                .eq('school_id', schoolId)
                .eq('document->>teacherId', currentUser.uid)
                .limit(QUERY_LIMIT);

            if (scoreErr) throw scoreErr;

            const rawScores = (scoreRows || [])
                .map((row) => {
                    const data = row.document || {};
                    const recordedAtRaw = data.recordedAt;
                    const ts = recordedAtRaw ? new Date(recordedAtRaw) : null;
                    return {
                        id: row.firestore_id,
                        ...data,
                        _recordedAt: ts,
                        recordedAtDisplay: ts && !isNaN(ts) ? ts.toLocaleDateString() : 'N/A',
                    };
                })
                // Sort by recordedAt desc (mirrors the old orderBy)
                .sort((a, b) => {
                    const ta = a._recordedAt ? a._recordedAt.getTime() : 0;
                    const tb = b._recordedAt ? b._recordedAt.getTime() : 0;
                    return tb - ta;
                });

            setAllScores(rawScores);

            // 3. Resolve student identities
            const uniqueIds = [...new Set(rawScores.map((s) => s.studentId).filter(Boolean))];
            const studentsMap = new Map();

            // 3a. Try cached roster first
            const cachedRoster = await getCachedStudentRoster(schoolId);
            if (cachedRoster) {
                const matching = new Set(uniqueIds);
                cachedRoster.forEach((student) => {
                    if (matching.has(student.id)) studentsMap.set(student.id, student);
                });
            }

            // 3b. For any missing student IDs, fetch from Supabase
            const stillMissing = uniqueIds.filter((id) => !studentsMap.has(id));
            if (stillMissing.length > 0) {
                const limitedIds = stillMissing.slice(0, MAX_STUDENTS_TO_FETCH);
                const { data: studentRows, error: stuErr } = await supabase
                    .from(STUDENTS_TABLE)
                    .select('firestore_id, document')
                    .eq('school_id', schoolId)
                    .in('firestore_id', limitedIds);

                if (stuErr) console.warn('student lookup failed:', stuErr.message);
                (studentRows || []).forEach((row) => {
                    studentsMap.set(row.firestore_id, flattenRow(row));
                });
            }

            setStudents([...studentsMap.values()]);
        } catch (error) {
            console.error('loadTeacherData failed:', error);
            showNotification('Failed to load reports: ' + error.message, 'error');
        } finally {
            setLoading(false);
        }
    }, [currentUser, userData, showNotification, resolveTeacherData]);

    useEffect(() => {
        if (currentUser && userData) loadTeacherData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentUser?.uid, userData?.schoolId]);

    // ---- Filter handlers (unchanged) ----
    const handleFilterChange = (e) => {
        const key = e.target.name || e.target.id.replace('filter', '').toLowerCase();
        setFilters((prev) => ({
            ...prev,
            [key === 'filterlevel' ? 'level'
                : key === 'filtersubject' ? 'subject'
                : key === 'filterstudent' ? 'studentId'
                : key]: e.target.value
        }));
        setCurrentPage(1);
    };

    const clearFilters = () => {
        setFilters({ level: '', subject: '', studentId: '' });
        setCurrentPage(1);
    };

    const refreshData = () => {
        if (userData?.schoolId) {
            loadTeacherData();
            showNotification('Data refreshed', 'success');
        }
    };

    const viewRecord = (id) => {
        const score = allScores.find((s) => s.id === id);
        if (!score) return showNotification('Record not found', 'error');
        const student = students.find((s) => s.id === score.studentId);
        const studentName = student
            ? `${student.firstName || ''} ${student.lastName || ''}`.trim()
            : 'Unknown Student';
        const grade = getCBCGrade(score.score || 0);
        alert(
            `📊 Assessment Record\n` +
            `────────────────────\n` +
            `Student: ${studentName}\n` +
            `Subject: ${score.subject || 'N/A'}\n` +
            `Level: ${LEVEL_DISPLAY_NAMES[score.level] || score.level || 'N/A'}\n` +
            `Class: ${score.class || 'N/A'}\n` +
            `Score: ${score.score || 0}%\n` +
            `CBC Level: ${grade.code} (${grade.label})\n` +
            `Points: ${grade.points.toFixed(1)}\n` +
            `Assessment: ${score.assessmentType || 'N/A'}\n` +
            `Date: ${score.recordedAtDisplay || 'N/A'}\n` +
            `Teacher: ${teacherData?.firstName || ''} ${teacherData?.lastName || ''}`
        );
    };

    const buildMeta = () => ({
        schoolName: userData?.schoolName || 'EDUPRIVA',
        schoolMotto: userData?.schoolMotto || 'Powering Modern Education',
        schoolLogo: userData?.schoolLogo || '',
        schoolAddress: userData?.schoolAddress || '',
        schoolPhone: userData?.schoolPhone || '',
        schoolEmail: userData?.schoolEmail || '',
        year: new Date().getFullYear()
    });

    const buildRecordForPDF = (score) => {
        const student = students.find((s) => s.id === score.studentId);
        const studentName = student
            ? `${student.firstName || ''} ${student.lastName || ''}`.trim()
            : 'Unknown Student';
        return {
            studentName,
            admissionNumber: student?.admissionNumber || student?.studentId || 'N/A',
            subject: score.subject || 'N/A',
            level: score.level || 'N/A',
            levelDisplay: LEVEL_DISPLAY_NAMES[score.level] || score.level || 'N/A',
            class: score.class || 'N/A',
            score: score.score || 0,
            assessmentType: score.assessmentType || 'N/A',
            recordedAtDisplay: score.recordedAtDisplay || 'N/A',
            remarks: score.remarks || ''
        };
    };

    const exportRecord = async (id) => {
        const score = allScores.find((s) => s.id === id);
        if (!score) return showNotification('Record not found', 'error');
        setExporting(true);
        try {
            const result = await downloadTeacherRecordPDF(buildRecordForPDF(score), buildMeta(), teacherData);
            showNotification(`PDF saved${result?.location ? ` to ${result.location}` : ''}${result?.filename ? ` as ${result.filename}` : ''}.`, 'success');
        } catch (err) {
            console.error('Export error:', err);
            showNotification('Failed to export PDF: ' + err.message, 'error');
        } finally {
            setExporting(false);
        }
    };

    const exportAllReports = async () => {
        if (filteredScores.length === 0) {
            return showNotification('No records to export', 'warning');
        }
        setExporting(true);
        try {
            const records = filteredScores.map(buildRecordForPDF);
            const result = await downloadTeacherReportsAllPDF(records, buildMeta(), teacherData);
            showNotification(`Reports saved${result?.uri ? ' to Downloads/EduPriva' : ''}${result?.filename ? ` as ${result.filename}` : ''}.`, 'success');
        } catch (err) {
            console.error('Export all error:', err);
            showNotification('Failed to export reports: ' + err.message, 'error');
        } finally {
            setExporting(false);
        }
    };

    const pagedScores = useMemo(() => {
        const start = (currentPage - 1) * PAGE_SIZE;
        return filteredScores.slice(start, start + PAGE_SIZE);
    }, [filteredScores, currentPage]);

    const renderRow = (score, index) => {
        const student = students.find((s) => s.id === score.studentId);
        const studentName = student
            ? `${student.firstName || ''} ${student.lastName || ''}`.trim()
            : 'Unknown Student';
        const grade = getCBCGrade(score.score || 0);
        const levelDisplay = LEVEL_DISPLAY_NAMES[score.level] || score.level || 'N/A';

        const levelColors = {
            'pre-primary': 'var(--surface-muted)',
            'lower-primary': 'var(--brand-primary)',
            'upper-primary': 'var(--surface-muted)',
            'junior-school': 'var(--brand-primary)',
            'senior-school': 'var(--brand-primary)'
        };

        const globalIndex = (currentPage - 1) * PAGE_SIZE + index + 1;

        return (
            <tr key={score.id}>
                <td>{globalIndex}</td>
                <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{
                            width: 36, height: 36, borderRadius: '50%',
                            background: 'var(--brand-primary)', color: 'white',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            fontWeight: 600, fontSize: 14, flexShrink: 0
                        }}>
                            {studentName.charAt(0) || 'S'}
                        </div>
                        <div>
                            <div style={{ fontWeight: 500, color: 'var(--brand-dark)' }}>{studentName}</div>
                            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{student?.email || ''}</div>
                        </div>
                    </div>
                </td>
                <td>
                    <span style={{
                        display: 'inline-block', padding: '3px 12px', borderRadius: 12,
                        fontSize: 12, fontWeight: 600,
                        background: levelColors[score.level] || 'var(--text-muted)',
                        color: ['pre-primary', 'lower-primary', 'upper-primary'].includes(score.level)
                            ? 'var(--text)' : 'white'
                    }}>
                        {levelDisplay}
                    </span>
                </td>
                <td>{score.subject || 'N/A'}</td>
                <td style={{ fontWeight: 600 }}>{score.score || 0}%</td>
                <td>
                    <span style={{
                        display: 'inline-block', padding: '2px 10px', borderRadius: 12,
                        fontSize: 11, fontWeight: 700, minWidth: 35,
                        background: 'var(--surface-subtle)',
                        color: grade.level === 'EE' ? 'var(--success)'
                            : grade.level === 'ME' ? 'var(--brand-primary)'
                            : grade.level === 'AE' ? 'var(--warning)' : 'var(--danger)',
                        border: `1px solid ${
                            grade.level === 'EE' ? 'var(--success)'
                            : grade.level === 'ME' ? 'var(--success)'
                            : grade.level === 'AE' ? 'var(--warning)' : 'var(--danger)'
                        }`
                    }}>
                        {grade.code}
                    </span>
                </td>
                <td style={{ textAlign: 'center', fontWeight: 700 }}>
                    {grade.points.toFixed(1)}
                </td>
                <td>
                    <span style={{
                        fontSize: 11, padding: '2px 10px',
                        background: 'var(--surface)', borderRadius: 10, display: 'inline-block'
                    }}>
                        {score.assessmentType || 'N/A'}
                    </span>
                </td>
                <td>{score.recordedAtDisplay || 'N/A'}</td>
                <td>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        <button onClick={() => viewRecord(score.id)} style={btn('var(--brand-primary)')}>
                            <i className="fas fa-eye"></i>
                        </button>
                        <button
                            onClick={() => exportRecord(score.id)}
                            disabled={exporting}
                            style={btn('var(--success)')}
                        >
                            <i className="fas fa-file-pdf"></i>
                        </button>
                    </div>
                </td>
            </tr>
        );
    };

    const totalPages = Math.ceil(filteredScores.length / PAGE_SIZE);

    if (loading) return <LoadingSpinner fullScreen text="Loading reports..." />;

    return (
        <Layout title="My Reports">
            <div className="stats-grid" style={{
                display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: 20, marginBottom: 30
            }}>
                {[
                    { label: 'Total Assessments', value: stats.totalAssessments },
                    { label: 'Students Assessed', value: stats.studentsAssessed },
                    { label: 'Subjects Taught', value: stats.subjectsTaught },
                    { label: 'Average Score', value: `${stats.avgScore}%` }
                ].map((s, i) => (
                    <div key={i} className="stat-card" style={{
                        background: 'white', borderRadius: 12, padding: 20,
                        boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)'
                    }}>
                        <div style={{
                            fontSize: 13, color: 'var(--text-muted)', fontWeight: 500,
                            textTransform: 'uppercase', letterSpacing: '0.5px'
                        }}>{s.label}</div>
                        <div style={{
                            fontSize: 28, fontWeight: 700, color: 'var(--brand-dark)', marginTop: 5
                        }}>{s.value}</div>
                    </div>
                ))}
            </div>

            <div className="filters-section" style={{
                background: 'white', borderRadius: 12, padding: 20,
                boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', marginBottom: 25,
                display: 'flex', flexWrap: 'wrap', gap: 15, alignItems: 'flex-end'
            }}>
                <div style={{ flex: 1, minWidth: 150 }}>
                    <label style={labelStyle}>Level</label>
                    <select name="level" value={filters.level} onChange={handleFilterChange} style={selectStyle}>
                        <option value="">All Levels</option>
                        <option value="pre-primary">Pre-Primary</option>
                        <option value="lower-primary">Lower Primary</option>
                        <option value="upper-primary">Upper Primary</option>
                        <option value="junior-school">Junior School</option>
                        <option value="senior-school">Senior School</option>
                    </select>
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                    <label style={labelStyle}>Subject</label>
                    <select name="subject" value={filters.subject} onChange={handleFilterChange} style={selectStyle}>
                        <option value="">All Subjects</option>
                        {availableSubjects.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                    <label style={labelStyle}>Student</label>
                    <select name="studentId" value={filters.studentId} onChange={handleFilterChange} style={selectStyle}>
                        <option value="">All Students</option>
                        {availableStudents.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                </div>
                <button onClick={clearFilters} style={btnOutline}>
                    <i className="fas fa-times"></i> Clear
                </button>
            </div>

            <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap' }}>
                <button
                    onClick={exportAllReports}
                    disabled={exporting || filteredScores.length === 0}
                    style={btn('var(--success)')}
                >
                    <i className="fas fa-file-pdf"></i>{' '}
                    {exporting ? 'Exporting...' : `Export All Reports (${filteredScores.length})`}
                </button>
                <button onClick={refreshData} disabled={loading} style={btnOutline}>
                    <i className="fas fa-sync-alt"></i> Refresh
                </button>
            </div>

            <div className="table-container" style={{
                background: 'white', borderRadius: 12,
                boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', overflow: 'hidden'
            }}>
                <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr style={{ background: 'var(--brand-primary)', color: 'white' }}>
                                {['#', 'Student', 'Level', 'Subject', 'Score', 'CBC Level', 'Points', 'Assessment', 'Date', 'Actions'].map((h) => (
                                    <th key={h} style={thStyle}>{h}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {pagedScores.length === 0 ? (
                                <tr>
                                    <td colSpan="10">
                                        <div style={{ textAlign: 'center', padding: '60px 20px' }}>
                                            <i className="fas fa-file-alt" style={{
                                                fontSize: 64, color: 'var(--surface-subtle)', marginBottom: 20
                                            }}></i>
                                            <h3 style={{ fontSize: 20, color: 'var(--brand-dark)', marginBottom: 10 }}>
                                                No Records Found
                                            </h3>
                                            <p style={{ color: 'var(--text-muted)' }}>
                                                No assessment records match your filters.
                                            </p>
                                        </div>
                                    </td>
                                </tr>
                            ) : (
                                pagedScores.map(renderRow)
                            )}
                        </tbody>
                    </table>
                </div>

                <div style={{
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                    padding: '15px 20px', background: 'white', borderTop: '1px solid var(--surface-subtle)',
                    flexWrap: 'wrap', gap: 10
                }}>
                    <div style={{ fontSize: 14, color: 'var(--text-muted)' }}>
                        {filteredScores.length === 0
                            ? 'Showing 0 of 0 records'
                            : `Showing ${(currentPage - 1) * PAGE_SIZE + 1}–${Math.min(currentPage * PAGE_SIZE, filteredScores.length)} of ${filteredScores.length} records`}
                    </div>
                    <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                        <button
                            disabled={currentPage === 1}
                            onClick={() => setCurrentPage(currentPage - 1)}
                            style={pageBtn(currentPage === 1)}
                        >
                            <i className="fas fa-chevron-left"></i>
                        </button>
                        <span style={{ padding: '0 10px', fontSize: 14 }}>
                            {currentPage} / {totalPages || 1}
                        </span>
                        <button
                            disabled={currentPage >= totalPages}
                            onClick={() => setCurrentPage(currentPage + 1)}
                            style={pageBtn(currentPage >= totalPages)}
                        >
                            <i className="fas fa-chevron-right"></i>
                        </button>
                    </div>
                </div>
            </div>

            <style>{`
                .stat-card { transition: all 0.3s; }
                .stat-card:hover { transform: translateY(-2px); box-shadow: 0 10px 25px color-mix(in srgb, var(--text) 10%, transparent); }
                @media (max-width: 768px) {
                    .filters-section { flex-direction: column; align-items: stretch !important; }
                }
            `}</style>
        </Layout>
    );
}

// ---- Styles (unchanged) ----
const labelStyle = {
    display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--brand-dark)', marginBottom: 5
};
const selectStyle = {
    width: '100%', padding: '10px 15px', border: '2px solid var(--surface-subtle)',
    borderRadius: 8, fontSize: 14, background: 'white'
};
const btn = (bg) => ({
    padding: '10px 20px', border: 'none', borderRadius: 8,
    fontWeight: 600, cursor: 'pointer', display: 'inline-flex',
    alignItems: 'center', gap: 8, fontSize: 14, background: bg, color: 'white'
});
const btnOutline = {
    padding: '10px 20px', border: '2px solid var(--surface-subtle)', borderRadius: 8,
    fontWeight: 600, cursor: 'pointer', display: 'inline-flex',
    alignItems: 'center', gap: 8, fontSize: 14, background: 'transparent', color: 'var(--brand-dark)'
};
const thStyle = {
    padding: '15px 20px', textAlign: 'left', fontSize: 13,
    fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.5px'
};
const pageBtn = (disabled) => ({
    padding: '8px 14px', border: '1px solid var(--surface-subtle)', borderRadius: 6,
    background: 'white', cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.5 : 1
});
