"use strict";

const assert = require("node:assert");
const test = require("node:test");
const { UpdateController } = require("../src/main/update-controller");

function createController(statuses) {
  const events = [];
  const desktop = [];
  let index = 0;
  const controller = new UpdateController({
    app: { getAppPath: () => "/app", getVersion: () => "1.5.16" },
    ipcMain: { handle() {} },
    updater: { checkForUpdates: async () => statuses[Math.min(index++, statuses.length - 1)] },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
    killAllChannels: () => {},
    notifyDesktop: (payload) => desktop.push(payload),
  });
  return { controller, events, desktop };
}

test("git 模式：首次发现新提交同时推应用内 toast 与系统通知", async () => {
  const { controller, events, desktop } = createController([
    { mode: "git", isRepo: true, behind: 3, ahead: 0, commits: [], branch: "main", upstream: "origin/main" },
  ]);

  const status = await controller.check();

  assert.equal(status.behind, 3);
  assert.equal(typeof status.checkedAt, "number");
  assert.deepEqual(events.map(([channel]) => channel), ["git:updateStatus", "git:updateToast"]);
  assert.deepEqual(desktop.map((item) => item.title), ["PI Desktop 有新版本"]);
  assert.match(desktop[0].body, /新增 3 个提交/);
});

test("同一个 behind 值重复检查不再重复提醒，manual 检查只刷状态", async () => {
  const { controller, events, desktop } = createController([
    { mode: "git", isRepo: true, behind: 2, ahead: 0, commits: [], branch: "main", upstream: "origin/main" },
    { mode: "git", isRepo: true, behind: 2, ahead: 0, commits: [], branch: "main", upstream: "origin/main" },
    { mode: "git", isRepo: true, behind: 5, ahead: 0, commits: [], branch: "main", upstream: "origin/main" },
  ]);

  await controller.check();
  await controller.check();
  await controller.check({ manual: true });

  assert.deepEqual(events.map(([channel]) => channel), [
    "git:updateStatus", "git:updateToast",
    "git:updateStatus",
    "git:updateStatus",
  ]);
  assert.deepEqual(desktop.map((item) => item.body), ["main 分支新增 2 个提交，点击应用内更新按钮即可升级并重启。"]);
});

test("http 模式系统通知带上新版本号，无更新时不提醒", async () => {
  const { controller, events, desktop } = createController([
    { mode: "http", isRepo: false, behind: 0, ahead: 0, commits: [], currentVersion: "1.5.16", latestVersion: "1.5.16" },
    { mode: "http", isRepo: false, behind: 1, ahead: 0, commits: [], currentVersion: "1.5.16", latestVersion: "1.6.0" },
  ]);

  await controller.check();
  assert.deepEqual(events.map(([channel]) => channel), ["git:updateStatus"]);

  await controller.check();
  assert.deepEqual(events.map(([channel]) => channel), ["git:updateStatus", "git:updateStatus", "git:updateToast"]);
  assert.match(desktop[0].body, /v1\.6\.0 可更新（当前 v1\.5\.16）/);
});

test("未更新期间 behind 增长不会每十分钟重复打扰", async () => {
  const { controller, events } = createController([
    { mode: "git", behind: 1 }, { mode: "git", behind: 3 }, { mode: "git", behind: 0 }, { mode: "git", behind: 2 },
  ]);
  await controller.check();
  await controller.check();
  assert.equal(events.filter(([name]) => name === "git:updateToast").length, 1);
  await controller.check();
  await controller.check();
  assert.equal(events.filter(([name]) => name === "git:updateToast").length, 2);
});
