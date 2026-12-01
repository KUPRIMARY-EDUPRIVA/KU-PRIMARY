"use strict";

const { requireAuth, json, errorResponse } = require("./_lib/chatbotAuth");
const { withCors } = require("./_lib/cors");
const { authorizeSchoolSms } = require("./_lib/platformBilling");
const {
  getSchoolSmsProvider,
} = require("./_lib/smsProviderSettings");
const {
  validateNumbers,
  validateMessage,
  sendWithCelcom,
  sendWithAfricaTalking,
} = require("./_lib/smsProviders");
const {
  countSmsSegments,
  releaseSms,
  reserveSms,
} = require("./_lib/platformSmsQuota");

const SMS_ROLES = new Set([
  "admin",
  "school-admin",
  "user",
  "principal",
  "finance",
  "headteacher",
  "deputy-headteacher",
]);
const DEFAULT_DEPENDENCIES = {
  authorizeSchoolSms,
  requireAuth,
  getSchoolSmsProvider,
  reserveSms,
  releaseSms,
  sendWithCelcom,
  sendWithAfricaTalking,
};

async function authenticateSmsCaller(event, schoolId, dependencies) {
  if (!schoolId) return dependencies.requireAuth(event);
  try {
    const user = await dependencies.authorizeSchoolSms(event, { schoolId });
    return {
      uid: user.user.id,
      role: user.role,
      schoolId: user.schoolId,
    };
  } catch (error) {
    if (error.statusCode !== 401) throw error;
    return dependencies.requireAuth(event);
  }
}

function acceptedRecipientCount(result, numbers) {
  if (Array.isArray(result?.results)) {
    return Math.min(
      numbers.length,
      result.results.filter((recipient) => recipient?.success === true).length,
    );
  }
  if (Number.isInteger(result?.sent)) return Math.max(0, Math.min(result.sent, numbers.length));
  return result?.success === true ? numbers.length : 0;
}

function getDeliveries(body) {
  if (Array.isArray(body.messages)) {
    if (body.messages.length < 1 || body.messages.length > 30) {
      throw Object.assign(new Error("Provide 1 to 30 SMS deliveries."), { statusCode: 400 });
    }
    return body.messages.map((entry) => ({
      number: validateNumbers([entry?.number ?? entry?.phoneNumber])[0],
      message: validateMessage(entry?.message),
    }));
  }
  const numbers = validateNumbers(
    Array.isArray(body.numbers) ? body.numbers : [body.phoneNumber],
  );
  const message = validateMessage(body.message);
  return numbers.map((number) => ({ number, message }));
}

async function refundReservation(dependencies, reservation, schoolId, units) {
  const result = await dependencies.releaseSms({
    schoolId,
    units,
    periodStartedAt: reservation.period_started_at,
  });
  if (!["released", "stale_period"].includes(result?.status)) {
    throw Object.assign(new Error("SMS quota could not be refunded after the send result."), {
      statusCode: 503,
    });
  }
  return result;
}

async function handleSendSms(event, dependencies = DEFAULT_DEPENDENCIES) {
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

    const user = await authenticateSmsCaller(event, body.schoolId, dependencies);
    const role = String(user.role || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
    if (!SMS_ROLES.has(role)) {
      return json(403, { success: false, error: "Only authorized school staff can send SMS." });
    }
    if (body.schoolId && body.schoolId !== user.schoolId) {
      return json(403, { success: false, error: "The active school does not match your membership." });
    }

    const deliveries = getDeliveries(body);
    const numbers = deliveries.map((delivery) => delivery.number);
    const provider = await dependencies.getSchoolSmsProvider({ schoolId: user.schoolId });

    if (provider === "local_sim") {
      return json(409, {
        success: false,
        provider,
        error: "This school is configured for local SIM SMS; use the device SMS transport.",
      });
    }

    const unitsToReserve = deliveries.reduce(
      (units, delivery) => units + countSmsSegments(delivery.message),
      0,
    );
    const reservation = await dependencies.reserveSms({
      schoolId: user.schoolId,
      units: unitsToReserve,
    });
    if (reservation.status === "no_active_subscription") {
      return json(402, {
        success: false,
        code: "subscription_required",
        error: "An active EduPriva subscription is required before sending provider SMS.",
        remaining: 0,
      });
    }
    if (reservation.status === "insufficient_sms") {
      return json(402, {
        success: false,
        code: "sms_quota_exceeded",
        error: `SMS quota exceeded. ${reservation.remaining || 0} SMS remain; this message requires ${unitsToReserve}. Buy an extra SMS package in Subscription.`,
        remaining: reservation.remaining || 0,
        required: unitsToReserve,
      });
    }
    if (
      reservation.status !== "reserved"
      || !reservation.period_started_at
      || !Number.isInteger(reservation.remaining)
    ) {
      throw Object.assign(new Error("Supabase could not confirm the SMS quota reservation."), {
        statusCode: 502,
      });
    }

    const send = provider === "celcom"
      ? dependencies.sendWithCelcom
      : dependencies.sendWithAfricaTalking;
    let result;
    try {
      result = await send({ numbers, deliveries });
    } catch (sendError) {
      if (sendError.smsDeliveryUncertain) {
        return json(202, {
          success: false,
          provider,
          error: "The provider response was uncertain. Reserved SMS units remain deducted; check provider delivery status before retrying.",
          smsBilling: {
            unitsReserved: unitsToReserve,
            unitsCharged: unitsToReserve,
            remaining: reservation.remaining,
            deliveryStatus: "unknown",
          },
        });
      }
      try {
        await refundReservation(dependencies, reservation, user.schoolId, unitsToReserve);
      } catch (refundError) {
        console.error("SMS send failed and quota refund failed:", refundError.message);
        throw Object.assign(new Error("SMS sending failed and reserved quota could not be refunded. Contact platform support."), {
          statusCode: 503,
        });
      }
      throw sendError;
    }

    const accepted = acceptedRecipientCount(result, numbers);
    const unitsCharged = deliveries.reduce((units, delivery, index) => {
      const acceptedDelivery = Array.isArray(result?.results)
        ? result.results[index]?.success === true
        : index < accepted;
      return units + (acceptedDelivery ? countSmsSegments(delivery.message) : 0);
    }, 0);
    const unitsToRefund = unitsToReserve - unitsCharged;
    let remaining = reservation.remaining;
    if (unitsToRefund > 0) {
      try {
        const refund = await refundReservation(
          dependencies,
          reservation,
          user.schoolId,
          unitsToRefund,
        );
        if (refund.status === "released" && Number.isInteger(refund.remaining)) {
          remaining = refund.remaining;
        }
      } catch (refundError) {
        console.error("SMS quota refund failed:", refundError.message);
        return json(502, {
          success: false,
          provider,
          error: "The provider accepted some messages, but the quota adjustment failed. Check delivery and contact platform support before retrying.",
          results: result.results,
          smsBilling: {
            unitsReserved: unitsToReserve,
            unitsCharged: unitsToReserve,
            remaining: reservation.remaining,
            adjustmentPending: true,
          },
        });
      }
    }

    return json(200, {
      ...result,
      provider,
      smsBilling: {
        unitsReserved: unitsToReserve,
        unitsCharged,
        unitsReleased: unitsToRefund,
        remaining,
      },
    });
  } catch (error) {
    console.error("send-sms failed:", error.message);
    return errorResponse(error);
  }
}

exports.handler = withCors((event) => handleSendSms(event));
exports._test = {
  acceptedRecipientCount,
  authenticateSmsCaller,
  countSmsSegments,
  getDeliveries,
  handleSendSms,
};
