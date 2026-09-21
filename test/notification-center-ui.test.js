// 通知中心 UI 行为：任务完成 toast / 分级入历史 / toast 数量与悬停暂停 / 面板点击跳转。
// 用一个极小的假 DOM 驱动真实的 notifications.js —— 「点击通知一键跳转」是本次核心诉求，
// 只测纯函数不够。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

// ---------------------------------------------------------------------------
// 极简假 DOM（只实现 notifications.js 用到的那部分）
// ---------------------------------------------------------------------------

function parseSelector(selector) {
  const match = String(selector).trim().match(/^([a-z0-9-]*)?((?:[.#][\w-]+)*)$/i);
  if (!match) return null;
  const [, tag = "", rest] = match;
  const classes = [];
  let id = "";
  for (const token of rest.match(/[.#][\w-]+/g) || []) {
    if (token[0] === ".") classes.push(token.slice(1));
    else id = token.slice(1);
  }
  return { tag, classes, id };
}

function matches(el, selector) {
  const parsed = parseSelector(selector);
  if (!parsed) return false;
  if (parsed.tag && el.tagName !== parsed.tag) return false;
  if (parsed.id && el.id !== parsed.id) return false;
  return parsed.classes.every((name) => el.__classes.has(name));
}

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function tokenize(html) {
  const tokens = [];
  const re = /<\/?([a-z0-9-]+)([^>]*?)(\/?)>|([^<]+)/gi;
  let match;
  while ((match = re.exec(html))) {
    if (match[4] != null) {
      const text = decodeEntities(match[4]).trim();
      if (text) tokens.push({ type: "text", text });
      continue;
    }
    const closing = match[0][1] === "/";
    const selfClosing = match[3] === "/" || /^(br|img|input|hr|meta|link)$/i.test(match[1]);
    if (closing) tokens.push({ type: "close" });
    else tokens.push({ type: "open", tag: match[1], attrs: match[2] || "", selfClosing });
  }
  return tokens;
}

function createElement(tag = "div") {
  const el = {
    tagName: String(tag).toLowerCase(),
    children: [],
    parentNode: null,
    style: {},
    hidden: false,
    textContent: "",
    title: "",
    __attrs: {},
    __classes: new Set(),
    __handlers: new Map(),
  };
  el.classList = {
    add: (...names) => names.forEach((name) => el.__classes.add(name)),
    remove: (...names) => names.forEach((name) => el.__classes.delete(name)),
    contains: (name) => el.__classes.has(name),
    toggle: (name, force) => {
      const on = force == null ? !el.__classes.has(name) : !!force;
      if (on) el.__classes.add(name);
      else el.__classes.delete(name);
      return on;
    },
  };
  Object.defineProperty(el, "id", {
    get: () => el.__attrs.id || "",
    set: (value) => { el.__attrs.id = String(value); },
  });
  // dataset 与 data-* 属性联动（renderRow 写入的 data-id 靠它读回）
  el.dataset = new Proxy({}, {
    get: (_target, prop) => el.__attrs[`data-${String(prop).replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`],
    set: (_target, prop, value) => {
      el.__attrs[`data-${String(prop).replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`] = String(value);
      return true;
    },
  });
  Object.defineProperty(el, "className", {
    get: () => [...el.__classes].join(" "),
    set: (value) => {
      el.__classes = new Set(String(value).split(/\s+/).filter(Boolean));
    },
  });
  Object.defineProperty(el, "innerHTML", {
    get: () => "",
    set: (html) => {
      el.children = [];
      el.textContent = "";
      const stack = [el];
      for (const token of tokenize(String(html))) {
        const parent = stack[stack.length - 1];
        if (token.type === "text") {
          parent.textContent += token.text;
          continue;
        }
        if (token.type === "close") {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const child = createElement(token.tag);
        for (const attr of token.attrs.matchAll(/([\w-]+)(?:=(?:"([^"]*)"|([^\s"]+)))?/g)) {
          const name = attr[1];
          const value = attr[2] != null ? attr[2] : attr[3] != null ? attr[3] : "";
          if (name === "class") child.className = value;
          else child.__attrs[name] = value;
        }
        child.parentNode = parent;
        parent.children.push(child);
        if (!token.selfClosing) stack.push(child);
      }
    },
  });
  el.appendChild = (child) => {
    child.parentNode = el;
    el.children.push(child);
    return child;
  };
  el.remove = () => {
    if (!el.parentNode) return;
    const index = el.parentNode.children.indexOf(el);
    if (index >= 0) el.parentNode.children.splice(index, 1);
    el.parentNode = null;
  };
  el.setAttribute = (name, value) => {
    el.__attrs[name] = String(value);
  };
  el.getAttribute = (name) => (name in el.__attrs ? el.__attrs[name] : null);
  el.hasAttribute = (name) => name in el.__attrs;
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  el.querySelectorAll = (selector) => {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(el);
    return found;
  };
  el.closest = (selector) => {
    let node = el;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  };
  el.contains = (node) => {
    let current = node;
    while (current) {
      if (current === el) return true;
      current = current.parentNode;
    }
    return false;
  };
  el.addEventListener = (type, handler) => {
    if (!el.__handlers.has(type)) el.__handlers.set(type, []);
    el.__handlers.get(type).push(handler);
  };
  el.getBoundingClientRect = () => ({ bottom: 40, right: 400, top: 10, left: 380, width: 20, height: 30 });
  Object.defineProperty(el, "isConnected", { get: () => !!el.parentNode || el.tagName === "body" });
  return el;
}

/** 模拟点击（含冒泡），返回被触发的处理器数量 */
function click(el) {
  let fired = 0;
  let node = el;
  while (node) {
    let stopped = false;
    for (const handler of node.__handlers.get("click") || []) {
      handler({ target: el, currentTarget: node, stopPropagation: () => { stopped = true; } });
      fired += 1;
    }
    if (stopped) return fired;
    node = node.parentNode;
  }
  return fired;
}

/** 收集某元素子树内的全部文本，用于断言渲染结果 */
function textOf(el) {
  let text = el.textContent || "";
  for (const child of el.children) text += ` ${textOf(child)}`;
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// 装载真实的 notifications.js
// ---------------------------------------------------------------------------

function loadCenter({ api = {}, onOpenSession = () => {}, onShowDetail = null, currentSession = null } = {}) {
  const toastBox = createElement("div");
  const notifBadge = createElement("span");
  notifBadge.hidden = true;
  const btnNotifications = createElement("button");
  const body = createElement("body");
  const document = {
    body,
    visibilityState: "visible",
    hasFocus: () => true,
    createElement,
    querySelector: () => null,
    addEventListener: () => {},
  };
  const timers = new Map();
  let timerSeq = 0;
  const windowHandlers = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    document,
    window: {
      innerWidth: 1400,
      addEventListener: (type, handler) => {
        if (!windowHandlers.has(type)) windowHandlers.set(type, []);
        windowHandlers.get(type).push(handler);
      },
    },
    location: { hash: "" },
    localStorage: (() => {
      const data = new Map();
      return {
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => data.set(key, String(value)),
      };
    })(),
    setTimeout: (fn) => {
      const id = ++timerSeq;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    Promise,
  };
  sandbox.globalThis = sandbox;
  for (const file of ["notification-classify.js", "notification-history.js", "notifications.js"]) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, "src", "renderer", file), "utf8"), sandbox, { filename: file });
  }
  const center = sandbox.NotificationCenter.init({
    api,
    els: { toasts: toastBox, notifBadge, btnNotifications },
    onOpenSession,
    onShowDetail,
    currentSession,
  });
  return { center, sandbox, toastBox, notifBadge, btnNotifications, body, timers, windowHandlers };
}

