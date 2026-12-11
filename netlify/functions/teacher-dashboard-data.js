"use strict";

const { json, errorResponse } = require("./_lib/chatbotAuth");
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
  // Accept both the server-side and build-time variables for safety
  const rawUrl = env.SUPABASE_URL || env.REACT_APP_SUPABASE_URL;
  
  try {
    const parsed = new URL(rawUrl);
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
    throw Object.assign(new Error("Supabase is not configured for teacher dashboard reads (missing or invalid URL)."), {
      statusCode: 503,
    });
  }
  
  if (!env.SUPABASE_SERVICE_ROLE_KEY || /\s/.test(env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw Object.assign(new Error("Supabase is not configured for teacher dashboard reads (missing or invalid service key)."), {
      statusCode: 503,
    });
  }
  return { baseUrl, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY };
}

function normalizeRole(value) {
  return String(value || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
}

async function authenticateSupabaseUser(event, { env = process.env, fetchImpl = fetch } = {}) {
  const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
  const authorization = event.headers?.authorization || event.headers?.Authorization || "";
  const tokenMatch = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (!tokenMatch) {
    throw Object.assign(new Error("A valid Supabase access token is required."), { statusCode: 401 });
  }

  let userResponse;
  try {
    userResponse = await fetchImpl(new URL("/auth/v1/user", baseUrl), {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${tokenMatch[1]}`,
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error("Could not verify the Supabase session."), { statusCode: 503 });
  }
  if (!userResponse.ok) {
    throw Object.assign(new Error("The Supabase session is invalid or expired."), { statusCode: 401 });
  }

  let user;
  try {
    user = await userResponse.json();
  } catch {
    throw Object.assign(new Error("Supabase returned an invalid user session."), { statusCode: 502 });
  }
  if (!user?.id) {
    throw Object.assign(new Error("Supabase returned an invalid user session."), { statusCode: 502 });
  }

  const membershipEndpoint = new URL("/rest/v1/edupriva_user_tenant_memberships", baseUrl);
  membershipEndpoint.searchParams.set("select", "source_project,school_id,role");
  membershipEndpoint.searchParams.set("auth_user_id", `eq.${user.id}`);
  
  let membershipResponse;
  try {
    membershipResponse = await fetchImpl(membershipEndpoint, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error("Could not verify the Supabase school membership."), { statusCode: 503 });
  }
  if (!membershipResponse.ok) {
    throw Object.assign(new Error("Supabase school membership verification failed."), { statusCode: 502 });
  }

  let memberships;
  try {
    memberships = await membershipResponse.json();
  } catch {
    throw Object.assign(new Error("Supabase returned an invalid membership result."), { statusCode: 502 });
  }
  if (!Array.isArray(memberships)) {
    throw Object.assign(new Error("Supabase returned an invalid membership result."), { statusCode: 502 });
  }
  return {
    uid: user.id,
    email: user.email || "",
    memberships,
  };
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
  const endpoint = new URL(`/rest/v1/edupriva_${table}`, baseUrl);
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

async function readTenantRows({ table, sourceProject, schoolId, env = process.env, fetchImpl = fetch }) {
  const rows = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const page = await fetchPage({ table, sourceProject, schoolId, offset, env, fetchImpl });
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
  throw Object.assign(new Error(`Teacher dashboard ${table} data exceeds the safe read limit.`), {
    statusCode: 413,
  });
}

// New helper: find the Firestore ID for the logged-in teacher via the migration map
async function resolveTeacherFirestoreId(actor, env = process.env, fetchImpl = fetch) {
  const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
  const endpoint = new URL("/rest/v1/edupriva_auth_user_map", baseUrl);
  endpoint.searchParams.set("select", "firebase_uid");
  endpoint.searchParams.set("auth_user_id", `eq.${actor.uid}`);
  
  try {
    const response = await fetchImpl(endpoint, {
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const rows = await response.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return rows[0].firebase_uid; // This is the 'tch_...' ID
      }
    }
  } catch (e) {
    console.warn("Failed to resolve firebase_uid mapping", e);
  }
  return null;
}

function buildTeacherDashboardPayload({ actor, teacherFirestoreId, schoolId, sourceProject, rows, now = new Date() }) {
  const email = String(actor.email || "").trim().toLowerCase();
  
  // We match by the mapped Firestore ID OR by email fallback
  const matchingTeachers = rows.teachers
    .filter((row) => row.school_id === schoolId)
    .map(documentFromRow)
    .filter((teacher) =>
      (teacherFirestoreId && teacher.id === teacherFirestoreId)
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
          exam.teacherId === (teacherFirestoreId || actor.uid) 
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
    activities: [],
    sourceProject,
  };
}

async function loadTeacherDashboard({ actor, schoolId, sourceProject, env, fetchImpl }) {
  if (!schoolId || actor.schoolId !== schoolId || actor.sourceProject !== sourceProject) {
    throw Object.assign(new Error("The requested school does not match your membership."), {
      statusCode: 403,
    });
  }
  const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
  
  const schoolEndpoint = new URL("/rest/v1/edupriva_schools", baseUrl);
  schoolEndpoint.searchParams.set("select", "source_project,school_id,firestore_id,document");
  schoolEndpoint.searchParams.set("source_project", `eq.${sourceProject}`);
  schoolEndpoint.searchParams.set("school_id", `eq.${schoolId}`);
  
  let response;
  try {
    response = await fetchImpl(schoolEndpoint, {
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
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
    throw Object.assign(new Error("Supabase returned an invalid school lookup response."), { statusCode: 502 });
  }
  if (!Array.isArray(schoolRows) || schoolRows.length !== 1) {
    throw Object.assign(new Error("School was not found or is ambiguous in Supabase."), {
      statusCode: schoolRows?.length ? 409 : 404,
    });
  }
  
  const school = schoolRowToDocument(schoolRows[0]);
  const schoolSourceProject = schoolRows[0].source_project;
  
  if (!schoolSourceProject || schoolSourceProject !== sourceProject) {
    throw Object.assign(new Error("School provenance is missing in Supabase."), { statusCode: 502 });
  }

  // Resolve the Firestore ID before fetching rows so we can match accurately
  const teacherFirestoreId = await resolveTeacherFirestoreId(actor, env, fetchImpl);

  const [teachers, students, exams] = await Promise.all([
    readTenantRows({ table: "teachers", sourceProject: schoolSourceProject, schoolId, env, fetchImpl }),
    readTenantRows({ table: "students", sourceProject: schoolSourceProject, schoolId, env, fetchImpl }),
    readTenantRows({ table: "exams", sourceProject: schoolSourceProject, schoolId, env, fetchImpl }),
  ]);
  
  const data = buildTeacherDashboardPayload({
    actor,
    teacherFirestoreId,
    schoolId,
    sourceProject: schoolSourceProject,
    rows: { teachers, students, exams },
  });
  
  return { ...data, school: { id: schoolId, name: school.name || school.schoolName || "" } };
}

exports.handler = withCors(async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { success: false, error: "Method not allowed." });
  }
  try {
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return json(400, { success: false, error: "Request body must be valid JSON." });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { success: false, error: "Request body must be an object." });
    }
    
    const actor = await authenticateSupabaseUser(event, { env: process.env, fetchImpl: fetch });
    const schoolId = typeof body.schoolId === "string" ? body.schoolId.trim() : "";
    const requestedSource = typeof body.sourceProject === "string" ? body.sourceProject.trim() : "";
    
    const memberships = actor.memberships.filter((membership) =>
      membership.school_id === schoolId
      && (!requestedSource || membership.source_project === requestedSource)
    );
    
    if (memberships.length !== 1) {
      return json(memberships.length ? 409 : 403, {
        success: false,
        error: memberships.length
          ? "The school membership is ambiguous. Select the school again."
          : "You do not have an approved membership in this school.",
      });
    }
    
    const membership = memberships[0];
    if (!ALLOWED_ROLES.has(normalizeRole(membership.role))) {
      return json(403, { success: false, error: "You are not authorized to view this dashboard." });
    }
    
    const authorizedActor = {
      uid: actor.uid,
      email: actor.email,
      schoolId: membership.school_id,
      sourceProject: membership.source_project,
      role: membership.role,
    };
    
    const data = await loadTeacherDashboard({
      actor: authorizedActor,
      schoolId,
      sourceProject: membership.source_project,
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
  authenticateSupabaseUser,
  buildTeacherDashboardPayload,
  loadTeacherDashboard,
  normalizeList,
  normalizeRole,
  resolveTeacherFirestoreId,
};
