"use strict";

const { requireAuth, json, errorResponse } = require("./_lib/chatbotAuth");
const { withCors } = require("./_lib/cors");
const {
  getSchoolSmsProvider,
} = require("./_lib/smsProviderSettings");
const {
  validateNumbers,
  validateMessage,
  sendWithCelcom,
  sendWithAfricaTalking,
} = require("./_lib/smsProviders");

const SMS_ROLES = new Set([
  "admin",
  "school-admin",
  "user",
  "principal",
  "finance",
  "headteacher",
  "deputy-headteacher",
]);

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { success: false, error: "Method not allowed." });
  }

  try {
    const user = await requireAuth(event);
    const role = String(user.role || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
    if (!SMS_ROLES.has(role)) {
      return json(403, { success: false, error: "Only authorized school staff can send SMS." });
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
    if (body.schoolId && body.schoolId !== user.schoolId) {
      return json(403, { success: false, error: "The active school does not match your membership." });
    }

    const numbers = validateNumbers(
      Array.isArray(body.numbers) ? body.numbers : [body.phoneNumber],
    );
    const message = validateMessage(body.message);
    const provider = await getSchoolSmsProvider({ schoolId: user.schoolId });

    if (provider === "local_sim") {
      return json(409, {
        success: false,
        provider,
        error: "This school is configured for local SIM SMS; use the device SMS transport.",
      });
    }

    const send = provider === "celcom" ? sendWithCelcom : sendWithAfricaTalking;
    const result = await send({ numbers, message });
    return json(200, { ...result, provider });
  } catch (error) {
    console.error("send-sms failed:", error.message);
    return errorResponse(error);
  }
};

exports.handler = withCors(exports.handler);
