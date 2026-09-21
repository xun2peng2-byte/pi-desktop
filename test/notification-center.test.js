// 通知中心：分级规则（哪些提示值得打扰用户）、历史持久化、系统通知与角标。
// 背景：以前每次「已复制」「已保存」都进通知历史并点亮未读点，任务完成反而被淹没；
// 现在通知中心只收「任务完成」和「需要处理的警报」，任务条目点击可一键跳转会话。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

function loadRendererModule(file, context = {}) {
  const source = fs.readFileSync(path.join(ROOT, "src", "renderer", file), "utf8");
  const sandbox = { console, setTimeout, clearTimeout, Date, Math, JSON, ...context };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: file });
  return sandbox;
}

/** VM 里创建的对象原型属于另一个 realm，比较前统一归一化。 */
const plain = (value) => JSON.parse(JSON.stringify(value));

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    dump: () => Object.fromEntries(data),
  };
}

const classify = () => loadRendererModule("notification-classify.js").PiNotifications;

test("操作反馈只弹 toast，不进通知历史", () => {
  const notifications = classify();
  for (const message of ["已复制", "已保存数据源", "已切换到 main", "正在重启并迁移会话存储位置…", "已删除 3 行"]) {
    assert.equal(notifications.classify({ level: "info", message }).kind, "transient", message);
    assert.equal(notifications.classify({ level: "success", message }).kind, "transient", message);
  }
});

test("带详情的错误与需要处理的警告进通知中心", () => {
  const notifications = classify();
  assert.deepEqual(plain(notifications.classify({ level: "error", message: "加载数据库失败" })), { kind: "alert", level: "error" });
  assert.deepEqual(plain(notifications.classify({ level: "warning", message: "扩展出错" })), { kind: "alert", level: "warning" });
  // 即使调用点误用了 info 级别，真正的操作反馈依然只走 toast
  assert.equal(notifications.classify({ level: "error", message: "已复制失败" }).kind, "transient");
});

test("任务完成是核心通知：绿色完成态、带系统通知、时长与摘要进副标题", () => {
  const notifications = classify();
  assert.deepEqual(plain(notifications.classify({ kind: "task", message: "「x」已完成" })), { kind: "task", level: "success" });

  const card = notifications.taskCard({ sessionTitle: "重构通知中心", durationMs: 65000, preview: "只回复一个词：ok" });
  assert.equal(card.header, "「重构通知中心」已完成");
  assert.equal(card.level, "success");
  assert.equal(card.system, true);
  assert.match(card.body, /耗时 1 分 5 秒/);
  assert.match(card.body, /只回复一个词：ok/);

  const failed = notifications.taskCard({ sessionTitle: "跑测试", error: true });
  assert.equal(failed.header, "「跑测试」运行失败");
  assert.equal(failed.system, false, "失败的任务不该再弹系统通知，会话里才是现场");

  const aborted = notifications.taskCard({ sessionTitle: "长任务", aborted: true, durationMs: 3000 });
  assert.equal(aborted.header, "「长任务」已中断");
  assert.equal(aborted.level, "warning");
  assert.equal(aborted.system, false);
});

test("任务条目的级别跟真实结果走：失败不能标成完成", () => {
  const notifications = classify();
  assert.deepEqual(plain(notifications.classify({ kind: "task", level: "error", message: "「A」运行失败" })), { kind: "task", level: "error" });
  assert.deepEqual(plain(notifications.classify({ kind: "task", level: "warning", message: "「A」已中断" })), { kind: "task", level: "warning" });
  assert.deepEqual(plain(notifications.classify({ kind: "task", level: "success", message: "「A」已完成" })), { kind: "task", level: "success" });
  assert.equal(notifications.kindLabel(notifications.classify({ kind: "task", level: "error", message: "「A」运行失败" })), "失败");
});

test("副标题与角标文案：相对时间 + 会话名，超过 99 显示 99+", () => {
  const notifications = classify();
  const now = Date.UTC(2026, 0, 2, 10, 0, 0);
  assert.equal(notifications.relativeTime(now - 5_000, now), "刚刚");
  assert.equal(notifications.relativeTime(now - 12 * 60_000, now), "12 分钟前");
  assert.equal(notifications.relativeTime(now - 3 * 3600_000, now), "3 小时前");
  assert.equal(notifications.itemSubtitle({ t: now - 12 * 60_000, sessionTitle: "重构通知中心" }, now), "重构通知中心 · 12 分钟前");
  assert.equal(notifications.itemSubtitle({ t: now - 12 * 60_000, sessionTitle: "会话" }, now), "12 分钟前");
  assert.equal(notifications.badgeText(0), "");
  assert.equal(notifications.badgeText(3), "3");
  assert.equal(notifications.badgeText(120), "99+");
  assert.equal(notifications.kindLabel({ kind: "task", level: "success" }), "完成");
  assert.equal(notifications.kindLabel({ kind: "task", level: "error" }), "失败");
  assert.equal(notifications.kindLabel({ kind: "alert", level: "warning" }), "警告");
});

