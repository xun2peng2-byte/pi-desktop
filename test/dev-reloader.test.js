"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { DevReloadController } = require("../src/main/dev-reloader");

function wait(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("renderer 变更在频道空闲时只重载页面", async () => {
  let reloads = 0;
  const controller = new DevReloadController({
    app: { relaunch() {}, exit() {} },
    getWindow: () => ({ isDestroyed: () => false, webContents: { reloadIgnoringCache: () => reloads += 1 } }),
    allChannelsIdle: () => true,
    watchRoots: [],
    debounceMs: 0,
  });

  controller.notify("renderer");
  await wait();
  controller.stop();
  assert.equal(reloads, 1);
});

test("主进程变更会等到频道空闲后重启应用", async () => {
  let idle = false;
  let relaunches = 0;
  let exits = 0;
  const controller = new DevReloadController({
    app: { relaunch: () => relaunches += 1, exit: () => exits += 1 },
    getWindow: () => null,
    allChannelsIdle: () => idle,
    watchRoots: [],
    debounceMs: 0,
    pollMs: 1,
  });

  controller.notify("main");
  await wait();
  assert.equal(relaunches, 0);
  idle = true;
  await wait(5);
  controller.stop();
  assert.equal(relaunches, 1);
  assert.equal(exits, 1);
});

test("主进程变更重启前等待异步 beforeExit 排空", async () => {
  const order = [];
  let release;
  const controller = new DevReloadController({
    app: {
      relaunch: () => order.push("relaunch"),
      exit: (code) => order.push(`exit:${code}`),
    },
    getWindow: () => null,
    allChannelsIdle: () => true,
    watchRoots: [],
    saveRestartRecovery: () => order.push("save"),
    beforeExit: () => new Promise((resolve) => {
      order.push("beforeExit:start");
      release = () => { order.push("beforeExit:done"); resolve(); };
    }),
    debounceMs: 0,
    pollMs: 1,
    relaunchCleanupTimeoutMs: 400,
  });

  controller.notify("main");
  await wait(15);
  assert.deepEqual(order, ["save", "beforeExit:start"]);
  release();
  await wait(15);
  controller.stop();
  assert.deepEqual(order, ["save", "beforeExit:start", "beforeExit:done", "relaunch", "exit:0"]);
});
