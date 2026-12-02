"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  countSmsSegments,
  releaseSms,
  reserveSms,
} = require("../../../netlify/functions/_lib/platformSmsQuota");

const env = {
  SUPABASE_URL: "https://school-project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
};

test("SMS segments account for GSM extension characters and UCS-2 encoding", () => {
  assert.equal(countSmsSegments("a".repeat(160)), 1);
  assert.equal(countSmsSegments("a".repeat(161)), 2);
  assert.equal(countSmsSegments("^".repeat(81)), 2);
  assert.equal(countSmsSegments("🙂".repeat(36)), 2);
  assert.equal(countSmsSegments(""), 0);
});

test("quota reservations and refunds call only the service RPCs with validated amounts", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    const result = calls.length === 1
      ? { status: "reserved", period_started_at: "2026-12-01T00:00:00Z", remaining: 990 }
      : { status: "released", remaining: 1000 };
    return { ok: true, status: 200, text: async () => JSON.stringify(result) };
  };

  const reservation = await reserveSms({
    schoolId: "school-1",
    units: 10,
    env,
    fetchImpl,
  });
  const release = await releaseSms({
    schoolId: "school-1",
    units: 10,
    periodStartedAt: reservation.period_started_at,
    env,
    fetchImpl,
  });

  assert.equal(reservation.remaining, 990);
  assert.equal(release.remaining, 1000);
  assert.match(calls[0].url, /rpc\/edupriva_reserve_platform_sms$/);
  assert.match(calls[1].url, /rpc\/edupriva_release_platform_sms$/);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    p_school_id: "school-1",
    p_units: 10,
  });
});
