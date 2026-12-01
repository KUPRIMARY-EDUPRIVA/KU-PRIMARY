"use strict";

const SETTINGS_TABLE = "sms_provider_settings";
const PROVIDERS = new Set(["africastalking", "celcom", "local_sim"]);

function getSupabaseServerConfig(env = process.env) {
  let supabaseUrl;
  try {
    supabaseUrl = new URL(env.SUPABASE_URL);
  } catch {
    throw Object.assign(new Error("Supabase SMS settings are not configured on the server."), {
      statusCode: 503,
    });
  }
  if (
    supabaseUrl.protocol !== "https:" ||
    supabaseUrl.pathname !== "/" ||
    supabaseUrl.username ||
    supabaseUrl.password ||
    supabaseUrl.search ||
    supabaseUrl.hash ||
    !env.SUPABASE_SERVICE_ROLE_KEY ||
    /\s/.test(env.SUPABASE_SERVICE_ROLE_KEY)
  ) {
    throw Object.assign(new Error("Supabase SMS settings are not configured on the server."), {
      statusCode: 503,
    });
  }
  return {
    baseUrl: supabaseUrl.origin,
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
  };
}

function assertProvider(provider) {
  if (!PROVIDERS.has(provider)) {
    throw Object.assign(new Error("SMS provider must be celcom, africastalking, or local_sim."), {
      statusCode: 400,
    });
  }
}

async function supabaseRequest({
  method,
  schoolId,
  provider,
  updatedBy,
  env,
  fetchImpl,
}) {
  const { baseUrl, serviceRoleKey } = getSupabaseServerConfig(env);
  const endpoint = new URL(`/rest/v1/${SETTINGS_TABLE}`, baseUrl);
  endpoint.searchParams.set("select", "school_id,provider,updated_at,updated_by");
  if (method === "GET") endpoint.searchParams.set("school_id", `eq.${schoolId}`);
  if (method === "POST") endpoint.searchParams.set("on_conflict", "school_id");

  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    "Content-Type": "application/json",
  };
  if (method === "POST") headers.Prefer = "resolution=merge-duplicates,return=representation";

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method,
      headers,
      ...(method === "POST"
        ? { body: JSON.stringify({ school_id: schoolId, provider, updated_by: updatedBy }) }
        : {}),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error("Could not reach Supabase SMS settings."), { statusCode: 503 });
  }

  if (!response.ok) {
    const statusCode = response.status === 404 ? 503 : 502;
    throw Object.assign(
      new Error(
        response.status === 404
          ? "Supabase SMS settings schema is not applied."
          : `Supabase SMS settings request failed with HTTP ${response.status}.`,
      ),
      { statusCode },
    );
  }
  try {
    return await response.json();
  } catch {
    throw Object.assign(new Error("Supabase returned an invalid SMS settings response."), {
      statusCode: 502,
    });
  }
}

async function getSchoolSmsProvider({
  schoolId,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!schoolId) throw Object.assign(new Error("School membership is required."), { statusCode: 403 });
  const rows = await supabaseRequest({ method: "GET", schoolId, env, fetchImpl });
  if (!Array.isArray(rows) || rows.length > 1) {
    throw Object.assign(new Error("School SMS provider settings are invalid."), { statusCode: 502 });
  }
  const provider = rows[0]?.provider || env.SMS_DEFAULT_PROVIDER || "africastalking";
  assertProvider(provider);
  return provider;
}

async function setSchoolSmsProvider({
  schoolId,
  provider,
  updatedBy,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!schoolId) throw Object.assign(new Error("A school ID is required."), { statusCode: 400 });
  assertProvider(provider);
  if (!updatedBy) throw Object.assign(new Error("The acting administrator is required."), { statusCode: 400 });
  const rows = await supabaseRequest({
    method: "POST",
    schoolId,
    provider,
    updatedBy,
    env,
    fetchImpl,
  });
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw Object.assign(new Error("Supabase did not confirm the SMS provider setting."), {
      statusCode: 502,
    });
  }
  return rows[0];
}

module.exports = {
  PROVIDERS,
  getSchoolSmsProvider,
  setSchoolSmsProvider,
};
