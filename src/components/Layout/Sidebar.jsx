// src/components/Layout/Sidebar.jsx

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useSchool } from '../../context/SchoolContext';
import { useBadges } from '../../context/BadgeContext';
import { normalizeRole, isSchoolAdminRole } from '../../utils/roles';
import { getCachedStudentRoster } from '../../services/studentRosterService';
import { getSupabaseClient } from '../../services/supabaseAuth';
import './Layout.css';

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const USERS_TABLE = 'edupriva_users';
const TEACHERS_TABLE = 'edupriva_teachers';
const STUDENTS_TABLE = 'edupriva_students';
const INVOICES_TABLE = 'edupriva_invoices';

function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

export default function Sidebar({ isOpen, onClose }) {
    const navigate = useNavigate();
    const location = useLocation();

    const {
        currentUser,
        userData,
        userRole,
        logout,
    } = useAuth();

    const { badges } = useBadges();
    const { schoolData } = useSchool();

    const [userName, setUserName] = useState('User');
    const [userEmail, setUserEmail] = useState('');
    const [userAvatar, setUserAvatar] = useState('');
    const [feeBadge, setFeeBadge] = useState(0);

    // Resolve the role early — used by several effects and render helpers.
    const role = useMemo(
        () => normalizeRole(userRole || userData?.role || 'user'),
        [userRole, userData?.role]
    );
    const isStudent = role === 'student';

    // --------------------------------------------------
    // LOAD USER DATA
    // --------------------------------------------------
    useEffect(() => {
        if (currentUser) {
            loadUserProfile();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentUser]);

    // Fee badge is admin/headteacher/accountant only — never for students.
    useEffect(() => {
        if (!userData?.schoolId) {
            setFeeBadge(0);
            return;
        }
        if (isStudent) {
            setFeeBadge(0);
            return;
        }
        loadFeeBadge();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [userData?.schoolId, isStudent]);

    // --------------------------------------------------
    // LOAD USER PROFILE (Supabase)
    // --------------------------------------------------
    const loadUserProfile = async () => {
        const uid = currentUser?.uid;
        if (!uid) return;

        try {
            const supabase = requireClient();

            // ------------------------------------------
            // 1. edupriva_users (admins, headteacher, accountant, etc.)
            // ------------------------------------------
            const { data: userRow, error: userErr } = await supabase
                .from(USERS_TABLE)
                .select('document')
                .eq('firestore_id', uid)
                .maybeSingle();
            if (userErr) throw userErr;

            if (userRow?.document) {
                const data = userRow.document;
                setUserName(data.fullName || data.firstName || 'User');
                setUserEmail(data.email || currentUser.email || '');
                if (data.profileImageUrl) setUserAvatar(data.profileImageUrl);
                return;
            }

            // ------------------------------------------
            // 2. edupriva_teachers
            // ------------------------------------------
            const { data: teacherRow, error: teacherErr } = await supabase
                .from(TEACHERS_TABLE)
                .select('document')
                .eq('firestore_id', uid)
                .maybeSingle();
            if (teacherErr) throw teacherErr;

            if (teacherRow?.document) {
                const data = teacherRow.document;
                const fullName = `${data.firstName || ''} ${data.lastName || ''}`.trim();
                setUserName(fullName || 'Teacher');
                setUserEmail(data.email || currentUser.email || '');
                if (data.profileImageUrl) setUserAvatar(data.profileImageUrl);
                return;
            }

            // ------------------------------------------
            // 3. edupriva_students
            //    First try by UID; then by email + schoolId.
            // ------------------------------------------
            const { data: studentByUid, error: stuErr } = await supabase
                .from(STUDENTS_TABLE)
                .select('document')
                .eq('firestore_id', uid)
                .maybeSingle();
            if (stuErr) throw stuErr;

            if (studentByUid?.document) {
                applyStudentProfile(studentByUid.document);
                return;
            }

            if (currentUser.email && userData?.schoolId) {
                const { data: studentByEmail, error: emailErr } = await supabase
                    .from(STUDENTS_TABLE)
                    .select('document')
                    .eq('school_id', userData.schoolId)
                    .eq('document->>email', currentUser.email)
                    .limit(1);
                if (emailErr) throw emailErr;

                if (studentByEmail && studentByEmail.length > 0) {
                    applyStudentProfile(studentByEmail[0].document || {});
                    return;
                }
            }
        } catch (error) {
            console.error('Error loading user profile:', error);
        }
    };

    const applyStudentProfile = (data) => {
        const fullName = `${data.firstName || ''} ${data.lastName || ''}`.trim();
        setUserName(fullName || 'Student');
        setUserEmail(data.email || currentUser?.email || '');
        if (data.profileImageUrl) setUserAvatar(data.profileImageUrl);
    };

    // --------------------------------------------------
    // LOAD FEE BADGE (Supabase)
    // --------------------------------------------------
    const loadFeeBadge = async () => {
        if (!userData?.schoolId) {
            setFeeBadge(0);
            return;
        }

        try {
            const supabase = requireClient();

            // 1. Count pending invoices for this school
            const { count: invoiceCount, error: invErr } = await supabase
                .from(INVOICES_TABLE)
                .select('firestore_id', { count: 'exact', head: true })
                .eq('school_id', userData.schoolId)
                .eq('document->>status', 'pending');
            if (invErr) console.warn('Invoice count failed:', invErr.message);

            // 2. Count students with an outstanding feeBalance
            const cachedStudents = await getCachedStudentRoster(userData.schoolId);
            let students = cachedStudents;

            if (!students) {
                const { data: studentRows, error: stuErr } = await supabase
                    .from(STUDENTS_TABLE)
                    .select('firestore_id, document')
                    .eq('school_id', userData.schoolId);
                if (stuErr) throw stuErr;
                students = (studentRows || []).map((row) => ({
                    id: row.firestore_id,
                    ...(row.document || {}),
                }));
            }

            let overdueCount = 0;
            students.forEach((student) => {
                if (student.isDeleted) return;
                if (student.feeBalance && student.feeBalance > 0) overdueCount++;
            });

            setFeeBadge((invoiceCount || 0) + overdueCount);
        } catch (error) {
            console.error('Error loading fee badge:', error);
            setFeeBadge(0);
        }
    };

    // --------------------------------------------------
    // NAVIGATION
    // --------------------------------------------------
    const handleNavigation = useCallback((path) => {
        navigate(path);
        if (onClose) onClose();
    }, [navigate, onClose]);

    // --------------------------------------------------
    // LOGOUT
    // --------------------------------------------------
    const handleLogout = async () => {
        try {
            await logout();
            navigate('/login');
            if (onClose) onClose();
        } catch (error) {
            console.error('Logout error:', error);
        }
    };

    // --------------------------------------------------
    // RESULTS BADGE
    // --------------------------------------------------
    const getResultsBadgeClass = useCallback(() => {
        const resultsNum = parseInt(badges.results, 10);
        if (isNaN(resultsNum)) return '';
        if (resultsNum >= 70) return 'success';
        if (resultsNum < 40) return 'danger';
        return '';
    }, [badges.results]);

    // --------------------------------------------------
    // NAVIGATION GROUPS (unchanged)
    // --------------------------------------------------
    const groups = useMemo(() => {
        const isAdmin = isSchoolAdminRole(role) && role !== 'super-admin';
        const isHeadteacher = role === 'headteacher';
        const isDeputyHeadteacher = role === 'deputy-headteacher';
        const isAccountant = role === 'accountant';
        const isTeacher = role === 'teacher';
        const isTeacherOrDeputy = isTeacher || isDeputyHeadteacher;
        const studentRole = role === 'student';
        const isSuperAdmin = role === 'super-admin';
        const isCustomisedSchool = String(
            schoolData?.schoolType ?? userData?.schoolType ?? ''
        ).trim().toLowerCase() === 'customised';

        // ----------------------------------------------
        // ADMIN / HEADTEACHER
        // ----------------------------------------------
        const adminItems = [
            { path: '/dashboard', icon: 'fa-tachometer-alt', label: 'Dashboard', show: isAdmin || isHeadteacher },
            { path: '/students', icon: 'fa-user-graduate', label: 'Students', badge: badges.students, show: isAdmin || isHeadteacher },
            { path: '/teachers', icon: 'fa-chalkboard-teacher', label: 'Teachers', badge: badges.teachers, show: isAdmin || isHeadteacher },
            { path: '/exams', icon: 'fa-file-alt', label: 'Exams', badge: badges.exams, show: isAdmin || isHeadteacher },
            { path: '/results', icon: 'fa-chart-line', label: 'Results', badge: badges.results, badgeClass: getResultsBadgeClass(), show: isAdmin || isHeadteacher },
            { path: '/attendance', icon: 'fa-clipboard-check', label: 'Attendance', show: isAdmin || isHeadteacher },
            { path: '/discipline', icon: 'fa-scale-balanced', label: 'Discipline', show: isHeadteacher },
            { path: '/fees', icon: 'fa-coins', label: 'Fee Management', badge: feeBadge, badgeClass: 'danger', show: isAdmin || isAccountant || isHeadteacher },
            { path: '/communications', icon: 'fa-comment-sms', label: 'Communications', show: isHeadteacher },
            { path: '/reports', icon: 'fa-chart-pie', label: 'Reports', show: isAdmin || isHeadteacher },
            { path: '/studentreports', icon: 'fa-file-alt', label: 'Student Reports', show: isAdmin || isHeadteacher },
            { path: '/school-profile', icon: 'fa-school', label: 'School Profile', show: isAdmin || isHeadteacher },
            { path: '/audit-logs', icon: 'fa-shield-alt', label: 'Audit Logs', show: isAdmin || isHeadteacher },
            { path: '/transcripts', icon: 'fa-graduation-cap', label: 'Transcripts', show: isAdmin || isHeadteacher },
            { path: '/subscription', icon: 'fa-credit-card', label: 'Subscription', show: isAdmin && !isCustomisedSchool },
        ];

        // ----------------------------------------------
        // TEACHER / DEPUTY
        // ----------------------------------------------
        const teacherItems = [
            { path: '/dashboard', icon: 'fa-chalkboard-teacher', label: 'Dashboard', show: isTeacherOrDeputy },
            { path: '/students', icon: 'fa-user-graduate', label: 'My Students', show: isTeacherOrDeputy },
            { path: '/results', icon: 'fa-chart-line', label: 'Results', show: isTeacherOrDeputy },
            { path: '/attendance', icon: 'fa-clipboard-check', label: 'Attendance', show: isTeacherOrDeputy },
            { path: '/myreports', icon: 'fa-file-alt', label: 'My Reports', show: isTeacherOrDeputy },
            { path: '/studentreports', icon: 'fa-file-alt', label: 'Student Reports', show: isDeputyHeadteacher },
            { path: '/discipline', icon: 'fa-scale-balanced', label: 'Discipline', show: isDeputyHeadteacher },
        ];

        // ----------------------------------------------
        // STUDENT
        // ----------------------------------------------
        const studentItems = [
            { path: '/dashboard', icon: 'fa-home', label: 'Dashboard', show: studentRole },
            { path: '/student-results', icon: 'fa-chart-line', label: 'My Results', show: studentRole },
            { path: '/studentreports', icon: 'fa-file-alt', label: 'Report Form', show: studentRole },
            { path: '/attendance', icon: 'fa-clipboard-check', label: 'My Attendance', show: studentRole },
            { path: '/fees', icon: 'fa-coins', label: 'My Fees', show: studentRole },
        ];

        const platformItems = [
            { path: '/platformtower', icon: 'fa-tachometer-alt', label: 'Platform Dashboard', show: isSuperAdmin },
            { path: '/platform-admin/valuation', icon: 'fa-chart-line', label: 'Growth & Valuation', show: isSuperAdmin },
            { path: '/platform-admin/schools', icon: 'fa-school', label: 'Schools', show: isSuperAdmin },
            { path: '/platform-admin/users', icon: 'fa-users-cog', label: 'Platform Users', show: isSuperAdmin },
            { path: '/platform-admin/settings', icon: 'fa-cog', label: 'Platform Settings', show: isSuperAdmin },
        ];

        // ----------------------------------------------
        // COMMON
        // ----------------------------------------------
        const commonItems = [
            { path: '/timetable', icon: 'fa-calendar-alt', label: 'Timetable', show: !isAccountant },
            { path: '/settings', icon: 'fa-user-cog', label: 'My Profile', show: !isAccountant },
        ];

        const visible = (items) => items.filter((i) => i.show);

        return {
            main: [
                ...visible(adminItems),
                ...visible(teacherItems),
                ...visible(studentItems),
                ...visible(platformItems),
            ],
            common: visible(commonItems),
        };
    }, [role, badges, feeBadge, schoolData?.schoolType, userData?.schoolType, getResultsBadgeClass]);

    // --------------------------------------------------
    // ACTIVE PATH
    // --------------------------------------------------
    const firstAvailablePath = useMemo(() => {
        if (groups.main.length > 0) return groups.main[0].path;
        if (groups.common.length > 0) return groups.common[0].path;
        return null;
    }, [groups]);

    const effectiveActivePath = useMemo(() => {
        const allPaths = [
            ...groups.main.map((item) => item.path),
            ...groups.common.map((item) => item.path),
        ];
        if (allPaths.includes(location.pathname)) return location.pathname;
        return firstAvailablePath;
    }, [location.pathname, groups, firstAvailablePath]);

    // --------------------------------------------------
    // RENDER NAV ITEM
    // --------------------------------------------------
    const renderNavItem = (item, index) => {
        const active = effectiveActivePath === item.path;
        return (
            <div
                key={item.path + '_' + index}
                className={'nav-item ' + (active ? 'active' : '')}
                onClick={() => handleNavigation(item.path)}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        handleNavigation(item.path);
                    }
                }}
                aria-current={active ? 'page' : undefined}
            >
                <i className={'fas ' + item.icon}></i>
                <span>{item.label}</span>
                {item.badge !== undefined && item.badge > 0 && (
                    <span className={'nav-badge ' + (item.badgeClass || '')}>
                        {item.badge}
                    </span>
                )}
            </div>
        );
    };

    // --------------------------------------------------
    // RENDER
    // --------------------------------------------------
    return (
        <>
            <div className={'side-nav ' + (isOpen ? 'open' : '')}>
                <div className="side-nav-brand">
                    <div className="brand-logo">
                        <img
                            src="/Logo.png"
                            alt="EduPriva"
                            onError={(event) => {
                                event.currentTarget.style.display = 'none';
                                event.currentTarget.parentElement.innerHTML =
                                    '<span style="font-size:24px;font-weight:700;color:var(--brand-primary);">EP</span>';
                            }}
                        />
                    </div>
                    <div className="brand-name">EDUPRIVA</div>
                </div>

                <nav className="side-nav-menu">
                    {groups.main.map(renderNavItem)}
                    {groups.common.map(renderNavItem)}
                </nav>

                <div className="side-nav-footer">
                    <div className="user-profile-mini">
                        <div className="user-avatar-mini">
                            {userAvatar ? (
                                <img
                                    src={userAvatar}
                                    alt="Profile"
                                    onError={(event) => {
                                        event.currentTarget.style.display = 'none';
                                        event.currentTarget.parentElement.textContent =
                                            userName.charAt(0).toUpperCase();
                                    }}
                                />
                            ) : (
                                <span>{userName.charAt(0).toUpperCase()}</span>
                            )}
                        </div>
                        <div className="user-info-mini">
                            <div className="user-name">{userName}</div>
                            <div className="user-email">{userEmail}</div>
                        </div>
                    </div>
                    <div
                        className="logout-btn"
                        onClick={handleLogout}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                                handleLogout();
                            }
                        }}
                    >
                        <i className="fas fa-sign-out-alt"></i>
                        <span>Logout</span>
                    </div>
                </div>
            </div>

            <div className={'overlay ' + (isOpen ? 'show' : '')} onClick={onClose}></div>
        </>
    );
}
