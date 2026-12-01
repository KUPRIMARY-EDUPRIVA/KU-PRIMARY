"use strict";

const { requireAuth, json, errorResponse } = require("./_lib/chatbotAuth");
const { withCors } = require("./_lib/cors");
const {
  authorizePlatformAdmin,
  authorizeSchoolSms,
} = require("./_lib/platformBilling");
const {
  getSchoolSmsProvider,
  setSchoolSmsProvider,
} = require("./_lib/smsProviderSettings");

const SCHOOL_SMS_ROLES = new Set([
  "admin",
  "school-admin",
  "user",
  "principal",
  "finance",
  "headteacher",
  "deputy-headteacher",
]);

function normalizeRole(role) {
  return String(role || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
}

async function handleGetProvider(event, dependencies) {
  const schoolId = typeof event.queryStringParameters?.schoolId === "string"
    ? event.queryStringParameters.schoolId.trim()
    : "";
  if (!schoolId) return json(400, { success: false, error: "A school ID is required." });

  let actor;
  try {
    actor = await dependencies.authorizeSchoolSms(event, { schoolId });
  } catch (error) {
    if (error.statusCode !== 401) throw error;
    actor = await dependencies.requireAuth(event);
  }
  if (actor.schoolId !== schoolId) {
    return json(403, { success: false, error: "You are not authorized to view this school's SMS provider." });
  }
  if (!SCHOOL_SMS_ROLES.has(normalizeRole(actor.role))) {
    return json(403, { success: false, error: "You are not authorized to view this school's SMS provider." });
  }

  const provider = await dependencies.getSchoolSmsProvider({ schoolId });
  return json(200, { success: true, provider });
}

async function handleProviderSettings(event, overrides = {}) {
  const dependencies = {
    requireAuth,
    authorizePlatformAdmin,
    authorizeSchoolSms,
    getSchoolSmsProvider,
    setSchoolSmsProvider,
    ...overrides,
  };
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return json(405, { success: false, error: "Method not allowed." });
  }

  try {
    if (event.httpMethod === "GET") return await handleGetProvider(event, dependencies);

    const actor = await dependencies.authorizePlatformAdmin(event);

    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return json(400, { success: false, error: "Request body must be valid JSON." });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { success: false, error: "Request body must be an object." });
    }

    const row = await dependencies.setSchoolSmsProvider({
      schoolId: typeof body.schoolId === "string" ? body.schoolId.trim() : "",
      provider: typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "",
      updatedBy: actor.uid,
    });
    return json(200, { success: true, settings: row });
  } catch (error) {
    console.error("sms-provider-settings failed:", error.message);
    return errorResponse(error);
  }
}

exports.handler = withCors((event) => handleProviderSettings(event));
exports._test = { handleGetProvider, handleProviderSettings, normalizeRole };
