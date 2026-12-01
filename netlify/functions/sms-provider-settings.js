"use strict";

const { requireAuth, json, errorResponse } = require("./_lib/chatbotAuth");
const { withCors } = require("./_lib/cors");
const { setSchoolSmsProvider } = require("./_lib/smsProviderSettings");

const PLATFORM_ADMIN_ROLES = new Set([
  "super-admin",
  "platform-admin",
]);

exports.handler = async (event) => {
  if (!["POST"].includes(event.httpMethod)) {
    return json(405, { success: false, error: "Method not allowed." });
  }

  try {
    const actor = await requireAuth(event, { allowNoSchool: true });
    const role = String(actor.role || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
    if (!PLATFORM_ADMIN_ROLES.has(role)) {
      return json(403, { success: false, error: "Only the Platform Super Admin can change SMS providers." });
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

    const row = await setSchoolSmsProvider({
      schoolId: typeof body.schoolId === "string" ? body.schoolId.trim() : "",
      provider: typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "",
      updatedBy: actor.uid,
    });
    return json(200, { success: true, settings: row });
  } catch (error) {
    console.error("sms-provider-settings failed:", error.message);
    return errorResponse(error);
  }
};

exports.handler = withCors(exports.handler);
