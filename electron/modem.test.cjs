"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { normalizeNumber, sendSms, validateMessage } = require("./modem.cjs");

class FakeSerialPort extends EventEmitter {
  static async list() {
    return [{ path: "/dev/ttyUSB0" }];
  }

  constructor(options) {
    super();
    this.options = options;
    this.isOpen = false;
    FakeSerialPort.instance = this;
  }

  open(callback) {
    this.isOpen = true;
    callback(null);
  }

  write(command, callback) {
    callback(null);
    setImmediate(() => {
      const response = command.startsWith("AT+CMGS=")
        ? "\r\n> "
        : command.endsWith("\x1a")
          ? "\r\n+CMGS: 12\r\nOK\r\n"
          : "\r\nOK\r\n";
      this.emit("data", Buffer.from(response));
    });
  }

  close(callback) {
    this.isOpen = false;
    callback(null);
  }
}

test("normalizes Kenyan mobile numbers and rejects unsupported message controls", () => {
  assert.equal(normalizeNumber("0712345678"), "254712345678");
  assert.equal(normalizeNumber("+254712345678"), "254712345678");
  assert.throws(() => normalizeNumber("12345"), /valid Kenyan mobile number/);
  assert.throws(() => validateMessage("stop\x1a"), /control characters/);
});

test("sends a message over the selected local modem and confirms the modem result", async () => {
  const result = await sendSms({
    portPath: "/dev/ttyUSB0",
    phoneNumber: "0712345678",
    message: "Parent update",
  }, {
    SerialPort: FakeSerialPort,
    timeoutMs: 100,
  });

  assert.equal(result.submitted, true);
  assert.equal(result.messageId, "12");
  assert.equal(FakeSerialPort.instance.options.path, "/dev/ttyUSB0");
  assert.equal(FakeSerialPort.instance.isOpen, false);
});

test("refuses a modem path that is no longer present", async () => {
  class MissingPort extends FakeSerialPort {
    static async list() {
      return [];
    }
  }
  await assert.rejects(
    sendSms({
      portPath: "/dev/ttyUSB0",
      phoneNumber: "0712345678",
      message: "Parent update",
    }, { SerialPort: MissingPort }),
    /no longer available/,
  );
});
