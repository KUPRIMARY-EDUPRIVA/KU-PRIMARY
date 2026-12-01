"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  validateNumbers,
  sendWithCelcom,
  sendWithAfricaTalking,
} = require("./smsProviders");

test("normalizes Kenyan numbers and rejects invalid batches", () => {
  assert.deepEqual(validateNumbers(["0712345678", "+254712345678"]), ["254712345678"]);
  assert.throws(() => validateNumbers(["not-a-phone"]), /valid Kenyan phone numbers/);
  assert.throws(() => validateNumbers([]), /valid Kenyan phone numbers/);
});

test("Celcom uses the documented bulk REST contract and maps per-recipient results", async () => {
  let request;
  const result = await sendWithCelcom({
    numbers: ["0712345678", "0723456789"],
    message: "School update",
    env: {
      CELCOM_SMS_API_KEY: "test-key",
      CELCOM_SMS_PARTNER_ID: "partner",
      CELCOM_SMS_SHORTCODE: "SCHOOL",
    },
    fetchImpl: async (url, options) => {
      request = { url: String(url), options, body: JSON.parse(options.body) };
      return {
        ok: true,
        json: async () => ({
          responses: [
            { mobile: "254712345678", "respose-code": 200, messageid: "m1" },
            { mobile: "254723456789", "respose-code": 400, "response-description": "Rejected" },
          ],
        }),
      };
    },
  });

  assert.equal(request.url, "https://isms.celcomafrica.com/api/services/sendbulk");
  assert.equal(request.body.count, 2);
  assert.equal(request.body.smslist[0].partnerID, "partner");
  assert.equal(request.body.smslist[0].mobile, "254712345678");
  assert.equal(result.results[0].success, true);
  assert.equal(result.results[0].messageId, "m1");
  assert.equal(result.results[1].error, "Rejected");
});

test("Africa's Talking uses server credentials and returns recipient-level results", async () => {
  let request;
  const result = await sendWithAfricaTalking({
    numbers: ["0712345678"],
    message: "School update",
    env: { AT_API_KEY: "test-key", AT_USERNAME: "edupriva", AT_SENDER_ID: "SCHOOL" },
    fetchImpl: async (url, options) => {
      request = { url: String(url), options, body: new URLSearchParams(options.body) };
      return {
        ok: true,
        json: async () => ({
          SMSMessageData: {
            Recipients: [{ statusCode: 101, messageId: "at-1", status: "Sent" }],
          },
        }),
      };
    },
  });

  assert.equal(request.url, "https://api.africastalking.com/version1/messaging");
  assert.equal(request.options.headers.apiKey, "test-key");
  assert.equal(request.body.get("to"), "254712345678");
  assert.equal(request.body.get("from"), "SCHOOL");
  assert.equal(result.results[0].success, true);
  assert.equal(result.results[0].messageId, "at-1");
});
