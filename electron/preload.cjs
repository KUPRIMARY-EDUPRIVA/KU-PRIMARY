"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("eduprivaDesktop", Object.freeze({
  isDesktop: true,
  listModems: () => ipcRenderer.invoke("edupriva:modem:list"),
  sendSms: (details) => ipcRenderer.invoke("edupriva:modem:send", details),
}));
