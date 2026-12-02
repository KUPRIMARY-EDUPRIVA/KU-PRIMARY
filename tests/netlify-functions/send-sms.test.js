"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("../../netlify/functions/send-sms");

const event = (body) => ({
  httpMethod: "POST",
  headers: { authorization: "Bearer test-token" },
  body: JSON.stringify(body),
});

function dependencies(overrides = {}) {
  const calls = { reserved: [], released: [], sent: [] };
  return {
    calls,
    authorizeSchoolSms: async () => ({
      user: { id: "auth-1" },
      role: "admin",
      schoolId: "school-1",
    }),
    requireAuth: async () => ({ uid: "firebase-1", role: "admin", schoolId: "school-1" }),
    getSchoolSmsProvider: async () => "celcom",
    reserveSms: async (request) => {
      calls.reserved.push(request);
      return {
        status: "reserved",
        period_started_at: "2026-12-01T00:00:00Z",
        remaining: 8,
      };
    },
    releaseSms: async (request) => {
      calls.released.push(request);
      return { status: "released", remaining: 9 };
    },
    sendWithCelcom: async (request) => {
      calls.sent.push(request);
      return {
        success: true,
        results: [
          { number: "254712345678", success: true },
          { number: "254722345678", success: false },
        ],
      };
    },
    sendWithAfricaTalking: async () => ({ success: false, results: [] }),
    ...overrides,
  };
}

test("reserves segments atomically and refunds rejected recipient SMS units", async () => {
  const deps = dependencies();
  const response = await _test.handleSendSms(event({
    schoolId: "school-1",
    numbers: ["0712345678", "0722345678"],
    message: "Parent notice",
  }), deps);
  const data = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(deps.calls.reserved, [{ schoolId: "school-1", units: 2 }]);
  assert.equal(deps.calls.released[0].units, 1);
  assert.equal(deps.calls.released[0].periodStartedAt, "2026-12-01T00:00:00Z");
  assert.equal(data.smsBilling.unitsCharged, 1);
  assert.equal(data.smsBilling.remaining, 9);
});

test("reserves and charges segments per personalized recipient message", async () => {
  let sentDeliveries;
  const deps = dependencies({
    sendWithCelcom: async ({ deliveries }) => {
      sentDeliveries = deliveries;
      return {
        success: true,
        results: deliveries.map((delivery, index) => ({
          number: delivery.number,
          success: index === 0,
        })),
      };
    },
  });
  const messages = [
    { number: "0712345678", message: "a".repeat(160) },
    { number: "0722345678", message: "b".repeat(161) },
  ];
  const response = await _test.handleSendSms(event({
    schoolId: "school-1",
    messages,
  }), deps);
  const data = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(deps.calls.reserved[0].units, 3);
  assert.deepEqual(sentDeliveries, [
    { number: "254712345678", message: "a".repeat(160) },
    { number: "254722345678", message: "b".repeat(161) },
  ]);
  assert.equal(deps.calls.released[0].units, 2);
  assert.equal(data.smsBilling.unitsCharged, 1);
});

test("blocks sends before provider dispatch when the subscription has no remaining quota", async () => {
  const deps = dependencies({
    reserveSms: async () => ({ status: "insufficient_sms", remaining: 0 }),
  });
  const response = await _test.handleSendSms(event({
    schoolId: "school-1",
    phoneNumber: "0712345678",
    message: "Parent notice",
  }), deps);

  assert.equal(response.statusCode, 402);
  assert.equal(deps.calls.sent.length, 0);
  assert.equal(JSON.parse(response.body).code, "sms_quota_exceeded");
});

test("does not consume platform quota for local SIM SMS", async () => {
  const deps = dependencies({
    getSchoolSmsProvider: async () => "local_sim",
  });
  const response = await _test.handleSendSms(event({
    schoolId: "school-1",
    phoneNumber: "0712345678",
    message: "Parent notice",
  }), deps);

  assert.equal(response.statusCode, 409);
  assert.equal(deps.calls.reserved.length, 0);
  assert.equal(deps.calls.sent.length, 0);
});

test("refunds reserved units when the provider definitively fails", async () => {
  const deps = dependencies({
    sendWithCelcom: async () => {
      throw Object.assign(new Error("provider rejected request"), { statusCode: 502 });
    },
  });
  const response = await _test.handleSendSms(event({
    schoolId: "school-1",
    phoneNumber: "0712345678",
    message: "Parent notice",
  }), deps);

  assert.equal(response.statusCode, 502);
  assert.equal(deps.calls.released[0].units, 1);
});
