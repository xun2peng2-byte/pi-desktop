"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createStartupState, startAppLifecycle } = require("../src/main/app-lifecycle");
const { reportPatchFailures } = require("../tools/pi-runtime-patches");

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function boot(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const order = [];
  const events = [];
  const startup = createStartupState();
  let releaseRecovery = () => {};
  const recoveryGate = new Promise((resolve) => { releaseRecovery = resolve; });
  const records = overrides.records || [{ cwd: "/project", file: "/sessions/a.jsonl" }];

  startAppLifecycle({
    app: { whenReady: () => Promise.resolve(), on() {}, hide() {} },
    BrowserWindow: { getAllWindows: () => [] },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    path,
    fs,
    processRef: { platform: "linux", env: {} },
    startup,
    createWindow: () => order.push("window"),
    devReloader: null,
    restartRecoveryStore: { take: () => records, save: () => {} },
    channelManager: {
      resumeInterruptedSessions: (given) => {
        order.push("recovery");
        return recoveryGate.then(() => ({ restored: given, failed: [] }));
      },
      killAllChannels() {},
    },
    resolvePiCli: () => "/pi/cli.js",
    applyPiRuntimePatches: () => [],
    reportPatchFailures: () => {},
    listMessagelessSessions: async () => [],
    shell: { trashItem: async () => {} },
    smokeLog: (message) => order.push(`log:${message}`),
    prepareProject: async (cwd) => { order.push(`prewarm:${cwd}`); },
    piMaintenance: { ensureAndUpdate: () => Promise.resolve({}), shutdown() {} },
    checkForUpdatesAndNotify: () => {},
    startAgentBridges: () => { order.push("bridges"); return Promise.resolve(); },
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    silentTest: true,
    appRoot: dir,
    configureSystemProxy: async () => { order.push("proxy"); },
    resolveStartupCwd: () => "/startup",
    configStore: { flush: () => order.push("flush") },
    ...overrides.lifecycle,
  });

  await settle();
  await settle();
  await settle();
  return { order, events, startup, releaseRecovery, records };
}

test("启动先开窗再配置代理，恢复不阻塞首屏", async (t) => {
  const { order, events, startup } = await boot(t);

  assert.equal(order[0], "window");
  assert.equal(order[1], "proxy");
  assert.ok(order.indexOf("bridges") > order.indexOf("proxy"));
  assert.equal(order.includes("prewarm:/startup"), true);
  assert.equal(order.includes("recovery"), true);
  assert.equal(startup.startupRecoveryResult.pending, true, "app:init 返回时恢复仍可进行中");
  assert.deepEqual(events, [], "恢复未完成前不推送");
});

test("运行时补丁失效进入启动告警，不再只写 smoke 日志", async (t) => {
  const { order, startup } = await boot(t, {
    lifecycle: {
      applyPiRuntimePatches: () => [{ name: "reasoning", ok: false, reason: "unexpected-format" }],
      reportPatchFailures,
    },
  });

  assert.equal(startup.startupWarnings.length, 1);
  assert.match(startup.startupWarnings[0], /reasoning patch skipped: unexpected-format/);
  assert.ok(
    order.some((entry) => entry.startsWith("log:reasoning patch skipped")),
    "smoke 日志仍然保留"
  );
});

test("恢复完成后通过 __restart_recovery__ 事件补发结果", async (t) => {
  const { events, startup, releaseRecovery, records } = await boot(t);

  releaseRecovery();
  await settle();
  await settle();

  assert.deepEqual(startup.startupRecoveryResult, {
    restored: records,
    failed: [],
    pending: false,
  });
  assert.deepEqual(events, [{
    channel: "pi:event",
    payload: { type: "__restart_recovery__", restored: records, failed: [] },
  }]);
});

test("完整运行时准备完成前不开启桥接、恢复或 Pi 频道，窗口仍先显示", async (t) => {
  let releaseRuntime;
  const runtime = new Promise((resolve) => { releaseRuntime = resolve; });
  const { order } = await boot(t, { lifecycle: { preparePiRuntime: () => runtime } });
  assert.equal(order[0], "window");
  assert.equal(order.includes("bridges"), false);
  assert.equal(order.includes("recovery"), false);
  assert.equal(order.includes("prewarm:/startup"), false);
  releaseRuntime({ action: "repaired", version: "1.0.0" });
  await settle();
  await settle();
  assert.equal(order.includes("bridges"), true);
  assert.equal(order.includes("prewarm:/startup"), true);
});

test("运行时恢复失败保留窗口并报告原因，不继续启动损坏的 Pi", async (t) => {
  const { order, startup } = await boot(t, {
    lifecycle: { preparePiRuntime: async () => { throw new Error("包内 cross-spawn 缺失"); } },
  });
  await assert.rejects(startup.agentBridgesReady, /cross-spawn 缺失/);
  assert.equal(order[0], "window");
  assert.equal(order.includes("bridges"), false);
  assert.equal(order.includes("recovery"), false);
  assert.equal(order.includes("prewarm:/startup"), false);
  assert.match(startup.startupWarnings[0], /内置 Pi 运行时准备失败/);
  assert.equal(startup.startupRecoveryResult.pending, false);
});
