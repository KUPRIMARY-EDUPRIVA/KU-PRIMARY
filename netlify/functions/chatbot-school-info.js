// netlify/functions/chatbot-school-info.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth, json, errorResponse } = require('./_lib/chatbotAuth');
const { cacheGet, cacheSet } = require('./_lib/blobCache');

/* ============================================================
   Constants (unchanged)
   ============================================================ */

const CACHE_TTL_SECONDS = 12 * 60 * 60;
const COUNT_CACHE_TTL_SECONDS = 60 * 60;

const LEVEL_LABELS = {
  'pre-primary': 'Pre-Primary',
  'lower-primary': 'Lower Primary',
  'upper-primary': 'Upper Primary',
  'junior-school': 'Junior School',
  'senior-school': 'Senior School',
};

const LEVEL_ORDER = Object.keys(LEVEL_LABELS);

const DEFAULT_SUBJECTS = {
  'pre-primary': ['Language', 'Number Work', 'Environmental', 'Psychomotor', 'Creative'],
  'lower-primary': ['English', 'Kiswahili', 'Mathematics', 'Environmental', 'Religious Education', 'Creative Arts'],
  'upper-primary': ['English', 'Kiswahili', 'Mathematics', 'Science and Technology', 'Social Studies', 'Religious Education', 'Agriculture'],
  'junior-school': ['English', 'Kiswahili', 'Mathematics', 'Integrated Science', 'Social Studies', 'Religious Education', 'Pre-Technical Studies', 'Agriculture and Nutrition', 'Creative Arts and Sports'],
  'senior-school': ['English', 'Kiswahili', 'Mathematics', 'Biology', 'Chemistry', 'Physics', 'History', 'Geography', 'Business Studies', 'Computer Studies'],
};

/* ============================================================
   Supabase admin client (service-role — server-side only)
   ============================================================ */

let _supabaseAdmin = null;
function getSupabaseAdmin() {
  if (_supabaseAdmin) return _supabaseAdmin;
  const url = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error('Supabase admin credentials are not configured.');
  }
  _supabaseAdmin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabaseAdmin;
}

/* ============================================================
   School-document helpers (all collections use { document jsonb })
   ============================================================ */

