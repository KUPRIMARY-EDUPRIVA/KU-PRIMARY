// src/components/Auth/Login.jsx
import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import {
    getAuth, signInWithEmailAndPassword, sendPasswordResetEmail,
    createUserWithEmailAndPassword, updateProfile, sendEmailVerification, signOut,
    updatePassword,
} from 'firebase/auth';
import { db } from '../../firebase';
import {
    doc, getDoc, setDoc, updateDoc, serverTimestamp,
    collection, query, where, getDocs, limit,
} from 'firebase/firestore';
import { useSync } from '../../context/SyncContext';
import './Login.css';
import { AuditLogService } from '../../services/auditService';
import {
    authenticateWithBiometrics, getBiometricLoginStatus, isDeviceBiometricAvailable,
    enableBiometricUnlock,
} from '../../services/deviceSecurity';
import { getSupabaseClient } from '../../services/supabaseAuth';

// ---- Cloudinary config (from env) ----
const CLOUDINARY_CLOUD_NAME = process.env.REACT_APP_CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_UPLOAD_PRESET = process.env.REACT_APP_CLOUDINARY_UPLOAD_PRESET;

async function uploadToCloudinary(file) {
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_UPLOAD_PRESET) {
        throw new Error(
            'Cloudinary is not configured. Set REACT_APP_CLOUDINARY_CLOUD_NAME and REACT_APP_CLOUDINARY_UPLOAD_PRESET.'
        );
    }
    const url = `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`;
    const form = new FormData();
    form.append('file', file);
    form.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    form.append('folder', 'edupriva/schools');
    const res = await fetch(url, { method: 'POST', body: form });
    if (!res.ok) {
        let detail = '';
        try { detail = (await res.json())?.error?.message || ''; } catch {}
        throw new Error(`Cloudinary upload failed (${res.status}) ${detail}`.trim());
    }
    const data = await res.json();
    return data.secure_url || data.url;
}

// --------------------------------------------------------------
// Helper: extract the email domain (everything after the "@").
// --------------------------------------------------------------
const getEmailDomain = (email) => {
    if (!email || typeof email !== 'string') return '';
    const at = email.lastIndexOf('@');
    if (at === -1) return '';
    return email
        .slice(at + 1)
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(/\.+$/, ''); // strip trailing dots
};

const normalizeEmail = (email) =>
    String(email || '').trim().toLowerCase();

function getLoginErrorMessage(error) {
    const code = error?.code || error?.name;
    const message = String(error?.message || '').trim();

    switch (code) {
        case 'invalid_credentials':
        case 'user_not_found':
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
            return 'The email or password is incorrect. If your account has not completed its first sign-in migration, use Forgot Password? to set a password through your verified email.';
        case 'auth/user-not-found':
            return 'No account was found for this email address.';
        case 'auth/user-disabled':
        case 'user_banned':
            return 'This account is disabled. Contact your school administrator.';
        case 'email_not_confirmed':
            return 'Please verify your email address before signing in.';
        case 'over_request_rate_limit':
        case 'too_many_requests':
        case 'auth/too-many-requests':
            return 'Too many sign-in attempts. Wait a few minutes and try again.';
        case 'AuthRetryableFetchError':
        case 'TypeError':
        case 'auth/network-request-failed':
            return 'Could not reach the sign-in service. Check your internet connection and try again.';
        default:
            if (/network|fetch|timed? ?out|connection/i.test(message)) {
                return 'Could not reach the sign-in service. Check your internet connection and try again.';
            }
            return message || 'Sign-in could not be completed. Please try again or contact your school administrator.';
    }
}

