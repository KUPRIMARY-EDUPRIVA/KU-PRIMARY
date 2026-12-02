"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  getSchoolSmsProvider,
  setSchoolSmsProvider,
} = require("../../../netlify/functions/_lib/smsProviderSettings");

const env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
};

test("loads a school provider setting from the server-only Supabase relation", async () => {
  let request;
  const provider = await getSchoolSmsProvider({
    schoolId: "school-1",
    env,
    fetchImpl: async (url, options) => {
      request = { url: new URL(url), options };
      return { ok: true, json: async () => [{ provider: "celcom" }] };
    },
  });

  assert.equal(provider, "celcom");
  assert.equal(request.url.pathname, "/rest/v1/sms_provider_settings");
  assert.equal(request.url.searchParams.get("school_id"), "eq.school-1");
  assert.equal(request.options.headers.Authorization, "Bearer test-service-role-key");
});

test("uses the configured default only when a school has no override", async () => {
  const provider = await getSchoolSmsProvider({
    schoolId: "school-1",
    env: { ...env, SMS_DEFAULT_PROVIDER: "africastalking" },
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
  });
  assert.equal(provider, "africastalking");
});

test("rejects unknown provider settings and requires valid Supabase configuration", async () => {
  await assert.rejects(
    getSchoolSmsProvider({
      schoolId: "school-1",
      env,
      fetchImpl: async () => ({ ok: true, json: async () => [{ provider: "unknown" }] }),
    }),
    /must be celcom, africastalking, or local_sim/,
  );
  await assert.rejects(
    getSchoolSmsProvider({ schoolId: "school-1", env: {} }),
    /not configured on the server/,
  );
});

test("updates a provider only through the service-role backend", async () => {
  let request;
  const setting = await setSchoolSmsProvider({
    schoolId: "school-1",
    provider: "local_sim",
    updatedBy: "firebase-uid",
    env,
    fetchImpl: async (url, options) => {
      request = { url: new URL(url), options };
      return {
        ok: true,
        json: async () => [{
          school_id: "school-1",
          provider: "local_sim",
          updated_by: "firebase-uid",
        }],
      };
    },
  });

  assert.equal(setting.provider, "local_sim");
  assert.equal(request.url.searchParams.get("on_conflict"), "school_id");
  assert.equal(request.options.method, "POST");
  assert.deepEqual(JSON.parse(request.options.body), {
    school_id: "school-1",
    provider: "local_sim",
    updated_by: "firebase-uid",
  });
});
