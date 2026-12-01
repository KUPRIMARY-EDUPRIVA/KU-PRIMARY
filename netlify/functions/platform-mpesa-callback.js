const { withCors } = require("./_lib/cors");
const { verifyMpesaCallback } = require("./_lib/mpesaAuth");
const { fetchJson, getSupabaseConfig, jsonResponse } = require("./_lib/platformBilling");

function callbackValue(items, name) {
  const item = Array.isArray(items) ? items.find((entry) => entry?.Name === name) : null;
  return item?.Value ?? null;
}

function parseTransactionDate(value) {
  const digits = String(value || "");
  if (!/^\d{14}$/.test(digits)) return null;
  const date = new Date(
    `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}T${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}+03:00`
  );
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function handler(event) {
  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { success: false, message: "Method not allowed." });
  }
  const callbackAuth = verifyMpesaCallback(event);
  if (!callbackAuth.ok || callbackAuth.skipped) {
    console.warn("[platform-mpesa-callback] Rejected unauthenticated callback", {
      reason: callbackAuth.reason || "callback_auth_not_configured",
    });
    return jsonResponse(401, { success: false, message: "Callback authentication is required." });
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "");
  } catch {
    return jsonResponse(400, { success: false, message: "Invalid callback JSON." });
  }
  const callback = payload?.Body?.stkCallback;
  const checkoutRequestId = callback?.CheckoutRequestID;
  const resultCode = Number(callback?.ResultCode);
  if (
    typeof checkoutRequestId !== "string"
    || !checkoutRequestId
    || checkoutRequestId.length > 128
    || !Number.isInteger(resultCode)
  ) {
    return jsonResponse(400, { success: false, message: "Invalid M-Pesa callback." });
  }

  const items = callback?.CallbackMetadata?.Item;
  const amountValue = callbackValue(items, "Amount");
  const amount = amountValue === null ? null : Number(amountValue);
  const receipt = callbackValue(items, "MpesaReceiptNumber");
  const phone = callbackValue(items, "PhoneNumber");
  const transactionDate = parseTransactionDate(callbackValue(items, "TransactionDate"));
  const resultDescription = String(callback?.ResultDesc || "M-Pesa transaction result.");

  try {
    const config = getSupabaseConfig();
    const response = await fetchJson(
      new URL("/rest/v1/rpc/edupriva_apply_platform_payment", config.baseUrl),
      {
        ...config,
        method: "POST",
        body: {
          p_checkout_request_id: checkoutRequestId,
          p_result_code: resultCode,
          p_result_description: resultDescription.slice(0, 500),
          p_amount: Number.isFinite(amount) ? amount : null,
          p_receipt: typeof receipt === "string" ? receipt : null,
          p_phone: phone === null ? null : String(phone),
          p_transaction_date: transactionDate,
        },
      }
    );
    if (response?.status === "not_found") {
      console.error("[platform-mpesa-callback] Checkout reference not found", checkoutRequestId);
      return jsonResponse(500, { ResultCode: 1, ResultDesc: "Retry callback" });
    }
    if (!["paid", "failed", "needs_review"].includes(response?.status)) {
      console.error("[platform-mpesa-callback] Unexpected payment finalizer status", {
        checkoutRequestId,
        status: response?.status || "missing",
      });
      return jsonResponse(500, { ResultCode: 1, ResultDesc: "Retry callback" });
    }
    console.log("[platform-mpesa-callback] Payment callback processed", {
      checkoutRequestId,
      status: response.status,
      duplicate: Boolean(response.duplicate),
    });
    return { statusCode: 200, body: JSON.stringify({ ResultCode: 0, ResultDesc: "Accepted" }) };
  } catch (error) {
    console.error("[platform-mpesa-callback] Could not process callback", {
      statusCode: error.statusCode || 500,
      upstreamStatus: error.upstreamStatus || null,
    });
    return { statusCode: 500, body: JSON.stringify({ ResultCode: 1, ResultDesc: "Retry callback" }) };
  }
}

exports.handler = withCors(handler);
exports._test = { callbackValue, parseTransactionDate };
