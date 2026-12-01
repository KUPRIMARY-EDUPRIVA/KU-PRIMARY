// src/context/AuthContext.jsx
import React, {
    createContext, useState, useEffect, useContext, useCallback, useRef
} from 'react';
import { auth, db } from '../firebase';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { App } from '@capacitor/app';
import {
    doc, getDoc, updateDoc, serverTimestamp
} from 'firebase/firestore';
import { useSync } from './SyncContext';
import { getBiometricLoginStatus, isDeviceBiometricAvailable } from '../services/deviceSecurity';
import { AuditLogService } from '../services/auditService';
import {
    authenticateWithSupabase, chooseActiveMembership, getSupabaseClient
} from '../services/supabaseAuth';

const AuthContext = createContext();

export function useAuth() {
    const ctx = useContext(AuthContext);
    if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
    return ctx;
}

// ---------------------------------------------------------------------------
// School branding: read once per session, merged into userData so every PDF
// and every page can access it without additional Firestore reads.
// ---------------------------------------------------------------------------
async function fetchSchoolBranding(schoolId) {
    if (!schoolId) return null;
    try {
        const snap = await getDoc(doc(db, 'schools', schoolId));
        if (!snap.exists()) return null;
        const s = snap.data();
        return {
            schoolName: s.name || s.schoolName || '',
            schoolMotto: s.motto || '',
            schoolLogo: s.logoUrl || '',
            schoolAddress: s.address || '',
            schoolPhone: s.phone || '',
            schoolEmail: s.email || '',
            schoolFeatures: s.features || null,
            schoolPaybill: s.paybillNumber || ''
        };
    } catch (e) {
        console.warn('fetchSchoolBranding failed:', e);
        return null;
    }
}

