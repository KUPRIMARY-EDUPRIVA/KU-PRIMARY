"use strict";

const { requireAuth, json, errorResponse } = require("./_lib/chatbotAuth");
const { withCors } = require("./_lib/cors");

const MAX_ROWS = 10000;
const PAGE_SIZE = 500;
const ALLOWED_ROLES = new Set([
  "teacher",
  "admin",
  "school-admin",
  "user",
  "principal",
  "finance",
  "headteacher",
  "deputy-headteacher",
]);

function getSupabaseConfig(env = process.env) {
  let baseUrl;
  try {
    const parsed = new URL(env.SUPABASE_URL);
    if (
      parsed.protocol !== "https:" ||
      parsed.pathname !== "/" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error("invalid Supabase URL");
    }
    baseUrl = parsed.origin;
  } catch {
    throw Object.assign(new Error("Supabase is not configured for teacher dashboard reads."), {
      statusCode: 503,
    });
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY || /\s/.test(env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw Object.assign(new Error("Supabase is not configured for teacher dashboard reads."), {
      statusCode: 503,
    });
  }
  return { baseUrl, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY };
}

function normalizeRole(value) {
  return String(value || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function normalizeList(value) {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  return [...new Set(items.map((item) => {
    if (typeof item === "string" || typeof item === "number") return String(item).trim();
    return String(item?.name || item?.class || item?.subject || "").trim();
  }).filter(Boolean))];
}

function documentFromRow(row) {
  if (!row?.document || typeof row.document !== "object" || Array.isArray(row.document)) {
    throw Object.assign(new Error(`Imported record ${row?.firestore_id || ""} is malformed.`), {
      statusCode: 502,
    });
  }
  return {
    ...row.document,
    id: row.firestore_id,
    schoolId: row.document.schoolId || row.school_id,
  };
}

function asDate(value) {
  if (!value) return null;
  if (typeof value?.toDate === "function") return value.toDate();
  const seconds = Number(value?._seconds ?? value?.seconds);
  if (Number.isFinite(seconds)) return new Date(seconds * 1000);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function schoolRowToDocument(row) {
  return documentFromRow(row);
}

async function fetchPage({ table, sourceProject, schoolId, offset, env, fetchImpl }) {
  const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
  const endpoint = new URL(`/rest/v1/firebase_migration_${table}`, baseUrl);
  endpoint.searchParams.set("select", "firestore_id,school_id,document");
  if (sourceProject) endpoint.searchParams.set("source_project", `eq.${sourceProject}`);
  endpoint.searchParams.set("school_id", `eq.${schoolId}`);
  endpoint.searchParams.set("limit", String(PAGE_SIZE));
  endpoint.searchParams.set("offset", String(offset));

  let response;
  try {
    response = await fetchImpl(endpoint, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw Object.assign(new Error("Could not reach Supabase for teacher dashboard data."), {
      statusCode: 503,
    });
  }
  if (!response.ok) {
    throw Object.assign(
      new Error(`Supabase teacher dashboard read failed with HTTP ${response.status}.`),
      { statusCode: response.status >= 500 ? 503 : 502 },
    );
  }
  let rows;
  try {
    rows = await response.json();
  } catch {
    throw Object.assign(new Error("Supabase returned an invalid teacher dashboard response."), {
      statusCode: 502,
    });
  }
  if (!Array.isArray(rows)) {
    throw Object.assign(new Error("Supabase returned an invalid teacher dashboard result set."), {
      statusCode: 502,
    });
  }
  return rows;
}

async function readTenantRows({
  table,
  sourceProject,
  schoolId,
  env = process.env,
  fetchImpl = fetch,
}) {
  const rows = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const page = await fetchPage({
      table,
      sourceProject,
      schoolId,
      offset,
      env,
      fetchImpl,
    });
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
  throw Object.assign(new Error(`Teacher dashboard ${table} data exceeds the safe read limit.`), {
    statusCode: 413,
  });
}

function buildTeacherDashboardPayload({ actor, schoolId, sourceProject, rows, now = new Date() }) {
  const email = String(actor.email || "").trim().toLowerCase();
  const matchingTeachers = rows.teachers
    .filter((row) => row.school_id === schoolId)
    .map(documentFromRow)
    .filter((teacher) =>
      (teacher.id === actor.uid)
      || (email && String(teacher.email || "").trim().toLowerCase() === email)
    );
  if (matchingTeachers.length !== 1) {
    throw Object.assign(
      new Error(matchingTeachers.length ? "Teacher profile is ambiguous." : "Teacher profile not found."),
      { statusCode: matchingTeachers.length ? 409 : 404 },
    );
  }

  const teacher = matchingTeachers[0];
  const classes = normalizeList(teacher.classes);
  const subjects = normalizeList(teacher.subjects);
  const classSet = new Set(classes);
  const students = rows.students
    .filter((row) => row.school_id === schoolId)
    .map(documentFromRow)
    .filter((student) =>
      !student.isDeleted && classSet.has(String(student.class || ""))
    );
  const exams = rows.exams
    .filter((row) => row.school_id === schoolId)
    .map(documentFromRow)
    .filter((exam) => {
      const endDate = asDate(exam.endDate);
      return exam.status === "active"
        && endDate
        && endDate >= now
        && (
          exam.teacherId === actor.uid
          || classSet.has(String(exam.class || ""))
        );
    })
    .sort((left, right) => (asDate(left.startDate)?.getTime() || 0) - (asDate(right.startDate)?.getTime() || 0))
    .slice(0, 5)
    .map((exam) => ({
      ...exam,
      startDate: asDate(exam.startDate),
      endDate: asDate(exam.endDate),
    }));

  return {
    teacher: {
      ...teacher,
      classes,
      subjects,
    },
    studentCount: students.length,
    exams,
    // Activity events have not been imported into the Phase 2 schema.
    activities: [],
    sourceProject,
  };
}

async function loadTeacherDashboard({ actor, schoolId, env, fetchImpl }) {
  if (!schoolId || actor.schoolId !== schoolId) {
    throw Object.assign(new Error("The requested school does not match your membership."), {
      statusCode: 403,
    });
  }
  const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
  const schoolEndpoint = new URL("/rest/v1/firebase_migration_schools", baseUrl);
  schoolEndpoint.searchParams.set("select", "source_project,school_id,firestore_id,document");
  schoolEndpoint.searchParams.set("school_id", `eq.${schoolId}`);
  let response;
  try {
    response = await fetchImpl(schoolEndpoint, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error("Could not reach Supabase school data."), { statusCode: 503 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Supabase school lookup failed with HTTP ${response.status}.`), {
      statusCode: response.status >= 500 ? 503 : 502,
    });
  }
  let schoolRows;
  try {
    schoolRows = await response.json();
  } catch {
    throw Object.assign(new Error("Supabase returned an invalid school lookup response."), {
      statusCode: 502,
    });
  }
  if (!Array.isArray(schoolRows) || schoolRows.length !== 1) {
    throw Object.assign(new Error("School was not found or is ambiguous in Supabase."), {
      statusCode: schoolRows?.length ? 409 : 404,
    });
  }
  const school = schoolRowToDocument(schoolRows[0]);
  const sourceProject = schoolRows[0].source_project;
  if (!sourceProject) {
    throw Object.assign(new Error("School provenance is missing in Supabase."), { statusCode: 502 });
  }
  const [teachers, students, exams] = await Promise.all([
    readTenantRows({ table: "teachers", sourceProject, schoolId, env, fetchImpl }),
    readTenantRows({ table: "students", sourceProject, schoolId, env, fetchImpl }),
    readTenantRows({ table: "exams", sourceProject, schoolId, env, fetchImpl }),
  ]);
  const data = buildTeacherDashboardPayload({
    actor,
    schoolId,
    sourceProject,
    rows: { teachers, students, exams },
  });
  return { ...data, school: { id: schoolId, name: school.name || school.schoolName || "" } };
}

exports.handler = withCors(async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { success: false, error: "Method not allowed." });
  }
  try {
    const actor = await requireAuth(event, { healProfile: false });
    if (!ALLOWED_ROLES.has(normalizeRole(actor.role))) {
      return json(403, { success: false, error: "You are not authorized to view this dashboard." });
    }
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return json(400, { success: false, error: "Request body must be valid JSON." });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { success: false, error: "Request body must be an object." });
    }
    const data = await loadTeacherDashboard({
      actor,
      schoolId: typeof body.schoolId === "string" ? body.schoolId.trim() : "",
      env: process.env,
      fetchImpl: fetch,
    });
    return json(200, { success: true, ...data });
  } catch (error) {
    console.error("teacher-dashboard-data failed:", error.message);
    return errorResponse(error);
  }
});

exports._test = {
  buildTeacherDashboardPayload,
  loadTeacherDashboard,
  normalizeList,
  normalizeRole,
};
