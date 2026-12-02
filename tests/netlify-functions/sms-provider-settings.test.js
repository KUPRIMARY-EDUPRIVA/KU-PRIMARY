"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("../../netlify/functions/sms-provider-settings");

test("school staff can read only their active SMS provider", async () => {
  const requested = [];
  const response = await _test.handleGetProvider({
    queryStringParameters: { schoolId: "school-1" },
  }, {
    authorizeSchoolSms: async (_event, { schoolId }) => ({
      role: "school_admin",
      schoolId,
    }),
    getSchoolSmsProvider: async ({ schoolId }) => {
      requested.push(schoolId);
      return "celcom";
    },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { success: true, provider: "celcom" });
  assert.deepEqual(requested, ["school-1"]);
});

test("school provider lookup rejects cross-school requests without querying settings", async () => {
  let queried = false;
  const response = await _test.handleGetProvider({
    queryStringParameters: { schoolId: "school-2" },
  }, {
    authorizeSchoolSms: async () => ({ role: "admin", schoolId: "school-1" }),
    getSchoolSmsProvider: async () => {
      queried = true;
      return "celcom";
    },
  });

  assert.equal(response.statusCode, 403);
  assert.equal(queried, false);
});

test("school provider lookup allows legacy auth only after Supabase returns 401", async () => {
  const response = await _test.handleGetProvider({
    queryStringParameters: { schoolId: "school-1" },
  }, {
    authorizeSchoolSms: async () => {
      throw Object.assign(new Error("Missing Supabase session"), { statusCode: 401 });
    },
    requireAuth: async () => ({ role: "admin", schoolId: "school-1" }),
    getSchoolSmsProvider: async () => "africastalking",
  });

  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).provider, "africastalking");
});

test("only platform-admin authorized requests can switch the school provider", async () => {
  let update;
  const response = await _test.handleProviderSettings({
    httpMethod: "POST",
    body: JSON.stringify({ schoolId: "school-1", provider: "celcom" }),
  }, {
    authorizePlatformAdmin: async () => ({ uid: "platform-admin-1" }),
    setSchoolSmsProvider: async (settings) => {
      update = settings;
      return { school_id: settings.schoolId, provider: settings.provider };
    },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(update, {
    schoolId: "school-1",
    provider: "celcom",
    updatedBy: "platform-admin-1",
  });
});
