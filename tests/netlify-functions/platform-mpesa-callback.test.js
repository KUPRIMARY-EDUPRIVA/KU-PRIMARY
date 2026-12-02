const assert = require("node:assert/strict");
const test = require("node:test");
const { _test, handler } = require("../../netlify/functions/platform-mpesa-callback");

test("reads callback metadata without treating absent values as successful", () => {
  const items = [
    { Name: "Amount", Value: 8500 },
    { Name: "MpesaReceiptNumber", Value: "QAB123" },
  ];
  assert.equal(_test.callbackValue(items, "Amount"), 8500);
  assert.equal(_test.callbackValue(items, "PhoneNumber"), null);
});

test("parses Daraja transaction date in East Africa time", () => {
  assert.equal(
    _test.parseTransactionDate("20261201120530"),
    "2026-12-01T09:05:30.000Z",
  );
  assert.equal(_test.parseTransactionDate("invalid"), null);
});

test("asks Safaricom to retry callbacks whose checkout reference is not persisted yet", async () => {
  const originalFetch = global.fetch;
  const originalEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    MPESA_ALLOWED_IPS: process.env.MPESA_ALLOWED_IPS,
    MPESA_CALLBACK_USER: process.env.MPESA_CALLBACK_USER,
    MPESA_CALLBACK_PASS: process.env.MPESA_CALLBACK_PASS,
  };
  process.env.SUPABASE_URL = "https://school-project.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test-key";
  process.env.MPESA_ALLOWED_IPS = "";
  process.env.MPESA_CALLBACK_USER = "callback-user";
  process.env.MPESA_CALLBACK_PASS = "callback-pass";
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ status: "not_found" }),
  });

  try {
    const response = await handler({
      httpMethod: "POST",
      headers: {
        authorization: `Basic ${Buffer.from("callback-user:callback-pass").toString("base64")}`,
      },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            CheckoutRequestID: "ws_CO_test",
            ResultCode: 0,
            ResultDesc: "Success",
          },
        },
      }),
    });
    assert.equal(response.statusCode, 500);
  } finally {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