async function readSchool(supabase, schoolId) {
  const { data, error } = await supabase
    .from('edupriva_schools')
    .select('firestore_id, document')
    .eq('firestore_id', schoolId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return data.document || {};
}

async function countRows(supabase, table, schoolId) {
  const { count, error } = await supabase
    .from(table)
    .select('firestore_id', { count: 'exact', head: true })
    .eq('school_id', schoolId);
  if (error) {
    console.warn(`[chatbot-school-info] count(${table}) failed:`, error.message);
    return null;
  }
  return count;
}

/* ============================================================
   Shape adapters (unchanged from Firestore version)
   ============================================================ */

function buildSubjectsByLevel(school) {
  const customSubjects = Array.isArray(school.customSubjects) ? school.customSubjects : [];
  if (school.useCustomSubjects && customSubjects.length > 0) {
    return customSubjects.reduce((acc, s) => {
      if (!s || !s.level || !s.name) return acc;
      (acc[s.level] = acc[s.level] || []).push(s.name);
      return acc;
    }, {});
  }
  return { ...DEFAULT_SUBJECTS };
}

function resolveLevels(highestLevel) {
  let highestIdx = LEVEL_ORDER.indexOf(highestLevel);
  if (highestIdx === -1) highestIdx = LEVEL_ORDER.length - 1;
  return LEVEL_ORDER.slice(0, highestIdx + 1);
}

/* ============================================================
   Handler
   ============================================================ */

async function handler(event) {
  try {
    const { schoolId } = await requireAuth(event);

    let topic = 'overview';
    if (event.httpMethod === 'GET') {
      topic = (event.queryStringParameters || {}).topic || 'overview';
    } else if (event.httpMethod === 'POST') {
      try {
        const body = JSON.parse(event.body || '{}');
        topic = body.topic || 'overview';
      } catch { /* keep default */ }
    } else {
      return json(405, { success: false, error: 'Method not allowed' });
    }

    if (!['overview', 'classes', 'subjects', 'teachers', 'contact', 'levels', 'all'].includes(topic)) {
      return json(400, { success: false, error: `Unknown topic "${topic}"` });
    }

    const responseKey = `school_info:${schoolId}:${topic}`;
    const cachedResponse = await cacheGet(responseKey);
    if (cachedResponse) return json(200, cachedResponse);

    const supabase = getSupabaseAdmin();

    // 1. School document (cached independently)
    const schoolKey = `school_info:${schoolId}:school`;
    let school = await cacheGet(schoolKey);
    if (!school) {
      school = await readSchool(supabase, schoolId);
      if (!school) {
        return json(404, { success: false, error: 'School not found' });
      }
      await cacheSet(schoolKey, school, CACHE_TTL_SECONDS);
    }

    // 2. Counts (cached separately — hourly TTL)
    let teacherCount = null;
    let studentCount = null;
    if (['overview', 'teachers', 'all'].includes(topic)) {
      const countsKey = `school_info:${schoolId}:counts`;
      let counts = await cacheGet(countsKey);
      if (!counts) {
        const [tc, sc] = await Promise.all([
          countRows(supabase, 'edupriva_teachers', schoolId),
          countRows(supabase, 'edupriva_students', schoolId),
        ]);
        counts = { teacherCount: tc, studentCount: sc };
        await cacheSet(countsKey, counts, COUNT_CACHE_TTL_SECONDS);
      }
      teacherCount = counts.teacherCount;
      studentCount = counts.studentCount;
    }

    // 3. Classes
    const customClasses = Array.isArray(school.customClasses)
      ? school.customClasses
          .map((c) => ({ level: c.level, className: c.className }))
          .filter((c) => c.level && c.className)
      : [];
    const useCustomClasses = !!school.useCustomClasses && customClasses.length > 0;

    // 4. Subjects
    const useCustomSubjects = !!school.useCustomSubjects;
    const subjectsByLevel = buildSubjectsByLevel(school);

    // 5. Levels
    const highestLevel = school.highestLevel || 'senior-school';
    const levels = resolveLevels(highestLevel);

    const summary = {
      overview: buildOverviewSummary(school, teacherCount, studentCount, levels, useCustomClasses, customClasses),
      classes: buildClassesSummary(useCustomClasses, customClasses, levels),
      subjects: buildSubjectsSummary(useCustomSubjects, subjectsByLevel, levels),
      teachers: teacherCount == null
        ? 'Teacher records aren\'t available right now.'
        : `There are ${teacherCount} registered teacher${teacherCount === 1 ? '' : 's'} on file.`,
      contact: buildContactSummary(school),
      levels: `The school runs these levels: ${levels.map((l) => LEVEL_LABELS[l]).join(', ')}.`,
    };

    const data = {
      school,
      teacherCount,
      studentCount,
      levels,
      classes: useCustomClasses ? customClasses : null,
      subjects: subjectsByLevel,
    };

    const payload = topic === 'all'
      ? { success: true, topic, summary: summary.overview, data, summaries: summary }
      : { success: true, topic, summary: summary[topic], data };

    await cacheSet(responseKey, payload, CACHE_TTL_SECONDS);
    return json(200, payload);
  } catch (err) {
    console.error('[chatbot-school-info]', err);
    return errorResponse(err);
  }
}

/* ============================================================
   Summary builders (unchanged)
   ============================================================ */

function buildOverviewSummary(school, teacherCount, studentCount, levels, useCustomClasses, customClasses) {
  const name = school.name || school.schoolName || 'the school';
  const parts = [];
  parts.push(`${name} is a ${describeType(school.schoolType)} running the ${describeCurriculum(school.curriculum)} curriculum.`);
  if (levels.length) {
    parts.push(`It offers ${levels.length} level${levels.length === 1 ? '' : 's'}: ${levels.map((l) => LEVEL_LABELS[l]).join(', ')}.`);
  }
  if (useCustomClasses) {
    parts.push(`There are ${customClasses.length} classes configured.`);
  }
  if (teacherCount != null) {
    parts.push(`Currently ${teacherCount} teacher${teacherCount === 1 ? '' : 's'} on the roster.`);
  }
  if (studentCount != null) {
    parts.push(`${studentCount} student${studentCount === 1 ? '' : 's'} enrolled.`);
  }
  if (school.motto) parts.push(`Motto: "${school.motto}".`);
  return parts.join(' ');
}

function buildClassesSummary(useCustomClasses, customClasses, levels) {
  if (useCustomClasses) {
    const grouped = {};
    customClasses.forEach((c) => {
      if (!grouped[c.level]) grouped[c.level] = [];
      grouped[c.level].push(c.className);
    });
    const lines = Object.entries(grouped).map(
      ([lvl, list]) => `• ${LEVEL_LABELS[lvl] || lvl}: ${list.join(', ')}`
    );
    return `Here are the classes in use:\n${lines.join('\n')}`;
  }
  const DEFAULTS = {
    'pre-primary': ['PP1', 'PP2'],
    'lower-primary': ['Grade 1', 'Grade 2', 'Grade 3'],
    'upper-primary': ['Grade 4', 'Grade 5', 'Grade 6'],
    'junior-school': ['Grade 7', 'Grade 8', 'Grade 9'],
    'senior-school': ['Grade 10', 'Grade 11', 'Grade 12'],
  };
  const lines = levels.map((lvl) => `• ${LEVEL_LABELS[lvl]}: ${(DEFAULTS[lvl] || []).join(', ')}`);
  return `The school uses the standard class structure:\n${lines.join('\n')}`;
}

function buildSubjectsSummary(useCustomSubjects, subjectsByLevel, levels) {
  const lines = [];
  for (const lvl of levels) {
    const list = subjectsByLevel[lvl] || [];
    if (list.length) lines.push(`• ${LEVEL_LABELS[lvl]}: ${list.join(', ')}`);
  }
  if (!lines.length) return 'Subjects are managed in the Timetable module.';
  const prefix = useCustomSubjects
    ? 'These are the school\'s custom subjects:'
    : 'The school offers the following subjects per level:';
  return `${prefix}\n${lines.join('\n')}`;
}

function buildContactSummary(school) {
  const parts = [];
  if (school.phone) parts.push(`Phone: ${school.phone}`);
  if (school.email) parts.push(`Email: ${school.email}`);
  if (school.address) parts.push(`Address: ${school.address}`);
  if (school.website) parts.push(`Website: ${school.website}`);
  if (school.schoolCode) parts.push(`School Code: ${school.schoolCode}`);
  if (!parts.length) return 'No contact details are on file yet.';
  return parts.join('\n');
}

function describeType(t) {
  const map = {
    primary: 'primary school',
    secondary: 'secondary school',
    combined: 'combined school',
    college: 'college',
    university: 'university',
  };
  return map[t] || 'school';
}

function describeCurriculum(c) {
  const map = {
    cbc: 'CBC (Competency-Based)',
    cbe: 'CBE',
    '8-4-4': '8-4-4',
    igcse: 'IGCSE',
    ib: 'International Baccalaureate',
  };
  return map[c] || 'national';
}

exports.handler = withCors(handler);
