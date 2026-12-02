"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { _test } = require("../../netlify/functions/generate-attendance-pdf");

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
  };
}

function createTeacherActor() {
  return {
    baseUrl: "https://school.supabase.co",
    serviceRoleKey: "server-only-key",
    user: {
      id: "supabase-user-id",
      email: "teacher@example.test",
      user_metadata: { full_name: "Teacher Name" },
    },
    memberships: [{
      source_project: "ku",
      school_id: "school-1",
      role: "teacher",
    }],
  };
}

function createFetch({ assignedTeacher = "firebase-teacher-id" } = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/rest/v1/edupriva_schools") {
      return response([{
        document: {
          name: "School",
          classTeachers: { "Grade 4": assignedTeacher },
        },
      }]);
    }
    if (parsed.pathname === "/rest/v1/edupriva_auth_user_map") {
      return response([{ firebase_uid: "firebase-teacher-id" }]);
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };
}

test("attendance PDF authorization permits only the teacher's assigned class", async () => {
  const authorized = await _test.authorizeReport({
    body: {
      schoolId: "school-1",
      sourceProject: "ku",
      cls: "Grade 4",
      reportType: "monthly",
      school: { name: "Client-supplied spoof" },
    },
    actor: createTeacherActor(),
    fetchImpl: createFetch(),
  });

  assert.equal(authorized.cls, "Grade 4");
  assert.equal(authorized.membership.source_project, "ku");
  assert.equal(authorized.school.name, "School");
  assert.equal(authorized.classTeacher.name, "Teacher Name");
});

test("attendance PDF authorization rejects another class and student roles", async () => {
  await assert.rejects(
    _test.authorizeReport({
      body: {
        schoolId: "school-1",
        sourceProject: "ku",
        cls: "Grade 5",
        reportType: "monthly",
      },
      actor: createTeacherActor(),
      fetchImpl: createFetch(),
    }),
    (error) => error.statusCode === 403,
  );

  const student = createTeacherActor();
  student.memberships[0].role = "student";
  await assert.rejects(
    _test.authorizeReport({
      body: {
        schoolId: "school-1",
        sourceProject: "ku",
        cls: "Grade 4",
        reportType: "monthly",
      },
      actor: student,
      fetchImpl: createFetch(),
    }),
    (error) => error.statusCode === 403,
  );
});

test("attendance PDF function no longer initializes or queries Firebase", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../../netlify/functions/generate-attendance-pdf.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /firebase-admin|firebase\/(app|auth|firestore)/);
});
