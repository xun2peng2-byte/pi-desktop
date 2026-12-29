// 系统通知 IPC：窗口在前台不打扰、同一会话不重复弹、点击唤起窗口并回跳会话、Dock 角标。
// 背景：应用在后台跑完任务时以前只有应用内 toast（看不见），现在补 macOS/Windows 原生通知。
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { registerNotificationIpc, showSystemNotification, setUnreadBadge } = require("../src/main/notification-ipc");

function createIpc() {
  const handlers = new Map();
  return { handlers, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
}

function fakeNotificationClass() {
  const created = [];
  class FakeNotification {
    constructor(options) {
      this.options = options;
      this.handlers = new Map();
      created.push(this);
    }
    static isSupported() {
      return true;
    }
    on(event, handler) {
      this.handlers.set(event, handler);
    }
    show() {
      this.shown = true;
    }
    click() {
      if (this.handlers.has("click")) this.handlers.get("click")();
    }
  }
  return { Notification: FakeNotification, created };
}

function fakeWindow({ focused = false, destroyed = false } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    isMinimized: () => true,
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
}

test("窗口在前台时不弹系统通知", () => {
  const { Notification, created } = fakeNotificationClass();
  const result = showSystemNotification(
    { Notification, getWindow: () => fakeWindow({ focused: true }), shownAt: new Map() },
    { title: "「A」已完成", body: "耗时 1 分" }
  );
  assert.deepEqual(result, { ok: false, reason: "focused" });
  assert.equal(created.length, 0);
});

test("后台完成任务弹出系统通知，点击后唤起窗口并回跳会话", () => {
  const { Notification, created } = fakeNotificationClass();
  const window = fakeWindow();
  const clicked = [];
  const result = showSystemNotification(
    {
      Notification,
      getWindow: () => window,
      sendToRenderer: (channel, payload) => clicked.push([channel, payload]),
      shownAt: new Map(),
    },
    { title: "「A」已完成", body: "耗时 1 分 5 秒 · 只回复一个词：ok", sessionFile: "/s/a.jsonl" }
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(created.length, 1);
  assert.equal(created[0].options.title, "「A」已完成");
  assert.equal(created[0].options.silent, true);
  assert.equal(created[0].shown, true);
  assert.deepEqual(window.calls, [], "没人点就不该抢焦点");

  created[0].click();
  assert.deepEqual(window.calls, ["restore", "show", "focus"]);
  assert.deepEqual(clicked, [["notification:click", { sessionFile: "/s/a.jsonl" }]]);
});

test("同一会话短时间不重复弹；不同会话互不影响", () => {
  const { Notification, created } = fakeNotificationClass();
  // 时钟必须前进：起始时间戳为 0 时，now() 必须明显大于去重窗口才不算重复。
  let clock = 100000;
  const deps = { Notification, getWindow: () => fakeWindow(), now: () => clock, shownAt: new Map() };
  const first = showSystemNotification(deps, { title: "A", sessionFile: "/s/a.jsonl" });
  assert.equal(first.ok, true);
  assert.equal(first.reason, undefined);
  assert.equal(showSystemNotification(deps, { title: "A", sessionFile: "/s/a.jsonl" }).reason, "duplicate");

  clock += 6000; // 超过去重窗口后同一会话可以再次提醒
  assert.equal(showSystemNotification(deps, { title: "A", sessionFile: "/s/a.jsonl" }).ok, true);
  assert.equal(showSystemNotification(deps, { title: "B", sessionFile: "/s/b.jsonl" }).ok, true);
  assert.equal(created.length, 3);
});

test("刚完成后的待审批是不同提醒，前台看别的会话也可收到", () => {
  const { Notification, created } = fakeNotificationClass();
  let focused = false;
  const deps = { Notification, getWindow: () => fakeWindow({ focused }), now: () => 100000, shownAt: new Map() };
  assert.equal(showSystemNotification(deps, { sessionFile: "/s/a.jsonl", title: "完成" }).ok, true);
  focused = true;
  assert.equal(showSystemNotification(deps, { sessionFile: "/s/a.jsonl", title: "待确认", attention: true }).ok, true);
  assert.equal(showSystemNotification(deps, { sessionFile: "/s/a.jsonl", title: "待确认", attention: true }).reason, "duplicate");
  assert.equal(created.length, 2);
});

test("系统不支持通知时静默降级", () => {
  const unsupported = function UnsupportedNotification() {};
  unsupported.isSupported = () => false;
  assert.deepEqual(
    showSystemNotification({ Notification: unsupported, getWindow: () => fakeWindow(), shownAt: new Map() }, { title: "A" }),
    { ok: false, reason: "unsupported" }
  );
  assert.deepEqual(
    showSystemNotification({ Notification: null, getWindow: () => fakeWindow(), shownAt: new Map() }, { title: "A" }),
    { ok: false, reason: "unsupported" }
  );
});

test("标题与正文有默认值且超长截断", () => {
  const { Notification, created } = fakeNotificationClass();
  showSystemNotification({ Notification, getWindow: () => fakeWindow(), shownAt: new Map() }, { title: "   ", body: "x".repeat(400) });
  assert.equal(created[0].options.title, "PI Desktop");
  assert.equal(created[0].options.body.length, 301);
  assert.match(created[0].options.body, /…$/);
});

test("macOS 用 Dock 角标、Windows 用 setBadgeCount，计数归零即清除", () => {
  const calls = [];
  const macApp = { dock: { setBadge: (value) => calls.push(`dock:${value}`) }, setBadgeCount: (value) => calls.push(`count:${value}`) };
  assert.deepEqual(setUnreadBadge({ app: macApp, platform: "darwin" }, 3), { ok: true });
  assert.deepEqual(setUnreadBadge({ app: macApp, platform: "darwin" }, 0), { ok: true });
  assert.deepEqual(calls, ["dock:3", "dock:"]);

  const winApp = { setBadgeCount: (value) => calls.push(`win:${value}`) };
  assert.deepEqual(setUnreadBadge({ app: winApp, platform: "win32" }, 2.9), { ok: true });
  assert.deepEqual(setUnreadBadge({ app: winApp, platform: "win32" }, -5), { ok: true });
  assert.deepEqual(calls.slice(2), ["win:2", "win:0"]);
});

test("IPC 通道注册后可被渲染进程调用", async () => {
  const { handlers, ipcMain } = createIpc();
  const { Notification, created } = fakeNotificationClass();
  const window = fakeWindow();
  registerNotificationIpc({ ipcMain, app: { dock: { setBadge() {} } }, Notification, getWindow: () => window, platform: "darwin" });

  const result = await handlers.get("notification:system")(null, { title: "「A」已完成", sessionFile: "/s/a.jsonl" });
  assert.deepEqual(result, { ok: true });
  assert.equal(created.length, 1);
  assert.deepEqual(await handlers.get("notification:badge")(null, 4), { ok: true });
});
