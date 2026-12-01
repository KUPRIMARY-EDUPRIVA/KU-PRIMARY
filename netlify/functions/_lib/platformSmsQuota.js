"use strict";

const { fetchJson, getSupabaseConfig } = require("./platformBilling");

const GSM_BASIC_CHARACTERS = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM_EXTENSION_CHARACTERS = new Set("\f^{}\\[~]|€");

function countSmsSegments(message) {
  const text = String(message || "");
  const isGsm = [...text].every((character) =>
    GSM_BASIC_CHARACTERS.has(character) || GSM_EXTENSION_CHARACTERS.has(character)
  );
  if (!text) return 0;
  if (!isGsm) return text.length <= 70 ? 1 : Math.ceil(text.length / 67);

  const septets = [...text].reduce(
    (total, character) => total + (GSM_EXTENSION_CHARACTERS.has(character) ? 2 : 1),
    0,
  );
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

async function callQuotaRpc(name, body, {
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const config = getSupabaseConfig(env);
  const result = await fetchJson(
    new URL(`/rest/v1/rpc/${name}`, config.baseUrl),
    {
      ...config,
      method: "POST",
      body,
      fetchImpl,
    },
  );
  if (!result || typeof result !== "object" || typeof result.status !== "string") {
    throw Object.assign(new Error("Supabase returned an invalid SMS quota response."), {
      statusCode: 502,
    });
  }
  return result;
}

function reserveSms({ schoolId, units, ...options }) {
  if (!schoolId || !Number.isInteger(units) || units < 1) {
    throw Object.assign(new Error("A school and positive SMS quota reservation are required."), {
      statusCode: 400,
    });
  }
  return callQuotaRpc("edupriva_reserve_platform_sms", {
    p_school_id: schoolId,
    p_units: units,
  }, options);
}

function releaseSms({ schoolId, units, periodStartedAt, ...options }) {
  if (!schoolId || !Number.isInteger(units) || units < 1 || !periodStartedAt) {
    throw Object.assign(new Error("A school, period, and positive SMS quota release are required."), {
      statusCode: 400,
    });
  }
  return callQuotaRpc("edupriva_release_platform_sms", {
    p_school_id: schoolId,
    p_units: units,
    p_period_started_at: periodStartedAt,
  }, options);
}

module.exports = {
  countSmsSegments,
  releaseSms,
  reserveSms,
};
