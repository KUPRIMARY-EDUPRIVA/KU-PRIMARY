"use strict";

const CELCOM_DEFAULT_URL = "https://isms.celcomafrica.com/api/services/sendbulk";
const AFRICAS_TALKING_URL = "https://api.africastalking.com/version1/messaging";
const PHONE_PATTERN = /^(?:(?:\+?254)|0)?[17]\d{8}$/;

function providerError(message, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("254")) return digits;
  if (digits.startsWith("0")) return `254${digits.slice(1)}`;
  if (digits.length === 9) return `254${digits}`;
  return digits;
}

function validateNumbers(numbers) {
  if (
    !Array.isArray(numbers) ||
    numbers.length < 1 ||
    numbers.length > 30 ||
    numbers.some((number) => !PHONE_PATTERN.test(String(number || "").replace(/[\s()-]/g, "")))
  ) {
    throw Object.assign(new Error("Provide 1 to 30 valid Kenyan phone numbers."), { statusCode: 400 });
  }
  return [...new Set(numbers.map(normalizePhone))];
}

function validateMessage(message) {
  const value = typeof message === "string" ? message.trim() : "";
  if (!value || value.length > 1600) {
    throw Object.assign(new Error("Message must contain 1 to 1,600 characters."), { statusCode: 400 });
  }
  return value;
}

async function readJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    throw providerError("SMS provider returned an invalid response.");
  }
}

function celcomResultRows(data, numbers) {
  const responses = Array.isArray(data?.responses) ? data.responses : [];
  const remaining = [...responses];
  return numbers.map((number, index) => {
    const numberIndex = remaining.findIndex(
      (item) => normalizePhone(item?.mobile) === number,
    );
    const item = numberIndex >= 0 ? remaining.splice(numberIndex, 1)[0] : responses[index];
    const code = Number(item?.["respose-code"] ?? item?.["response-code"] ?? item?.responseCode);
    const success = code === 200;
    return {
      number,
      success,
      ...(success
        ? { messageId: item?.messageid }
        : { error: item?.["response-description"] || "Celcom did not confirm delivery." }),
    };
  });
}

async function sendWithCelcom({ numbers, message, env = process.env, fetchImpl = fetch }) {
  if (!env.CELCOM_SMS_API_KEY || !env.CELCOM_SMS_PARTNER_ID || !env.CELCOM_SMS_SHORTCODE) {
    throw providerError("Celcom SMS is not configured on the server.", 503);
  }
  const recipients = validateNumbers(numbers);
  const text = validateMessage(message);
  const apiUrl = env.CELCOM_SMS_API_URL || CELCOM_DEFAULT_URL;
  let endpoint;
  try {
    endpoint = new URL(apiUrl);
  } catch {
    throw providerError("Celcom SMS endpoint is invalid.", 503);
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw providerError("Celcom SMS endpoint must be a credential-free HTTPS URL.", 503);
  }

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        count: recipients.length,
        smslist: recipients.map((mobile, index) => ({
          partnerID: env.CELCOM_SMS_PARTNER_ID,
          apikey: env.CELCOM_SMS_API_KEY,
          pass_type: "plain",
          clientsmsid: `edupriva-${Date.now()}-${index}`,
          mobile,
          message: text,
          shortcode: env.CELCOM_SMS_SHORTCODE,
        })),
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw providerError("Could not reach Celcom SMS.");
  }

  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw providerError(`Celcom SMS request failed with HTTP ${response.status}.`);
  }
  const results = celcomResultRows(data, recipients);
  return {
    success: results.some((result) => result.success),
    results,
    error: results.every((result) => !result.success)
      ? "Celcom did not accept any messages."
      : undefined,
  };
}

async function sendWithAfricaTalking({ numbers, message, env = process.env, fetchImpl = fetch }) {
  if (!env.AT_API_KEY || !env.AT_USERNAME) {
    throw providerError("Africa's Talking SMS is not configured on the server.", 503);
  }
  const recipients = validateNumbers(numbers);
  const text = validateMessage(message);
  let response;
  try {
    response = await fetchImpl(AFRICAS_TALKING_URL, {
      method: "POST",
      headers: {
        apiKey: env.AT_API_KEY,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        username: env.AT_USERNAME,
        to: recipients.join(","),
        message: text,
        ...(env.AT_SENDER_ID ? { from: env.AT_SENDER_ID } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw providerError("Could not reach Africa's Talking SMS.");
  }

  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw providerError(`Africa's Talking SMS request failed with HTTP ${response.status}.`);
  }
  const recipientRows = data?.SMSMessageData?.Recipients || [];
  const results = recipients.map((number, index) => {
    const item = recipientRows[index];
    const success = Boolean(item) && [100, 101, 102].includes(Number(item.statusCode));
    return {
      number,
      success,
      ...(success
        ? { messageId: item.messageId }
        : { error: item?.status || "Africa's Talking did not confirm delivery." }),
    };
  });
  return {
    success: results.some((result) => result.success),
    results,
    error: results.every((result) => !result.success)
      ? data?.SMSMessageData?.Message || "Africa's Talking did not accept any messages."
      : undefined,
  };
}

module.exports = {
  validateNumbers,
  validateMessage,
  sendWithCelcom,
  sendWithAfricaTalking,
};
