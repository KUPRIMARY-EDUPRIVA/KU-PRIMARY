"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { authorizePlatformAdmin } = require("../../../netlify/functions/_lib/platformBilling");

const env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
};

test("platform provider changes require a Supabase platform-admin membership", async () => {
  const requests = [];
  const actor = await authorizePlatformAdmin({
    headers: { authorization: "Bearer user-access-token" },
  }, {
    env,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      const body = requests.length === 1
        ? { id: "auth-user-1" }
        : [{ source_project: "ku" }];
      return { ok: true, text: async () => JSON.stringify(body) };
    },
  });

  assert.equal(actor.uid, "auth-user-1");
  assert.equal(requests[0].options.headers.Authorization, "Bearer user-access-token");
  assert.equal(requests[1].url.pathname, "/rest/v1/edupriva_platform_admin_memberships");
  assert.equal(requests[1].url.searchParams.get("auth_user_id"), "eq.auth-user-1");
  assert.equal(requests[1].options.headers.Authorization, `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
});

test("a valid Supabase user without platform-admin membership cannot switch providers", async () => {
  await assert.rejects(
    authorizePlatformAdmin({
      headers: { authorization: "Bearer user-access-token" },
    }, {
      env,
      fetchImpl: async (url) => ({
        ok: true,
        text: async () => JSON.stringify(
          new URL(url).pathname === "/auth/v1/user" ? { id: "school-user" } : []
        ),
      }),
    }),
    { statusCode: 403 },
  );
});
