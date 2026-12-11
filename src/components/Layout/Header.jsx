
import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import {
    getImportedSchool,
} from '../../services/supabaseSchoolData';
import './Layout.css';

const Header = ({ toggleSideNav }) => {
    const {
        currentUser,
        userData,
        userRole,
        schoolMemberships = [],
        activeMembership,
        setActiveSchool,
    } = useAuth();

    const navigate = useNavigate();

    const [schoolName, setSchoolName] = useState('EduPriva');
    const [schoolLogo, setSchoolLogo] = useState('/Logo.png');
    const [logoLoaded, setLogoLoaded] = useState(true);

    const [avatarUrl, setAvatarUrl] = useState('');
    const [avatarBroken, setAvatarBroken] = useState(false);

    // Load school information from Supabase.
    // Supports all user roles.
    useEffect(() => {
        let cancelled = false;

        const loadSchoolData = async () => {
            const schoolId =
                activeMembership?.school_id ||
                userData?.schoolId;

            const sourceProject =
                activeMembership?.source_project ||
                userData?.sourceProject;

            if (!schoolId || !sourceProject) {
                setSchoolName('EduPriva');
                setSchoolLogo('/Logo.png');
                setLogoLoaded(true);
                return;
            }

            try {
                const data = await getImportedSchool({
                    sourceProject,
                    schoolId,
                });

                if (cancelled) return;

                if (data) {
                    setSchoolName(
                        data.schoolName ||
                        data.name ||
                        'EduPriva'
                    );

                    setSchoolLogo(
                        data.logoUrl?.trim() || '/Logo.png'
                    );

                    setLogoLoaded(true);
                } else {
                    setSchoolName('EduPriva');
                    setSchoolLogo('/Logo.png');
                    setLogoLoaded(true);
                }
            } catch (error) {
                if (cancelled) return;

                console.error(
                    'Error loading school data:',
                    error
                );

                setSchoolName('EduPriva');
                setSchoolLogo('/Logo.png');
                setLogoLoaded(true);
            }
        };

        loadSchoolData();

        return () => {
            cancelled = true;
        };
    }, [
        activeMembership?.school_id,
        activeMembership?.source_project,
        userData?.schoolId,
        userData?.sourceProject,
    ]);

    // Resolve profile photo.
    // Priority:
    // 1. profileImageUrl
    // 2. photoURL in profile
    // 3. Supabase Auth user photoURL
    useEffect(() => {
        const next = (
            userData?.profileImageUrl ||
            userData?.photoURL ||
            currentUser?.photoURL ||
            ''
        ).trim();

        setAvatarUrl(next);
        setAvatarBroken(false);
    }, [
        userData?.profileImageUrl,
        userData?.photoURL,
        currentUser?.photoURL,
    ]);

    const getInitials = () => {
        const name =
            userData?.firstName ||
            userData?.fullName ||
            userData?.email ||
            currentUser?.email ||
            'U';

        return name.charAt(0).toUpperCase();
    };

    const getFullName = () => {
        if (userData?.fullName) {
            return userData.fullName;
        }

        if (userData?.firstName && userData?.lastName) {
            return `${userData.firstName} ${userData.lastName}`;
        }

        if (userData?.firstName) {
            return userData.firstName;
        }

        return currentUser?.user_metadata?.full_name ||
            currentUser?.email ||
            'User';
    };

    const getAvatarColor = (initials) => {
        const colors = [
            'var(--brand-primary)',
            'var(--brand-dark)',
            'var(--success)',
            'var(--danger)',
            'var(--warning)',
            'var(--brand-primary)',
            'var(--success)',
        ];

        return colors[
            (initials || 'U').charCodeAt(0) % colors.length
        ];
    };

    const getShortSchoolName = (name) => {
        if (!name) return 'EduPriva';

        const trimmed = String(name).trim();

        if (!trimmed) return 'EduPriva';

        const parts = trimmed.split(/\s+/);

        if (parts.length <= 1) return trimmed;

        return `${parts[0]} SCHOOL`;
    };

    const handleProfileClick = () => {
        navigate('/settings');
    };

    const handleLogoError = () => {
        setLogoLoaded(false);
    };

    const handleAvatarError = () => {
        setAvatarBroken(true);
    };

    const initials = getInitials();
    const avatarBg = getAvatarColor(initials);

    const showPhoto = !!avatarUrl && !avatarBroken;

    const isSuperAdmin = userRole === 'super-admin';

    return (
        <header className="header">

            {/* Left — Menu Button */}
            <button
                className="menu-btn"
                onClick={toggleSideNav}
                aria-label="Toggle menu"
            >
                <i
                    className="fas fa-bars"
                    aria-hidden="true"
                />
            </button>

            {/* Center — School Logo & Name */}
            <div
                className="logo-container"
                onClick={() => navigate('/dashboard')}
                role="link"
                tabIndex={0}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        navigate('/dashboard');
                    }
                }}
            >
                {logoLoaded && schoolLogo && (
                    <img
                        src={schoolLogo}
                        alt={`${schoolName} Logo`}
                        className="logo-img"
                        onError={handleLogoError}
                    />
                )}

                <div
                    className="school-name-header"
                    title={schoolName}
                >
                    {schoolName}
                </div>

                <div
                    className="school-name-short"
                    title={schoolName}
                >
                    {getShortSchoolName(schoolName)}
                </div>
            </div>

            {/* Right — User Profile & Role */}
            <div className="user-menu">

                {schoolMemberships.length > 1 && (
                    <select
                        aria-label="Active school"
                        value={
                            activeMembership
                                ? schoolMemberships.findIndex(
                                    (membership) =>
                                        membership.source_project ===
                                            activeMembership.source_project &&
                                        membership.school_id ===
                                            activeMembership.school_id
                                )
                                : ''
                        }
                        onChange={(event) => {
                            const membership =
                                schoolMemberships[
                                    Number(event.target.value)
                                ];

                            if (membership) {
                                setActiveSchool(
                                    membership.source_project,
                                    membership.school_id
                                );
                            }
                        }}
                        style={{
                            maxWidth: 180,
                            padding: '6px 8px',
                        }}
                    >
                        <option value="" disabled>
                            Choose school
                        </option>

                        {schoolMemberships.map(
                            (membership, index) => (
                                <option
                                    key={`${membership.source_project}:${membership.school_id}`}
                                    value={index}
                                >
                                    {membership.school_id} (
                                    {membership.source_project})
                                </option>
                            )
                        )}
                    </select>
                )}

                {isSuperAdmin && (
                    <span className="admin-badge platform">
                        PLATFORM
                    </span>
                )}

                {userRole === 'school-admin' && (
                    <span className="admin-badge admin">
                        ADMIN
                    </span>
                )}

                {userRole === 'teacher' && (
                    <span className="admin-badge teacher">
                        TEACHER
                    </span>
                )}

                {userRole === 'student' && (
                    <span className="admin-badge student">
                        STUDENT
                    </span>
                )}

                <div
                    className="user-avatar"
                    title={getFullName()}
                    onClick={handleProfileClick}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                            handleProfileClick();
                        }
                    }}
                    style={{
                        cursor: 'pointer',
                        backgroundColor: showPhoto
                            ? undefined
                            : avatarBg,
                    }}
                >
                    {showPhoto ? (
                        <img
                            src={avatarUrl}
                            alt="Profile"
                            className="user-avatar-img"
                            onError={handleAvatarError}
                        />
                    ) : (
                        <span
                            style={{
                                backgroundColor: avatarBg,
                                width: '100%',
                                height: '100%',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: 'white',
                                fontWeight: '600',
                                fontSize: '18px',
                            }}
                        >
                            {initials}
                        </span>
                    )}
                </div>
            </div>
        </header>
    );
};

export default Header;
