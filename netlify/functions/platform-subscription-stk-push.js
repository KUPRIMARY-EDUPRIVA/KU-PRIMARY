const crypto = require("node:crypto");
const axios = require("axios");
const { withCors } = require("./_lib/cors");
const {
  authorizeSchoolBilling,
  fetchJson,
  jsonResponse,
  tableUrl,
} = require("./_lib/platformBilling");

const PLANS = {
  standard: { amount: 8500, sms: 1000 },
  premium: { amount: 15000, sms: 2500 },
  enterprise: { amount: 25000, sms: 5000 },
};
const SMS_BUNDLE = { amount: 500, sms: 1000 };
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizePhone(phone) {
  const compact = String(phone || "").trim().replace(/[\s-]/g, "");
  if (!/^(?:(?:\+?254)|0)?[17]\d{8}$/.test(compact)) return null;
  const withoutPlus = compact.replace(/^\+/, "");
  const normalized = withoutPlus.startsWith("0")
    ? `254${withoutPlus.slice(1)}`
    : withoutPlus.startsWith("254")
      ? withoutPlus
      : `254${withoutPlus}`;
  return normalized.length === 12 ? normalized : null;
}

function getDarajaConfig(env = process.env) {
  const environment = env.MPESA_PLATFORM_ENVIRONMENT || "sandbox";
  const config = {
    consumerKey: env.MPESA_PLATFORM_CONSUMER_KEY,
    consumerSecret: env.MPESA_PLATFORM_CONSUMER_SECRET,
    shortcode: env.MPESA_PLATFORM_SHORTCODE,
    tillNumber: env.MPESA_PLATFORM_TILL_NUMBER,
    passkey: env.MPESA_PLATFORM_PASSKEY,
    environment,
  };
  if (
    !config.consumerKey ||
    !config.consumerSecret ||
    !config.shortcode ||
    !config.tillNumber ||
    !config.passkey ||
    !["sandbox", "production"].includes(environment) ||
    !/^\d{5,7}$/.test(config.shortcode) ||
    !/^\d{5,7}$/.test(config.tillNumber)
  ) {
    throw Object.assign(new Error("Platform BuyGoods is not configured."), { statusCode: 503 });
  }
  return config;
}

function planFor(kind, tier) {
  if (kind === "subscription") {
    const plan = PLANS[tier];
    if (!plan) throw Object.assign(new Error("Select a valid subscription tier."), { statusCode: 400 });
    return { kind, tier, amount: plan.amount, smsUnits: plan.sms };
  }
  if (kind === "sms_bundle") {
    return { kind, tier: null, amount: SMS_BUNDLE.amount, smsUnits: SMS_BUNDLE.sms };
  }
  throw Object.assign(new Error("Select a valid platform product."), { statusCode: 400 });
}

function callbackUrl(env = process.env) {
  const configured = env.MPESA_PLATFORM_CALLBACK_URL;
  const baseUrl = env.URL || env.DEPLOY_PRIME_URL || "https://main.edupriva.top";
  const value = configured || `${baseUrl.replace(/\/+$/, "")}/.netlify/functions/platform-mpesa-callback`;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw Object.assign(new Error("Platform M-Pesa callback URL is invalid."), { statusCode: 503 });
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
    throw Object.assign(new Error("Platform M-Pesa callback URL must use HTTPS."), { statusCode: 503 });
  }
  return parsed.toString();
}

function getMpesaTimestamp(date = new Date()) {
  return new Date(date.getTime() + (3 * 60 * 60 * 1000))
    .toISOString()
    .slice(0, 19)
    .replace(/\D/g, "");
}

