"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const sql = fs.readFileSync(path.join(__dirname, "sms-provider-settings.sql"), "utf8");

test("SMS provider settings keep provider credentials out of the database and clients", () => {
  assert.match(sql, /provider IN \('africastalking', 'celcom', 'local_sim'\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.sms_provider_settings FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.sms_provider_settings TO service_role/);
  assert.doesNotMatch(sql, /\bCREATE POLICY\b/i);
  assert.doesNotMatch(sql, /\b(api_key|apikey|password|token)\b/i);
  assert.match(sql, /REFERENCES public\.firebase_migration_schools \(school_id\)/);
});

test("SMS settings migration preflights Phase 5A and fails rather than overwriting", () => {
  assert.match(sql, /phase5_shared_tenant_schema_version/);
  assert.match(sql, /phase5_sms_provider_settings_version/);
  assert.match(sql, /to_regclass\('public\.sms_provider_settings'\) IS NOT NULL/);
  assert.match(sql.trimEnd(), /COMMIT;$/);
});