// ---------------------------------------------------------------------------

test("任务完成 toast 带跳转：点击后打开对应会话并收起 toast", () => {
  const opened = [];
  const { center, toastBox, notifBadge } = loadCenter({ onOpenSession: (file) => opened.push(file) });
  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "重构通知中心", durationMs: 65000, preview: "改完了" });

  assert.equal(toastBox.children.length, 1);
  const toast = toastBox.children[0];
  assert.ok(toast.classList.contains("task-done"), "任务完成 toast 有独立样式");
  assert.ok(toast.classList.contains("clickable"));
  assert.match(textOf(toast), /「重构通知中心」已完成/);
  assert.match(textOf(toast), /耗时 1 分 5 秒/);
  assert.equal(notifBadge.hidden, false, "未读徽标点亮");
  assert.equal(notifBadge.textContent, "1");

  click(toast);
  assert.deepEqual(opened, ["/s/a.jsonl"]);
  assert.equal(toastBox.children.length, 0, "点过之后 toast 收起");
});

test("只通知任务完成：操作反馈不入历史，带详情的错误入历史", () => {
  const { center, sandbox } = loadCenter();
  center.notify("已复制", "info");
  center.notify("已保存数据源", "success", { detail: "内部细节" });
  assert.equal(center.store.list().length, 0, "操作反馈不进通知中心");
  assert.equal(center.store.unreadTaskCount(), 0);

  center.notify("加载数据库失败", "error", { detail: "connection refused" });
  assert.equal(center.store.list().length, 1);
  assert.equal(center.store.list()[0].kind, "alert");
  assert.equal(center.store.list()[0].detail, "connection refused");
  assert.equal(center.store.unreadTaskCount(), 0, "警报不计入任务未读");

  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "A" });
  center.showTaskDone({ sessionFile: "/s/b.jsonl", sessionTitle: "B" });
  assert.equal(center.store.unreadTaskCount(), 2);
  assert.equal(center.store.list()[0].kind, "task");
  assert.equal(sandbox.document, sandbox.document);
});

