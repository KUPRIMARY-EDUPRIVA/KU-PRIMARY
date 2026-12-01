"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("./teacher-dashboard-data");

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