export function AuthProvider({ children }) {
    const [currentUser, setCurrentUser] = useState(null);
    const [userData, setUserData] = useState(null);
    const [userRole, setUserRole] = useState(null);
    const [userCollection, setUserCollection] = useState(null);
    const [claims, setClaims] = useState({});
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [sessionLocked, setSessionLocked] = useState(false);
    const [supabaseSession, setSupabaseSession] = useState(null);
    const [schoolMemberships, setSchoolMemberships] = useState([]);
    const [activeMembership, setActiveMembership] = useState(null);
    const [membershipLoading, setMembershipLoading] = useState(Boolean(
        process.env.REACT_APP_SUPABASE_URL && process.env.REACT_APP_SUPABASE_ANON_KEY
    ));

    const { isOnline, saveToIndexedDB, getFromIndexedDB, addToSyncQueue } = useSync();

    const mountedRef = useRef(true);
    const activeMembershipRef = useRef(null);
    const supabaseSessionRef = useRef(null);
    const membershipsLoadedRef = useRef(false);
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    // ---- IndexedDB cache ----
    const cacheUserData = useCallback(async (uid, data) => {
        try {
            await saveToIndexedDB(`cached_user_${uid}`, {
                ...data,
                cachedAt: new Date().toISOString()
            });
        } catch (e) {
            console.warn('cacheUserData failed:', e);
        }
    }, [saveToIndexedDB]);

    const getCachedUserData = useCallback(async (uid) => {
        try {
            return await getFromIndexedDB(`cached_user_${uid}`);
        } catch (e) {
            console.warn('getCachedUserData failed:', e);
            return null;
        }
    }, [getFromIndexedDB]);

    // Resolve profile data from legacy documents/cache. Supabase memberships
    // replace Firebase custom claims as the authority for school and role.
    const resolveUser = useCallback(async (user, email) => {
        const uid = user.uid;

        if (!isOnline) {
            const cached = await getCachedUserData(uid);
            if (cached) {
                return {
                    data: cached,
                    role: cached.role || 'user',
                    collection: cached.collection || 'users',
                    schoolId: cached.schoolId || null,
                    claims: {},
                    source: 'cache'
                };
            }
        }

        // Legacy profile fallback; no Firebase Auth custom claims are trusted.
        if (isOnline) {
            const collections = ['users', 'teachers', 'students'];
            for (const name of collections) {
                try {
                    const snap = await getDoc(doc(db, name, uid));
                    if (snap.exists()) {
                        const data = snap.data();
                        const role = data.role
                            || (name === 'teachers' ? 'teacher'
                                : name === 'students' ? 'student'
                                : 'user');
                        const schoolId = data.schoolId || data.school_id || null;

                        const branding = await fetchSchoolBranding(schoolId);

                        return {
                            data: {
                                ...data,
                                uid,
                                email: email || data.email || '',
                                profileImageUrl:
                                    data.profileImageUrl
                                    || data.photoURL
                                    || '',
                                ...(branding || {})
                            },
                            role,
                            collection: name,
                            schoolId,
                            claims: {},
                            source: 'firestore'
                        };
                    }
                } catch (e) {
                    console.warn(`Firestore ${name} lookup failed:`, e);
                }
            }
        }

        // ---- 3. Offline cache ----
        const cached = await getCachedUserData(uid);
        if (cached) {
            return {
                data: cached,
                role: cached.role || 'user',
                collection: cached.collection || 'users',
                schoolId: cached.schoolId || null,
                claims: {},
                source: 'cache'
            };
        }

        // ---- 4. Minimal shell ----
        return {
            data: {
                uid,
                email: email || user.email || '',
                role: 'user',
                schoolId: null
            },
            role: 'user',
            collection: 'users',
            schoolId: null,
            claims: {},
            source: 'fallback'
        };
    }, [getCachedUserData, isOnline]);

    // ---- Auth state listener ----
    useEffect(() => {
        const unsub = onAuthStateChanged(auth, async (user) => {
            if (supabaseSessionRef.current) return;
            if (!user) {
                if (!mountedRef.current) return;
                setCurrentUser(null);
                setUserData(null);
                setUserRole(null);
                setUserCollection(null);
                setClaims({});
                setSessionLocked(false);
                setLoading(false);
                return;
            }

            try {
                if (isDeviceBiometricAvailable()) {
                    try {
                        const biometric = await getBiometricLoginStatus();
                        setSessionLocked(true);
                        if (!biometric.available) {
                            console.warn('Biometric unlock is unavailable; password sign-in will be required.');
                        }
                    } catch (biometricError) {
                        console.warn('Could not check session protection:', biometricError);
                        setSessionLocked(true);
                    }
                } else {
                    setSessionLocked(false);
                }

                const resolved = await resolveUser(user, user.email);

                await cacheUserData(user.uid, {
                    ...resolved.data,
                    role: resolved.role,
                    collection: resolved.collection,
                    schoolId: resolved.schoolId
                });

                if (!mountedRef.current) return;
                setCurrentUser(user);
                const session = supabaseSessionRef.current;
                const membership = activeMembershipRef.current;
                const scopedData = session
                    ? {
                        ...resolved.data,
                        role: membership?.role || null,
                        schoolId: membership?.school_id || null,
                        sourceProject: membership?.source_project || null,
                        supabaseUserId: session.user.id,
                    }
                    : resolved.data;
                setUserData(scopedData);
                setUserRole(scopedData.role || null);
                setUserCollection(resolved.collection);
                setClaims(resolved.claims || {});
            } catch (e) {
                console.error('Auth bootstrap failed:', e);
                if (mountedRef.current) setError(e.message);
            } finally {
                if (mountedRef.current) setLoading(false);
            }
        });

        return () => unsub();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cacheUserData, resolveUser]);

    useEffect(() => {
        let client;
        try {
            client = getSupabaseClient();
        } catch (clientError) {
            console.error('Supabase Auth configuration error:', clientError);
            if (mountedRef.current) setError(clientError.message);
            setMembershipLoading(false);
            return undefined;
        }
        if (!client) {
            setMembershipLoading(false);
            return undefined;
        }

        let active = true;
        const loadMemberships = async (session) => {
            if (!session) {
                membershipsLoadedRef.current = false;
                activeMembershipRef.current = null;
                setSchoolMemberships([]);
                setActiveMembership(null);
                setMembershipLoading(false);
                setError(null);
                return;
            }
            setMembershipLoading(true);
            try {
                const cacheKey = `supabase_memberships_${session.user.id}`;
                let memberships;
                if (isOnline) {
                    const { data, error: membershipError } = await client
                        .from('edupriva_user_tenant_memberships')
                        .select('source_project, school_id, role')
                        .eq('auth_user_id', session.user.id);
                    if (membershipError) throw membershipError;
                    if (!Array.isArray(data)) {
                        throw new Error('Supabase returned an invalid membership list.');
                    }
                    memberships = data;
                    await saveToIndexedDB(cacheKey, memberships);
                } else {
                    memberships = await getFromIndexedDB(cacheKey) || [];
                }

                if (!active || !mountedRef.current) return;
                if (memberships.length === 0) {
                    activeMembershipRef.current = null;
                    setSchoolMemberships([]);
                    setActiveMembership(null);
                    setError('This Supabase account has no approved school membership.');
                    if (isOnline) {
                        const { error: signOutError } = await client.auth.signOut({ scope: 'local' });
                        if (signOutError) throw signOutError;
                    }
                    return;
                }

                const selectedKey = `active_school_${session.user.id}`;
                let preferred = null;
                try {
                    const stored = localStorage.getItem(selectedKey);
                    preferred = stored ? JSON.parse(stored) : null;
                } catch (storageError) {
                    console.warn('Could not restore the selected school:', storageError);
                }
                const selected = chooseActiveMembership(memberships, preferred) || memberships[0];
                activeMembershipRef.current = selected;
                setSchoolMemberships(memberships);
                setActiveMembership(selected);
                if (
                    selected
                    && (
                        preferred?.source_project !== selected.source_project
                        || preferred?.school_id !== selected.school_id
                    )
                ) {
                    try {
                        localStorage.setItem(selectedKey, JSON.stringify({
                            source_project: selected.source_project,
                            school_id: selected.school_id,
                        }));
                    } catch (storageError) {
                        console.warn('Could not save the selected school:', storageError);
                    }
                }
                setError(null);
            } catch (membershipError) {
                console.error('Supabase membership load failed:', membershipError);
                if (active && mountedRef.current) {
                    activeMembershipRef.current = null;
                    setSchoolMemberships([]);
                    setActiveMembership(null);
                    setError('Could not verify your Supabase school membership.');
                }
            } finally {
                membershipsLoadedRef.current = true;
                if (active && mountedRef.current) setMembershipLoading(false);
            }
        };

        const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
            const previousUserId = supabaseSessionRef.current?.user?.id;
            const nextUserId = session?.user?.id;
            if (previousUserId === nextUserId && membershipsLoadedRef.current) {
                supabaseSessionRef.current = session;
                if (mountedRef.current) setSupabaseSession(session);
                return;
            }
            membershipsLoadedRef.current = false;
            supabaseSessionRef.current = session;
            activeMembershipRef.current = null;
            setActiveMembership(null);
            setSchoolMemberships([]);
            setMembershipLoading(Boolean(session));
            if (mountedRef.current) setSupabaseSession(session);
            setTimeout(() => {
                if (active) loadMemberships(session);
            }, 0);
        });
        return () => {
            active = false;
            subscription.unsubscribe();
        };
    }, [getFromIndexedDB, isOnline, saveToIndexedDB]);

    useEffect(() => {
        if (!supabaseSession || membershipLoading || !activeMembership) return undefined;
        let active = true;
        const hydrateSupabaseUser = async () => {
            const user = supabaseSession.user;
            const cached = await getCachedUserData(user.id);
            if (!active || !mountedRef.current) return;

            const role = activeMembership.role;
            const collection = role === 'teacher' ? 'teachers'
                : role === 'student' ? 'students'
                    : 'users';
            const userDataFromSession = {
                ...cached,
                uid: user.id,
                supabaseUserId: user.id,
                email: user.email || cached?.email || '',
                fullName: user.user_metadata?.full_name
                    || user.user_metadata?.name
                    || cached?.fullName
                    || user.email
                    || '',
                role,
                schoolId: activeMembership.school_id,
                sourceProject: activeMembership.source_project,
                collection,
            };
            const sessionUser = {
                ...user,
                uid: user.id,
                getIdToken: async () => supabaseSession.access_token,
            };

            setCurrentUser(sessionUser);
            setUserData(userDataFromSession);
            setUserRole(role);
            setUserCollection(collection);
            setClaims({});
            setSessionLocked(false);
            setError(null);
            setLoading(false);
            await cacheUserData(user.id, userDataFromSession);
        };
        hydrateSupabaseUser().catch((hydrateError) => {
            console.error('Supabase user bootstrap failed:', hydrateError);
            if (active && mountedRef.current) setError('Could not load your Supabase account profile.');
        });
        return () => { active = false; };
    }, [
        activeMembership, cacheUserData, getCachedUserData, membershipLoading,
        supabaseSession,
    ]);

    const setActiveSchool = useCallback((sourceProject, schoolId) => {
        const selected = schoolMemberships.find((membership) =>
            membership.source_project === sourceProject
            && membership.school_id === schoolId
        );
        if (!selected) {
            throw new Error('You do not have an approved membership in that school.');
        }
        activeMembershipRef.current = selected;
        setActiveMembership(selected);
        if (supabaseSession?.user?.id) {
            try {
                localStorage.setItem(
                    `active_school_${supabaseSession.user.id}`,
                    JSON.stringify({
                        source_project: selected.source_project,
                        school_id: selected.school_id,
                    })
                );
            } catch (storageError) {
                console.warn('Could not save the selected school:', storageError);
            }
        }
    }, [schoolMemberships, supabaseSession?.user?.id]);

    const login = useCallback(async (email, password) => {
        if (!isOnline) {
            throw new Error('Connect to the internet for your first sign-in.');
        }
        const client = getSupabaseClient();
        if (!client) throw new Error('Supabase Auth is not configured for this app.');

        const linked = await authenticateWithSupabase({
            client,
            email: String(email || '').trim().toLowerCase(),
            password,
        });
        const preferred = (() => {
            try {
                return JSON.parse(localStorage.getItem(`active_school_${linked.user.id}`) || 'null');
            } catch (storageError) {
                console.warn('Could not restore the selected school:', storageError);
                return null;
            }
        })();
        const selected = chooseActiveMembership(linked.memberships, preferred)
            || linked.memberships[0];
        if (!selected) {
            await client.auth.signOut({ scope: 'local' });
            throw new Error('No approved school membership exists for this account.');
        }

        try {
            localStorage.setItem(
                `active_school_${linked.user.id}`,
                JSON.stringify({
                    source_project: selected.source_project,
                    school_id: selected.school_id,
                })
            );
        } catch (storageError) {
            console.warn('Could not save the selected school:', storageError);
        }

        supabaseSessionRef.current = linked.session;
        activeMembershipRef.current = selected;
        membershipsLoadedRef.current = true;
        setSupabaseSession(linked.session);
        setSchoolMemberships(linked.memberships);
        setActiveMembership(selected);
        setMembershipLoading(false);
        setError(null);
        return { status: 'linked', ...linked, activeMembership: selected };
    }, [isOnline]);

    useEffect(() => {
        if (!isDeviceBiometricAvailable()) return undefined;
        let active = true;
        let listener;
        App.addListener('appStateChange', ({ isActive }) => {
            if (active && !isActive && auth.currentUser) {
                setSessionLocked(true);
            }
        }).then((handle) => {
            if (active) listener = handle;
            else handle.remove();
        }).catch((listenerError) => {
            console.error('Could not register app session-lock listener:', listenerError);
        });

        return () => {
            active = false;
            listener?.remove();
        };
    }, []);

    const unlockSession = useCallback(() => {
        setSessionLocked(false);
    }, []);

    // ---- Update user data ----
    const updateUserData = useCallback(async (updates) => {
        if (!currentUser) throw new Error('No user logged in');

        const uid = currentUser.uid;
        const collectionName = userCollection && userCollection !== 'claims'
            ? userCollection
            : 'users';
        const updated = { ...userData, ...updates };

        // If branding fields are in `updates`, they belong to the school doc,
        // not the user doc. Split them out.
        const {
            schoolName, schoolMotto, schoolLogo, schoolAddress,
            schoolPhone, schoolEmail, schoolFeatures, schoolPaybill,
            ...userOnlyUpdates
        } = updates;

        const hasBrandingUpdates = Object.keys({
            schoolName, schoolMotto, schoolLogo, schoolAddress,
            schoolPhone, schoolEmail, schoolFeatures, schoolPaybill
        }).some((k) => updates[k] !== undefined);

        if (isOnline) {
            try {
                if (Object.keys(userOnlyUpdates).length > 0) {
                    await updateDoc(doc(db, collectionName, uid), {
                        ...userOnlyUpdates,
                        updatedAt: serverTimestamp()
                    });
                }

                if (hasBrandingUpdates && userData?.schoolId) {
                    const schoolUpdates = {};
                    if (schoolName !== undefined) schoolUpdates.name = schoolName;
                    if (schoolMotto !== undefined) schoolUpdates.motto = schoolMotto;
                    if (schoolLogo !== undefined) schoolUpdates.logoUrl = schoolLogo;
                    if (schoolAddress !== undefined) schoolUpdates.address = schoolAddress;
                    if (schoolPhone !== undefined) schoolUpdates.phone = schoolPhone;
                    if (schoolEmail !== undefined) schoolUpdates.email = schoolEmail;
                    if (schoolFeatures !== undefined) schoolUpdates.features = schoolFeatures;
                    if (schoolPaybill !== undefined) schoolUpdates.paybillNumber = schoolPaybill;
                    schoolUpdates.updatedAt = serverTimestamp();

                    if (Object.keys(schoolUpdates).length > 0) {
                        await updateDoc(
                            doc(db, 'schools', userData.schoolId),
                            schoolUpdates
                        );
                    }
                }
            } catch (e) {
                console.warn('updateDoc failed, queueing:', e);
                await addToSyncQueue(collectionName, 'update', { id: uid, ...userOnlyUpdates });
            }
        } else {
            if (Object.keys(userOnlyUpdates).length > 0) {
                await addToSyncQueue(collectionName, 'update', { id: uid, ...userOnlyUpdates });
            }
        }

        setUserData(updated);
        await cacheUserData(uid, {
            ...updated,
            role: userRole,
            collection: collectionName
        });
        return updated;
    }, [
        currentUser, userCollection, userData, userRole,
        isOnline, addToSyncQueue, cacheUserData
    ]);

    // ---- Logout ----
    const logout = useCallback(async () => {
        try {
            if (!supabaseSession && isOnline && currentUser) {
                if (userData?.schoolId) {
                    await AuditLogService.logAction(
                        userData.schoolId,
                        {
                            uid: currentUser.uid,
                            fullName: userData.fullName,
                            email: currentUser.email,
                            role: userRole,
                        },
                        'LOGOUT',
                        { message: 'User signed out' }
                    );
                }
                const uid = currentUser.uid;
                const collectionName = userCollection && userCollection !== 'claims'
                    ? userCollection
                    : 'users';
                updateDoc(doc(db, collectionName, uid), { lastLogout: serverTimestamp() })
                    .catch((e) => console.warn('lastLogout update failed:', e));
            }
            const supabaseClient = getSupabaseClient();
            if (supabaseClient) {
                const { error: supabaseSignOutError } = await supabaseClient.auth.signOut({ scope: 'local' });
                if (supabaseSignOutError) throw supabaseSignOutError;
            }
            if (auth.currentUser) await signOut(auth);
            setCurrentUser(null);
            setUserData(null);
            setUserRole(null);
            setUserCollection(null);
            setClaims({});
            setSessionLocked(false);
            setSupabaseSession(null);
            supabaseSessionRef.current = null;
            activeMembershipRef.current = null;
            setSchoolMemberships([]);
            setActiveMembership(null);
            setMembershipLoading(false);
            membershipsLoadedRef.current = false;
        } catch (e) {
            console.error('Logout error:', e);
            throw e;
        }
    }, [currentUser, userCollection, userData, userRole, isOnline, supabaseSession]);

    const value = {
        currentUser,
        supabaseSession,
        supabaseUserId: supabaseSession?.user?.id || null,
        userData,
        userRole,
        userCollection,
        schoolMemberships,
        activeMembership,
        setActiveSchool,
        claims,
        loading: loading || membershipLoading,
        error,
        isOnline,
        sessionLocked,
        unlockSession,
        login,
        logout,
        updateUserData
    };

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
}

export default AuthContext;
