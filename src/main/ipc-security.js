"use strict";

const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { isBlockedArtifactNavigation } = require("./artifact-protocol");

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

// 聊天里的链接和终端输出常指向本机开发服务（http://localhost:5173），允许 http/https；
// 0.0.0.0 / [::] 是监听地址，浏览器无法直接访问，换成 localhost 再打开。
function webUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "localhost";
    return url.toString();
  } catch {
    return null;
  }
}

function isTrustedSender(event, rendererFile, getWindow, getWindows, getAdditionalRendererFiles) {
  const allowedFiles = [rendererFile, ...(typeof getAdditionalRendererFiles === "function" ? getAdditionalRendererFiles() : [])];
  if (!event || !allowedFiles.some((file) => isTrustedRendererUrl(event.senderFrame && event.senderFrame.url, file))) return false;
  const main = typeof getWindow === "function" ? getWindow() : null;
  if (main && !main.isDestroyed() && event.sender === main.webContents) return true;
  // 只有登记过的应用窗口，且加载了允许的本地页面，才能调用 IPC。
  const all = typeof getWindows === "function" ? getWindows() : null;
  return !!((all || []).some((candidate) => candidate && !candidate.isDestroyed() && event.sender === candidate.webContents));
}

function installIpcSenderGuard(ipcMain, { rendererFile, getWindow, getWindows, getAdditionalRendererFiles }) {
  const trusted = (event) => isTrustedSender(event, rendererFile, getWindow, getWindows, getAdditionalRendererFiles);
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error(`拒绝来自非应用页面的 IPC：${channel}`);
    return listener(event, ...args);
  });
  // 单向消息（如终端按键）没有应答可以报错：来自非应用页面的直接丢弃。
  const listen = ipcMain.on.bind(ipcMain);
  ipcMain.on = (channel, listener) => listen(channel, (event, ...args) => {
    if (trusted(event)) listener(event, ...args);
  });
}

function isBlockedGenuiNavigation(details) {
  if (!details || details.isMainFrame) return false;
  const current = details.frame && typeof details.frame.url === "string" ? details.frame.url : "";
  return current.startsWith("pi-genui:") && String(details.url || "") !== "pi-genui://runner/";
}

function isBlockedPreviewNavigation(details) {
  if (!details || details.isMainFrame) return false;
  const current = details.frame && typeof details.frame.url === "string" ? details.frame.url : "";
  if (!current.startsWith("pi-preview:")) return false;
  try {
    const from = new URL(current);
    const to = new URL(String(details.url || ""));
    return to.protocol !== "pi-preview:" || to.hostname !== from.hostname;
  } catch {
    return true;
  }
}

function protectWindowNavigation(webContents, { rendererFile, openExternal }) {
  const blockUntrusted = (event, url) => {
    if (!isTrustedRendererUrl(url, rendererFile)) event.preventDefault();
  };
  webContents.on("will-navigate", blockUntrusted);
  webContents.on("will-redirect", blockUntrusted);
  // Artifact 沙箱 iframe 只能在自己的协议内跳转（版本切换），外链由宿主确认后交给系统浏览器。
  // 智能界面沙箱 iframe 永远停在 pi-genui://runner/；文件预览 iframe 限定在当前令牌来源内。
  webContents.on("will-frame-navigate", (details) => {
    if (isBlockedArtifactNavigation(details) || isBlockedGenuiNavigation(details) || isBlockedPreviewNavigation(details)) {
      details.preventDefault();
    }
  });
  webContents.setWindowOpenHandler(({ url }) => {
    const external = webUrl(url);
    if (external) openExternal(external);
    return { action: "deny" };
  });
}

module.exports = { httpsUrl, installIpcSenderGuard, isBlockedGenuiNavigation, isBlockedPreviewNavigation, isTrustedRendererUrl, protectWindowNavigation, webUrl };
