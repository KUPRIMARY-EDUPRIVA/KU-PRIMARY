const SCHOOL_BILLING_ROLES = new Set([
  "admin",
  "user",
  "school-admin",
  "principal",
  "headteacher",
]);

function getSupabaseConfig(env = process.env) {
  let baseUrl;
  try {
    const parsed = new URL(env.SUPABASE_URL);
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
    throw Object.assign(new Error("Platform billing is not configured."), { statusCode: 503 });
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY || /\s/.test(env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw Object.assign(new Error("Platform billing is not configured."), { statusCode: 503 });
  }
  return { baseUrl, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY };
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function bearerToken(event) {
  const header = event.headers?.authorization || event.headers?.Authorization || "";
  return /^Bearer\s+(\S+)$/i.exec(header)?.[1] || null;
}

async function fetchJson(url, {
  serviceRoleKey,
  token = serviceRoleKey,
  method = "GET",
  body,
  prefer,
  fetchImpl = fetch,
} = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(prefer ? { Prefer: prefer } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw Object.assign(new Error("Could not reach Supabase for platform billing."), { statusCode: 503 });
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw Object.assign(new Error("Supabase returned an invalid platform billing response."), {
        statusCode: 502,
      });
    }
  }
  if (!response.ok) {
    throw Object.assign(new Error("Supabase platform billing request failed."), {
      statusCode: response.status >= 500 ? 503 : 502,
      upstreamStatus: response.status,
    });
  }
  return data;
}

async function authorizeSchoolBilling(event, {
  sourceProject,
  schoolId,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  if (!["ku", "kiwanja"].includes(sourceProject) || typeof schoolId !== "string" || !schoolId.trim()) {
    throw Object.assign(new Error("Select a valid school."), { statusCode: 400 });
  }
  const token = bearerToken(event);
  if (!token) {
    throw Object.assign(new Error("A valid Supabase access token is required."), { statusCode: 401 });
  }
  const config = getSupabaseConfig(env);
  const user = await fetchJson(new URL("/auth/v1/user", config.baseUrl), {
    ...config,
    token,
    fetchImpl,
  });
  if (!user?.id) {
    throw Object.assign(new Error("Supabase returned an invalid user session."), { statusCode: 401 });
  }

  const membershipsUrl = new URL("/rest/v1/edupriva_user_tenant_memberships", config.baseUrl);
  membershipsUrl.searchParams.set("select", "source_project,school_id,role");
  membershipsUrl.searchParams.set("auth_user_id", `eq.${user.id}`);
  const [schoolMemberships, adminMemberships] = await Promise.all([
    fetchJson(membershipsUrl, { ...config, fetchImpl }),
    (() => {
      const url = new URL("/rest/v1/edupriva_platform_admin_memberships", config.baseUrl);
      url.searchParams.set("select", "source_project");
      url.searchParams.set("auth_user_id", `eq.${user.id}`);
      return fetchJson(url, { ...config, fetchImpl });
    })(),
  ]);
  if (!Array.isArray(schoolMemberships) || !Array.isArray(adminMemberships)) {
    throw Object.assign(new Error("Supabase returned invalid school membership data."), { statusCode: 502 });
  }

  const platformAdmin = adminMemberships.some((membership) =>
    membership.source_project === sourceProject
  );
  const schoolMembership = schoolMemberships.find((membership) =>
    membership.source_project === sourceProject
    && membership.school_id === schoolId
    && SCHOOL_BILLING_ROLES.has(String(membership.role || "").trim().toLowerCase().replace(/[\s_]+/g, "-"))
  );
  if (!platformAdmin && !schoolMembership) {
    throw Object.assign(new Error("You are not authorized to manage billing for this school."), {
      statusCode: 403,
    });
  }

  return { ...config, user, platformAdmin, schoolMembership, fetchImpl };
}

function tableUrl(table, baseUrl, filters = {}) {
  const url = new URL(`/rest/v1/${table}`, baseUrl);
  for (const [key, value] of Object.entries(filters)) {
    url.searchParams.set(key, value);
  }
  return url;
}

module.exports = {
  SCHOOL_BILLING_ROLES,
  authorizeSchoolBilling,
  bearerToken,
  fetchJson,
  getSupabaseConfig,
  jsonResponse,
  tableUrl,
};
