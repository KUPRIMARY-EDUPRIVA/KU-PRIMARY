"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { validateSql } = require("./apply-admin-dashboard-read");

const sql = fs.readFileSync(path.join(__dirname, "admin-dashboard-read.sql"), "utf8");

test("admin dashboard read policies are school-scoped and select-only", () => {
  assert.doesNotThrow(() => validateSql(sql));
  assert.equal((sql.match(/CREATE POLICY phase5_admin_read_/g) || []).length, 5);
  assert.equal((sql.match(/FOR SELECT TO authenticated/g) || []).length, 5);
  assert.equal((sql.match(/GRANT SELECT ON TABLE/g) || []).length, 1);
  assert.match(sql, /firebase_migration_private\.has_school_access\(\s*source_project, school_id,/);
  assert.match(sql, /has_table_privilege\('authenticated', c\.oid, 'INSERT'\)/);
});

test("dashboard read validator fails closed if policy scope or read-only grants change", () => {
  assert.throws(() => validateSql(sql.replace(
    "FOR SELECT TO authenticated",
    "FOR ALL TO authenticated",
  )), /safety checks/);
  assert.throws(() => validateSql(sql.replace(
    "GRANT SELECT ON TABLE",
    "GRANT ALL ON TABLE",
  )), /safety checks/);
});
