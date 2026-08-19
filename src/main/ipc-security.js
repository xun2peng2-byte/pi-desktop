"use strict";

const path = require("node:path");
const { fileURLToPath } = require("node:url");

function isTrustedRendererUrl(value, rendererFile) {
  try {
    const url = new URL(value);
    return url.protocol === "file:" && path.resolve(fileURLToPath(url)) === path.resolve(rendererFile);
  } catch {
    return false;
  }
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function installIpcSenderGuard(ipcMain, { rendererFile, getWindow }) {
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, (event, ...args) => {
    const window = getWindow();
    const trusted = window && !window.isDestroyed()
      && event && event.sender === window.webContents
      && isTrustedRendererUrl(event.senderFrame && event.senderFrame.url, rendererFile);
    if (!trusted) throw new Error(`拒绝来自非应用页面的 IPC：${channel}`);
    return listener(event, ...args);
  });
}

function protectWindowNavigation(webContents, { rendererFile, openExternal }) {
  const blockUntrusted = (event, url) => {
    if (!isTrustedRendererUrl(url, rendererFile)) event.preventDefault();
  };
  webContents.on("will-navigate", blockUntrusted);
  webContents.on("will-redirect", blockUntrusted);
  webContents.setWindowOpenHandler(({ url }) => {
    const external = httpsUrl(url);
    if (external) openExternal(external);
    return { action: "deny" };
  });
}

module.exports = { httpsUrl, installIpcSenderGuard, isTrustedRendererUrl, protectWindowNavigation };
