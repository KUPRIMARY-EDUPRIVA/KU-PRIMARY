"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("../../netlify/functions/send-sms-modem");

test("local modem authorization requires the school's local SIM setting", async () => {
  await _test.authorizeLocalModem({}, "school-1", {
    authorizeSchoolSms: async () => ({ role: "admin", schoolId: "school-1" }),
    getSchoolSmsProvider: async () => "local_sim",
  });

  await assert.rejects(
    _test.authorizeLocalModem({}, "school-1", {
      authorizeSchoolSms: async () => ({ role: "admin", schoolId: "school-1" }),
      getSchoolSmsProvider: async () => "celcom",
    }),
    { statusCode: 409 },
  );
});

test("local modem authorization blocks requests for another school", async () => {
  await assert.rejects(
    _test.authorizeLocalModem({}, "school-2", {
      authorizeSchoolSms: async () => ({ role: "admin", schoolId: "school-1" }),
      getSchoolSmsProvider: async () => "local_sim",
    }),
    { statusCode: 403 },
  );
});
