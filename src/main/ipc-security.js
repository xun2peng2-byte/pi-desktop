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

function isTrustedSender(event, rendererFile, getWindow, getWindows) {
  if (!event || !isTrustedRendererUrl(event.senderFrame && event.senderFrame.url, rendererFile)) return false;
  const main = typeof getWindow === "function" ? getWindow() : null;
  if (main && !main.isDestroyed() && event.sender === main.webContents) return true;
  // 拆分出去的小窗与主窗口同源同文件，同样可信。
  const all = typeof getWindows === "function" ? getWindows() : null;
  return !!((all || []).some((candidate) => candidate && !candidate.isDestroyed() && event.sender === candidate.webContents));
}

function installIpcSenderGuard(ipcMain, { rendererFile, getWindow, getWindows }) {
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, (event, ...args) => {
    if (!isTrustedSender(event, rendererFile, getWindow, getWindows)) throw new Error(`拒绝来自非应用页面的 IPC：${channel}`);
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
