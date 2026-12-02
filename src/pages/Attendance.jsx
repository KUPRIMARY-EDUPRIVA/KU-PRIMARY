// src/pages/Attendance.jsx
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { isSchoolAdminRole, normalizeRole } from '../utils/roles';
import { useSync } from '../context/SyncContext';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import {
    getAttendanceRecord, saveAttendanceRecord, listAttendanceRecords,
    getClassRoster, buildQueuedSupabaseAttendance, todayISO,
    startOfWeek, startOfMonth, endOfMonth, listStudentAttendanceRecords,
} from '../services/attendanceService';
import { LEVEL_CLASSES, LEVEL_DISPLAY_NAMES } from '../utils/constants';
import { AuditLogService, AUDIT_ACTIONS } from '../services/auditService';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import { savePdfBlob } from '../services/deviceSecurity';
import {
    getSupabaseAttendanceContext,
    getSupabaseClassTeacherClasses,
    listImportedStudents,
} from '../services/supabaseSchoolData';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

import { showAppNotice } from '../utils/appNotice';

// ------------------------------------------------------------
// Constants
// ------------------------------------------------------------
const SESSIONS = [
    { value: 'full', label: 'Full Day' },
    { value: 'morning', label: 'Morning' },
    { value: 'afternoon', label: 'Afternoon' },
];

const STATUSES = [
    { value: 'present', label: 'Present', color: 'var(--success)', bg: 'var(--surface-subtle)' },
    { value: 'absent',  label: 'Absent',  color: 'var(--danger)', bg: 'var(--surface-subtle)' },
    { value: 'late',    label: 'Late',    color: 'var(--warning)', bg: 'var(--surface-subtle)' },
    { value: 'excused', label: 'Excused', color: 'var(--brand-primary)', bg: 'var(--surface-subtle)' },
];

const STATUS_MAP = STATUSES.reduce((acc, s) => {
    acc[s.value] = s;
    return acc;
}, {});

const REPORT_TYPES = [
    { value: 'daily',   label: 'Daily Attendance' },
    { value: 'weekly',  label: 'Weekly Summary' },
    { value: 'monthly', label: 'Monthly Summary' },
    { value: 'term',    label: 'Term Summary' },
    { value: 'perStudent', label: 'Per Student (Term)' },
    { value: 'chronic', label: 'Chronic Absentees' },
];

// Student: shared monthly status breakdown
function buildMonthlyBuckets(records) {
    const map = new Map();
    records.forEach((r) => {
        const key = (r.date || '').slice(0, 7); // YYYY-MM
        if (!map.has(key)) {
            map.set(key, {
                key,
                label: new Date(key + '-01').toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
                present: 0, absent: 0, late: 0, excused: 0, marks: 0,
            });
        }
        const m = map.get(key);
        m.marks += 1;
        m[r.status] = (m[r.status] || 0) + 1;
    });
    return [...map.values()]
        .sort((a, b) => b.key.localeCompare(a.key))
        .map((m) => ({
            ...m,
            rate: m.marks ? Math.round(((m.present + m.late) / m.marks) * 100) : 0,
        }));
}

