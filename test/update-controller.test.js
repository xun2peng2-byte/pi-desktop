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

test("Mac 按版本推送通知，手动检查和短暂离线不会吞掉或重复提醒", async () => {
  const mac = { mode: "http", packageType: "mac-dmg", currentVersion: "1.5.28", latestVersion: "1.5.37", behind: 1 };
  const { controller, events, desktop } = createController([
    mac, mac, { mode: "http", error: "离线", behind: 0 }, mac, { ...mac, latestVersion: "1.5.38" },
  ]);
  await controller.check({ manual: true });
  assert.equal(desktop.length, 0);
  await controller.check();
  await controller.check();
  await controller.check();
  await controller.check();
  assert.deepEqual(events.filter(([name]) => name === "git:updateToast").map(([, s]) => s.latestVersion), ["1.5.37", "1.5.38"]);
  assert.equal(desktop.length, 2);
  assert.match(desktop[1].body, /下载安装包/);
});

test("scheduleRelaunch 采用低延迟退出，http 模式下交由外部辅助进程拉起", async () => {
  let relaunched = 0;
  let exited = 0;
  let saved = 0;
  let killed = 0;
  const controller = new UpdateController({
    app: {
      getAppPath: () => "/app",
      getVersion: () => "1.5.28",
      relaunch: () => { relaunched++; },
      exit: () => { exited++; },
    },
    ipcMain: { handle() {} },
    updater: {},
    sendToRenderer: () => {},
    killAllChannels: () => { killed++; },
    saveRestartRecovery: () => { saved++; },
  });
  controller.httpRestartPending = true;
  const start = Date.now();
  assert.deepEqual(controller.scheduleRelaunch(), { ok: true, alreadyScheduled: false });
  assert.deepEqual(controller.scheduleRelaunch(), { ok: true, alreadyScheduled: true });
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.ok(Date.now() - start < 350);
  assert.equal(saved, 1);
  assert.equal(killed, 1);
  assert.equal(exited, 1);
  assert.equal(relaunched, 0);
});

test("scheduleRelaunch 退出前等待异步 beforeExit 排空终端并受超时兜底", async () => {
  const events = [];
  let releaseCleanup;
  const controller = new UpdateController({
    app: {
      getAppPath: () => "/app",
      getVersion: () => "1.5.28",
      relaunch: () => { events.push("relaunch"); },
      exit: (code) => { events.push(`exit:${code}`); },
    },
    ipcMain: { handle() {} },
    updater: {},
    sendToRenderer: () => {},
    killAllChannels: () => { events.push("killAllChannels"); },
    saveRestartRecovery: () => { events.push("save"); },
    beforeExit: () => new Promise((resolve) => {
      events.push("beforeExit:start");
      releaseCleanup = () => { events.push("beforeExit:done"); resolve(); };
    }),
    relaunchCleanupTimeoutMs: 500,
  });

  controller.scheduleRelaunch();
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.deepEqual(events, ["save", "killAllChannels", "beforeExit:start"]);
  releaseCleanup();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(events, ["save", "killAllChannels", "beforeExit:start", "beforeExit:done", "relaunch", "exit:0"]);

  // 即使 beforeExit 永不返回，也必须在预算超时后强制退出，避免卡住更新辅助程序。
  let hungExited = 0;
  const hung = new UpdateController({
    app: {
      getAppPath: () => "/app",
      getVersion: () => "1.5.28",
      relaunch: () => {},
      exit: () => { hungExited++; },
    },
    ipcMain: { handle() {} },
    updater: {},
    sendToRenderer: () => {},
    killAllChannels: () => {},
    beforeExit: () => new Promise(() => {}),
    relaunchCleanupTimeoutMs: 120,
  });
  hung.httpRestartPending = true;
  hung.scheduleRelaunch();
  await new Promise((resolve) => setTimeout(resolve, 280));
  assert.equal(hungExited, 1);
});
