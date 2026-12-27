"use strict";

// 手机端本地存储：会话缓存放 IndexedDB（容量够放完整对话），
// 设备身份与轻量偏好放 localStorage。目的是「打开即有内容」，
// 网络追平在后台进行，用户看不到白屏。
(function attachStore(global) {
  const DB_NAME = "pi-remote";
  const DB_VERSION = 2;
  const STORE = "sessions";
  const SUMMARY = "bySavedAt";
  const DEVICE_KEY = "pi-remote-device";
  const SETTINGS_KEY = "pi-remote-settings";
  const MAX_CACHED_SESSIONS = 20;
  const THEMES = ["auto", "dark", "light"];
  const DARK_THEME_COLOR = "#0a0c10";
  const LIGHT_THEME_COLOR = "#f4f6fa";

  function base64Url(bytes) {
    let text = "";
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  function deviceName() {
    const agent = navigator.userAgent || "";
    if (/iPhone/i.test(agent)) return "iPhone";
    if (/iPad/i.test(agent)) return "iPad";
    if (/Android/i.test(agent)) return "Android 手机";
    if (/Macintosh/i.test(agent)) return "Mac";
    if (/Windows/i.test(agent)) return "Windows";
    return "手机";
  }

  function platform() {
    const agent = navigator.userAgent || "";
    if (/MicroMessenger/i.test(agent)) return "微信浏览器";
    if (/CriOS|Chrome/i.test(agent)) return "Chrome";
    if (/Safari/i.test(agent)) return "Safari";
    return "浏览器";
  }

  /** 设备标识长期不变：桌面据此列出与撤销已配对手机。 */
  function device() {
    const stored = readJson(DEVICE_KEY, null);
    if (stored && typeof stored.id === "string" && stored.id.length >= 8) return stored;
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    const created = { id: `ph-${base64Url(bytes)}`, name: deviceName(), platform: platform() };
    writeJson(DEVICE_KEY, created);
    return created;
  }

  function renameDevice(name) {
    const current = device();
    const next = { ...current, name: String(name || "").slice(0, 48) || current.name };
    writeJson(DEVICE_KEY, next);
    return next;
  }

  function settings() {
    const stored = readJson(SETTINGS_KEY, {});
    const theme = THEMES.includes(stored && stored.theme) ? stored.theme : "auto";
    return { notifications: true, ...stored, theme };
  }

  function saveSettings(patch) {
    const next = { ...settings(), ...patch };
    writeJson(SETTINGS_KEY, next);
    if (patch && "theme" in patch) applyTheme(next.theme);
    return next;
  }

  /** 「跟随系统」解析成实际配色；拿不到 matchMedia 时按深色走。 */
  function resolveTheme(theme) {
    if (theme === "light" || theme === "dark") return theme;
    try {
      return global.matchMedia && global.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    } catch {
      return "dark";
    }
  }

  /** 把配色写到 <html> 上。首屏脚本里就调用一次，避免 app.js 加载完才换色导致闪屏。 */
  function applyTheme(theme) {
    const resolved = resolveTheme(theme);
    try {
      const root = global.document && global.document.documentElement;
      if (root && root.setAttribute) root.setAttribute("data-theme", resolved);
      const meta = global.document && global.document.querySelector
        ? global.document.querySelector('meta[name="theme-color"]')
        : null;
      if (meta && meta.setAttribute) meta.setAttribute("content", resolved === "light" ? LIGHT_THEME_COLOR : DARK_THEME_COLOR);
    } catch {
      // 拿不到 document 时（测试桩环境）保持默认配色
    }
    return resolved;
  }

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!global.indexedDB) return resolve(null);
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch {
        return resolve(null);
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        const store = db.objectStoreNames.contains(STORE) ? request.transaction.objectStore(STORE)
          : db.createObjectStore(STORE, { keyPath: "file" });
        store.createIndex(SUMMARY, ["savedAt", "file", "title", "cwd"]);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onblocked = () => resolve(null);
      request.onerror = () => resolve(null);
      return undefined;
    });
    return dbPromise;
  }

  function run(mode, action) {
    return open().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        let transaction;
        try {
          transaction = db.transaction(STORE, mode);
        } catch {
          return resolve(null);
        }
        const store = transaction.objectStore(STORE);
        let output = null;
        const request = action(store);
        if (request) request.onsuccess = () => { output = request.result; };
        transaction.oncomplete = () => resolve(output);
        transaction.onerror = () => resolve(null);
        transaction.onabort = () => resolve(null);
        return undefined;
      });
    }).catch(() => null);
  }

  function saveSession(file, payload) {
    if (!file) return Promise.resolve(false);
    return run("readwrite", (store) => {
      const request = store.put({
        file,
        savedAt: Date.now(),
        bundle: payload.bundle ? { ...payload.bundle, messages: undefined } : null,
        messages: Array.isArray(payload.messages) ? payload.messages.slice(-200) : [],
        title: payload.title || "",
        cwd: payload.cwd || "",
      });
      // Keep the bound in the same transaction. Indexed keys do not decode message bodies.
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - MAX_CACHED_SESSIONS;
        if (excess <= 0) return;
        const oldest = store.index(SUMMARY).openKeyCursor();
        oldest.onsuccess = () => {
          const row = oldest.result;
          if (!row) return;
          if (row.primaryKey !== file) {
            store.delete(row.primaryKey);
            excess--;
          }
          if (excess > 0) row.continue();
        };
      };
      return request;
    }).then((value) => value !== null);
  }

  function loadSession(file) {
    if (!file) return Promise.resolve(null);
    return run("readonly", (store) => store.get(file));
  }

  function listSessions() {
    const rows = [];
    return run("readonly", store => {
      const cursor = store.index(SUMMARY).openKeyCursor(null, "prev");
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        const [savedAt, file, title, cwd] = item.key;
        rows.push({ savedAt, file, title, cwd });
        item.continue();
      };
    }).then(() => rows);
  }

  /** 只保留最近若干个会话缓存，避免长期使用后无限增长。 */
  function prune(keepFiles) {
    return listSessions().then((rows) => {
      const keep = new Set(keepFiles || []);
      const drop = rows.filter((row, position) => !keep.has(row.file) && position >= MAX_CACHED_SESSIONS);
      if (!drop.length) return 0;
      return run("readwrite", (store) => {
        for (const row of drop) store.delete(row.file);
        return null;
      }).then(() => drop.length);
    });
  }

  function clear() {
    return run("readwrite", (store) => store.clear()).then(() => true);
  }

  global.RemoteStore = {
    device,
    renameDevice,
    settings,
    saveSettings,
    THEMES,
    resolveTheme,
    applyTheme,
    saveSession,
    loadSession,
    listSessions,
    prune,
    clear,
    MAX_CACHED_SESSIONS,
  };

  // 首屏就把配色定下来：这是页面上最早执行的脚本，比 app.js 更早。
  applyTheme(settings().theme);
})(window);
