
// src/services/studentStatsService.js

import { getSupabaseClient } from './supabaseAuth';

const TABLE = 'edupriva_students';

/**
 * Get configured Supabase client.
 */
function requireClient() {
    const supabase = getSupabaseClient();

    if (!supabase) {
        throw new Error('Supabase is not configured.');
    }

    return supabase;
}

/**
 * Normalize class and level identifiers.
 */
function normalizeValues(values = []) {
    return [...new Set(
        (Array.isArray(values) ? values : [])
            .filter((value) => value !== null && value !== undefined && value !== '')
            .map(String)
    )];
}

/**
 * Split arrays into manageable chunks.
 */
function chunk(arr, size = 100) {
    const result = [];

    for (let i = 0; i < arr.length; i += size) {
        result.push(arr.slice(i, i + size));
    }

    return result;
}

/**
 * Build a school and teacher-scoped query.
 *
 * IMPORTANT:
 * Student fields are stored inside the JSONB document column.
 */
function buildBaseQuery(supabase, schoolId, scope, includeDeleted) {
    let q = supabase
        .from(TABLE)
        .select('firestore_id', { count: 'exact', head: true })
        .eq('school_id', schoolId);

    if (scope.type === 'class') {
        q = q.in('document->>class', scope.values);
    } else if (scope.type === 'level') {
        q = q.in('document->>level', scope.values);
    }

    if (!includeDeleted) {
        // Include legacy records where isDeleted is missing.
        q = q.or(
            'document->>isDeleted.eq.false,document->>isDeleted.is.null'
        );
    }

    return q;
}

/**
 * Count matching students.
 *
 * Uses PostgreSQL COUNT through Supabase.
 * No student document payload is downloaded.
 */
async function countStudents(
    supabase,
    schoolId,
    scope,
    {
        includeDeleted = false,
        status = null,
        deletedOnly = false,
    } = {}
) {
    let q = buildBaseQuery(
        supabase,
        schoolId,
        scope,
        deletedOnly ? true : includeDeleted
    );

    if (deletedOnly) {
        q = q.eq('document->>isDeleted', 'true');
    }

    if (status) {
        q = q.eq('document->>status', status);
    }

    const { count, error } = await q;

    if (error) {
        throw error;
    }

    return count || 0;
}

/**
 * Count students across teacher scope chunks.
 */
async function sumCount(
    supabase,
    schoolId,
    scopes,
    options = {}
) {
    const results = await Promise.all(
        scopes.map((scope) =>
            countStudents(supabase, schoolId, scope, options)
        )
    );

    return results.reduce((total, count) => total + count, 0);
}

/**
 * Load accurate server-side student statistics.
 *
 * Supports:
 * - School filtering
 * - Teacher class restrictions
 * - Teacher level restrictions
 * - Deleted student filtering
 * - Legacy records without isDeleted
 *
 * Returns:
 * {
 *   total,
 *   active,
 *   promoted,
 *   graduated,
 *   archived,
 *   archivedOrGraduated,
 *   deleted
 * }
 */
export async function loadStudentStats(
    schoolId,
    {
        includeDeleted = false,
        teacherLevels = [],
        teacherClasses = [],
    } = {}
) {
    const emptyStats = {
        total: 0,
        active: 0,
        promoted: 0,
        graduated: 0,
        archived: 0,
        archivedOrGraduated: 0,
        deleted: 0,
    };

    if (!schoolId) {
        return emptyStats;
    }

    const supabase = requireClient();

    const classes = normalizeValues(teacherClasses);
    const levels = normalizeValues(teacherLevels);

    // Classes take precedence over levels.
    let scopeValues = [];

    if (classes.length) {
        scopeValues = chunk(classes);
    } else if (levels.length) {
        scopeValues = chunk(levels);
    } else {
        scopeValues = [[]];
    }

    const scopeType = classes.length
        ? 'class'
        : levels.length
            ? 'level'
            : null;

    const scopes = scopeValues.map((values) => ({
        type: scopeType,
        values,
    }));

    // Run all statistics in parallel.
    const [
        total,
        active,
        promoted,
        graduated,
        archived,
        deleted,
    ] = await Promise.all([
        sumCount(supabase, schoolId, scopes, {
            includeDeleted,
        }),

        sumCount(supabase, schoolId, scopes, {
            includeDeleted,
            status: 'active',
        }),

        sumCount(supabase, schoolId, scopes, {
            includeDeleted,
            status: 'promoted',
        }),

        sumCount(supabase, schoolId, scopes, {
            includeDeleted,
            status: 'graduated',
        }),

        sumCount(supabase, schoolId, scopes, {
            includeDeleted,
            status: 'archived',
        }),

        sumCount(supabase, schoolId, scopes, {
            deletedOnly: true,
        }),
    ]);

    return {
        total,
        active,
        promoted,
        graduated,
        archived,
        archivedOrGraduated: archived + graduated,
        deleted,
    };
}
