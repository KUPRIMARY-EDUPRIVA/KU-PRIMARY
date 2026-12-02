const assert = require("node:assert/strict");
const test = require("node:test");
const {
  _test,
  handler,
} = require("../../netlify/functions/platform-subscription-stk-push");
const { authorizeSchoolBilling } = require("../../netlify/functions/_lib/platformBilling");

const requestId = "c1583afe-1674-4f4a-9b35-949ec00883c2";
const billingEnv = {
  SUPABASE_URL: "https://school-project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
};

test("Buy Goods input validation normalizes Kenyan numbers and ignores client-supplied prices", () => {
  assert.equal(_test.normalizePhone("+254 712-345-678"), "254712345678");
  assert.equal(_test.normalizePhone("0712345678"), "254712345678");
  assert.equal(_test.normalizePhone("1234"), null);
  assert.deepEqual(_test.planFor("subscription", "standard"), {
    kind: "subscription",
    tier: "standard",
    amount: 8500,
    smsUnits: 1000,
  });
  assert.deepEqual(_test.planFor("subscription", "premium"), {
    kind: "subscription",
    tier: "premium",
    amount: 15000,
    smsUnits: 2500,
  });
  assert.deepEqual(_test.planFor("subscription", "enterprise"), {
    kind: "subscription",
    tier: "enterprise",
    amount: 25000,
    smsUnits: 5000,
  });
  assert.deepEqual(_test.planFor("sms_bundle"), {
    kind: "sms_bundle",
    tier: null,
    amount: 500,
    smsUnits: 1000,
  });
  assert.throws(() => _test.planFor("subscription", "free"), /valid subscription tier/);
});

test("Daraja credentials require a separate platform Buy Goods till", () => {
  assert.throws(() => _test.getDarajaConfig({}), /not configured/);
  const config = _test.getDarajaConfig({
    MPESA_PLATFORM_CONSUMER_KEY: "key",
    MPESA_PLATFORM_CONSUMER_SECRET: "secret",
    MPESA_PLATFORM_SHORTCODE: "123456",
    MPESA_PLATFORM_TILL_NUMBER: "654321",
    MPESA_PLATFORM_PASSKEY: "passkey",
  });
  assert.equal(config.tillNumber, "654321");
  assert.equal(config.environment, "sandbox");
});

test("Daraja timestamps use East Africa time", () => {
  assert.equal(
    _test.getMpesaTimestamp(new Date("2026-12-01T09:05:30.000Z")),
    "20261201120530",
  );
});

test("STK request uses CustomerBuyGoodsOnline and the configured platform Till", async () => {
  const calls = [];
  const axiosImpl = {
    get: async () => ({ data: { access_token: "token" } }),
    post: async (_url, payload) => {
      calls.push(payload);
      return { data: { CheckoutRequestID: "ws_CO_test", MerchantRequestID: "merchant-1" } };
    },
  };
  const stk = await _test.sendBuyGoodsStk({
    daraja: {
      environment: "sandbox",
      consumerKey: "key",
      consumerSecret: "secret",
      shortcode: "123456",
      tillNumber: "654321",
      passkey: "passkey",
    },
    phone: "254712345678",
    amount: 8500,
    invoiceNumber: "EP-20261201-ABC123",
    env: { MPESA_PLATFORM_CALLBACK_URL: "https://billing.example.test/callback" },
    axiosImpl,
  });
  assert.equal(stk.checkoutRequestId, "ws_CO_test");
  assert.equal(calls[0].TransactionType, "CustomerBuyGoodsOnline");
  assert.equal(calls[0].BusinessShortCode, "123456");
  assert.equal(calls[0].PartyB, "654321");
  assert.equal(calls[0].Amount, 8500);
  assert.equal(calls[0].CallBackURL, "https://billing.example.test/callback");
});

test("billing access requires a matching school-admin or platform-admin membership", async () => {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push({ url: String(url), options });
    const data = String(url).includes("/auth/v1/user")
      ? { id: "auth-1" }
      : String(url).includes("edupriva_user_tenant_memberships")
        ? [{ source_project: "ku", school_id: "school-1", role: "admin" }]
        : [];
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const actor = await authorizeSchoolBilling({
    httpMethod: "POST",
    headers: { authorization: "Bearer user-token" },
  }, {
    sourceProject: "ku",
    schoolId: "school-1",
    env: billingEnv,
    fetchImpl,
  });
  assert.equal(actor.user.id, "auth-1");
  assert.equal(actor.schoolMembership.role, "admin");
  assert.equal(urls.length, 3);
  assert.ok(urls[0].options.headers.Authorization.includes("user-token"));

  await assert.rejects(authorizeSchoolBilling({
    httpMethod: "POST",
    headers: { authorization: "Bearer user-token" },
  }, {
    sourceProject: "kiwanja",
    schoolId: "school-1",
    env: billingEnv,
    fetchImpl,
  }), { statusCode: 403 });
});

test("invalid inputs are rejected before reaching the Supabase or Daraja services", async () => {
  const response = await handler({
    httpMethod: "POST",
    headers: {},
    body: JSON.stringify({
      sourceProject: "ku",
      schoolId: "school-1",
      phoneNumber: "bad",
      paymentKind: "subscription",
      tier: "standard",
      clientRequestId: requestId,
    }),
  });
  assert.equal(response.statusCode, 400);
});