test("通知历史：任务计入未读、操作反馈不记录、超限截断", () => {
  const history = loadRendererModule("notification-history.js").PiNotificationHistory.create({
    storage: fakeStorage(),
    now: () => 1700000000000,
    limit: 3,
  });

  assert.equal(history.record({ kind: "transient", level: "info", message: "已复制" }), null);
  assert.equal(history.record({ message: "没有 kind 也不记录" }), null);
  assert.equal(history.unreadTaskCount(), 0);

  const alert = history.record({ kind: "alert", level: "error", message: "加载失败", detail: "stack" });
  assert.equal(alert.kind, "alert");
  assert.equal(history.unreadTaskCount(), 0, "警报不点亮任务未读计数");

  history.record({ kind: "task", level: "success", message: "「A」已完成", sessionFile: "/s/a.jsonl", sessionTitle: "A" });
  history.record({ kind: "task", level: "success", message: "「B」已完成", sessionFile: "/s/b.jsonl" });
  history.record({ kind: "task", level: "success", message: "「C」已完成", sessionFile: "/s/c.jsonl" });
  history.record({ kind: "task", level: "success", message: "「D」已完成", sessionFile: "/s/d.jsonl" });

  assert.equal(history.list().length, 3, "超出上限只保留最近的条目");
  assert.equal(history.list()[0].message, "「D」已完成");
  assert.equal(history.unreadTaskCount(), 3);
  assert.equal(history.list()[0].sessionFile, "/s/d.jsonl");
});

test("通知历史：重启后从磁盘恢复，打开面板即已读", () => {
  const storage = fakeStorage();
  const first = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage });
  first.record({ kind: "task", level: "success", message: "「A」已完成", sessionFile: "/s/a.jsonl", sessionTitle: "A" });
  first.record({ kind: "alert", level: "error", message: "加载失败", detail: "boom" });

  const second = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage });
  assert.equal(second.list().length, 2, "历史跨重启保留");
  assert.equal(second.unreadTaskCount(), 1, "未读计数一并恢复");
  assert.equal(second.list()[0].detail, "boom");

  second.markAllRead();
  assert.equal(second.unreadTaskCount(), 0);
  const third = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage });
  assert.equal(third.unreadTaskCount(), 0, "已读状态也要持久化");

  third.clear();
  assert.equal(third.list().length, 0);
  assert.equal(loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage }).list().length, 0);
});

test("通知历史：已读按会话记，seen 跟条目一起持久化", () => {
  const storage = fakeStorage();
  const history = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage });

  history.record({ kind: "task", message: "「A」已完成", sessionFile: "/s/a.jsonl" });
  history.record({ kind: "task", message: "「B」已完成", sessionFile: "/s/b.jsonl" });
  history.record({ kind: "task", message: "「C」已完成", sessionFile: "/s/c.jsonl" });
  assert.equal(history.unreadTaskCount(), 3);

  assert.equal(history.markSessionSeen("/s/b.jsonl"), true);
  assert.equal(history.markSessionSeen("/s/b.jsonl"), false, "重复标记不再触发刷新");
  assert.equal(history.markSessionSeen(null), false);
  assert.equal(history.unreadTaskCount(), 2);

  // 记录时就是已读（用户正看着该会话）
  history.record({ kind: "task", message: "「D」已完成", sessionFile: "/s/d.jsonl", seen: true });
  assert.equal(history.unreadTaskCount(), 2, "已看过的会话完成不涨未读");

  const restored = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage: fakeStorage(storage.dump()) });
  assert.equal(restored.unreadTaskCount(), 2, "重启后剩下未读的仍是没看过的那两条");
  assert.equal(restored.list().find((item) => item.sessionFile === "/s/b.jsonl").seen, true);
});

test("通知历史：脏数据不炸、不可用存储退化为内存态", () => {
  const storage = fakeStorage({ "piDesktop.notifications.v1": "{ 不是 JSON" });
  const broken = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage });
  assert.equal(broken.list().length, 0);
  broken.record({ kind: "task", message: "「A」已完成" });
  assert.equal(broken.list().length, 1);

  const mixed = fakeStorage({
    "piDesktop.notifications.v1": JSON.stringify({
      v: 1,
      unread: 5,
      items: [
        { kind: "task", message: "有效条目", t: 1 },
        { kind: "unknown", message: "未知类型" },
        { kind: "task", message: "" },
        null,
      ],
    }),
  });
  const restored = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage: mixed });
  assert.equal(restored.list().length, 1);
  assert.equal(restored.list()[0].message, "有效条目");
  assert.equal(restored.unreadTaskCount(), 1, "未读数不会超过条目数");

  const noop = loadRendererModule("notification-history.js").PiNotificationHistory.create({ storage: null });
  noop.record({ kind: "task", message: "「A」已完成" });
  assert.equal(noop.list().length, 1, "没有 localStorage 时仍能记录");
});

test("history 变更会通知订阅者刷新徽标", () => {
  const notifications = loadRendererModule("notification-history.js");
  let renders = 0;
  const history = notifications.PiNotificationHistory.create({
    storage: fakeStorage(),
    listeners: [() => { renders += 1; }],
  });
  history.record({ kind: "task", message: "「A」已完成" });
  assert.equal(renders, 1);
  history.markAllRead();
  assert.equal(renders, 2);
});
