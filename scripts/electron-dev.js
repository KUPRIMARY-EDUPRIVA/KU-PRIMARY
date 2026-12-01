"use strict";

const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const port = Number(process.env.PORT || 3000);
const appUrl = `http://localhost:${port}`;
const reactStart = require.resolve("react-scripts/scripts/start.js");
const reactServer = spawn(process.execPath, [reactStart], {
  cwd: path.resolve(__dirname, ".."),
  env: {
    ...process.env,
    BROWSER: "none",
    HOST: "0.0.0.0",
    PORT: String(port),
    REACT_APP_NETLIFY_FUNCTIONS_URL:
      process.env.REACT_APP_NETLIFY_FUNCTIONS_URL
      || "https://main.edupriva.top/.netlify/functions",
  },
  stdio: "inherit",
});

let electronApp;
let shuttingDown = false;

function stopChildren(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (electronApp && !electronApp.killed) electronApp.kill();
  if (!reactServer.killed) reactServer.kill();
  process.exit(exitCode);
}

function waitForServer() {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (reactServer.exitCode !== null) {
        reject(new Error("React development server exited before becoming ready."));
        return;
      }
      const request = http.get(appUrl, (response) => {
        response.resume();
        if (response.statusCode < 500) resolve();
        else retry();
      });
      request.on("error", retry);
    };
    const retry = () => {
      if (Date.now() - startedAt > 120000) {
        reject(new Error(`React development server did not start at ${appUrl}.`));
        return;
      }
      setTimeout(probe, 500);
    };
    probe();
  });
}

reactServer.on("exit", (code) => {
  if (!shuttingDown) stopChildren(code || 1);
});
process.on("SIGINT", () => stopChildren(0));
process.on("SIGTERM", () => stopChildren(0));

waitForServer()
  .then(() => {
    electronApp = spawn(require("electron"), ["."], {
      cwd: path.resolve(__dirname, "../electron"),
      env: {
        ...process.env,
        ELECTRON_START_URL: appUrl,
      },
      stdio: "inherit",
    });
    electronApp.on("exit", (code) => stopChildren(code || 0));
  })
  .catch((error) => {
    console.error(error.message);
    stopChildren(1);
  });