test("失败的任务在面板里是红色失败态，不是绿色完成态", () => {
  const { center, sandbox } = loadCenter();
  center.showTaskDone({ sessionFile: "/s/ok.jsonl", sessionTitle: "跑通的任务" });
  center.showTaskDone({ sessionFile: "/s/bad.jsonl", sessionTitle: "跑测试", error: true, durationMs: 4000 });
  center.togglePanel(true);

  const rows = sandbox.document.body.querySelector("#notif-panel").querySelectorAll(".notif-row.task");
  const failed = rows.find((row) => textOf(row).includes("失败"));
  assert.ok(failed.classList.contains("error"), "失败条目带 error 级别");
  assert.equal(textOf(failed).startsWith("失败"), true, "标签显示失败");
  assert.match(textOf(failed), /「跑测试」运行失败/);
  assert.equal(textOf(failed).includes("true"), false, "布尔错误标记不会渲染成 true");
  assert.equal(center.store.list()[0].level, "error");
});

test("toast 上限 5 条，悬停暂停倒计时，关闭按钮立即移除", () => {
  const { center, toastBox, timers, sandbox } = loadCenter();
  // 页面上其它模块（如更新提示）也会往 #toasts 里塞静态节点，它们不算 toast
  const staticToast = sandbox.document.createElement("div");
  staticToast.className = "toast info";
  staticToast.setAttribute("data-static", "");
  toastBox.appendChild(staticToast);

  for (let i = 0; i < 6; i += 1) center.notify(`提示 ${i}`, "info");
  const activeInBox = () => toastBox.children.filter((el) => !el.hasAttribute("data-static"));
  assert.equal(activeInBox().length, 5, "最多同时 5 条，避免刷屏");
  assert.equal(textOf(toastBox).includes("提示 0"), false, "最早的一条被挤掉");
  assert.equal(toastBox.children.length, 6, "静态节点不参与计数，也不该被挤掉");
  assert.equal(timers.size, 5, "被挤掉的 toast 定时器一并清理");

  const last = activeInBox()[4];
  const timersBeforeHover = timers.size;
  // 悬停暂停：pointerenter 后清掉自己的定时器（其余 toast 不受影响）
  last.__handlers.get("pointerenter")?.forEach((handler) => handler());
  assert.equal(timers.size, timersBeforeHover - 1);

  const close = last.querySelector(".toast-close");
  assert.ok(close, "toast 带关闭按钮");
  click(close);
  assert.equal(toastBox.children.includes(last), false);
});

test("面板只列通知条目，点击任务条目跳会话、点击警报展开详情", () => {
  const opened = [];
  const details = [];
  const { center, sandbox, notifBadge } = loadCenter({
    onOpenSession: (file) => opened.push(file),
    onShowDetail: (title, detail) => details.push([title, detail]),
  });

  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "A" });
  center.notify("加载数据库失败", "error", { detail: "connection refused" });
  center.togglePanel(true);

  const panel = sandbox.document.body.querySelector("#notif-panel");
  assert.ok(panel, "面板挂在 body 上");
  assert.equal(panel.hidden, false);
  assert.equal(notifBadge.hidden, true, "打开面板即清未读");
  assert.equal(center.store.unreadTaskCount(), 0);

  const rows = panel.querySelectorAll(".notif-row");
  assert.equal(rows.length, 2);
  const taskRow = rows.find((row) => row.classList.contains("task"));
  const alertRow = rows.find((row) => row.classList.contains("alert"));
  assert.match(textOf(taskRow), /「A」已完成/);
  assert.match(textOf(taskRow), /A · 刚刚/);
  assert.match(textOf(alertRow), /加载数据库失败/);

  click(taskRow);
  assert.deepEqual(opened, ["/s/a.jsonl"]);
  assert.equal(panel.hidden, true, "跳转时收起面板");

  center.togglePanel(true);
  click(panel.querySelectorAll(".notif-row").find((row) => row.classList.contains("alert")));
  assert.deepEqual(details, [["加载数据库失败", "connection refused"]]);

  center.togglePanel(true);
  center.store.record({ kind: "task", message: "「B」已完成" });
  assert.match(textOf(panel), /「B」已完成/);
  click(panel.querySelector(".notif-clear"));
  assert.match(textOf(panel), /暂无通知/);
});

