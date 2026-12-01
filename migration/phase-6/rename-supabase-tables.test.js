"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const sql = fs.readFileSync(path.join(__dirname, "rename-supabase-tables.sql"), "utf8");

test("Phase 6 renames imported relations and helpers without changing data", () => {
  assert.match(sql, /ALTER SCHEMA firebase_migration_private RENAME TO edupriva_private/);
  assert.match(sql, /ALTER TABLE public\.%I RENAME TO %I/);
  assert.match(sql, /ALTER FUNCTION public\.firebase_migration_check_auth_rate_limit[\s\S]*?RENAME TO edupriva_check_auth_rate_limit/);
  assert.match(sql, /public\.edupriva_user_tenant_memberships/);
  assert.match(sql, /public\.edupriva_auth_rate_limits/);
  assert.match(sql, /INSERT INTO public\.edupriva_control/);
  assert.match(sql, /COMMIT;/);
  assert.doesNotMatch(sql, /\b(DROP TABLE|TRUNCATE)\b/i);
  assert.equal((sql.match(/\bDELETE FROM\b/gi) || []).length, 1);
  assert.match(sql, /DELETE FROM public\.edupriva_auth_rate_limits/);
});

test("Phase 6 validates prerequisites and fails if legacy names remain", () => {
  assert.match(sql, /Phase 2-5 schema and RLS prerequisites are required/);
  assert.match(sql, /already exists/);
  assert.match(sql, /Phase 6 left migration-era database object names behind/);
  assert.match(sql, /phase6_clean_schema_version/);
});
