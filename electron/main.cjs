"use strict";

const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("node:path");
const { listModems, sendSms } = require("./modem.cjs");

const DEV_URL = process.env.ELECTRON_START_URL;
const APP_URL = process.env.EDUPRIVA_DESKTOP_URL || "https://kupri.netlify.app/login";

function isTrustedUrl(value) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" && url.hostname === "kupri.netlify.app")
      || (url.protocol === "http:" && url.hostname === "localhost" && url.port === "3000")
    );
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  if (!isTrustedUrl(event.senderFrame?.url || "")) {
    throw new Error("Desktop modem access is restricted to the EduPriva app.");
  }
}

function registerModemHandlers() {
  ipcMain.handle("edupriva:modem:list", async (event) => {
    assertTrustedSender(event);
    return listModems();
  });

  ipcMain.handle("edupriva:modem:send", async (event, details) => {
    assertTrustedSender(event);
    return sendSms(details || {});
  });
}

async function createWindow() {
  const startUrl = DEV_URL || APP_URL;
  if (!isTrustedUrl(startUrl)) {
    throw new Error("Electron start URL must be an approved EduPriva origin.");
  }

  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 800,
    minHeight: 640,
    backgroundColor: "#050d24",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/kupri\.netlify\.app\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault();
  });

  await window.loadURL(startUrl);
}

app.whenReady().then(() => {
  registerModemHandlers();
  createWindow().catch((error) => {
    console.error("Could not open the EduPriva desktop client:", error);
    app.quit();
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch((error) => {
        console.error("Could not reopen the EduPriva desktop client:", error);
        app.quit();
      });
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