test("失焦时发系统通知，前台不打扰；Dock 角标跟着未读走", async () => {
  const calls = [];
  const api = {
    notifySystem: async (payload) => calls.push(payload),
    setNotificationBadge: async (count) => calls.push(count),
  };
  const { center, sandbox } = loadCenter({ api });
  sandbox.document.hasFocus = () => false;

  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "A", durationMs: 3000, preview: "ok" });
  await new Promise((resolve) => setImmediate(resolve));
  const system = calls.find((entry) => entry && entry.title);
  assert.ok(system, "后台完成时弹系统通知");
  assert.equal(system.title, "「A」已完成");
  assert.equal(system.sessionFile, "/s/a.jsonl");
  assert.match(system.body, /ok/);
  assert.ok(calls.includes(1), "未读计数同步到 Dock 角标");

  calls.length = 0;
  sandbox.document.hasFocus = () => true;
  center.showTaskDone({ sessionFile: "/s/b.jsonl", sessionTitle: "B" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((entry) => entry && entry.title).length, 0, "人在电脑前不发系统通知");

  center.togglePanel(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[calls.length - 1], 0, "打开面板后角标清零");
});

test("已经看过的会话：完成通知直接算已读，不必再点铃铛", () => {
  let active = "/s/a.jsonl";
  const { center, notifBadge, windowHandlers } = loadCenter({ currentSession: () => active });

  // 人就在 a 的会话里看着它跑完 → 不该点亮未读
  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "A" });
  assert.equal(center.store.unreadTaskCount(), 0, "正在看的会话完成不算未读");
  assert.equal(notifBadge.hidden, true);

  // 后台 b 跑完 → 点亮未读，直到用户真的看到 b 为止
  center.showTaskDone({ sessionFile: "/s/b.jsonl", sessionTitle: "B" });
  assert.equal(center.store.unreadTaskCount(), 1);
  assert.equal(notifBadge.textContent, "1");
  assert.equal(notifBadge.hidden, false);

  // 只打开 b（标签 / 侧栏切换），不碰铃铛：b 的未读立即清零
  active = "/s/b.jsonl";
  center.markSessionSeen(active);
  assert.equal(center.store.unreadTaskCount(), 0);
  assert.equal(notifBadge.hidden, true);

  // 离开期间 a 跑完了：人切走看一眼 a，回来（focus）同样算已读
  active = "/s/a.jsonl";
  center.showTaskDone({ sessionFile: "/s/c.jsonl", sessionTitle: "C" });
  assert.equal(notifBadge.textContent, "1");
  active = "/s/c.jsonl";
  for (const handler of windowHandlers.get("focus") || []) handler();
  assert.equal(center.store.unreadTaskCount(), 0, "切回窗口时正在看的会话即已读");
  assert.equal(notifBadge.hidden, true);

  // 没看过的那条仍在：已读是按会话记的，不是一刀切清零
  active = "/s/a.jsonl";
  center.showTaskDone({ sessionFile: "/s/x.jsonl", sessionTitle: "X" });
  center.showTaskDone({ sessionFile: "/s/y.jsonl", sessionTitle: "Y" });
  assert.equal(center.store.unreadTaskCount(), 2);
  center.markSessionSeen("/s/x.jsonl");
  assert.equal(center.store.unreadTaskCount(), 1, "只清已看过的那条");
  assert.equal(notifBadge.textContent, "1");
});

test("后台任务失败/中断不弹系统通知，只留应用内记录", async () => {
  const calls = [];
  const { center, sandbox } = loadCenter({ api: { notifySystem: async (payload) => calls.push(payload) } });
  sandbox.document.hasFocus = () => false;

  center.showTaskDone({ sessionFile: "/s/a.jsonl", sessionTitle: "A", error: true });
  center.showTaskDone({ sessionFile: "/s/b.jsonl", sessionTitle: "B", aborted: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(center.store.list().length, 2, "失败与中断仍可在通知中心回看");
  assert.match(center.store.list()[0].message, /「B」已中断/, "最新的在前");
  assert.match(center.store.list()[1].message, /「A」运行失败/);
});

test("系统通知点击回跳：主进程推来的会话文件直接打开", async () => {
  let clickHandler = null;
  const opened = [];
  const { center } = loadCenter({
    api: { onNotificationClick: (handler) => { clickHandler = handler; } },
    onOpenSession: (file) => opened.push(file),
  });
  assert.equal(typeof clickHandler, "function", "init 时订阅系统通知点击");
  clickHandler({ sessionFile: "/s/c.jsonl" });
  assert.deepEqual(opened, ["/s/c.jsonl"]);
  clickHandler(null); // 脏数据不炸
  assert.deepEqual(opened, ["/s/c.jsonl"]);
  assert.equal(typeof center.updateBadge, "function");
});