// --------------------------------------------------------------
// Student first-login password change modal
// --------------------------------------------------------------
function StudentPasswordChangeModal({ onDone, onCancel }) {
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const valid = newPassword.length >= 6 && newPassword === confirmPassword;

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        if (newPassword.length < 6) { setError('Password must be at least 6 characters.'); return; }
        if (newPassword !== confirmPassword) { setError('Passwords do not match.'); return; }
        setBusy(true);
        try {
            const user = getAuth().currentUser;
            if (!user) throw new Error('Session expired. Please sign in again.');
            await updatePassword(user, newPassword);
            const studentDocId = sessionStorage.getItem('userId');
            if (studentDocId) {
                await updateDoc(doc(db, 'students', studentDocId), {
                    mustChangePassword: false,
                    passwordChangedAt: serverTimestamp(),
                    updatedAt: serverTimestamp(),
                }).catch(() => {});
            }
            onDone();
        } catch (err) {
            console.error('Password change failed:', err);
            setError(
                err.code === 'auth/requires-recent-login'
                    ? 'Please re-login and try again. For security, we need a fresh sign-in.'
                    : err.message || 'Could not update password.'
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="ep-password-modal-overlay" style={{
            position: 'fixed', inset: 0, background: 'color-mix(in srgb, var(--brand-dark) 60%, transparent)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 20, zIndex: 9999,
        }}>
            <div className="ep-password-modal" style={{
                background: 'white', borderRadius: 16, maxWidth: 480, width: '100%',
                padding: 28, boxShadow: '0 24px 60px color-mix(in srgb, var(--text) 35%, transparent)',
            }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>
                    <i className="fas fa-shield-halved" style={{ color: 'var(--brand-primary)', marginRight: 8 }} />
                    Set a new password
                </h2>
                <p style={{ fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                    For your security, you must change the admission-number password before you
                    can use the dashboard.
                </p>

                {error && (
                    <div style={{
                        background: 'var(--danger-soft)', border: '1px solid var(--border)', color: 'var(--danger)',
                        padding: '10px 12px', borderRadius: 8, marginBottom: 12, fontSize: 13,
                    }}>{error}</div>
                )}

                <form onSubmit={handleSubmit}>
                    <div style={{ marginBottom: 12 }}>
                        <label style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 5 }}>
                            New password
                        </label>
                        <input
                            type="password"
                            value={newPassword}
                            onChange={(e) => setNewPassword(e.target.value)}
                            autoFocus
                            style={{
                                width: '100%', padding: '10px 12px', border: '2px solid var(--border)',
                                borderRadius: 8, fontSize: 14,
                            }}
                        />
                    </div>
                    <div style={{ marginBottom: 16 }}>
                        <label style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 5 }}>
                            Confirm new password
                        </label>
                        <input
                            type="password"
                            value={confirmPassword}
                            onChange={(e) => setConfirmPassword(e.target.value)}
                            style={{
                                width: '100%', padding: '10px 12px', border: '2px solid var(--border)',
                                borderRadius: 8, fontSize: 14,
                            }}
                        />
                    </div>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                        <button
                            type="button"
                            onClick={onCancel}
                            disabled={busy}
                            className="btn btn-outline"
                            style={{ width: 'auto' }}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            disabled={busy || !valid}
                            className="btn"
                            style={{ width: 'auto' }}
                        >
                            {busy ? 'Saving…' : 'Save password'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

export default function Login() {
    const navigate = useNavigate();
    const {
        currentUser, userData, userRole, userCollection, unlockSession, logout,
        login: signIn,
    } = useAuth();
    const {
        isOnline, saveToIndexedDB, getFromIndexedDB, clearGreeting,
    } = useSync();

    const auth = getAuth();

    // ---- Login / signup form state ----
    const [loginEmail, setLoginEmail] = useState('');
    const [loginPassword, setLoginPassword] = useState('');
    const [signupSchoolName, setSignupSchoolName] = useState('');
    const [signupAdminFullName, setSignupAdminFullName] = useState('');
    const [signupEmail, setSignupEmail] = useState('');
    const [signupPassword, setSignupPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [termsAgreement, setTermsAgreement] = useState(false);

    // ---- UI state ----
    const [loginMode, setLoginMode] = useState('staff'); // 'staff' | 'student'
    const [loading, setLoading] = useState(false);
    const [message, setMessage] = useState({ text: '', type: '' });
    const [emailValid, setEmailValid] = useState(null);
    const [signupEmailValid, setSignupEmailValid] = useState(null);
    const [passwordsMatch, setPasswordsMatch] = useState(null);
    const [showVerification, setShowVerification] = useState(false);
    const [verificationEmail, setVerificationEmail] = useState('');
    const [verificationTimer, setVerificationTimer] = useState(30);
    const [showRegister, setShowRegister] = useState(false);
    const [biometricReady, setBiometricReady] = useState(false);
    const [pendingBiometricRole, setPendingBiometricRole] = useState('');
    const [greetingName, setGreetingName] = useState('');
    const [showForm, setShowForm] = useState(false);
    const [passwordRecovery, setPasswordRecovery] = useState(false);
    const [recoveryPassword, setRecoveryPassword] = useState('');
    const [recoveryPasswordConfirm, setRecoveryPasswordConfirm] = useState('');
    const [recoveryError, setRecoveryError] = useState('');
    const [recoveryLoading, setRecoveryLoading] = useState(false);

    // ---- Student login state ----
    const [studentEmail, setStudentEmail] = useState('');
    const [studentAdmissionNumber, setStudentAdmissionNumber] = useState('');
    const [pendingPasswordChange, setPendingPasswordChange] = useState(false);

    // ---- Upload state ----
    const [logoFile, setLogoFile] = useState(null);
    const [profileFile, setProfileFile] = useState(null);
    const [logoPreview, setLogoPreview] = useState(null);
    const [profilePreview, setProfilePreview] = useState(null);
    const [cachedUsers, setCachedUsers] = useState([]);

    const verificationIntervalRef = useRef(null);
    const timerIntervalRef = useRef(null);
    const biometricAttemptRef = useRef(false);

    // ---- Lifecycle ----
    useEffect(() => {
        let supabase;
        try {
            supabase = getSupabaseClient();
        } catch (error) {
            console.warn('Supabase password recovery is unavailable:', error.message);
            return undefined;
        }
        if (!supabase) return undefined;
        let active = true;
        const recoveryRequested = new URLSearchParams(window.location.search).get('recovery') === '1';
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
            if (active && (event === 'PASSWORD_RECOVERY' || (recoveryRequested && session))) {
                setPasswordRecovery(true);
                setShowForm(true);
            }
        });
        if (recoveryRequested) {
            supabase.auth.getSession().then(({ data, error }) => {
                if (!active) return;
                if (error) {
                    setRecoveryError(error.message);
                    return;
                }
                if (data.session) {
                    setPasswordRecovery(true);
                    setShowForm(true);
                } else {
                    setRecoveryError('This password reset link is invalid or has expired. Request a new one and try again.');
                    setPasswordRecovery(true);
                    setShowForm(true);
                }
            }).catch((error) => {
                if (active) {
                    setRecoveryError(error.message || 'Could not verify the password reset link.');
                    setPasswordRecovery(true);
                    setShowForm(true);
                }
            });
        }
        return () => {
            active = false;
            subscription.unsubscribe();
        };
    }, []);

    useEffect(() => {
        if (!isOnline) loadCachedUsers();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOnline]);

    useEffect(() => {
        let active = true;
        const hydrateGreeting = async () => {
            try {
                const cachedGreeting = await getFromIndexedDB('last_user_greeting');
                if (typeof cachedGreeting === 'string' && cachedGreeting.trim()) {
                    if (active) setGreetingName(cachedGreeting.trim());
                    return;
                }

                let name = String(
                    userData?.fullName
                    || [userData?.firstName, userData?.lastName].filter(Boolean).join(' ')
                    || ''
                ).trim();
                const firebaseUser = auth.currentUser;
                if (!name && firebaseUser?.uid) {
                    const collections = [
                        userCollection,
                        'users',
                        'teachers',
                        'students',
                    ].filter((collectionName, index, list) =>
                        ['users', 'teachers', 'students'].includes(collectionName)
                        && list.indexOf(collectionName) === index
                    );
                    for (const collectionName of collections) {
                        const profile = await getDoc(doc(db, collectionName, firebaseUser.uid));
                        if (!profile.exists()) continue;
                        const profileData = profile.data();
                        name = String(
                            profileData.fullName
                            || [profileData.firstName, profileData.lastName].filter(Boolean).join(' ')
                            || ''
                        ).trim();
                        if (name) break;
                    }
                }
                name = name || firebaseUser?.displayName || currentUser?.displayName || '';
                if (!active || !name) return;
                setGreetingName(name);
                await saveToIndexedDB('last_user_greeting', name);
            } catch (error) {
                console.warn('Could not hydrate the cached login greeting:', error);
                if (active) {
                    setGreetingName(
                        userData?.fullName
                        || auth.currentUser?.displayName
                        || currentUser?.displayName
                        || ''
                    );
                }
            }
        };
        hydrateGreeting();
        return () => { active = false; };
    }, [
        auth, currentUser?.displayName, currentUser?.uid, getFromIndexedDB,
        saveToIndexedDB, userCollection, userData?.firstName, userData?.fullName,
        userData?.lastName,
    ]);

    useEffect(() => {
        let active = true;
        getBiometricLoginStatus()
            .then(({ enabled }) => { if (active) setBiometricReady(enabled); })
            .catch((error) => console.warn('Could not check biometric login status:', error.message));
        return () => { active = false; };
    }, []);

    useEffect(() => () => {
        if (verificationIntervalRef.current) clearInterval(verificationIntervalRef.current);
        if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
    }, []);

    // ---- Cache ----
    const loadCachedUsers = async () => {
        try {
            const cached = await getFromIndexedDB('cached_users');
            if (cached) setCachedUsers(cached);
        } catch (error) { console.error('Error loading cached users:', error); }
    };

    const cacheUserData = async (userData) => {
        try {
            const cached = (await getFromIndexedDB('cached_users')) || [];
            const existing = cached.findIndex((u) => u.uid === userData.uid);
            if (existing >= 0) {
                cached[existing] = { ...cached[existing], ...userData, cachedAt: new Date().toISOString() };
            } else {
                cached.push({ ...userData, cachedAt: new Date().toISOString() });
            }
            await saveToIndexedDB('cached_users', cached);
            setCachedUsers(cached);
        } catch (error) { console.error('Error caching user data:', error); }
    };

    // ---- Validation ----
    const validateEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

    const handleLoginEmailChange = (e) => {
        const email = e.target.value;
        setLoginEmail(email);
        setEmailValid(email === '' ? null : validateEmail(email));
    };

    const handleSignupEmailChange = (e) => {
        const email = e.target.value;
        setSignupEmail(email);
        setSignupEmailValid(email === '' ? null : validateEmail(email));
    };

    const handleConfirmPasswordChange = (e) => {
        const confirm = e.target.value;
        setConfirmPassword(confirm);
        setPasswordsMatch(confirm === '' ? null : signupPassword === confirm);
    };

    // ---- Image picker ----
    const handleImageUpload = (type) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/jpeg,image/png,image/gif,image/webp';
        input.onchange = (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (file.size > 2 * 1024 * 1024) {
                showMessage('Image must be under 2MB', 'error');
                return;
            }
            if (type === 'logo') setLogoFile(file);
            else setProfileFile(file);
            const reader = new FileReader();
            reader.onloadend = () => {
                if (type === 'logo') setLogoPreview(reader.result);
                else setProfilePreview(reader.result);
                showMessage('✅ Image selected', 'success');
            };
            reader.readAsDataURL(file);
        };
        input.click();
    };

    // ---- Messages ----
    const showMessage = (text, type = 'info') => setMessage({ text, type });
    const clearMessages = () => setMessage({ text: '', type: '' });

    // ---- Misc ----
    const generateSchoolId = (schoolName) => {
        const timestamp = Date.now().toString(36);
        const randomStr = Math.random().toString(36).substring(2, 6);
        const nameCode = schoolName.substring(0, 3).toUpperCase();
        return `${nameCode}-${timestamp}-${randomStr}`;
    };

    // ----------------------------------------------------------
    // Auto-detect school from an email's domain.
    // ----------------------------------------------------------
    const findSchoolByEmailDomain = async (email) => {
        const domain = getEmailDomain(email);
        if (!domain) return null;

        // 1. Fast path — direct query on schools.emailDomain
        if (isOnline) {
            try {
                const byDomain = await getDocs(query(
                    collection(db, 'schools'),
                    where('emailDomain', '==', domain),
                    limit(1)
                ));
                if (!byDomain.empty) {
                    const docData = byDomain.docs[0];
                    const data = docData.data();
                    return {
                        schoolId: data.schoolId || docData.id,
                        schoolName: data.schoolName || data.name || 'School',
                        schoolDomain: domain,
                    };
                }
            } catch (e) {
                console.warn('findSchoolByEmailDomain query failed:', e.message);
            }

            // 2. Legacy field name fallback
            try {
                const byLegacy = await getDocs(query(
                    collection(db, 'schools'),
                    where('schoolDomain', '==', domain.replace(/\.com$/, '')),
                    limit(1)
                ));
                if (!byLegacy.empty) {
                    const docData = byLegacy.docs[0];
                    const data = docData.data();
                    return {
                        schoolId: data.schoolId || docData.id,
                        schoolName: data.schoolName || data.name || 'School',
                        schoolDomain: domain,
                    };
                }
            } catch (e) {
                console.warn('findSchoolByEmailDomain legacy query failed:', e.message);
            }
        }

        // 3. Offline fallback — cached users
        const hit = cachedUsers.find((u) => {
            if (!u.email) return false;
            return getEmailDomain(u.email) === domain && u.schoolId;
        });
        if (hit) {
            return {
                schoolId: hit.schoolId,
                schoolName: hit.schoolName || 'School',
                schoolDomain: domain,
            };
        }

        return null;
    };

    // ----------------------------------------------------------
    // Find the student's doc by email + (optionally) schoolId.
    // Runs AFTER Firebase sign-in so rules allow the read.
    // ----------------------------------------------------------
    const findStudentDoc = async ({ email, schoolId }) => {
        const cleanEmail = normalizeEmail(email);
        if (!cleanEmail) return null;

        const buildQuery = (sid) => {
            const constraints = [where('email', '==', cleanEmail)];
            if (sid) constraints.unshift(where('schoolId', '==', sid));
            return query(collection(db, 'students'), ...constraints, limit(1));
        };

        if (isOnline) {
            try {
                const snap = await getDocs(buildQuery(schoolId));
                if (!snap.empty) {
                    const d = snap.docs[0];
                    return { id: d.id, ...d.data() };
                }
                // If schoolId was provided but nothing matched, retry by email only
                if (schoolId) {
                    const retry = await getDocs(buildQuery(null));
                    if (!retry.empty) {
                        const d = retry.docs[0];
                        return { id: d.id, ...d.data() };
                    }
                }
            } catch (e) {
                console.warn('findStudentDoc query failed:', e.message);
            }
        }
        // Offline fallback
        const hit = cachedUsers.find((u) =>
            normalizeEmail(u.email) === cleanEmail &&
            (!schoolId || u.schoolId === schoolId)
        );
        return hit || null;
    };

    // ---- User doc lookup (staff) ----
    const findUserDocument = async (uid, email) => {
        if (isOnline) {
            try {
                const userDoc = await getDoc(doc(db, 'users', uid));
                if (userDoc.exists()) {
                    const data = userDoc.data();
                    await cacheUserData({ uid, ...data, collection: 'users' });
                    return { collection: 'users', docId: uid, data };
                }
                const teacherDoc = await getDoc(doc(db, 'teachers', uid));
                if (teacherDoc.exists()) {
                    const data = teacherDoc.data();
                    await cacheUserData({ uid, ...data, collection: 'teachers' });
                    return { collection: 'teachers', docId: uid, data };
                }
                const studentDoc = await getDoc(doc(db, 'students', uid));
                if (studentDoc.exists()) {
                    const data = studentDoc.data();
                    await cacheUserData({ uid, ...data, collection: 'students' });
                    return { collection: 'students', docId: uid, data };
                }
            } catch (error) {
                console.error('Error checking collections:', error);
            }
        }
        const cachedUser = cachedUsers.find((u) => u.uid === uid || u.email === email);
        if (cachedUser) {
            return { collection: cachedUser.collection || 'users', docId: cachedUser.uid, data: cachedUser };
        }
        return null;
    };

    const sendVerificationEmail = async (user) => {
        try { await sendEmailVerification(user); return true; }
        catch (error) { console.error('Error sending verification email:', error); return false; }
    };

    const checkEmailVerification = async () => {
        const user = auth.currentUser;
        if (!user) {
            showMessage('Session expired. Please login again.', 'error');
            setShowVerification(false);
            return;
        }
        try {
            await user.reload();
            if (!user.emailVerified) return;
            if (verificationIntervalRef.current) clearInterval(verificationIntervalRef.current);
            if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);

            const userData = await findUserDocument(user.uid, user.email);
            if (userData) {
                const { collection, docId, data } = userData;
                if (isOnline) {
                    await updateDoc(doc(db, collection, docId), {
                        emailVerified: true,
                        verifiedAt: serverTimestamp(),
                        updatedAt: serverTimestamp(),
                    });
                }
                await cacheUserData({
                    ...data, uid: user.uid, email: user.email,
                    emailVerified: true, collection,
                });
                showMessage('✅ Email verified successfully! Redirecting to dashboard...', 'success');
                sessionStorage.setItem('userRole', collection);
                sessionStorage.setItem('userId', docId);
                setTimeout(() => navigateToDashboard(collection), 2000);
            } else {
                if (isOnline) {
                    await setDoc(doc(db, 'users', user.uid), {
                        uid: user.uid, email: user.email, role: 'user',
                        emailVerified: true,
                        verifiedAt: serverTimestamp(),
                        createdAt: serverTimestamp(),
                        updatedAt: serverTimestamp(),
                    });
                }
                await cacheUserData({
                    uid: user.uid, email: user.email, role: 'user',
                    emailVerified: true, collection: 'users',
                });
                showMessage('✅ Email verified successfully! Redirecting to dashboard...', 'success');
                setTimeout(() => navigateToDashboard('users'), 2000);
            }
        } catch (error) {
            console.error('Error checking email verification:', error);
            showMessage('Error checking verification status. Please try again.', 'error');
        }
    };

    const navigateToDashboard = (collection) => {
        switch (collection) {
            case 'super-admin': navigate('/platformtower'); break;
            case 'teachers': navigate('/teacher-dashboard'); break;
            case 'students': navigate('/student-dashboard'); break;
            case 'users':
            default: navigate('/dashboard'); break;
        }
    };

    const startVerificationCheck = (email) => {
        setVerificationEmail(email);
        setShowVerification(true);
        setVerificationTimer(30);

        timerIntervalRef.current = setInterval(() => {
            setVerificationTimer((prev) => {
                if (prev <= 1) {
                    clearInterval(timerIntervalRef.current);
                    checkEmailVerification();
                    return 0;
                }
                return prev - 1;
            });
        }, 1000);

        verificationIntervalRef.current = setInterval(checkEmailVerification, 30000);
    };

    const handleResendVerification = async () => {
        const user = auth.currentUser;
        if (!user) {
            showMessage('Session expired. Please login again.', 'error');
            setShowVerification(false);
            return;
        }
        try {
            await sendEmailVerification(user);
            showMessage('✅ Verification email resent! Check your inbox.', 'success');
            setVerificationTimer(30);
        } catch {
            showMessage('Failed to resend verification email', 'error');
        }
    };

    const toggleRegister = () => {
        setShowRegister(!showRegister);
        clearMessages();
        if (!showRegister) {
            setSignupSchoolName('');
            setSignupAdminFullName('');
            setSignupEmail('');
            setSignupPassword('');
            setConfirmPassword('');
            setTermsAgreement(false);
            setLogoFile(null);
            setProfileFile(null);
            setLogoPreview(null);
            setProfilePreview(null);
            setSignupEmailValid(null);
            setPasswordsMatch(null);
        }
    };

    // ----------------------------------------------------------
    // Biometric flows
    // ----------------------------------------------------------
    const offerBiometricSetup = async (role) => {
        if (biometricReady || !isDeviceBiometricAvailable()) return false;
        try {
            const status = await getBiometricLoginStatus();
            if (!status.available || status.enabled) return false;
            setPendingBiometricRole(role);
            return true;
        } catch (error) {
            console.warn('Could not check biometric setup availability:', error.message);
            return false;
        }
    };

    const finishBiometricSetup = async (enable) => {
        const role = pendingBiometricRole;
        if (!role) return;
        setLoading(true);
        try {
            if (enable) {
                await authenticateWithBiometrics();
                await enableBiometricUnlock();
                setBiometricReady(true);
                showMessage('Biometric unlock is enabled for this device.', 'success');
            }
            unlockSession();
            setPendingBiometricRole('');
            navigateToDashboard(role);
        } catch (error) {
            console.warn('Biometric unlock setup failed:', error.message);
            showMessage(error.message || 'Biometric setup failed. You can continue without it.', 'error');
        } finally {
            setLoading(false);
        }
    };

    const handleBiometricLogin = async () => {
        if (biometricAttemptRef.current) return;
        biometricAttemptRef.current = true;

        const biometricPromise = authenticateWithBiometrics();
        setLoading(true);
        try {
            await biometricPromise;
            if (!currentUser && !auth.currentUser) {
                throw new Error('No saved sign-in session is available. Connect to the internet and sign in first.');
            }
            unlockSession();
            const collection = userCollection || (
                userRole === 'teacher' ? 'teachers'
                    : userRole === 'student' ? 'students'
                        : 'users'
            );
            navigateToDashboard(collection);
        } catch (error) {
            console.warn('Biometric sign-in failed:', error.message);
            showMessage(error.message || 'Unable to sign in with biometrics.', 'error');
        } finally {
            biometricAttemptRef.current = false;
            setLoading(false);
        }
    };

    // ----------------------------------------------------------
    // STAFF LOGIN
    // ----------------------------------------------------------
    const handleLogin = async (e) => {
        e.preventDefault();
        clearMessages();

        const email = loginEmail;
        const password = loginPassword;
        if (!validateEmail(email)) {
            showMessage('Please enter a valid email address', 'error');
            setLoading(false);
            return;
        }
        if (password.length < 6) {
            showMessage('Password must be at least 6 characters', 'error');
            setLoading(false);
            return;
        }
        setLoading(true);
        try {
            if (!isOnline) {
                showMessage(
                    'Connect to the internet for your first sign-in. After signing in, stay signed in to use the app offline.',
                    'error'
                );
                setLoading(false);
                return;
            }

            if (auth.currentUser) {
                await clearGreeting();
                await signOut(auth);
            }
            const result = await signIn(email, password);
            if (result.status !== 'linked' || !result.user || !result.session) {
                throw new Error('Supabase Auth is not configured for this app.');
            }
            const membership = result.activeMembership;
            if (!membership) {
                throw new Error('No approved school membership exists for this account.');
            }

            const role = membership.role;
            const collection = role === 'super-admin' ? 'super-admin'
                : role === 'teacher' ? 'teachers'
                : role === 'student' ? 'students'
                    : 'users';
            const user = result.user;
            const signedInUserData = {
                uid: user.id,
                supabaseUserId: user.id,
                email: user.email || email,
                fullName: user.user_metadata?.full_name
                    || user.user_metadata?.name
                    || user.email
                    || email,
                role,
                schoolId: membership.school_id,
                sourceProject: membership.source_project,
                collection,
            };
            await cacheUserData(signedInUserData);
            sessionStorage.setItem('userRole', collection);
            sessionStorage.setItem('userId', user.id);
            unlockSession();
            if (await offerBiometricSetup(collection)) {
                setLoading(false);
                return;
            }
            showMessage('Welcome! Redirecting to dashboard...', 'success');
            setTimeout(() => navigateToDashboard(collection), 1200);
        } catch (error) {
            console.error('Login failed:', {
                code: error.code || 'unknown',
                message: error.message || 'No error message provided',
            });
            let errorMessage = getLoginErrorMessage(error);
            if (error.message === 'Supabase Auth is not configured for this app.'
                || error.message === 'No approved school membership exists for this account.') {
                errorMessage = error.message;
            }
            showMessage(errorMessage, 'error');
        } finally {
            setLoading(false);
        }
    };

    // ----------------------------------------------------------
    // STUDENT LOGIN — email + admission number
    //   1. Auto-detect school from email domain.
    //   2. Sign in with (email, admissionNumber) — Firebase verifies.
    //   3. NOW authenticated — find the student doc safely.
    //   4. Persist session and prompt for password change if needed.
    // ----------------------------------------------------------
    const handleStudentLogin = async (e) => {
        e.preventDefault();
        clearMessages();

        if (!isOnline) {
            showMessage('Connect to the internet for your first sign-in.', 'error');
            return;
        }
        if (!validateEmail(studentEmail)) {
            showMessage('Please enter a valid email address.', 'error');
            return;
        }
        const admission = String(studentAdmissionNumber || '').trim();
        if (!admission) {
            showMessage('Please enter your admission number.', 'error');
            return;
        }

        setLoading(true);
        try {
            // ── 1. Detect school from email domain ──
            const school = await findSchoolByEmailDomain(studentEmail);
            if (!school) {
                showMessage(
                    "We couldn't find a school matching your email. " +
                    'Please double-check your email, or contact your school office if you think this is a mistake.',
                    'error'
                );
                setLoading(false);
                return;
            }

            // ── 2. Sign in FIRST ──
            let credential;
            try {
                credential = await signInWithEmailAndPassword(
                    auth,
                    normalizeEmail(studentEmail),
                    admission
                );
            } catch (err) {
                if (err.code === 'auth/wrong-password' || err.code === 'auth/invalid-credential') {
                    showMessage(
                        'Your password has already been changed. Sign in with your new password ' +
                        'using the "Staff / Admin" tab, or use "Forgot Password" to reset it.',
                        'error'
                    );
                } else if (err.code === 'auth/user-not-found') {
                    showMessage(
                        'Your login account has not been set up yet. Please contact your school office.',
                        'error'
                    );
                } else {
                    showMessage('Sign-in failed: ' + (err.message || err.code), 'error');
                }
                setLoading(false);
                return;
            }

            const user = credential.user;

            // ── 3. Authenticated — query students safely ──
            const student = await findStudentDoc({
                email: normalizeEmail(studentEmail),
                schoolId: school.schoolId,
            });
            if (!student) {
                showMessage(
                    'You are signed in, but your student record could not be found for ' +
                    school.schoolName + '. Please contact your school office.',
                    'error'
                );
                await auth.signOut();
                await clearGreeting();
                setLoading(false);
                return;
            }

            // ── 4. Persist session ──
            const roleColl = 'students';
            sessionStorage.setItem('userRole', roleColl);
            sessionStorage.setItem('userId', student.id);

            await cacheUserData({
                uid: user.uid,
                email: user.email,
                collection: roleColl,
                ...student,
            });

            if (isOnline) {
                try {
                    await updateDoc(doc(db, 'students', student.id), {
                        lastLogin: serverTimestamp(),
                        uid: user.uid,
                    });
                } catch (e) { console.warn('lastLogin update failed:', e.message); }

                AuditLogService.logAction(
                    school.schoolId,
                    {
                        uid: user.uid,
                        fullName:
                            student.fullName ||
                            `${student.firstName || ''} ${student.lastName || ''}`.trim(),
                        email: user.email,
                        role: 'student',
                    },
                    'LOGIN',
                    { message: 'Student sign-in (email auto-detected school)' }
                ).catch((e) => console.warn('Audit log failed:', e.message));
            }

            unlockSession();

            // ── 5. Forced password change ──
            const mustChange =
                student.mustChangePassword === true || student.passwordChangedAt == null;
            if (mustChange) {
                setPendingPasswordChange(true);
                setLoading(false);
                return;
            }

            showMessage('Welcome back! Redirecting…', 'success');
            setTimeout(() => navigateToDashboard(roleColl), 1200);
        } catch (error) {
            console.error('Student login error:', error);
            showMessage(error.message || 'Student sign-in failed.', 'error');
        } finally {
            setLoading(false);
        }
    };

    // Called by StudentPasswordChangeModal after the modal's own
    // updatePassword() succeeds. Just flips state and redirects.
    const completeStudentPasswordChange = () => {
        setPendingPasswordChange(false);
        showMessage('Password updated. Redirecting…', 'success');
        const role = sessionStorage.getItem('userRole') || 'students';
        setTimeout(() => navigateToDashboard(role), 1200);
    };

    // ----------------------------------------------------------
    // SIGNUP (stamps emailDomain for future student logins)
    // ----------------------------------------------------------
    const handleSignup = async (e) => {
        e.preventDefault();
        clearMessages();

        if (!isOnline) {
            showMessage('You are offline. Please connect to the internet to register.', 'error');
            return;
        }
        if (!signupSchoolName) { showMessage('Please enter school name', 'error'); return; }
        if (!signupAdminFullName) { showMessage('Please enter admin full name', 'error'); return; }
        if (!logoFile) { showMessage('Please upload school logo', 'error'); return; }
        if (!profileFile) { showMessage('Please upload admin profile picture', 'error'); return; }
        if (!validateEmail(signupEmail)) { showMessage('Please enter a valid email address', 'error'); return; }
        if (signupPassword.length < 6) { showMessage('Password must be at least 6 characters', 'error'); return; }
        if (signupPassword !== confirmPassword) { showMessage('Passwords do not match', 'error'); return; }
        if (!termsAgreement) { showMessage('Please agree to the terms and conditions', 'error'); return; }

        setLoading(true);
        try {
            let logoUrl = '';
            let profileUrl = '';
            try {
                logoUrl = await uploadToCloudinary(logoFile);
                profileUrl = await uploadToCloudinary(profileFile);
            } catch (uploadErr) {
                console.error('Cloudinary upload failed:', uploadErr);
                showMessage(`Image upload failed: ${uploadErr.message}`, 'error');
                setLoading(false);
                return;
            }

            const userCredential = await createUserWithEmailAndPassword(auth, signupEmail, signupPassword);
            const user = userCredential.user;

            await updateProfile(user, { displayName: signupAdminFullName });

            const schoolId = generateSchoolId(signupSchoolName);

            const firstWord = signupSchoolName
                .split(' ')[0]
                .toLowerCase()
                .replace(/[^a-z]/g, '');
            const emailDomain = firstWord ? `${firstWord}school.com` : '';

            const schoolData = {
                schoolId,
                schoolName: signupSchoolName,
                logoUrl,
                schoolLogo: logoUrl,
                adminName: signupAdminFullName,
                adminImageUrl: profileUrl,
                adminEmail: signupEmail,
                emailDomain,
                schoolDomain: emailDomain.replace(/\.com$/, ''),
                subscriptionStatus: 'inactive',
                trialStartDate: serverTimestamp(),
                trialEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                emailVerified: false,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                settings: {
                    theme: 'default',
                    language: 'en',
                    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                },
            };
            await setDoc(doc(db, 'schools', schoolId), schoolData);

            const userData = {
                uid: user.uid,
                schoolId,
                fullName: signupAdminFullName,
                email: signupEmail,
                role: 'admin',
                profileImageUrl: profileUrl,
                emailVerified: false,
                lastLogin: serverTimestamp(),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                permissions: {
                    canManageUsers: true,
                    canManageStudents: true,
                    canManageTeachers: true,
                    canManageClasses: true,
                    canManageFinance: true,
                    canManageSettings: true,
                },
            };
            await setDoc(doc(db, 'users', user.uid), userData);
            await cacheUserData({ ...userData, collection: 'users' });

            const emailSent = await sendVerificationEmail(user);

            setSignupSchoolName('');
            setSignupAdminFullName('');
            setSignupEmail('');
            setSignupPassword('');
            setConfirmPassword('');
            setLogoFile(null);
            setProfileFile(null);
            setLogoPreview(null);
            setProfilePreview(null);
            setTermsAgreement(false);

            if (emailSent) {
                showMessage(`✅ School account created! Verification email sent to ${signupEmail}`, 'success');
            } else {
                showMessage('Account created but verification email failed. Please try resending.', 'warning');
            }
            startVerificationCheck(signupEmail);
        } catch (error) {
            let errorMessage = 'Registration failed. ';
            switch (error.code) {
                case 'auth/email-already-in-use':
                    errorMessage = 'Email already registered. Please login instead'; break;
                case 'auth/invalid-email':
                    errorMessage = 'Invalid email address'; break;
                case 'auth/weak-password':
                    errorMessage = 'Password is too weak. Use at least 6 characters'; break;
                case 'auth/network-request-failed':
                    errorMessage = 'Network error. Check your connection'; break;
                default:
                    errorMessage += error.message;
            }
            showMessage(errorMessage, 'error');
        } finally {
            setLoading(false);
        }
    };

    // ---- Password reset ----
    const handleForgotPassword = async () => {
        if (!isOnline) {
            showMessage('Connect to the internet to reset your password.', 'error');
            return;
        }
        const formEmail = loginMode === 'student' ? studentEmail : loginEmail;
        const email = String(formEmail || prompt('Enter your email address to reset password:') || '').trim();
        if (!email) return;
        if (!validateEmail(email)) {
            showMessage('Please enter a valid email address.', 'error');
            return;
        }
        try {
            if (loginMode === 'student') {
                await sendPasswordResetEmail(auth, email);
            } else {
                const supabase = getSupabaseClient();
                if (!supabase) throw new Error('Supabase Auth is not configured for this app.');
                const { error } = await supabase.auth.resetPasswordForEmail(email, {
                    redirectTo: `${window.location.origin}/login?recovery=1`,
                });
                if (error) throw error;
            }
            showMessage('If an account exists for that email, a password reset link has been sent. Check your inbox and spam folder.', 'success');
        } catch (error) {
            showMessage(error.message || 'Could not send the password reset email.', 'error');
        }
    };

    const handlePasswordRecovery = async (event) => {
        event.preventDefault();
        setRecoveryError('');
        if (recoveryPassword.length < 6) {
            setRecoveryError('Use a password with at least 6 characters.');
            return;
        }
        if (recoveryPassword !== recoveryPasswordConfirm) {
            setRecoveryError('The passwords do not match.');
            return;
        }
        setRecoveryLoading(true);
        try {
            const supabase = getSupabaseClient();
            if (!supabase) throw new Error('Supabase Auth is not configured for this app.');
            const { error } = await supabase.auth.updateUser({ password: recoveryPassword });
            if (error) throw error;
            const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
            if (signOutError) throw signOutError;
            window.history.replaceState({}, document.title, '/login');
            setPasswordRecovery(false);
            setShowForm(true);
            setRecoveryPassword('');
            setRecoveryPasswordConfirm('');
            showMessage('Your password has been updated. Sign in with the new password.', 'success');
        } catch (error) {
            setRecoveryError(error.message || 'Could not update your password.');
        } finally {
            setRecoveryLoading(false);
        }
    };

    const handleLogout = async () => {
        try {
            await logout();
            setShowVerification(false);
            clearMessages();
            showMessage('Logged out successfully', 'info');
        } catch (error) {
            console.error('Error logging out:', error);
        }
    };

    // ----------------------------------------------------------
    // RENDER
    // ----------------------------------------------------------
    if (passwordRecovery) {
        return (
            <main className="ep-login-page">
                <div className="ep-sky" aria-hidden="true">
                    <div className="ep-starfield">
                        {Array.from({ length: 12 }, (_, index) => <span className="ep-star" key={index} />)}
                    </div>
                </div>
                <div
                    className="ep-formcard"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="password-recovery-title"
                >
                    <div className="ep-formcard-panel">
                        <button
                            type="button"
                            className="ep-formcard-close"
                            aria-label="Close password recovery"
                            onClick={() => {
                                window.history.replaceState({}, document.title, '/login');
                                setPasswordRecovery(false);
                            }}
                        >
                            ×
                        </button>
                        <h2 className="form-title" id="password-recovery-title">Set a new password</h2>
                        <p>Verify your account with this email link, then choose a new password for EduPriva.</p>
                        {recoveryError && <div className="message error" role="alert">{recoveryError}</div>}
                        <form className="form active" onSubmit={handlePasswordRecovery}>
                            <div className="input-group">
                                <label htmlFor="recoveryPassword">New password</label>
                                <input
                                    id="recoveryPassword"
                                    type="password"
                                    autoComplete="new-password"
                                    value={recoveryPassword}
                                    onChange={(event) => setRecoveryPassword(event.target.value)}
                                    minLength={6}
                                    required
                                />
                            </div>
                            <div className="input-group">
                                <label htmlFor="recoveryPasswordConfirm">Confirm new password</label>
                                <input
                                    id="recoveryPasswordConfirm"
                                    type="password"
                                    autoComplete="new-password"
                                    value={recoveryPasswordConfirm}
                                    onChange={(event) => setRecoveryPasswordConfirm(event.target.value)}
                                    minLength={6}
                                    required
                                />
                            </div>
                            <button type="submit" className="btn" disabled={recoveryLoading}>
                                {recoveryLoading ? 'Updating password…' : 'Save new password'}
                            </button>
                        </form>
                    </div>
                </div>
            </main>
        );
    }

    return (
        <main className="ep-login-page">
            <div className="ep-sky" aria-hidden="true">
                <div className="ep-starfield">
                    {Array.from({ length: 12 }, (_, index) => (
                        <span className="ep-star" key={index} />
                    ))}
                </div>
                <div className="ep-building">
                    <img className="ep-building-photo" src="/edupriva-building.png" alt="" />
                </div>
                <div className="ep-cloud ep-cloud-one" />
                <div className="ep-cloud ep-cloud-two" />
            </div>

            <section className="ep-welcome-content" aria-label="EduPriva welcome">
                <header className="ep-brand">
                    <div className="ep-logo-crop">
                        <img src="/ep-logo.png" alt="EduPriva EP cap logo" />
                    </div>
                    <h1>EduPriva</h1>
                    <p>Powering Modern Education</p>
                </header>

                <div className="ep-welcome-bottom">
                    <h2>Hello {greetingName || 'there'}!</h2>
                    <button
                        type="button"
                        className="ep-login-cta"
                        onClick={() => setShowForm(true)}
                    >
                        Login
                    </button>
                    <p className="ep-agreement-line">
                        By continuing, you agree to our{' '}
                        <a href="/terms">Terms and Conditions</a> and acknowledge our{' '}
                        <a href="/privacy">Privacy Notice</a>.
                    </p>
                </div>
            </section>

            {showForm && (
                <div
                    className="ep-formcard"
                    role="dialog"
                    aria-modal="true"
                    aria-label="Login and account forms"
                    onMouseDown={(event) => {
                        if (event.target === event.currentTarget) setShowForm(false);
                    }}
                >
                    <div className="ep-formcard-panel">
                        <button
                            type="button"
                            className="ep-formcard-close"
                            aria-label="Close login form"
                            onClick={() => setShowForm(false)}
                        >
                            ×
                        </button>
                        <div className="right-panel">
                    <div className="form-wrapper">
                        <div className="header">
                            <div className="logo-container">
                                <img className="logo" src="/Logo.png" alt="EduPriva logo" />
                            </div>
                            <h1 className="system-title">EDUPRIVA</h1>
                            <div className="system-subtitle">School Management System</div>
                        </div>

                        <div className="form-container">
                            {pendingPasswordChange && (
                                <StudentPasswordChangeModal
                                    onDone={completeStudentPasswordChange}
                                    onCancel={() => {
                                        auth.signOut().then(async () => {
                                            await clearGreeting();
                                            setPendingPasswordChange(false);
                                            showMessage('Password change is required to continue. Sign in again.', 'warning');
                                        });
                                    }}
                                />
                            )}

                            {showVerification ? (
                                <div className="verification-section">
                                    <div className="verification-icon"><i className="fas fa-envelope-circle-check"></i></div>
                                    <div className="verification-content">
                                        <h3>Verify Your Email Address</h3>
                                        <p>We've sent a verification email to:</p>
                                        <div className="email-display">{verificationEmail}</div>
                                        <p>Please check your inbox and click the verification link to activate your account.</p>
                                        <p><strong>Important:</strong> You must verify your email before accessing the system.</p>
                                        <div className="verification-timer">
                                            <p>Checking verification status automatically in <span className="timer">{verificationTimer}</span> seconds...</p>
                                        </div>
                                        <div className="resend-link">
                                            Didn't receive the email? <span onClick={handleResendVerification}>Resend Verification Email</span>
                                        </div>
                                        <button type="button" className="btn warning" onClick={checkEmailVerification}>
                                            <i className="fas fa-sync-alt"></i><span>Check Verification Status</span>
                                        </button>
                                        <button type="button" className="btn danger" onClick={handleLogout} style={{ marginTop: '10px' }}>
                                            <i className="fas fa-sign-out-alt"></i><span>Logout</span>
                                        </button>
                                        <div className="verification-note">
                                            <p><i className="fas fa-info-circle"></i> Check your spam folder if you don't see the email.</p>
                                            <p>After verification, you'll be automatically redirected to your dashboard.</p>
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                <>
                                    <h2 className="form-title">
                                        {showRegister
                                            ? 'Register School'
                                            : (loginMode === 'student' ? 'Student Portal' : 'School Portal')}
                                    </h2>

                                    {message.text && (
                                        <div className={`message ${message.type}`} role={message.type === 'error' ? 'alert' : 'status'}>
                                            <span>{message.text}</span>
                                            <button type="button" aria-label="Dismiss message" onClick={clearMessages}>×</button>
                                        </div>
                                    )}

                                    {/* Mode toggle */}
                                    {!showRegister && (
                                        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
                                            <button
                                                type="button"
                                                onClick={() => { setLoginMode('staff'); clearMessages(); }}
                                                className={`btn ${loginMode === 'staff' ? '' : 'btn-outline'}`}
                                                style={{ flex: 1 }}
                                            >
                                                <i className="fas fa-user-tie"></i> Staff / Admin
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => { setLoginMode('student'); clearMessages(); }}
                                                className={`btn ${loginMode === 'student' ? '' : 'btn-outline'}`}
                                                style={{ flex: 1 }}
                                            >
                                                <i className="fas fa-user-graduate"></i> Student
                                            </button>
                                        </div>
                                    )}

                                    {/* ============ STUDENT LOGIN ============ */}
                                    {!showRegister && loginMode === 'student' && (
                                        <form className="form active" onSubmit={handleStudentLogin}>
                                            <div className="input-group">
                                                <label htmlFor="studentEmail">Student Email</label>
                                                <i className="fas fa-envelope"></i>
                                                <input
                                                    type="email"
                                                    id="studentEmail"
                                                    value={studentEmail}
                                                    onChange={(e) => setStudentEmail(e.target.value)}
                                                    placeholder="your.name@school-domain.com"
                                                    required
                                                    autoComplete="username"
                                                />
                                            </div>
                                            <div className="input-group">
                                                <label htmlFor="studentAdmissionNumber">Admission Number</label>
                                                <i className="fas fa-id-card"></i>
                                                <input
                                                    type="text"
                                                    id="studentAdmissionNumber"
                                                    value={studentAdmissionNumber}
                                                    onChange={(e) => setStudentAdmissionNumber(e.target.value)}
                                                    placeholder="e.g. 00123"
                                                    required
                                                    autoComplete="current-password"
                                                />
                                                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 4 }}>
                                                    On your first login, use your admission number as the password.
                                                    You'll be asked to set a new password immediately after.
                                                </div>
                                            </div>
                                            <button type="submit" className="btn" disabled={loading}>
                                                {loading
                                                    ? (<><div className="loading"></div><span>Signing in…</span></>)
                                                    : (<><i className="fas fa-sign-in-alt"></i><span>Sign In as Student</span></>)}
                                            </button>
                                            <div style={{
                                                fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center',
                                                marginTop: 12, lineHeight: 1.5,
                                            }}>
                                                <i className="fas fa-wand-magic-sparkles"></i>{' '}
                                                Your school is detected automatically from your email — no school code needed.
                                            </div>
                                            <div className="forgot-password" onClick={handleForgotPassword}>Forgot Password?</div>
                                        </form>
                                    )}

                                    {/* ============ STAFF LOGIN ============ */}
                                    {!showRegister && loginMode === 'staff' && (
                                        <form className="form active" onSubmit={handleLogin}>
                                            <div className="input-group">
                                                <label htmlFor="loginEmail">Email Address</label>
                                                <i className="fas fa-envelope"></i>
                                                <input
                                                    type="email" id="loginEmail" value={loginEmail}
                                                    onChange={handleLoginEmailChange}
                                                    placeholder="Enter your email" required
                                                    autoComplete="username"
                                                />
                                                <div className={`validation-icon ${emailValid === true ? 'valid' : emailValid === false ? 'invalid' : ''}`}>
                                                    {emailValid === true && <i className="fas fa-check-circle"></i>}
                                                    {emailValid === false && <i className="fas fa-exclamation-circle"></i>}
                                                </div>
                                            </div>

                                            <div className="input-group">
                                                <label htmlFor="loginPassword">Password</label>
                                                <i className="fas fa-lock"></i>
                                                <input
                                                    type="password" id="loginPassword" value={loginPassword}
                                                    onChange={(e) => setLoginPassword(e.target.value)}
                                                    placeholder="Enter your password" required
                                                    autoComplete="current-password"
                                                />
                                            </div>

                                            <button type="submit" className="btn" disabled={loading}>
                                                {loading ? (<><div className="loading"></div><span>Logging in...</span></>) : (<><i className="fas fa-sign-in-alt"></i><span>Login to Dashboard</span></>)}
                                            </button>
                                            {biometricReady && (currentUser || auth.currentUser) && (
                                                <button
                                                    type="button"
                                                    className="btn"
                                                    onPointerDown={(event) => {
                                                        if (event.isPrimary && event.button === 0) {
                                                            handleBiometricLogin();
                                                        }
                                                    }}
                                                    onClick={handleBiometricLogin}
                                                    disabled={loading}
                                                >
                                                    {loading ? <><div className="loading"></div><span>Verify your identity…</span></> : <><i className="fas fa-fingerprint"></i><span>Continue with biometrics</span></>}
                                                </button>
                                            )}
                                            {pendingBiometricRole && (
                                                <section
                                                    role="dialog"
                                                    aria-modal="true"
                                                    aria-labelledby="biometricSetupTitle"
                                                    style={{
                                                        marginTop: 18,
                                                        padding: 18,
                                                        border: '1px solid var(--border)',
                                                        borderRadius: 12,
                                                        background: 'var(--surface)',
                                                        color: 'var(--brand-dark)',
                                                    }}
                                                >
                                                    <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                                                        <i className="fas fa-fingerprint" aria-hidden="true" style={{ fontSize: 24, color: 'var(--brand-primary)' }} />
                                                        <div>
                                                            <h3 id="biometricSetupTitle" style={{ margin: '0 0 6px', fontSize: 16 }}>
                                                                Enable biometric unlock?
                                                            </h3>
                                                            <p style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.5 }}>
                                                                Use your device fingerprint or face recognition to reopen your saved session offline. Your password is not stored.
                                                            </p>
                                                        </div>
                                                    </div>
                                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                                                        <button
                                                            type="button"
                                                            className="btn"
                                                            onClick={() => finishBiometricSetup(true)}
                                                            disabled={loading}
                                                        >
                                                            <i className="fas fa-shield-alt" aria-hidden="true" />
                                                            <span>Enable securely</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="btn btn-outline"
                                                            onClick={() => finishBiometricSetup(false)}
                                                            disabled={loading}
                                                        >
                                                            Continue without it
                                                        </button>
                                                    </div>
                                                </section>
                                            )}

                                            <div className="forgot-password" onClick={handleForgotPassword}>Forgot Password?</div>
                                        </form>
                                    )}

                                    {/* ============ SIGNUP ============ */}
                                    {showRegister && (
                                        <form className="form active" onSubmit={handleSignup}>
                                            <div className="input-group">
                                                <label htmlFor="schoolName">School Name</label>
                                                <i className="fas fa-school"></i>
                                                <input
                                                    type="text" id="schoolName" value={signupSchoolName}
                                                    onChange={(e) => setSignupSchoolName(e.target.value)}
                                                    placeholder="Enter school name" required
                                                />
                                            </div>

                                            <div className="input-group">
                                                <label htmlFor="adminFullName">Admin Full Name</label>
                                                <i className="fas fa-user-tie"></i>
                                                <input
                                                    type="text" id="adminFullName" value={signupAdminFullName}
                                                    onChange={(e) => setSignupAdminFullName(e.target.value)}
                                                    placeholder="Enter admin full name" required
                                                />
                                            </div>

                                            <div className="file-upload-container">
                                                <label>School Logo</label>
                                                <div className="upload-preview">
                                                    <div className="logo-preview">
                                                        {logoPreview ? (<img src={logoPreview} alt="School Logo" />) : (<i className="fas fa-school fa-2x" style={{ color: 'var(--surface-muted)' }}></i>)}
                                                    </div>
                                                    <div className="upload-info">
                                                        <p>Upload your school logo (Max 2MB)</p>
                                                        <button type="button" className="upload-btn" onClick={() => handleImageUpload('logo')}>
                                                            <i className="fas fa-upload"></i><span>Upload Logo</span>
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="file-upload-container">
                                                <label>Admin Profile Picture</label>
                                                <div className="upload-preview">
                                                    <div className="profile-preview">
                                                        {profilePreview ? (<img src={profilePreview} alt="Admin Profile" />) : (<i className="fas fa-user fa-2x" style={{ color: 'var(--surface-muted)' }}></i>)}
                                                    </div>
                                                    <div className="upload-info">
                                                        <p>Upload admin profile picture (Max 2MB)</p>
                                                        <button type="button" className="upload-btn" onClick={() => handleImageUpload('profile')}>
                                                            <i className="fas fa-upload"></i><span>Upload Profile</span>
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="input-group">
                                                <label htmlFor="signupEmail">Admin Email Address</label>
                                                <i className="fas fa-envelope"></i>
                                                <input
                                                    type="email" id="signupEmail" value={signupEmail}
                                                    onChange={handleSignupEmailChange}
                                                    placeholder="Enter admin email" required
                                                />
                                                <div className={`validation-icon ${signupEmailValid === true ? 'valid' : signupEmailValid === false ? 'invalid' : ''}`}>
                                                    {signupEmailValid === true && <i className="fas fa-check-circle"></i>}
                                                    {signupEmailValid === false && <i className="fas fa-exclamation-circle"></i>}
                                                </div>
                                            </div>

                                            <div className="input-group">
                                                <label htmlFor="signupPassword">Password</label>
                                                <i className="fas fa-lock"></i>
                                                <input
                                                    type="password" id="signupPassword" value={signupPassword}
                                                    onChange={(e) => setSignupPassword(e.target.value)}
                                                    placeholder="Create a strong password" required
                                                />
                                            </div>

                                            <div className="input-group">
                                                <label htmlFor="confirmPassword">Confirm Password</label>
                                                <i className="fas fa-lock"></i>
                                                <input
                                                    type="password" id="confirmPassword" value={confirmPassword}
                                                    onChange={handleConfirmPasswordChange}
                                                    placeholder="Confirm your password" required
                                                />
                                                <div className={`validation-icon ${passwordsMatch === true ? 'valid' : passwordsMatch === false ? 'invalid' : ''}`}>
                                                    {passwordsMatch === true && <i className="fas fa-check-circle"></i>}
                                                    {passwordsMatch === false && <i className="fas fa-exclamation-circle"></i>}
                                                </div>
                                            </div>

                                            <div className="divider"><span>Terms & Conditions</span></div>

                                            <div className="input-group" style={{ marginBottom: '10px' }}>
                                                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                                                    <input
                                                        type="checkbox" id="termsAgreement" checked={termsAgreement}
                                                        onChange={(e) => setTermsAgreement(e.target.checked)}
                                                        style={{ width: 'auto', marginTop: '3px' }}
                                                    />
                                                    <label htmlFor="termsAgreement" style={{ fontSize: '13px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
                                                        I agree to the <a href="/terms" className="ep-legal-inline-link">Terms and Conditions</a> and acknowledge the <a href="/privacy" className="ep-legal-inline-link">Privacy Notice</a>. My school account will be in trial mode until the subscription is activated.
                                                    </label>
                                                </div>
                                            </div>

                                            {!isOnline && (
                                                <div style={{ padding: '10px', marginBottom: '15px', background: 'var(--surface-subtle)', border: '1px solid var(--warning)', borderRadius: '8px', fontSize: '13px', color: 'var(--warning)' }}>
                                                    <i className="fas fa-info-circle"></i> You are offline. Registration requires an internet connection.
                                                </div>
                                            )}

                                            <button type="submit" className="btn warning" disabled={loading || !isOnline}>
                                                {loading ? (<><div className="loading"></div><span>Creating account...</span></>) : (<><i className="fas fa-school"></i><span>Register School</span></>)}
                                            </button>

                                            <div className="toggle-link" onClick={toggleRegister}>
                                                Already have an account? <span>Login</span>
                                            </div>
                                        </form>
                                    )}

                                    {!showRegister && (
                                        <div className="toggle-link" role="note">
                                            School accounts are created by EduPriva. Contact your platform administrator to onboard your school.
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                </div>
            </div>
                </div>
            )}
        </main>
    );
}
