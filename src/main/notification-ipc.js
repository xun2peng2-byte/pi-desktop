"use strict";

// ---------------------------------------------------------------------------
// 系统通知（macOS 通知中心 / Windows 任务栏气泡）+ Dock 未读角标。
//
// 渲染进程决定「值不值得通知」（任务完成），主进程只负责两件事：
//   1. 窗口就在前台时不打扰（人已经看见应用内的完成提示）；
//   2. 点系统通知 → 唤起窗口并把对应会话推回渲染进程做一键跳转。
// ---------------------------------------------------------------------------

const CLICK_CHANNEL = "notification:click";
const TITLE = "PI Desktop";
const DEDUPE_MS = 5000;
const defaultShownAt = new Map(); // sessionFile -> 上次弹出时间（同一会话短时间不重复弹）

function normalizeText(value, fallback = "") {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  if (!text) return fallback;
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function showSystemNotification({ Notification, getWindow, sendToRenderer, now = () => Date.now(), shownAt = defaultShownAt }, payload = {}) {
  if (!Notification || typeof Notification !== "function") return { ok: false, reason: "unsupported" };
  if (typeof Notification.isSupported === "function" && !Notification.isSupported()) {
    return { ok: false, reason: "unsupported" };
  }
  const sessionFile = typeof payload.sessionFile === "string" ? payload.sessionFile : "";
  const dedupeKey = `${sessionFile}:${payload.attention === true ? "approval" : "normal"}`;
  const window = typeof getWindow === "function" ? getWindow() : null;
  if (window && !window.isDestroyed() && window.isFocused() && payload.attention !== true) return { ok: false, reason: "focused" };
  if (sessionFile) {
    const last = shownAt.get(dedupeKey) || 0;
    if (now() - last < DEDUPE_MS) return { ok: false, reason: "duplicate" };
    shownAt.set(dedupeKey, now());
    if (shownAt.size > 200) {
      for (const [key, at] of shownAt) {
        if (now() - at > DEDUPE_MS * 12) shownAt.delete(key);
      }
    }
  }
  const title = normalizeText(payload.title, TITLE) || TITLE;
  const body = normalizeText(payload.body);
  let notification;
  try {
    notification = new Notification({ title, body, silent: payload.silent !== false });
  } catch {
    return { ok: false, reason: "failed" };
  }
  const focusTarget = () => {
    const target = typeof getWindow === "function" ? getWindow() : null;
    if (!target || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  };
  if (typeof notification.on === "function") {
    notification.on("click", () => {
      focusTarget();
      if (typeof sendToRenderer === "function") sendToRenderer(CLICK_CHANNEL, { sessionFile });
    });
  }
  try {
    notification.show();
  } catch {
    return { ok: false, reason: "failed" };
  }
  return { ok: true };
}

function setUnreadBadge({ app, platform }, count) {
  const value = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  try {
    if (platform === "darwin" && app && app.dock && typeof app.dock.setBadge === "function") {
      app.dock.setBadge(value > 0 ? String(value) : "");
      return { ok: true };
    }
    if (app && typeof app.setBadgeCount === "function") {
      app.setBadgeCount(value);
      return { ok: true };
    }
  } catch {
    return { ok: false };
  }
  return { ok: false };
}

function registerNotificationIpc({ ipcMain, app, Notification, getWindow, sendToRenderer, platform = process.platform, now }) {
  const deps = { Notification, getWindow, sendToRenderer, now };
  ipcMain.handle("notification:system", (_event, payload) => showSystemNotification(deps, payload));
  ipcMain.handle("notification:badge", (_event, count) => setUnreadBadge({ app, platform }, count));
}

module.exports = { registerNotificationIpc, showSystemNotification, setUnreadBadge, CLICK_CHANNEL };
