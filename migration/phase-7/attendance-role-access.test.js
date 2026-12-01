"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const sql = fs.readFileSync(path.join(__dirname, "attendance-role-access.sql"), "utf8");

test("Phase 7 scopes teacher access to assigned classes and student access to their own record", () => {
  assert.match(sql, /edupriva_private\.has_class_access/);
  assert.match(sql, /assignment\.teacher_uid #>> '\{\}' = auth_map\.firebase_uid/);
  assert.match(sql, /edupriva_private\.is_own_student/);
  assert.match(sql, /phase7_students_class_teacher_read/);
  assert.match(sql, /phase7_students_self_read/);
  assert.match(sql, /phase7_teachers_self_read/);
  assert.match(sql, /phase7_students_exams_read/);
  assert.match(sql, /phase7_students_scores_read/);
  assert.match(sql, /phase7_students_balances_read/);
  assert.match(sql, /GRANT SELECT ON TABLE public\.edupriva_student_balances TO authenticated/);
  assert.match(sql, /phase7_attendance_teacher_read/);
  assert.match(sql, /phase7_attendance_teacher_insert/);
  assert.match(sql, /phase7_attendance_teacher_update/);
  assert.match(sql, /DROP POLICY tenant_member ON public\.edupriva_attendance/);
});

test("student attendance is returned with only the student's own entry", () => {
  assert.match(sql, /CREATE FUNCTION public\.edupriva_my_attendance/);
  assert.match(sql, /entry\.value ->> 'studentId' = student_record\.firestore_id/);
  assert.match(sql, /'entries', pg_catalog\.jsonb_build_array\(entry\.value\)/);
  assert.doesNotMatch(sql, /'counts', attendance\.document/);
});

test("Phase 7 validates the renamed schema and does not widen anonymous access", () => {
  assert.match(sql, /Phase 6 clean-name schema is required/);
  assert.match(sql, /phase6_clean_schema_version/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.edupriva_my_attendance[\s\S]*?FROM PUBLIC, anon/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.edupriva_my_attendance[\s\S]*?TO authenticated/);
  assert.match(sql, /INSERT INTO public\.edupriva_control/);
  assert.match(sql, /COMMIT;/);
  assert.doesNotMatch(sql, /\b(DROP TABLE|TRUNCATE)\b/i);
});
