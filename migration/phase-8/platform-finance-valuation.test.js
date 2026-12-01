const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");

const sql = readFileSync(join(__dirname, "platform-finance-valuation.sql"), "utf8");

test("Phase 8 requires the clean schema and safely seeds source-scoped platform admins", () => {
  assert.match(sql, /phase6_clean_schema_version/);
  assert.match(sql, /edupriva_platform_admin_memberships \(auth_user_id, source_project\)/);
  assert.match(sql, /JOIN public\.edupriva_auth_user_map AS auth_map/);
  assert.match(sql, /app_user\.document ->> 'isPlatformAdmin'/);
});

test("company financials and valuation history are only readable by platform admins", () => {
  assert.match(sql, /CREATE FUNCTION edupriva_private\.is_platform_admin\(\)/);
  assert.match(sql, /company_financials_platform_admin_read[\s\S]*?USING \(edupriva_private\.is_platform_admin\(\)\)/);
  assert.match(sql, /valuation_history_platform_admin_read[\s\S]*?USING \(edupriva_private\.is_platform_admin\(\)\)/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.edupriva_company_financials TO authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE[\s\S]*?FROM anon/);
});

test("platform payment rows are school-scoped and clients cannot change payment outcomes", () => {
  assert.match(sql, /platform_payments_authorized_read[\s\S]*?has_school_access/);
  assert.match(sql, /GRANT SELECT ON TABLE[\s\S]*?edupriva_platform_payments[\s\S]*?TO authenticated/);
  assert.match(sql, /GRANT ALL ON TABLE[\s\S]*?edupriva_platform_payments[\s\S]*?TO service_role/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.edupriva_apply_platform_payment[\s\S]*?FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.edupriva_apply_platform_payment[\s\S]*?TO service_role/);
});

test("payment finalization is idempotent and grants plan or SMS quota only after verified success", () => {
  assert.match(sql, /IF payment\.status = 'paid' THEN[\s\S]*?'duplicate', true/);
  assert.match(sql, /IF p_amount IS NULL OR p_amount <> payment\.amount_kes/);
  assert.match(sql, /paid_time \+ interval '100 days'/);
  assert.match(sql, /WHEN 'standard' THEN 1000[\s\S]*?WHEN 'premium' THEN 2500[\s\S]*?WHEN 'enterprise' THEN 5000/);
  assert.match(sql, /extra_sms = extra_sms \+ payment\.sms_units/);
});

