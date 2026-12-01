"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { connectDatabase } = require("../phase-2/db");

const SQL_PATH = path.join(__dirname, "admin-dashboard-read.sql");

function validateSql(sql) {
  const expected = [
    "BEGIN;",
    "COMMIT;",
    "firebase_migration_private.has_school_access",
    "phase5_shared_tenant_schema_version",
    "phase5_admin_read_schools",
    "phase5_admin_read_students",
    "phase5_admin_read_teachers",
    "phase5_admin_read_exams",
    "phase5_admin_read_student_scores",
    "phase5_admin_dashboard_read_version",
    "GRANT SELECT ON TABLE",
  ];
  if (
    !sql.trimEnd().endsWith("COMMIT;") ||
    expected.some((marker) => !sql.includes(marker)) ||
    (sql.match(/FOR SELECT TO authenticated/g) || []).length !== 5 ||
    /\b(GRANT\s+(?!SELECT)|TRUNCATE|DELETE\s+FROM|UPDATE\s+public\.firebase_migration_)\b/i.test(sql) ||
    (sql.match(/CREATE POLICY phase5_admin_read_/g) || []).length !== 5 ||
    !sql.includes("has_table_privilege('authenticated', c.oid, 'INSERT')")
  ) {
    throw new Error("Phase 5B dashboard read migration failed static safety checks");
  }
}

async function run(args) {
  const apply = args.length === 1 && args[0] === "--apply";
  const dryRun = args.length === 1 && args[0] === "--dry-run";
  if (apply === dryRun) {
    throw new Error("Usage: node apply-admin-dashboard-read.js --dry-run|--apply");
  }
  const sql = fs.readFileSync(SQL_PATH, "utf8");
  validateSql(sql);
  if (dryRun) {
    console.log("Phase 5B admin read migration passed local safety checks; no database connection opened.");
    return;
  }
  let phase = "opening database connection";
  let client;
  try {
    console.log("Phase 5B: opening database connection...");
    client = await connectDatabase();
    console.log("Phase 5B: database connection established.");
    phase = "executing migration SQL";
    console.log("Phase 5B: executing approved read-only migration...");
    await client.query(sql);
    console.log("Phase 5B: migration transaction committed successfully.");
  } catch (error) {
    error.phase = phase;
    throw error;
  } finally {
    if (client) await client.end();
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(
      `Phase 5B admin read migration failed during ${error.phase || "local preflight"}: ${error.message}`,
    );
    for (const field of [
      "severity",
      "code",
      "detail",
      "hint",
      "position",
      "where",
      "schema",
      "table",
      "column",
      "constraint",
      "routine",
    ]) {
      if (error[field] !== undefined) {
        console.error(`${field}: ${error[field]}`);
      }
    }
    process.exitCode = 1;
  });
}

module.exports = { run, validateSql };
