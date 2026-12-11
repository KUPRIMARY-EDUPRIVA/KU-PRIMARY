// src/context/SchoolContext.jsx
import React, { createContext, useContext, useEffect, useState } from 'react';
import { useAuth } from './AuthContext';
import { getAssessmentConfigs } from '../services/firestore';
import { getSupabaseClient } from '../services/supabaseAuth';
import { LEVEL_CLASSES } from '../utils/constants';

const SchoolContext = createContext(null);

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const SCHOOLS_TABLE = 'edupriva_schools';

function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

async function readSchoolDoc(schoolId) {
    const supabase = requireClient();
    const { data, error } = await supabase
        .from(SCHOOLS_TABLE)
        .select('firestore_id, document')
        .eq('firestore_id', schoolId)
        .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return { id: data.firestore_id, ...(data.document || {}) };
}

export function SchoolProvider({ children }) {
    const { userData } = useAuth();
    const [configs, setConfigs] = useState([]);
    const [schoolData, setSchoolData] = useState(null);
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        let mounted = true;
        async function load() {
            if (!userData?.schoolId) {
                if (mounted) setLoaded(true);
                return;
            }
            try {
                const [assessmentList, school] = await Promise.all([
                    getAssessmentConfigs(userData.schoolId),
                    readSchoolDoc(userData.schoolId),
                ]);
                if (mounted) {
                    setConfigs(assessmentList);
                    if (school) setSchoolData(school);
                    setLoaded(true);
                }
            } catch (e) {
                console.error('SchoolContext load failed:', e);
                if (mounted) setLoaded(true);
            }
        }
        load();
        return () => { mounted = false; };
    }, [userData?.schoolId]);

    function findConfig(level, cls, subject, assessmentType) {
        return configs.find(c =>
            c.level === level &&
            c.class === cls &&
            c.subject === subject &&
            c.assessmentType === assessmentType
        );
    }

    function isDeadlinePassed(level, cls, subject, assessmentType) {
        const cfg = findConfig(level, cls, subject, assessmentType);
        if (!cfg?.deadline) return false;
        // Supabase stores ISO strings; the toDate branch is defensive against
        // any legacy Firestore timestamps that slipped through migration.
        const dl = cfg.deadline.toDate ? cfg.deadline.toDate() : new Date(cfg.deadline);
        return new Date() > dl;
    }

    function getLevelClasses(level) {
        if (schoolData?.useCustomClasses && Array.isArray(schoolData?.customClasses) && schoolData.customClasses.length > 0) {
            const filtered = schoolData.customClasses
                .filter(c => c.level === level)
                .map(c => c.className);
            if (filtered.length > 0) {
                return filtered;
            }
        }
        return LEVEL_CLASSES[level] || [];
    }

    function refresh() {
        setLoaded(false);
        if (userData?.schoolId) {
            Promise.all([
                getAssessmentConfigs(userData.schoolId),
                readSchoolDoc(userData.schoolId),
            ]).then(([assessmentList, school]) => {
                setConfigs(assessmentList);
                if (school) setSchoolData(school);
            }).finally(() => setLoaded(true));
        }
    }

    return (
        <SchoolContext.Provider value={{ configs, schoolData, loaded, findConfig, isDeadlinePassed, getLevelClasses, refresh }}>
            {children}
        </SchoolContext.Provider>
    );
}

export function useSchool() {
    const ctx = useContext(SchoolContext);
    if (!ctx) throw new Error('useSchool must be used within SchoolProvider');
    return ctx;
}
