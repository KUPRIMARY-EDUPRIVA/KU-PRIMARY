"use strict";

const DEFAULT_BAUD_RATE = 9600;
const RESPONSE_TIMEOUT_MS = 15000;
const CONTROL_CHARACTERS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function normalizeNumber(value) {
  const raw = String(value || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (/^0[17]\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^254[17]\d{8}$/.test(digits)) return digits;
  if (/^[17]\d{8}$/.test(digits)) return `254${digits}`;
  throw new Error("Provide a valid Kenyan mobile number.");
}

function validateMessage(value) {
  const message = String(value || "").trim();
  if (!message || message.length > 1600 || CONTROL_CHARACTERS.test(message)) {
    throw new Error("Message must contain 1 to 1,600 characters and no unsupported control characters.");
  }
  return message;
}

function waitForResponse(port, matcher, timeoutMs) {
  let response = "";
  let timer;
  let settled = false;
  let resolvePromise;
  let rejectPromise;

  const cleanup = () => {
    clearTimeout(timer);
    port.removeListener("data", onData);
    port.removeListener("error", onError);
  };
  const finish = (error, value) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectPromise(error);
    else resolvePromise(value);
  };
  const onData = (chunk) => {
    response += chunk.toString("utf8");
    if (/\+(?:CMS|CME) ERROR|(?:^|\r?\n)ERROR(?:\r?\n|$)/i.test(response)) {
      finish(new Error(`Modem rejected the SMS command: ${response.trim()}`));
    } else if (matcher.test(response)) {
      finish(null, response);
    }
  };
  const onError = (error) => finish(error);

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
    port.on("data", onData);
    port.on("error", onError);
    timer = setTimeout(() => finish(new Error("Timed out waiting for the modem response.")), timeoutMs);
  });

  return {
    promise,
    cancel(error) {
      finish(error);
    },
  };
}

async function writeAndWait(port, command, matcher, timeoutMs) {
  const wait = waitForResponse(port, matcher, timeoutMs);
  try {
    await new Promise((resolve, reject) => {
      port.write(command, (error) => error ? reject(error) : resolve());
    });
  } catch (error) {
    wait.cancel(error);
    throw error;
  }
  return wait.promise;
}

async function openPort(port) {
  await new Promise((resolve, reject) => {
    port.open((error) => error ? reject(error) : resolve());
  });
}

async function closePort(port) {
  if (!port.isOpen) return;
  await new Promise((resolve, reject) => {
    port.close((error) => error ? reject(error) : resolve());
  });
}

async function listModems({ SerialPort } = {}) {
  const SerialPortClass = SerialPort || require("serialport").SerialPort;
  const ports = await SerialPortClass.list();
  return ports
    .filter((port) => typeof port.path === "string" && port.path)
    .map((port) => ({
      path: port.path,
      manufacturer: port.manufacturer || "",
      friendlyName: port.friendlyName || "",
      vendorId: port.vendorId || "",
      productId: port.productId || "",
    }));
}

async function sendSms({
  portPath,
  phoneNumber,
  message,
}, {
  SerialPort,
  baudRate = DEFAULT_BAUD_RATE,
  timeoutMs = RESPONSE_TIMEOUT_MS,
} = {}) {
  if (typeof portPath !== "string" || !portPath.trim()) {
    throw new Error("Select an available modem port.");
  }
  const destination = normalizeNumber(phoneNumber);
  const text = validateMessage(message);
  const SerialPortClass = SerialPort || require("serialport").SerialPort;
  const ports = await SerialPortClass.list();
  if (!ports.some((port) => port.path === portPath)) {
    throw new Error("The selected modem is no longer available. Refresh the port list.");
  }

  const port = new SerialPortClass({
    path: portPath,
    baudRate,
    autoOpen: false,
  });
  await openPort(port);

  try {
    await writeAndWait(port, "AT\r", /\bOK\b/, timeoutMs);
    await writeAndWait(port, "ATE0\r", /\bOK\b/, timeoutMs);
    await writeAndWait(port, "AT+CMGF=1\r", /\bOK\b/, timeoutMs);
    await writeAndWait(port, `AT+CMGS="+${destination}"\r`, />\s*$/, timeoutMs);
    const response = await writeAndWait(
      port,
      `${text}\x1a`,
      /\+CMGS:\s*\d+[\s\S]*\bOK\b/,
      timeoutMs,
    );
    const messageId = response.match(/\+CMGS:\s*(\d+)/)?.[1] || null;
    return { submitted: true, messageId };
  } finally {
    await closePort(port);
  }
}

module.exports = {
  listModems,
  normalizeNumber,
  sendSms,
  validateMessage,
};