async function findExistingPayment(actor, clientRequestId) {
  const url = tableUrl("edupriva_platform_payments", actor.baseUrl, {
    select: "id,invoice_number,status,checkout_request_id,merchant_request_id",
    client_request_id: `eq.${clientRequestId}`,
    limit: "1",
  });
  const rows = await fetchJson(url, { ...actor, fetchImpl: actor.fetchImpl });
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function createPayment(actor, body) {
  const url = tableUrl("edupriva_platform_payments", actor.baseUrl, {
    select: "id,invoice_number,status,checkout_request_id,merchant_request_id",
  });
  const result = await fetchJson(url, {
    ...actor,
    method: "POST",
    prefer: "return=representation",
    body,
    fetchImpl: actor.fetchImpl,
  });
  if (!Array.isArray(result) || result.length !== 1) {
    throw Object.assign(new Error("Supabase did not create a platform payment record."), { statusCode: 502 });
  }
  return result[0];
}

async function updatePayment(actor, id, fields) {
  const url = tableUrl("edupriva_platform_payments", actor.baseUrl, {
    id: `eq.${id}`,
  });
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fetchJson(url, {
        ...actor,
        method: "PATCH",
        body: fields,
        fetchImpl: actor.fetchImpl,
      });
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function getActiveSubscription(actor, sourceProject, schoolId) {
  const url = tableUrl("edupriva_platform_subscriptions", actor.baseUrl, {
    select: "status,expires_at",
    source_project: `eq.${sourceProject}`,
    school_id: `eq.${schoolId}`,
    status: "eq.active",
    expires_at: `gt.${new Date().toISOString()}`,
    limit: "1",
  });
  const rows = await fetchJson(url, { ...actor, fetchImpl: actor.fetchImpl });
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function sendBuyGoodsStk({ daraja, phone, amount, invoiceNumber, env = process.env, axiosImpl = axios }) {
  const apiBase = daraja.environment === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";
  const tokenResponse = await axiosImpl.get(
    `${apiBase}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${daraja.consumerKey}:${daraja.consumerSecret}`).toString("base64")}`,
      },
      timeout: 15000,
    }
  );
  const accessToken = tokenResponse.data?.access_token;
  if (!accessToken) throw new Error("Safaricom returned no access token.");

  const timestamp = getMpesaTimestamp();
  const password = Buffer.from(
    `${daraja.shortcode}${daraja.passkey}${timestamp}`
  ).toString("base64");
  const result = await axiosImpl.post(
    `${apiBase}/mpesa/stkpush/v1/processrequest`,
    {
      BusinessShortCode: daraja.shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: "CustomerBuyGoodsOnline",
      Amount: amount,
      PartyA: phone,
      PartyB: daraja.tillNumber,
      PhoneNumber: phone,
      CallBackURL: callbackUrl(env),
      AccountReference: invoiceNumber.slice(0, 12),
      TransactionDesc: "EduPriva Platform",
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      timeout: 20000,
    }
  );
  const checkoutRequestId = result.data?.CheckoutRequestID;
  if (!checkoutRequestId) throw new Error("Safaricom returned no checkout reference.");
  return {
    checkoutRequestId,
    merchantRequestId: result.data?.MerchantRequestID || null,
    responseDescription: result.data?.ResponseDescription || "STK prompt sent.",
  };
}

async function handler(event) {
  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { success: false, message: "Method not allowed." });
  }
  let body;
  try {
    body = JSON.parse(event.body || "");
  } catch {
    return jsonResponse(400, { success: false, message: "Invalid JSON body." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { success: false, message: "Invalid request body." });
  }

  const sourceProject = String(body.sourceProject || "");
  const schoolId = String(body.schoolId || "").trim();
  const phone = normalizePhone(body.phoneNumber);
  const clientRequestId = String(body.clientRequestId || "");
  if (!phone || !REQUEST_ID_PATTERN.test(clientRequestId)) {
    return jsonResponse(400, {
      success: false,
      message: "Enter a valid Kenyan phone number and payment request ID.",
    });
  }

  let plan;
  let daraja;
  try {
    plan = planFor(body.paymentKind, body.tier);
    daraja = getDarajaConfig();
    callbackUrl();
  } catch (error) {
    return jsonResponse(error.statusCode || 503, { success: false, message: error.message });
  }

  try {
    const actor = await authorizeSchoolBilling(event, { sourceProject, schoolId });
    const existing = await findExistingPayment(actor, clientRequestId);
    if (existing) {
      return jsonResponse(200, {
        success: true,
        paymentId: existing.id,
        invoiceNumber: existing.invoice_number,
        status: existing.status,
        checkoutRequestID: existing.checkout_request_id,
        merchantRequestID: existing.merchant_request_id,
        duplicate: true,
      });
    }
    if (plan.kind === "sms_bundle" && !(await getActiveSubscription(actor, sourceProject, schoolId))) {
      return jsonResponse(409, {
        success: false,
        message: "An active school subscription is required before buying extra SMS.",
      });
    }

    const invoiceNumber = `EP-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    let payment;
    try {
      payment = await createPayment(actor, {
        source_project: sourceProject,
        school_id: schoolId,
        payment_kind: plan.kind,
        tier: plan.tier,
        sms_units: plan.smsUnits,
        amount_kes: plan.amount,
        phone_number: phone,
        status: "initiating",
        invoice_number: invoiceNumber,
        client_request_id: clientRequestId,
        requested_by: actor.user.id,
      });
    } catch (error) {
      if (error.upstreamStatus === 409) {
        const duplicate = await findExistingPayment(actor, clientRequestId);
        if (duplicate) {
          return jsonResponse(200, {
            success: true,
            paymentId: duplicate.id,
            invoiceNumber: duplicate.invoice_number,
            status: duplicate.status,
            checkoutRequestID: duplicate.checkout_request_id,
            merchantRequestID: duplicate.merchant_request_id,
            duplicate: true,
          });
        }
      }
      throw error;
    }

    let stk;
    try {
      stk = await sendBuyGoodsStk({
        daraja,
        phone,
        amount: plan.amount,
        invoiceNumber,
      });
    } catch (error) {
      const providerStatus = error.response?.status;
      if (providerStatus) {
        await updatePayment(actor, payment.id, {
          status: "failed",
          result_description: "Safaricom did not accept the STK request.",
          updated_at: new Date().toISOString(),
        });
      }
      console.error("[platform-subscription-stk-push] Daraja request failed", {
        status: providerStatus || null,
        code: error.code || null,
      });
      return jsonResponse(providerStatus ? 502 : 202, {
        success: providerStatus ? false : true,
        paymentId: payment.id,
        invoiceNumber,
        status: providerStatus ? "failed" : "initiating",
        message: providerStatus
          ? "Safaricom could not start the payment. Check payment history before retrying."
          : "The request status is uncertain. Check payment history before starting another payment.",
      });
    }

    try {
      await updatePayment(actor, payment.id, {
        status: "pending",
        checkout_request_id: stk.checkoutRequestId,
        merchant_request_id: stk.merchantRequestId,
        updated_at: new Date().toISOString(),
      });
    } catch (error) {
      console.error("[platform-subscription-stk-push] STK accepted but reference persistence failed", {
        paymentId: payment.id,
        checkoutRequestId: stk.checkoutRequestId,
        upstreamStatus: error.upstreamStatus || null,
      });
      return jsonResponse(202, {
        success: true,
        paymentId: payment.id,
        invoiceNumber,
        status: "initiating",
        message: "Safaricom accepted the prompt, but tracking is delayed. Do not retry; contact platform support with this invoice number.",
      });
    }

    return jsonResponse(200, {
      success: true,
      paymentId: payment.id,
      invoiceNumber,
      status: "pending",
      checkoutRequestID: stk.checkoutRequestId,
      merchantRequestID: stk.merchantRequestId,
      message: stk.responseDescription,
    });
  } catch (error) {
    console.error("[platform-subscription-stk-push] Request failed", {
      statusCode: error.statusCode || 500,
      upstreamStatus: error.upstreamStatus || null,
    });
    return jsonResponse(error.statusCode || 500, {
      success: false,
      message: error.message || "Could not start platform payment.",
    });
  }
}

exports.handler = withCors(handler);
exports._test = {
  callbackUrl,
  getMpesaTimestamp,
  getDarajaConfig,
  normalizePhone,
  planFor,
  sendBuyGoodsStk,
};