export default function Attendance() {
    const { currentUser, userData, userRole, supabaseSession } = useAuth();
    const { isOnline, addToSyncQueue } = useSync();

    const role = normalizeRole(userRole || userData?.role || 'teacher');
    const isStudent = role === 'student';
    const supabaseAttendanceSource = userData?.sourceProject || null;

    // ---- Access resolution ------------------------------------------------
    const [loading, setLoading] = useState(true);
    const [schoolData, setSchoolData] = useState(null);
    const [assignedClasses, setAssignedClasses] = useState([]);
    const [isAdmin, setIsAdmin] = useState(false);

    // ---- Page state -------------------------------------------------------
    const [activeTab, setActiveTab] = useState('reports');
    const [selectedClass, setSelectedClass] = useState('');
    const [selectedSession, setSelectedSession] = useState('full');
    const [selectedDate, setSelectedDate] = useState(todayISO());

    const [roster, setRoster] = useState([]);
    const [entries, setEntries] = useState({});
    const [existingRecord, setExistingRecord] = useState(null);
    const [saving, setSaving] = useState(false);

    // ---- Class-teacher search ----
    const [rosterSearch, setRosterSearch] = useState('');
    const [historySearch, setHistorySearch] = useState('');

    // ---- History tab ------------------------------------------------------
    const [historyFrom, setHistoryFrom] = useState(startOfMonth());
    const [historyTo, setHistoryTo] = useState(endOfMonth());
    const [historyRecords, setHistoryRecords] = useState([]);
    const [historyLoading, setHistoryLoading] = useState(false);

    // ---- Reports tab ------------------------------------------------------
    const [reportType, setReportType] = useState('daily');
    const [reportDate, setReportDate] = useState(todayISO());
    const [reportFrom, setReportFrom] = useState(startOfWeek());
    const [reportTo, setReportTo] = useState(todayISO());
    const [reportTerm, setReportTerm] = useState(String(new Date().getMonth() < 4 ? 1 : new Date().getMonth() < 8 ? 2 : 3));
    const [reportClass, setReportClass] = useState('');
    const [reporting, setReporting] = useState(false);
    const [classReportStats, setClassReportStats] = useState(null);

    const [classScopeView, setClassScopeView] = useState(null);
    const [viewLoading, setViewLoading] = useState(false);

    /* =========================================================
       STUDENT-ONLY STATE
       ========================================================= */
    const [myStudent, setMyStudent] = useState(null);
    const [myLoading, setMyLoading] = useState(false);
    const [myRecords, setMyRecords] = useState([]);            // personal daily log
    const [myFrom, setMyFrom] = useState(startOfMonth());
    const [myTo, setMyTo] = useState(todayISO());
    const [myExporting, setMyExporting] = useState(false);

    useEffect(() => {
        if (!schoolData || reportType !== 'term') return;
        setReportTerm(String(schoolData.currentTerm || 1));
        setReportFrom(schoolData.termStart || startOfMonth());
        setReportTo(schoolData.currentTermEnd || todayISO());
    }, [schoolData, reportType]);

    useEffect(() => {
        setClassReportStats(null);
        setClassScopeView(null);
    }, [reportClass, reportType, reportDate, reportFrom, reportTo, reportTerm]);

    useEffect(() => {
        setRosterSearch('');
    }, [selectedClass, selectedDate, selectedSession]);

    const showNotification = useCallback((message, type = 'info') => {
        showAppNotice(message, type);
    }, []);

    /* =========================================================
       Bootstrap
       ========================================================= */
    useEffect(() => {
        if (!currentUser || !userData) return;
        let cancelled = false;

        (async () => {
            setLoading(true);
            try {
                const schoolId = userData.schoolId;
                if (!schoolId) throw new Error('School ID missing');
                const admin = isSchoolAdminRole(role);
                if (!supabaseAttendanceSource) {
                    throw new Error('An active Supabase school membership is required.');
                }
                const data = await getSupabaseAttendanceContext({
                    sourceProject: supabaseAttendanceSource,
                    schoolId,
                });
                if (!data) throw new Error('School not found in Supabase.');
                if (cancelled) return;
                setSchoolData(data);

                setIsAdmin(admin);

                if (isStudent) {
                    // Students don't take attendance. Default tab is their report.
                    setActiveTab('reports');
                } else {
                    setActiveTab(admin ? 'reports' : 'take');
                }

                const mine = !admin && !isStudent
                    ? await getSupabaseClassTeacherClasses({
                        sourceProject: supabaseAttendanceSource,
                        schoolId,
                    })
                    : [];

                setAssignedClasses(mine);

                if (!admin && !isStudent && mine.length === 0) {
                    showNotification('You are not assigned as a class teacher.', 'warning');
                } else {
                    setSelectedClass(mine[0] || '');
                    setReportClass(admin ? '__all__' : (mine[0] || ''));
                }
            } catch (e) {
                console.error('Attendance bootstrap failed:', e);
                showNotification('Failed to load: ' + e.message, 'error');
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();

        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentUser?.uid, userData?.schoolId, userData?.sourceProject]);

    /* =========================================================
       STUDENT: load own record + own attendance
       ========================================================= */
    useEffect(() => {
        if (!isStudent) return;
        const schoolId = userData?.schoolId;
        const email = userData?.email;
        if (!schoolId) return;

        let cancelled = false;
        (async () => {
            setMyLoading(true);
            try {
                if (!supabaseAttendanceSource) {
                    throw new Error('An active Supabase school membership is required.');
                }
                const students = await listImportedStudents({
                    sourceProject: supabaseAttendanceSource,
                    schoolId,
                });
                if (cancelled) return;
                if (students.length !== 1) {
                    showNotification('Your student record was not found. Please contact the school office.', 'error');
                    setMyStudent(null);
                    return;
                }
                const student = students[0];
                if (email && student.email && student.email.toLowerCase() !== email.toLowerCase()) {
                    showNotification('Your student record does not match your signed-in account.', 'error');
                    setMyStudent(null);
                    return;
                }
                setMyStudent(student);
            } catch (e) {
                console.error('Failed to load own student record:', e);
                showNotification('Failed to load your attendance: ' + e.message, 'error');
            } finally {
                if (!cancelled) setMyLoading(false);
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isStudent, userData?.schoolId, userData?.email, supabaseAttendanceSource]);

    const loadMyAttendance = useCallback(async () => {
        if (!isStudent || !myStudent || !schoolData?.id) return;
        setMyLoading(true);
        try {
            // Pull the class's records in the range, then filter down to this student.
            const records = await listStudentAttendanceRecords({
                schoolId: schoolData.id,
                fromDate: myFrom,
                toDate: myTo,
                max: 500,
                sourceProject: supabaseAttendanceSource,
            });

            const mine = [];
            (records || []).forEach((rec) => {
                const entriesArr = Array.isArray(rec.entries) ? rec.entries : [];
                const hit = entriesArr.find((e) => e.studentId === myStudent.id);
                if (!hit) return;
                mine.push({
                    id: rec.id,
                    date: rec.date,
                    session: rec.session,
                    class: rec.class,
                    status: hit.status || 'present',
                    note: hit.note || '',
                    takenByName: rec.takenByName || '',
                });
            });

            // Sort descending by date
            mine.sort((a, b) => {
                if (a.date !== b.date) return String(b.date).localeCompare(String(a.date));
                return String(a.session).localeCompare(String(b.session));
            });

            setMyRecords(mine);
        } catch (e) {
            console.error('Failed to load own attendance:', e);
            showNotification('Failed to load your attendance: ' + e.message, 'error');
            setMyRecords([]);
        } finally {
            setMyLoading(false);
        }
    }, [
        isStudent,
        myStudent,
        schoolData?.id,
        myFrom,
        myTo,
        supabaseAttendanceSource,
        showNotification,
    ]);

    useEffect(() => {
        if (isStudent && myStudent) {
            loadMyAttendance();
        }
    }, [isStudent, myStudent, myFrom, myTo, loadMyAttendance]);

    // Student attendance totals + monthly breakdown
    const myStats = useMemo(() => {
        const totals = { present: 0, absent: 0, late: 0, excused: 0, marks: 0 };
        myRecords.forEach((r) => {
            totals.marks += 1;
            if (totals[r.status] !== undefined) totals[r.status] += 1;
        });
        const rate = totals.marks
            ? Math.round(((totals.present + totals.late) / totals.marks) * 100)
            : 0;
        return { ...totals, rate };
    }, [myRecords]);

    const myMonthly = useMemo(() => buildMonthlyBuckets(myRecords), [myRecords]);

    /* =========================================================
       STUDENT: export my attendance PDF
       ========================================================= */
    const handleExportMyPDF = async () => {
        if (!myStudent) {
            showNotification('Your record is still loading...', 'warning');
            return;
        }
        if (myRecords.length === 0) {
            showNotification('No attendance records to export for this range.', 'warning');
            return;
        }
        setMyExporting(true);
        try {
            const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

            // Header band
            pdf.setFillColor(26, 35, 126);
            pdf.rect(0, 0, 210, 30, 'F');
            pdf.setTextColor(255, 255, 255);
            pdf.setFontSize(16);
            pdf.text(schoolData?.name || schoolData?.schoolName || 'School', 14, 13);
            pdf.setFontSize(11);
            pdf.text('Personal Attendance Report', 14, 20);
            pdf.setFontSize(9);
            pdf.text(
                `${myFrom} to ${myTo}  •  Attendance rate ${myStats.rate}%`,
                14, 26
            );

            // Student identity block
            pdf.setTextColor(30, 41, 59);
            pdf.setFontSize(11);
            pdf.text('Student', 14, 42);
            pdf.setFontSize(13);
            pdf.text(`${myStudent.firstName || ''} ${myStudent.lastName || ''}`.trim(), 14, 48);
            pdf.setFontSize(10);
            pdf.setTextColor(90, 90, 90);
            pdf.text(
                `Admission: ${myStudent.admissionNumber || myStudent.studentId || '—'}   •   Class: ${myStudent.class || '—'}` +
                (myStudent.level ? ` (${LEVEL_DISPLAY_NAMES[myStudent.level] || myStudent.level})` : ''),
                14, 54
            );

            // Stats strip
            autoTable(pdf, {
                startY: 60,
                body: [
                    ['Sessions', 'Present', 'Absent', 'Late', 'Excused', 'Rate'],
                    [
                        String(myStats.marks),
                        String(myStats.present),
                        String(myStats.absent),
                        String(myStats.late),
                        String(myStats.excused),
                        `${myStats.rate}%`,
                    ],
                ],
                theme: 'grid',
                styles: { fontSize: 10, cellPadding: 3, halign: 'center' },
                headStyles: { fillColor: [26, 35, 126], textColor: 255, fontStyle: 'bold' },
                bodyStyles: { textColor: 40 },
            });

            // Monthly summary
            if (myMonthly.length > 0) {
                autoTable(pdf, {
                    startY: pdf.lastAutoTable.finalY + 8,
                    head: [['Month', 'Sessions', 'Present', 'Absent', 'Late', 'Excused', 'Rate']],
                    body: myMonthly.map((m) => [
                        m.label, String(m.marks), String(m.present), String(m.absent),
                        String(m.late), String(m.excused), `${m.rate}%`,
                    ]),
                    styles: { fontSize: 9, cellPadding: 3 },
                    headStyles: { fillColor: [26, 35, 126], textColor: 255 },
                    margin: { left: 14, right: 14 },
                });
            }

            // Daily log
            autoTable(pdf, {
                startY: pdf.lastAutoTable.finalY + 8,
                head: [['Date', 'Session', 'Status', 'Note']],
                body: myRecords.slice(0, 200).map((r) => [
                    r.date || '—',
                    (r.session || '').toString().replace(/^\w/, (c) => c.toUpperCase()),
                    (r.status || '').toString().replace(/^\w/, (c) => c.toUpperCase()),
                    r.note || '',
                ]),
                styles: { fontSize: 9, cellPadding: 2 },
                headStyles: { fillColor: [26, 35, 126], textColor: 255 },
                columnStyles: {
                    0: { cellWidth: 26 },
                    1: { cellWidth: 26 },
                    2: { cellWidth: 26 },
                    3: { cellWidth: 'auto' },
                },
                margin: { left: 14, right: 14 },
            });

            // Footer
            const pageCount = pdf.internal.getNumberOfPages();
            for (let i = 1; i <= pageCount; i++) {
                pdf.setPage(i);
                pdf.setFontSize(8);
                pdf.setTextColor(150);
                pdf.text(
                    `Generated ${new Date().toLocaleString()}  •  Page ${i} of ${pageCount}`,
                    105, 292, { align: 'center' }
                );
            }

            const filename = `attendance_${(myStudent.admissionNumber || myStudent.studentId || 'student')}_${myFrom}_to_${myTo}.pdf`;
            const saved = await savePdfBlob(pdf.output('blob'), filename);
            showNotification(`Saved ${saved.filename} to ${saved.location || 'your Downloads folder'}.`, 'success');
        } catch (e) {
            console.error('Student attendance PDF failed:', e);
            showNotification('Failed to generate your report: ' + e.message, 'error');
        } finally {
            setMyExporting(false);
        }
    };

    /* =========================================================
       Teacher/admin: load roster when class changes
       ========================================================= */
    useEffect(() => {
        if (isStudent) return;
        if (!selectedClass || !schoolData) return;
        (async () => {
            try {
                const schoolId = schoolData.id;
                const level = findLevelForClass(selectedClass);
                const [list, existing] = await Promise.all([
                    getClassRoster(
                        schoolId,
                        selectedClass,
                        level,
                        supabaseAttendanceSource
                    ),
                    getAttendanceRecord(
                        schoolId,
                        selectedClass,
                        selectedDate,
                        selectedSession,
                        supabaseAttendanceSource
                    ),
                ]);
                setRoster(list);
                setExistingRecord(existing);

                const seeded = {};
                list.forEach((s) => {
                    const hit = existing?.entries?.find((e) => e.studentId === s.id);
                    seeded[s.id] = hit
                        ? { status: hit.status || 'present', note: hit.note || '' }
                        : { status: 'present', note: '' };
                });
                setEntries(seeded);
            } catch (e) {
                console.error('Roster load failed:', e);
                showNotification('Failed to load class roster', 'error');
            }
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedClass, selectedDate, selectedSession, schoolData, isStudent]);

    /* =========================================================
       Helpers
       ========================================================= */
    const findLevelForClass = useCallback((cls) => {
        if (!cls) return '';
        const customClass = Array.isArray(schoolData?.customClasses)
            ? schoolData.customClasses.find((item) => item?.className === cls)
            : null;
        return customClass?.level || '';
    }, [schoolData?.customClasses]);

    const statusCounts = useMemo(() => {
        const counts = { present: 0, absent: 0, late: 0, excused: 0 };
        Object.values(entries).forEach((e) => {
            const s = e?.status || 'present';
            if (counts[s] !== undefined) counts[s]++;
        });
        return counts;
    }, [entries]);

    const totalStudents = roster.length;

    const filteredRoster = useMemo(() => {
        const term = rosterSearch.trim().toLowerCase();
        if (!term) return roster;
        return roster.filter((s) => {
            const hay = [
                s.firstName, s.lastName,
                `${s.firstName || ''} ${s.lastName || ''}`,
                s.admissionNumber, s.studentId,
                s.email,
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(term);
        });
    }, [roster, rosterSearch]);

    const filteredHistory = useMemo(() => {
        const term = historySearch.trim().toLowerCase();
        if (!term) return historyRecords;
        return historyRecords.filter((r) => {
            const hay = [
                r.date, r.class, r.session, r.takenByName,
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(term);
        });
    }, [historyRecords, historySearch]);

    /* =========================================================
       Teacher: Take attendance handlers
       ========================================================= */
    const setStudentStatus = (studentId, status) => {
        setEntries((prev) => ({
            ...prev,
            [studentId]: { ...(prev[studentId] || {}), status },
        }));
    };

    const setStudentNote = (studentId, note) => {
        setEntries((prev) => ({
            ...prev,
            [studentId]: { ...(prev[studentId] || {}), note },
        }));
    };

    const markAll = (status) => {
        setEntries((prev) => {
            const next = { ...prev };
            roster.forEach((s) => {
                next[s.id] = { ...(next[s.id] || {}), status };
            });
            return next;
        });
    };

    const handleSave = async () => {
        if (!selectedClass) return showNotification('Select a class first', 'warning');
        if (roster.length === 0) return showNotification('No students in this class', 'warning');

        setSaving(true);
        try {
            const schoolId = schoolData.id;
            const level = roster.find((student) => student.level)?.level
                || findLevelForClass(selectedClass);
            const payloadEntries = roster.map((s) => ({
                studentId: s.id,
                admissionNumber: s.admissionNumber || s.studentId || '',
                name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
                status: entries[s.id]?.status || 'present',
                note: entries[s.id]?.note || '',
            }));

            if (!isOnline) {
                if (!supabaseAttendanceSource || !supabaseSession?.user?.id) {
                    throw new Error('Your Supabase session is unavailable. Reconnect and sign in before syncing attendance.');
                }
                const row = buildQueuedSupabaseAttendance({
                    sourceProject: supabaseAttendanceSource,
                    schoolId,
                    cls: selectedClass,
                    level,
                    date: selectedDate,
                    session: selectedSession,
                    entries: payloadEntries,
                    takenBy: currentUser.uid,
                    takenByName: userData.fullName || '',
                    schoolName: schoolData.name || '',
                });
                await addToSyncQueue('attendance', 'upsert', row, {
                    backend: 'supabase',
                    supabaseUserId: supabaseSession.user.id,
                });
                showNotification('Attendance queued offline', 'info');
            } else {
                await saveAttendanceRecord({
                    schoolId, cls: selectedClass, level,
                    date: selectedDate, session: selectedSession,
                    entries: payloadEntries,
                    takenBy: currentUser.uid,
                    takenByName: userData.fullName || '',
                    schoolName: schoolData.name || '',
                    sourceProject: supabaseAttendanceSource,
                });
                await AuditLogService.logAction(
                    schoolId,
                    {
                        uid: currentUser.uid,
                        fullName: userData.fullName,
                        email: currentUser.email,
                        role: userRole,
                    },
                    AUDIT_ACTIONS.ATTENDANCE_SAVED || 'ATTENDANCE_SAVED',
                    {
                        entityId: `${selectedClass}-${selectedDate}-${selectedSession}`,
                        message: `Attendance saved for ${selectedClass} on ${selectedDate} (${selectedSession}).`,
                    }
                );
                showNotification('Attendance saved', 'success');
            }
        } catch (e) {
            console.error('Save attendance failed:', e);
            showNotification('Failed to save attendance: ' + e.message, 'error');
        } finally {
            setSaving(false);
        }
    };

    /* =========================================================
       History / reports (teacher/admin)
       ========================================================= */
    const loadHistory = async () => {
        if (!schoolData) return;
        setHistoryLoading(true);
        try {
            const recs = await listAttendanceRecords({
                schoolId: schoolData.id,
                cls: selectedClass || undefined,
                fromDate: historyFrom,
                toDate: historyTo,
                sourceProject: supabaseAttendanceSource,
            });
            setHistoryRecords(recs);
        } catch (e) {
            console.error('History load failed:', e);
            showNotification('Failed to load history', 'error');
        } finally {
            setHistoryLoading(false);
        }
    };

    useEffect(() => {
        if (activeTab === 'history' && !isStudent) loadHistory();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab]);

    const buildReportRequest = () => {
        const allClasses = isAdmin && reportClass === '__all__';
        const cls = allClasses ? '' : (reportClass || selectedClass);
        if (!cls && !allClasses) return null;
        const level = cls ? findLevelForClass(cls) : '';

        let from = reportFrom;
        let to = reportTo;

        if (reportType === 'daily') {
            from = reportDate;
            to = reportDate;
        }
        if (reportType === 'term') {
            from = reportFrom;
            to = reportTo;
        }

        return {
            schoolId: schoolData.id,
            sourceProject: supabaseAttendanceSource,
            cls,
            allClasses,
            level,
            reportType,
            from,
            to,
            school: {
                name: schoolData.name || '',
                motto: schoolData.motto || '',
                address: schoolData.address || '',
                phone: schoolData.phone || '',
                email: schoolData.email || '',
                logoUrl: schoolData.logoUrl || '',
                stampUrl: schoolData.stampUrl || '',
                principalSignatureUrl: schoolData.principalSignatureUrl || '',
                currentTerm: reportType === 'term' ? Number(reportTerm) : (schoolData.currentTerm || 1),
                academicYear: schoolData.academicYear || null,
            },
            classTeacher: {
                uid: currentUser.uid,
                name: userData.fullName || '',
            },
        };
    };

    const computeSchoolWideStats = async (req) => {
        const records = await listAttendanceRecords({
            schoolId: req.schoolId,
            fromDate: req.from,
            toDate: req.to,
            max: 2000,
            sourceProject: supabaseAttendanceSource,
        });
        const totalsByClass = new Map();
        records.forEach((record) => {
            const className = record.class || 'Unassigned';
            if (!totalsByClass.has(className)) {
                totalsByClass.set(className, {
                    className, sessions: 0, present: 0, absent: 0, late: 0, excused: 0,
                });
            }
            const row = totalsByClass.get(className);
            row.sessions += 1;
            for (const status of ['present', 'absent', 'late', 'excused']) {
                const entries = Array.isArray(record.entries) ? record.entries : [];
                const entryCount = entries.filter((entry) => (entry.status || 'present') === status).length;
                const count = record.counts?.[status];
                row[status] += Number.isFinite(Number(count)) ? Number(count) : entryCount;
            }
        });
        const rows = [...totalsByClass.values()].sort((a, b) => a.className.localeCompare(b.className));
        const totals = rows.reduce((acc, row) => {
            for (const status of ['present', 'absent', 'late', 'excused']) acc[status] += row[status];
            acc.sessions += row.sessions;
            return acc;
        }, { sessions: 0, present: 0, absent: 0, late: 0, excused: 0 });
        const marks = totals.present + totals.absent + totals.late + totals.excused;
        const rate = marks ? Math.round(((totals.present + totals.late) / marks) * 100) : 0;
        const classRows = rows.map((row) => {
            const classMarks = row.present + row.absent + row.late + row.excused;
            return {
                ...row,
                rate: classMarks ? Math.round(((row.present + row.late) / classMarks) * 100) : 0,
            };
        });
        return { ...totals, marks, rate, rows: classRows };
    };

    const computeClassStats = async (req) => {
        const records = await listAttendanceRecords({
            schoolId: req.schoolId,
            cls: req.cls,
            fromDate: req.from,
            toDate: req.to,
            max: 2000,
            sourceProject: supabaseAttendanceSource,
        });
        const totals = { sessions: 0, present: 0, absent: 0, late: 0, excused: 0 };
        records.forEach((record) => {
            totals.sessions += 1;
            for (const status of ['present', 'absent', 'late', 'excused']) {
                const entries = Array.isArray(record.entries) ? record.entries : [];
                const entryCount = entries.filter((entry) => (entry.status || 'present') === status).length;
                const count = record.counts?.[status];
                totals[status] += Number.isFinite(Number(count)) ? Number(count) : entryCount;
            }
        });
        const marks = totals.present + totals.absent + totals.late + totals.excused;
        const rate = marks ? Math.round(((totals.present + totals.late) / marks) * 100) : 0;
        return { ...totals, marks, rate, records };
    };

    const handleView = async () => {
        const req = buildReportRequest();
        if (!req) return showNotification('Select a class first', 'warning');
        if (req.from && req.to && req.from > req.to) {
            return showNotification('The start date must be on or before the end date.', 'warning');
        }

        setViewLoading(true);
        try {
            if (req.allClasses) {
                const stats = await computeSchoolWideStats(req);
                setClassReportStats(stats);
                setClassScopeView(null);
            } else {
                const stats = await computeClassStats(req);
                setClassScopeView({
                    ...stats,
                    cls: req.cls,
                    level: req.level,
                    from: req.from,
                    to: req.to,
                    reportType: req.reportType,
                });
                setClassReportStats(null);
            }
            showNotification('Stats loaded', 'success');
        } catch (e) {
            console.error('View failed:', e);
            showNotification('Failed to load stats: ' + e.message, 'error');
        } finally {
            setViewLoading(false);
        }
    };

    const handleExportPDF = async () => {
        const req = buildReportRequest();
        if (!req) return showNotification('Select a class first', 'warning');
        if (req.from && req.to && req.from > req.to) {
            return showNotification('The start date must be on or before the end date.', 'warning');
        }

        setReporting(true);
        try {
            if (req.allClasses) {
                const stats = await computeSchoolWideStats(req);
                setClassReportStats(stats);
                setClassScopeView(null);

                const { rows: classRows, ...totals } = stats;
                const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
                pdf.setFontSize(18);
                pdf.setTextColor(26, 35, 126);
                pdf.text(schoolData?.name || 'School', 14, 18);
                pdf.setFontSize(13);
                pdf.text('All-Class Attendance Summary', 14, 27);
                pdf.setFontSize(9);
                pdf.setTextColor(80, 80, 80);
                pdf.text(
                    `${reportType === 'term' ? `Term ${reportTerm}  |  ` : ''}${req.from} to ${req.to}  |  ` +
                    `${totals.sessions} class sessions  |  Attendance rate ${totals.rate}%`,
                    14, 34
                );
                autoTable(pdf, {
                    startY: 40,
                    head: [['Class', 'Sessions', 'Present', 'Absent', 'Late', 'Excused', 'Attendance rate']],
                    body: [
                        ...classRows.map((row) => [
                            row.className, row.sessions, row.present, row.absent,
                            row.late, row.excused, `${row.rate}%`,
                        ]),
                        ['SCHOOL TOTAL', totals.sessions, totals.present, totals.absent, totals.late, totals.excused, `${totals.rate}%`],
                    ],
                    styles: { fontSize: 9, cellPadding: 3 },
                    headStyles: { fillColor: [26, 35, 126] },
                    margin: { left: 14, right: 14 },
                });
                const saved = await savePdfBlob(pdf.output('blob'), `attendance_all_classes_${req.from}_to_${req.to}.pdf`);
                showNotification(`Saved ${saved.filename} to ${saved.location || 'your Downloads folder'}.`, 'success');
                return;
            }

            const res = await fetchNetlifyFunction('generate-attendance-pdf', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${supabaseSession?.access_token || ''}`,
                },
                body: JSON.stringify(req),
                responseType: 'blob',
            });
            if (!res.ok) {
                const err = await res.text().catch(() => '');
                throw new Error(err || `HTTP ${res.status}`);
            }
            const blob = await res.blob();
            const saved = await savePdfBlob(blob, `attendance_${req.reportType}_${req.cls}_${req.from}_to_${req.to}.pdf`);
            showNotification(`Saved ${saved.filename} to ${saved.location || 'your Downloads folder'}.`, 'success');
        } catch (e) {
            console.error('Export failed:', e);
            showNotification('Failed to generate report: ' + e.message, 'error');
        } finally {
            setReporting(false);
        }
    };

    /* =========================================================
       RENDER
       ========================================================= */
    if (loading) return <LoadingSpinner fullScreen text="Loading attendance…" />;

    // =========================================================
    // STUDENT VIEW
    // =========================================================
    if (isStudent) {
        if (myLoading && !myStudent) {
            return <LoadingSpinner fullScreen text="Loading your attendance..." />;
        }

        if (!myStudent) {
            return (
                <Layout title="My Attendance">
                    <div style={{
                        background: 'white', borderRadius: 12, padding: 40,
                        textAlign: 'center', boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)',
                    }}>
                        <i className="fas fa-user-slash" style={{ fontSize: 64, color: 'var(--surface-subtle)', marginBottom: 20 }}></i>
                        <h2 style={{ color: 'var(--secondary)', marginBottom: 10 }}>
                            Student record not found
                        </h2>
                        <p style={{ color: 'var(--gray)', maxWidth: 500, margin: '0 auto' }}>
                            We couldn't locate your student record for this school.
                            Please contact the school office so they can confirm your account.
                        </p>
                    </div>
                </Layout>
            );
        }

        const rateColor = myStats.rate >= 90 ? 'var(--success)'
            : myStats.rate >= 75 ? 'var(--warning)'
            : myStats.rate > 0 ? 'var(--danger)'
            : 'var(--gray)';

        return (
            <Layout title="My Attendance">
                <style>{`
                    .att-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:15px; margin-bottom:25px; }
                    .att-stat { background:white; border-radius:12px; padding:18px; box-shadow:0 4px 6px color-mix(in srgb, var(--text) 7%, transparent); }
                    .att-stat-label { font-size:11px; text-transform:uppercase; color:var(--gray); letter-spacing:.5px; font-weight:600; }
                    .att-stat-value { font-size:26px; font-weight:700; margin-top:4px; }
                    .att-panel { background:white; border-radius:12px; padding:22px; box-shadow:0 4px 6px color-mix(in srgb, var(--text) 7%, transparent); }
                    .att-btn { padding:10px 18px; border-radius:8px; font-weight:600; border:none; cursor:pointer; display:inline-flex; align-items:center; gap:8px; font-size:14px; }
                    .att-btn-primary { background:var(--primary); color:white; }
                    .att-btn-outline { background:transparent; border:2px solid var(--border); color:var(--secondary); }
                    .att-btn:disabled { opacity:.6; cursor:not-allowed; }
                    .att-field label { display:block; font-size:13px; font-weight:600; color:var(--secondary); margin-bottom:5px; }
                    .att-field input { width:100%; padding:10px 12px; border:2px solid var(--border); border-radius:8px; font-size:14px; background:white; }
                    .att-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:15px; margin-bottom:15px; }
                `}</style>

                {/* Header card */}
                <div style={{
                    background: 'linear-gradient(135deg, var(--brand-primary), var(--brand-primary))',
                    color: 'white', borderRadius: 16, padding: 24,
                    marginBottom: 20, display: 'flex', gap: 20,
                    alignItems: 'center', flexWrap: 'wrap',
                }}>
                    <div style={{
                        width: 64, height: 64, borderRadius: 16,
                        background: 'color-mix(in srgb, var(--surface) 18%, transparent)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        fontSize: 24, fontWeight: 700,
                    }}>
                        {`${myStudent.firstName?.[0] || ''}${myStudent.lastName?.[0] || ''}`.toUpperCase() || 'S'}
                    </div>
                    <div style={{ flex: 1, minWidth: 200 }}>
                        <div style={{ fontSize: 13, opacity: 0.85, fontWeight: 600, letterSpacing: 0.5 }}>
                            MY ATTENDANCE
                        </div>
                        <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>
                            {myStudent.firstName} {myStudent.lastName}
                        </div>
                        <div style={{ fontSize: 13, opacity: 0.85, marginTop: 4 }}>
                            {myStudent.admissionNumber || myStudent.studentId || '—'}
                            {' · '}{myStudent.class || '—'}
                            {myStudent.level && ` · ${LEVEL_DISPLAY_NAMES[myStudent.level] || myStudent.level}`}
                        </div>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
                        <div style={{
                            fontSize: 32, fontWeight: 800,
                            color: myStats.rate >= 90 ? 'var(--success)'
                                : myStats.rate >= 75 ? 'var(--warning)'
                                : myStats.rate > 0 ? 'var(--surface-subtle)'
                                : 'color-mix(in srgb, var(--surface) 70%, transparent)'
                        }}>
                            {myLoading ? '…' : `${myStats.rate}%`}
                        </div>
                        <div style={{ fontSize: 12, opacity: 0.85 }}>Overall rate</div>
                    </div>
                </div>

                {/* Range picker */}
                <div style={{
                    background: 'white', borderRadius: 12, padding: 16,
                    boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)', marginBottom: 20,
                }}>
                    <div className="att-grid" style={{ marginBottom: 12 }}>
                        <div className="att-field">
                            <label>From</label>
                            <input type="date" value={myFrom} max={myTo} onChange={(e) => setMyFrom(e.target.value)} />
                        </div>
                        <div className="att-field">
                            <label>To</label>
                            <input type="date" value={myTo} min={myFrom} max={todayISO()} onChange={(e) => setMyTo(e.target.value)} />
                        </div>
                    </div>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <button
                            className="att-btn att-btn-outline"
                            onClick={loadMyAttendance}
                            disabled={myLoading}
                        >
                            <i className="fas fa-sync-alt"></i>
                            {myLoading ? 'Refreshing…' : 'Refresh'}
                        </button>
                        <button
                            className="att-btn att-btn-primary"
                            onClick={handleExportMyPDF}
                            disabled={myExporting || myRecords.length === 0}
                        >
                            <i className="fas fa-file-pdf"></i>
                            {myExporting ? 'Exporting…' : 'Export My Report (PDF)'}
                        </button>
                    </div>
                </div>

                {/* Stats */}
                <div className="att-stats">
                    <div className="att-stat">
                        <div className="att-stat-label">Attendance rate</div>
                        <div className="att-stat-value" style={{ color: rateColor }}>{myStats.rate}%</div>
                    </div>
                    <div className="att-stat">
                        <div className="att-stat-label">Sessions</div>
                        <div className="att-stat-value" style={{ color: 'var(--brand-primary)' }}>{myStats.marks}</div>
                    </div>
                    <div className="att-stat">
                        <div className="att-stat-label">Present</div>
                        <div className="att-stat-value" style={{ color: 'var(--success)' }}>{myStats.present}</div>
                    </div>
                    <div className="att-stat">
                        <div className="att-stat-label">Absent</div>
                        <div className="att-stat-value" style={{ color: 'var(--danger)' }}>{myStats.absent}</div>
                    </div>
                    <div className="att-stat">
                        <div className="att-stat-label">Late</div>
                        <div className="att-stat-value" style={{ color: 'var(--warning)' }}>{myStats.late}</div>
                    </div>
                    <div className="att-stat">
                        <div className="att-stat-label">Excused</div>
                        <div className="att-stat-value" style={{ color: 'var(--brand-primary)' }}>{myStats.excused}</div>
                    </div>
                </div>

                {/* Monthly breakdown */}
                {myMonthly.length > 0 && (
                    <>
                        <h3 style={{ fontSize: 16, fontWeight: 700, color: 'var(--secondary)', margin: '8px 0 12px' }}>
                            <i className="fas fa-calendar"></i> Monthly Breakdown
                        </h3>
                        <div className="att-panel" style={{ padding: 0, overflowX: 'auto', marginBottom: 20 }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                <thead>
                                    <tr style={{ background: 'var(--surface)' }}>
                                        {['Month', 'Sessions', 'Present', 'Absent', 'Late', 'Excused', 'Rate'].map((h) => (
                                            <th key={h} style={{
                                                padding: 10, textAlign: 'left',
                                                fontSize: 12, textTransform: 'uppercase',
                                                color: 'var(--gray)', fontWeight: 700,
                                            }}>{h}</th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {myMonthly.map((m) => (
                                        <tr key={m.key} style={{ borderTop: '1px solid var(--border)' }}>
                                            <td style={{ padding: 10, fontWeight: 600 }}>{m.label}</td>
                                            <td style={{ padding: 10 }}>{m.marks}</td>
                                            <td style={{ padding: 10, color: 'var(--success)', fontWeight: 600 }}>{m.present}</td>
                                            <td style={{ padding: 10, color: 'var(--danger)', fontWeight: 600 }}>{m.absent}</td>
                                            <td style={{ padding: 10, color: 'var(--warning)', fontWeight: 600 }}>{m.late}</td>
                                            <td style={{ padding: 10, color: 'var(--brand-primary)', fontWeight: 600 }}>{m.excused}</td>
                                            <td style={{ padding: 10, fontWeight: 700, color: 'var(--primary)' }}>{m.rate}%</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </>
                )}

                {/* Daily log */}
                <h3 style={{ fontSize: 16, fontWeight: 700, color: 'var(--secondary)', margin: '8px 0 12px' }}>
                    <i className="fas fa-clipboard-list"></i> Daily Log ({myRecords.length})
                </h3>
                {myLoading ? (
                    <div className="att-panel" style={{ textAlign: 'center', padding: 30, color: 'var(--gray)' }}>
                        <i className="fas fa-spinner fa-spin" style={{ fontSize: 24, marginBottom: 10 }}></i>
                        <div>Loading your attendance…</div>
                    </div>
                ) : myRecords.length === 0 ? (
                    <div className="att-panel" style={{ textAlign: 'center', padding: 40, color: 'var(--gray)' }}>
                        <i className="fas fa-calendar-times" style={{ fontSize: 48, display: 'block', marginBottom: 12, color: 'var(--surface-subtle)' }}></i>
                        No attendance records found for this range.
                    </div>
                ) : (
                    <div className="att-panel" style={{ padding: 0, overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                            <thead>
                                <tr style={{ background: 'var(--surface)' }}>
                                    {['Date', 'Session', 'Status', 'Note'].map((h) => (
                                        <th key={h} style={{
                                            padding: 10, textAlign: 'left',
                                            fontSize: 12, textTransform: 'uppercase',
                                            color: 'var(--gray)', fontWeight: 700,
                                        }}>{h}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {myRecords.map((r) => {
                                    const meta = STATUS_MAP[r.status] || STATUS_MAP.present;
                                    return (
                                        <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                                            <td style={{ padding: 10 }}>{r.date || '—'}</td>
                                            <td style={{ padding: 10, textTransform: 'capitalize' }}>{r.session || '—'}</td>
                                            <td style={{ padding: 10 }}>
                                                <span style={{
                                                    display: 'inline-block',
                                                    padding: '3px 10px',
                                                    borderRadius: 20,
                                                    fontSize: 12,
                                                    fontWeight: 700,
                                                    background: meta.bg,
                                                    color: meta.color,
                                                    textTransform: 'capitalize',
                                                }}>
                                                    {meta.label}
                                                </span>
                                            </td>
                                            <td style={{ padding: 10, color: 'var(--gray)', fontSize: 13 }}>
                                                {r.note || '—'}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </Layout>
        );
    }

    // =========================================================
    // TEACHER/ADMIN VIEW
    // =========================================================
    if (!isAdmin && assignedClasses.length === 0) {
        return (
            <Layout title="Attendance">
                <div style={{
                    background: 'white', borderRadius: 12, padding: 40,
                    textAlign: 'center', boxShadow: '0 4px 6px color-mix(in srgb, var(--text) 7%, transparent)',
                }}>
                    <i className="fas fa-user-lock" style={{ fontSize: 64, color: 'var(--surface-subtle)', marginBottom: 20 }}></i>
                    <h2 style={{ color: 'var(--secondary)', marginBottom: 10 }}>
                        Access Restricted
                    </h2>
                    <p style={{ color: 'var(--gray)', maxWidth: 500, margin: '0 auto' }}>
                        The Attendance page is reserved for class teachers.
                        Ask your administrator to assign you to a class under
                        <strong> School Profile → Class Teachers</strong>.
                    </p>
                </div>
            </Layout>
        );
    }

    return (
        <Layout title="Attendance">
            <style>{`
                .att-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:15px; margin-bottom:25px; }
                .att-stat { background:white; border-radius:12px; padding:18px; box-shadow:0 4px 6px color-mix(in srgb, var(--text) 7%, transparent); }
                .att-stat-label { font-size:11px; text-transform:uppercase; color:var(--gray); letter-spacing:.5px; font-weight:600; }
                .att-stat-value { font-size:26px; font-weight:700; margin-top:4px; }
                .att-tabs { display:flex; gap:6px; border-bottom:2px solid var(--border); margin-bottom:20px; flex-wrap:wrap; }
                .att-tab { padding:10px 18px; border:none; background:transparent; font-weight:600; font-size:14px; color:var(--gray); cursor:pointer; border-bottom:3px solid transparent; margin-bottom:-2px; }
                .att-tab.active { color:var(--primary); border-bottom-color:var(--primary); }
                .att-panel { background:white; border-radius:12px; padding:22px; box-shadow:0 4px 6px color-mix(in srgb, var(--text) 7%, transparent); }
                .att-row { display:flex; align-items:center; gap:10px; padding:10px 12px; border-bottom:1px solid var(--border); }
                .att-row:last-child { border-bottom:none; }
                .att-name { flex:1; font-weight:500; }
                .att-adm { font-size:12px; color:var(--gray); }
                .status-pill { padding:6px 12px; border-radius:20px; border:1px solid transparent; font-size:12px; font-weight:600; cursor:pointer; transition:all .15s; }
                .status-pill:hover { transform:translateY(-1px); }
                .status-pill.selected { box-shadow:0 0 0 2px color-mix(in srgb, var(--brand-primary) 25%, transparent); }
                .att-input { padding:8px 12px; border:2px solid var(--border); border-radius:8px; font-size:14px; }
                .att-btn { padding:10px 18px; border-radius:8px; font-weight:600; border:none; cursor:pointer; display:inline-flex; align-items:center; gap:8px; font-size:14px; }
                .att-btn-primary { background:var(--primary); color:white; }
                .att-btn-outline { background:transparent; border:2px solid var(--border); color:var(--secondary); }
                .att-btn-success { background:var(--success); color:white; }
                .att-btn-danger { background:var(--danger); color:white; }
                .att-btn:disabled { opacity:.6; cursor:not-allowed; }
                .att-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:15px; margin-bottom:15px; }
                .att-field label { display:block; font-size:13px; font-weight:600; color:var(--secondary); margin-bottom:5px; }
                .att-field input, .att-field select { width:100%; padding:10px 12px; border:2px solid var(--border); border-radius:8px; font-size:14px; background:white; }

                /* Search bar used in Take Attendance + History */
                .att-search-wrap { position:relative; margin: 0 0 14px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
                .att-search-input-wrap { position: relative; flex: 1; min-width: 220px; }
                .att-search-icon { position:absolute; left:14px; top:50%; transform:translateY(-50%); color: var(--gray); font-size: 13px; pointer-events:none; }
                .att-search-input {
                    width:100%; padding: 10px 36px 10px 36px; font-size:14px;
                    border: 2px solid var(--border); border-radius: 10px; background: white;
                    transition: border-color .15s;
                }
                .att-search-input:focus { outline:none; border-color: var(--primary); }
                .att-search-clear {
                    position:absolute; right:8px; top:50%; transform:translateY(-50%);
                    width:24px; height:24px; border:none; background:var(--surface-subtle); color:var(--primary);
                    border-radius:50%; cursor:pointer; font-size:11px; display:flex; align-items:center; justify-content:center;
                }
                .att-search-clear:hover { background:var(--surface-subtle); }
                .att-search-meta { font-size:12px; color:var(--gray); white-space: nowrap; }

                @media(max-width:640px) {
                    .att-tab { padding:8px 12px; font-size:13px; }
                    .att-panel { padding:16px; }
                    .att-row { flex-wrap:wrap; }
                }
            `}</style>

            {/* Tabs */}
            <div className="att-tabs">
                {[
                    { key: 'take',    label: 'Take Attendance', icon: 'fa-clipboard-check' },
                    { key: 'history', label: 'History',         icon: 'fa-history' },
                    { key: 'reports', label: 'Reports',         icon: 'fa-file-pdf' },
                ].filter((tab) => !isAdmin || tab.key === 'reports').map((t) => (
                    <button
                        key={t.key}
                        className={`att-tab ${activeTab === t.key ? 'active' : ''}`}
                        onClick={() => setActiveTab(t.key)}
                    >
                        <i className={`fas ${t.icon}`} style={{ marginRight: 6 }}></i>
                        {t.label}
                    </button>
                ))}
            </div>

            {/* ================= Take Attendance ================= */}
            {activeTab === 'take' && (
                <>
                    <div className="att-grid" style={{ marginBottom: 20 }}>
                        <div className="att-field">
                            <label>Class</label>
                            <select
                                value={selectedClass}
                                onChange={(e) => setSelectedClass(e.target.value)}
                                disabled={!isAdmin && assignedClasses.length === 1}
                            >
                                <option value="">Select class</option>
                                {(isAdmin
                                    ? allClassesFromSchool(schoolData)
                                    : assignedClasses
                                ).map((cls) => (
                                    <option key={cls} value={cls}>{cls}</option>
                                ))}
                            </select>
                        </div>
                        <div className="att-field">
                            <label>Session</label>
                            <select value={selectedSession} onChange={(e) => setSelectedSession(e.target.value)}>
                                {SESSIONS.map((s) => (
                                    <option key={s.value} value={s.value}>{s.label}</option>
                                ))}
                            </select>
                        </div>
                        <div className="att-field">
                            <label>Date</label>
                            <input
                                type="date"
                                value={selectedDate}
                                onChange={(e) => setSelectedDate(e.target.value)}
                                max={todayISO()}
                            />
                        </div>
                    </div>

                    <div className="att-stats">
                        <div className="att-stat">
                            <div className="att-stat-label">Students</div>
                            <div className="att-stat-value">{totalStudents}</div>
                        </div>
                        {STATUSES.map((s) => (
                            <div key={s.value} className="att-stat">
                                <div className="att-stat-label">{s.label}</div>
                                <div className="att-stat-value" style={{ color: s.color }}>
                                    {statusCounts[s.value]}
                                </div>
                            </div>
                        ))}
                    </div>

                    <div style={{ display: 'flex', gap: 8, marginBottom: 15, flexWrap: 'wrap' }}>
                        <button className="att-btn att-btn-outline" onClick={() => markAll('present')}>
                            <i className="fas fa-check"></i> Mark all present
                        </button>
                        <button className="att-btn att-btn-outline" onClick={() => markAll('absent')}>
                            <i className="fas fa-times"></i> Mark all absent
                        </button>
                        {existingRecord && (
                            <span style={{
                                padding: '10px 14px', background: 'var(--surface-subtle)', color: 'var(--brand-primary)',
                                borderRadius: 8, fontSize: 13,
                            }}>
                                <i className="fas fa-info-circle"></i>{' '}
                                Existing record from {new Date(existingRecord.updatedAtIso || Date.now()).toLocaleString()}
                            </span>
                        )}
                    </div>

                    <div className="att-panel">
                        {roster.length === 0 ? (
                            <div style={{ textAlign: 'center', padding: 40, color: 'var(--gray)' }}>
                                <i className="fas fa-users" style={{ fontSize: 48, display: 'block', marginBottom: 12, color: 'var(--surface-subtle)' }}></i>
                                {selectedClass
                                    ? 'No students in this class.'
                                    : 'Select a class to begin.'}
                            </div>
                        ) : (
                            <>
                                <div className="att-search-wrap">
                                    <div className="att-search-input-wrap">
                                        <i className="fas fa-search att-search-icon"></i>
                                        <input
                                            type="text"
                                            className="att-search-input"
                                            placeholder="Search student by name, admission no, or email…"
                                            value={rosterSearch}
                                            onChange={(e) => setRosterSearch(e.target.value)}
                                            aria-label="Search students in this class"
                                        />
                                        {rosterSearch && (
                                            <button
                                                type="button"
                                                className="att-search-clear"
                                                onClick={() => setRosterSearch('')}
                                                title="Clear search"
                                            >
                                                <i className="fas fa-times"></i>
                                            </button>
                                        )}
                                    </div>
                                    <div className="att-search-meta">
                                        {rosterSearch
                                            ? `Showing ${filteredRoster.length} of ${roster.length}`
                                            : `${roster.length} student${roster.length === 1 ? '' : 's'}`}
                                    </div>
                                </div>

                                {filteredRoster.length === 0 ? (
                                    <div style={{
                                        textAlign: 'center', padding: 30, color: 'var(--gray)',
                                        background: 'var(--surface)', borderRadius: 10,
                                    }}>
                                        <i className="fas fa-search-minus" style={{ fontSize: 28, display: 'block', marginBottom: 8, color: 'var(--surface-muted)' }}></i>
                                        No students match “{rosterSearch}”.
                                    </div>
                                ) : (
                                    filteredRoster.map((s) => {
                                        const e = entries[s.id] || { status: 'present', note: '' };
                                        return (
                                            <div key={s.id} className="att-row">
                                                <div style={{
                                                    width: 36, height: 36, borderRadius: '50%',
                                                    background: 'var(--brand-primary)', color: 'white',
                                                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                                                    fontWeight: 600, fontSize: 14, flexShrink: 0,
                                                }}>
                                                    {(s.firstName || 'S')[0]}
                                                </div>
                                                <div style={{ flex: 1, minWidth: 0 }}>
                                                    <div className="att-name">
                                                        {s.firstName || ''} {s.lastName || ''}
                                                    </div>
                                                    <div className="att-adm">
                                                        {s.admissionNumber || s.studentId || ''}
                                                    </div>
                                                </div>
                                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                    {STATUSES.map((st) => (
                                                        <button
                                                            key={st.value}
                                                            type="button"
                                                            className={`status-pill ${e.status === st.value ? 'selected' : ''}`}
                                                            style={{
                                                                background: e.status === st.value ? st.bg : 'white',
                                                                color: e.status === st.value ? st.color : 'var(--gray)',
                                                                borderColor: e.status === st.value ? st.color : 'var(--border)',
                                                            }}
                                                            onClick={() => setStudentStatus(s.id, st.value)}
                                                        >
                                                            {st.label}
                                                        </button>
                                                    ))}
                                                </div>
                                                <input
                                                    className="att-input"
                                                    placeholder="Note (optional)"
                                                    value={e.note || ''}
                                                    onChange={(ev) => setStudentNote(s.id, ev.target.value)}
                                                    style={{ maxWidth: 200 }}
                                                />
                                            </div>
                                        );
                                    })
                                )}

                                <div style={{ marginTop: 20, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                                    <button
                                        className="att-btn att-btn-success"
                                        onClick={handleSave}
                                        disabled={saving}
                                    >
                                        <i className="fas fa-save"></i>
                                        {saving ? 'Saving…' : 'Save Attendance'}
                                    </button>
                                    {rosterSearch && (
                                        <span style={{ alignSelf: 'center', fontSize: 12, color: 'var(--gray)' }}>
                                            Search only filters the view — Save records all {roster.length} students.
                                        </span>
                                    )}
                                </div>
                            </>
                        )}
                    </div>
                </>
            )}

            {/* ================= History ================= */}
            {activeTab === 'history' && (
                <>
                    <div className="att-grid" style={{ marginBottom: 15 }}>
                        <div className="att-field">
                            <label>Class (optional)</label>
                            <select
                                value={selectedClass}
                                onChange={(e) => setSelectedClass(e.target.value)}
                            >
                                <option value="" disabled={!isAdmin}>{isAdmin ? 'All classes' : 'Select class'}</option>
                                {(isAdmin
                                    ? allClassesFromSchool(schoolData)
                                    : assignedClasses
                                ).map((cls) => (
                                    <option key={cls} value={cls}>{cls}</option>
                                ))}
                            </select>
                        </div>
                        <div className="att-field">
                            <label>From</label>
                            <input type="date" value={historyFrom} onChange={(e) => setHistoryFrom(e.target.value)} />
                        </div>
                        <div className="att-field">
                            <label>To</label>
                            <input type="date" value={historyTo} onChange={(e) => setHistoryTo(e.target.value)} />
                        </div>
                    </div>
                    <div style={{ display: 'flex', gap: 10, marginBottom: 15 }}>
                        <button className="att-btn att-btn-primary" onClick={loadHistory} disabled={historyLoading}>
                            <i className="fas fa-search"></i> {historyLoading ? 'Loading…' : 'Apply filter'}
                        </button>
                    </div>

                    <div className="att-panel">
                        {historyRecords.length === 0 ? (
                            <div style={{ textAlign: 'center', padding: 40, color: 'var(--gray)' }}>
                                <i className="fas fa-inbox" style={{ fontSize: 48, display: 'block', marginBottom: 12, color: 'var(--surface-subtle)' }}></i>
                                No records found for this range.
                            </div>
                        ) : (
                            <>
                                <div className="att-search-wrap">
                                    <div className="att-search-input-wrap">
                                        <i className="fas fa-search att-search-icon"></i>
                                        <input
                                            type="text"
                                            className="att-search-input"
                                            placeholder="Search by date, class, session, or teacher…"
                                            value={historySearch}
                                            onChange={(e) => setHistorySearch(e.target.value)}
                                            aria-label="Search attendance history"
                                        />
                                        {historySearch && (
                                            <button
                                                type="button"
                                                className="att-search-clear"
                                                onClick={() => setHistorySearch('')}
                                                title="Clear search"
                                            >
                                                <i className="fas fa-times"></i>
                                            </button>
                                        )}
                                    </div>
                                    <div className="att-search-meta">
                                        {historySearch
                                            ? `Showing ${filteredHistory.length} of ${historyRecords.length}`
                                            : `${historyRecords.length} record${historyRecords.length === 1 ? '' : 's'}`}
                                    </div>
                                </div>

                                {filteredHistory.length === 0 ? (
                                    <div style={{
                                        textAlign: 'center', padding: 30, color: 'var(--gray)',
                                        background: 'var(--surface)', borderRadius: 10,
                                    }}>
                                        <i className="fas fa-search-minus" style={{ fontSize: 28, display: 'block', marginBottom: 8, color: 'var(--surface-muted)' }}></i>
                                        No records match “{historySearch}”.
                                    </div>
                                ) : (
                                    <div style={{ overflowX: 'auto' }}>
                                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                            <thead>
                                                <tr style={{ background: 'var(--surface)' }}>
                                                    {['Date', 'Class', 'Session', 'Present', 'Absent', 'Late', 'Excused', 'Taken By'].map((h) => (
                                                        <th key={h} style={{ textAlign: 'left', padding: '10px 12px', fontSize: 12, textTransform: 'uppercase', color: 'var(--gray)' }}>{h}</th>
                                                    ))}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {filteredHistory.map((r) => (
                                                    <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                                                        <td style={{ padding: '10px 12px' }}>{r.date}</td>
                                                        <td style={{ padding: '10px 12px' }}>{r.class}</td>
                                                        <td style={{ padding: '10px 12px', textTransform: 'capitalize' }}>{r.session}</td>
                                                        <td style={{ padding: '10px 12px', color: 'var(--success)', fontWeight: 600 }}>{r.counts?.present || 0}</td>
                                                        <td style={{ padding: '10px 12px', color: 'var(--danger)', fontWeight: 600 }}>{r.counts?.absent || 0}</td>
                                                        <td style={{ padding: '10px 12px', color: 'var(--warning)', fontWeight: 600 }}>{r.counts?.late || 0}</td>
                                                        <td style={{ padding: '10px 12px', color: 'var(--brand-primary)', fontWeight: 600 }}>{r.counts?.excused || 0}</td>
                                                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray)' }}>{r.takenByName || '—'}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </>
            )}

            {/* ================= Reports ================= */}
            {activeTab === 'reports' && (
                <div className="att-panel">
                    <h3 style={{ marginTop: 0, color: 'var(--secondary)' }}>
                        <i className="fas fa-file-pdf"></i> Attendance Reports
                    </h3>
                    <p style={{ color: 'var(--gray)', fontSize: 14, marginBottom: 20 }}>
                        Pick your filters below. Use <strong>View</strong> to see stats on this page,
                        and <strong>Export to PDF</strong> to download a printable report.
                    </p>

                    <div className="att-grid">
                        <div className="att-field">
                            <label>Report type</label>
                            <select value={reportType} onChange={(e) => {
                                const type = e.target.value;
                                setReportType(type);
                                if (type === 'weekly') {
                                    setReportFrom(startOfWeek(new Date(reportDate)));
                                    setReportTo(reportDate);
                                } else if (type === 'monthly') {
                                    setReportFrom(startOfMonth(new Date(reportDate)));
                                    setReportTo(endOfMonth(new Date(reportDate)));
                                } else if (type === 'term') {
                                    setReportTerm(String(schoolData?.currentTerm || 1));
                                    setReportFrom(schoolData?.termStart || startOfMonth());
                                    setReportTo(schoolData?.currentTermEnd || todayISO());
                                }
                            }}>
                                {REPORT_TYPES
                                    .filter((report) => (!isAdmin || ['daily', 'weekly', 'monthly', 'term'].includes(report.value))
                                        && (reportClass !== '__all__'
                                            || ['daily', 'weekly', 'monthly', 'term'].includes(report.value)))
                                    .map((r) => (
                                    <option key={r.value} value={r.value}>{r.label}</option>
                                ))}
                            </select>
                        </div>

                        {isAdmin ? (
                            <div className="att-field">
                                <label>Report scope</label>
                                <select value={reportClass} onChange={(e) => setReportClass(e.target.value)}>
                                    <option value="__all__">All classes — school-wide statistics</option>
                                    {allClassesFromSchool(schoolData).map((cls) => (
                                        <option key={cls} value={cls}>{cls}</option>
                                    ))}
                                </select>
                            </div>
                        ) : (
                            <div className="att-field">
                                <label>Class</label>
                                <select value={reportClass} onChange={(e) => setReportClass(e.target.value)}>
                                    <option value="">Select class</option>
                                    {assignedClasses.map((cls) => (
                                        <option key={cls} value={cls}>{cls}</option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {reportType === 'daily' && (
                            <div className="att-field">
                                <label>Date</label>
                                <input type="date" value={reportDate} onChange={(e) => setReportDate(e.target.value)} max={todayISO()} />
                            </div>
                        )}

                        {reportType === 'term' && (
                            <div className="att-field">
                                <label>Academic term</label>
                                <select
                                    value={reportTerm}
                                    onChange={(e) => {
                                        const term = e.target.value;
                                        setReportTerm(term);
                                        if (Number(term) === Number(schoolData?.currentTerm || 1)) {
                                            setReportFrom(schoolData?.termStart || startOfMonth());
                                            setReportTo(schoolData?.currentTermEnd || todayISO());
                                        }
                                    }}
                                >
                                    {['1', '2', '3'].map((term) => (
                                        <option key={term} value={term}>Term {term}</option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {(reportType !== 'daily') && (
                            <>
                                <div className="att-field">
                                    <label>From date</label>
                                    <input type="date" value={reportFrom} onChange={(e) => setReportFrom(e.target.value)} />
                                </div>
                                <div className="att-field">
                                    <label>To date</label>
                                    <input type="date" value={reportTo} onChange={(e) => setReportTo(e.target.value)} />
                                </div>
                            </>
                        )}
                    </div>
                    {reportType === 'term' && (
                        <p style={{ color: 'var(--gray)', fontSize: 13, marginTop: -4 }}>
                            Set the date range for the selected term. The current term uses dates saved in School Profile when available.
                        </p>
                    )}

                    <div style={{ marginTop: 14, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <button
                            className="att-btn att-btn-outline"
                            onClick={handleView}
                            disabled={viewLoading || (!reportClass && !selectedClass)}
                        >
                            <i className="fas fa-eye"></i>
                            {viewLoading ? 'Loading…' : 'View'}
                        </button>

                        <button
                            className="att-btn att-btn-primary"
                            onClick={handleExportPDF}
                            disabled={reporting || (!reportClass && !selectedClass)}
                        >
                            <i className="fas fa-file-pdf"></i>
                            {reporting ? 'Exporting…' : 'Export to PDF'}
                        </button>
                    </div>

                    {classReportStats && reportClass === '__all__' && (
                        <div style={{ marginTop: 20 }}>
                            <div className="att-stats">
                                {[
                                    ['Class sessions', classReportStats.sessions, 'var(--brand-primary)'],
                                    ['Present', classReportStats.present, 'var(--success)'],
                                    ['Absent', classReportStats.absent, 'var(--danger)'],
                                    ['Attendance rate', `${classReportStats.rate}%`, 'var(--brand-primary)'],
                                ].map(([label, value, color]) => (
                                    <div className="att-stat" key={label}>
                                        <div className="att-stat-label">{label}</div>
                                        <div className="att-stat-value" style={{ color }}>{value}</div>
                                    </div>
                                ))}
                            </div>
                            <div className="att-panel" style={{ padding: 0, overflowX: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                    <thead><tr style={{ background: 'var(--surface)' }}>
                                        {['Class', 'Sessions', 'Present', 'Absent', 'Late', 'Excused', 'Rate'].map((heading) => (
                                            <th key={heading} style={{ padding: 10, textAlign: 'left', fontSize: 12 }}>{heading}</th>
                                        ))}
                                    </tr></thead>
                                    <tbody>{classReportStats.rows.map((row) => (
                                        <tr key={row.className} style={{ borderTop: '1px solid var(--border)' }}>
                                            {[row.className, row.sessions, row.present, row.absent, row.late, row.excused, `${row.rate}%`].map((value, index) => (
                                                <td key={`${row.className}-${index}`} style={{ padding: 10 }}>{value}</td>
                                            ))}
                                        </tr>
                                    ))}</tbody>
                                </table>
                            </div>
                        </div>
                    )}

                    {classScopeView && (
                        <div style={{ marginTop: 20 }}>
                            <div className="att-stats">
                                {[
                                    ['Sessions', classScopeView.sessions, 'var(--brand-primary)'],
                                    ['Present', classScopeView.present, 'var(--success)'],
                                    ['Absent', classScopeView.absent, 'var(--danger)'],
                                    ['Late', classScopeView.late, 'var(--warning)'],
                                    ['Excused', classScopeView.excused, 'var(--brand-primary)'],
                                    ['Attendance rate', `${classScopeView.rate}%`, 'var(--brand-primary)'],
                                ].map(([label, value, color]) => (
                                    <div className="att-stat" key={label}>
                                        <div className="att-stat-label">{label}</div>
                                        <div className="att-stat-value" style={{ color }}>{value}</div>
                                    </div>
                                ))}
                            </div>
                            <p style={{ fontSize: 13, color: 'var(--gray)' }}>
                                {classScopeView.cls}
                                {classScopeView.level ? ` • ${LEVEL_DISPLAY_NAMES[classScopeView.level] || classScopeView.level}` : ''}
                                {' '}— {classScopeView.from} to {classScopeView.to}
                                {' '}({classScopeView.reportType})
                            </p>
                            {classScopeView.records.length > 0 && (
                                <div className="att-panel" style={{ padding: 0, overflowX: 'auto' }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                        <thead><tr style={{ background: 'var(--surface)' }}>
                                            {['Date', 'Session', 'Present', 'Absent', 'Late', 'Excused', 'Taken by'].map((heading) => (
                                                <th key={heading} style={{ padding: 10, textAlign: 'left', fontSize: 12 }}>{heading}</th>
                                            ))}
                                        </tr></thead>
                                        <tbody>
                                            {classScopeView.records.slice(0, 100).map((r) => (
                                                <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                                                    <td style={{ padding: 10 }}>{r.date}</td>
                                                    <td style={{ padding: 10, textTransform: 'capitalize' }}>{r.session}</td>
                                                    <td style={{ padding: 10, color: 'var(--success)', fontWeight: 600 }}>{r.counts?.present || 0}</td>
                                                    <td style={{ padding: 10, color: 'var(--danger)', fontWeight: 600 }}>{r.counts?.absent || 0}</td>
                                                    <td style={{ padding: 10, color: 'var(--warning)', fontWeight: 600 }}>{r.counts?.late || 0}</td>
                                                    <td style={{ padding: 10, color: 'var(--brand-primary)', fontWeight: 600 }}>{r.counts?.excused || 0}</td>
                                                    <td style={{ padding: 10, color: 'var(--gray)', fontSize: 13 }}>{r.takenByName || '—'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}
        </Layout>
    );
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
function allClassesFromSchool(schoolData) {
    const custom = Array.isArray(schoolData?.customClasses) ? schoolData.customClasses : [];
    if (schoolData?.useCustomClasses && custom.length > 0) {
        return custom.map((c) => c.className);
    }
    return Object.values(LEVEL_CLASSES).flat();
}
