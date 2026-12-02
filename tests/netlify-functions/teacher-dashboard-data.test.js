"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("../../netlify/functions/teacher-dashboard-data");

test("teacher dashboard authentication verifies the Supabase session and loads its memberships", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/auth/v1/user")) {
      return { ok: true, json: async () => ({ id: "supabase-user", email: "teacher@example.com" }) };
    }
    return {
      ok: true,
      json: async () => [{ source_project: "ku", school_id: "school-1", role: "teacher" }],
    };
  };
  const actor = await _test.authenticateSupabaseUser({
    headers: { authorization: "Bearer supabase-access-token" },
  }, {
    env: {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
    },
    fetchImpl,
  });

  assert.equal(actor.uid, "supabase-user");
  assert.equal(actor.memberships[0].school_id, "school-1");
  assert.match(calls[0].url, /\/auth\/v1\/user$/);
  assert.equal(calls[0].options.headers.Authorization, "Bearer supabase-access-token");
  assert.match(calls[1].url, /edupriva_user_tenant_memberships/);
  assert.match(calls[1].url, /auth_user_id=eq\.supabase-user/);
});

test("teacher dashboard authentication rejects requests without a bearer token", async () => {
  await assert.rejects(_test.authenticateSupabaseUser({
    headers: {},
  }, {
    env: {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
    },
  }), { statusCode: 401 });
});

test("teacher dashboard payload includes only the teacher's assigned classes", () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const payload = _test.buildTeacherDashboardPayload({
    actor: {
      uid: "teacher-1",
      email: "teacher@example.com",
      schoolId: "school-1",
    },
    schoolId: "school-1",
    sourceProject: "ku",
    now,
    rows: {
      teachers: [{
        firestore_id: "teacher-1",
        school_id: "school-1",
        document: {
          firstName: "Taylor",
          email: "teacher@example.com",
          classes: ["Grade 4"],
          subjects: ["Math"],
        },
      }],
      students: [
        {
          firestore_id: "student-1",
          school_id: "school-1",
          document: { firstName: "A", class: "Grade 4" },
        },
        {
          firestore_id: "student-2",
          school_id: "school-1",
          document: { firstName: "B", class: "Grade 5" },
        },
        {
          firestore_id: "student-3",
          school_id: "school-2",
          document: { firstName: "C", class: "Grade 4" },
        },
      ],
      exams: [
        {
          firestore_id: "exam-1",
          school_id: "school-1",
          document: {
            title: "Grade 4 Math",
            class: "Grade 4",
            status: "active",
            startDate: "2026-12-10T00:00:00.000Z",
            endDate: "2026-12-12T00:00:00.000Z",
          },
        },
        {
          firestore_id: "exam-2",
          school_id: "school-1",
          document: {
            title: "Grade 5 Math",
            class: "Grade 5",
            status: "active",
            endDate: "2026-12-12T00:00:00.000Z",
          },
        },
      ],
    },
  });

  assert.equal(payload.teacher.firstName, "Taylor");
  assert.deepEqual(payload.teacher.classes, ["Grade 4"]);
  assert.equal(payload.studentCount, 1);
  assert.equal(Object.hasOwn(payload, "students"), false);
  assert.deepEqual(payload.exams.map((exam) => exam.id), ["exam-1"]);
  assert.deepEqual(payload.activities, []);
});

test("teacher dashboard lookup fails closed for ambiguous teacher profiles", () => {
  assert.throws(() => _test.buildTeacherDashboardPayload({
    actor: { uid: "teacher-1", email: "teacher@example.com" },
    schoolId: "school-1",
    sourceProject: "ku",
    rows: {
      teachers: [
        {
          firestore_id: "teacher-1",
          school_id: "school-1",
          document: { email: "teacher@example.com", classes: [] },
        },
        {
          firestore_id: "teacher-2",
          school_id: "school-1",
          document: { email: "teacher@example.com", classes: [] },
        },
      ],
      students: [],
      exams: [],
    },
  }), /ambiguous/);
});
