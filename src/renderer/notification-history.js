"use strict";

// ---------------------------------------------------------------------------
// 通知历史：只收「任务完成」与「需要处理的警报」，不再把每次成功提示都算通知。
//
// 条目形状：
//   { id, kind: "task" | "alert", level, message, detail, sessionFile, sessionTitle, t }
//
// - task：某个会话跑完了一轮，点条目直接跳到该会话（核心诉求）。
// - alert：错误 / 需要人工处理的警告，点条目展开详情。
// - kind "transient"（或省略 kind）表示纯操作反馈（已复制、已保存…）：只弹 toast，不入历史。
// ---------------------------------------------------------------------------

globalThis.PiNotificationHistory = (function createNotificationHistoryModule() {
  const VERSION = 1;
  const LIMIT = 100;
  const STORAGE_KEY = "piDesktop.notifications.v1";
  const KINDS = new Set(["task", "alert"]);

  function normalizeId(value, fallback) {
    return typeof value === "string" && value ? value : fallback;
  }

  function sanitizeItem(raw, fallbackId) {
    if (!raw || typeof raw !== "object") return null;
    const kind = KINDS.has(raw.kind) ? raw.kind : null;
    const message = typeof raw.message === "string" ? raw.message : "";
    if (!kind || !message) return null;
    const time = Number(raw.t);
    const item = {
      id: normalizeId(raw.id, fallbackId),
      kind,
      level: typeof raw.level === "string" && raw.level ? raw.level : "info",
      message,
      t: Number.isFinite(time) && time > 0 ? time : 0,
    };
    if (typeof raw.detail === "string" && raw.detail) item.detail = raw.detail;
    if (typeof raw.sessionFile === "string" && raw.sessionFile) item.sessionFile = raw.sessionFile;
    if (typeof raw.sessionTitle === "string" && raw.sessionTitle) item.sessionTitle = raw.sessionTitle;
    return item;
  }

  function create(options = {}) {
    const storage = options.storage || globalThis.localStorage || null;
    const storageKey = typeof options.storageKey === "string" ? options.storageKey : STORAGE_KEY;
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : LIMIT;
    const now = typeof options.now === "function" ? options.now : () => Date.now();
    let seq = 0;
    let items = [];
    let unread = 0;

    function listeners() {
      return Array.isArray(options.listeners) ? options.listeners : [];
    }

    function emit() {
      for (const listener of listeners()) {
        try {
          listener();
        } catch {
          // 通知中心的渲染失败不能影响业务事件
        }
      }
    }

    function persist() {
      if (!storage || typeof storage.setItem !== "function") return;
      try {
        storage.setItem(storageKey, JSON.stringify({ v: VERSION, items, unread }));
      } catch {
        // 存储不可用（配额/隐私模式）时通知中心退化为内存态
      }
    }

    function load() {
      if (!storage || typeof storage.getItem !== "function") return;
      let parsed = null;
      try {
        parsed = JSON.parse(storage.getItem(storageKey));
      } catch {
        parsed = null;
      }
      if (!parsed || !Array.isArray(parsed.items)) return;
      const restored = [];
      for (const raw of parsed.items) {
        const item = sanitizeItem(raw, `n-${++seq}-restored`);
        if (!item) continue;
        if (!item.t) item.t = now();
        restored.push(item);
        if (restored.length >= limit) break;
      }
      items = restored;
      const storedUnread = Number(parsed.unread);
      if (Number.isFinite(storedUnread) && storedUnread > 0) unread = Math.min(Math.floor(storedUnread), items.length);
      else unread = 0;
    }

    load();

    function record(entry = {}) {
      const kind = KINDS.has(entry.kind) ? entry.kind : null;
      if (!kind) return null; // transient：只走 toast，不进历史
      const message = String(entry.message == null ? "" : entry.message);
      if (!message) return null;
      const item = {
        id: `n-${++seq}`,
        kind,
        level: typeof entry.level === "string" && entry.level ? entry.level : "info",
        message,
        t: now(),
      };
      if (entry.detail) item.detail = String(entry.detail);
      if (entry.sessionFile) item.sessionFile = String(entry.sessionFile);
      if (entry.sessionTitle) item.sessionTitle = String(entry.sessionTitle);
      items.unshift(item);
      if (items.length > limit) items.length = limit;
      if (kind === "task") unread = Math.min(unread + 1, items.length);
      persist();
      emit();
      return item;
    }

    function setUnread(value) {
      const next = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
      if (next === unread) return unread;
      unread = next;
      persist();
      emit();
      return unread;
    }

    function markAllRead() {
      return setUnread(0);
    }

    function unreadTaskCount() {
      return unread;
    }

    function list() {
      return items.slice();
    }

    function clear() {
      if (!items.length && !unread) return;
      items = [];
      unread = 0;
      persist();
      emit();
    }

    return {
      record,
      markAllRead,
      unreadTaskCount,
      list,
      clear,
      get limit() {
        return limit;
      },
    };
  }

  return { create, sanitizeItem, LIMIT, STORAGE_KEY };
})();
