"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createStartupState,
  startAppLifecycle,
  registerShutdown,
  shutdownAppServices,
  scheduleUpdateChecks,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_INITIAL_DELAY_MS,
  UPDATE_FOCUS_COOLDOWN_MS,
} = require("../src/main/app-lifecycle");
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

test("更新检查默认 30 秒轮询、3 秒启动延迟，并支持主窗口 focus 15 秒节流检查", async () => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 30_000);
  assert.equal(UPDATE_INITIAL_DELAY_MS, 3000);
  assert.equal(UPDATE_FOCUS_COOLDOWN_MS, 15_000);

  const listeners = new Map();
  const app = {
    on(event, fn) { listeners.set(event, fn); },
    removeListener(event, fn) { if (listeners.get(event) === fn) listeners.delete(event); },
  };
  const mainWin = { isDestroyed: () => false };
  const otherWin = { isDestroyed: () => false };
  let clock = 100_000;
  let calls = 0;

  const stop = scheduleUpdateChecks(() => { calls++; }, {
    app,
    getWindow: () => mainWin,
    initialDelayMs: 30,
    intervalMs: 120,
    focusCooldownMs: 15_000,
    now: () => clock,
  });

  try {
    const onFocus = listeners.get("browser-window-focus");
    assert.equal(typeof onFocus, "function");

    // 启动瞬间聚焦仍在 15s 冷却期内，不抢跑代理探测。
    clock += 5000;
    onFocus({}, mainWin);
    await settle();
    assert.equal(calls, 0);

    // 冷却到期后聚焦主窗口立即触发检查；其他窗口聚焦不触发。
    clock += 15_000;
    onFocus({}, otherWin);
    await settle();
    assert.equal(calls, 0);

    onFocus({}, mainWin);
    await settle();
    assert.equal(calls, 1);

    // 刚检查完 5s 内再次聚焦被节流，超过 15s 后再次触发。
    clock += 5000;
    onFocus({}, mainWin);
    await settle();
    assert.equal(calls, 1);

    clock += 15_000;
    onFocus({}, mainWin);
    await settle();
    assert.equal(calls, 2);

    // 初始定时器与周期定时器也会触发检查。
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settle();
    assert.ok(calls >= 3);
  } finally {
    stop();
  }
  assert.equal(listeners.has("browser-window-focus"), false);
});

test("macOS 常规关闭窗口保留进程，smoke 模式下窗口全关后立即退出", () => {
  const runCase = (env) => {
    const handlers = new Map();
    let quits = 0;
    registerShutdown({
      app: { on(name, fn) { handlers.set(name, fn); }, quit() { quits++; } },
      processRef: { platform: "darwin", env },
    });
    handlers.get("window-all-closed")();
    return quits;
  };
  assert.equal(runCase({}), 0);
  assert.equal(runCase({ PI_DESKTOP_SMOKE_QUIT_MS: "30000" }), 1);
});

test("shutdownAppServices 优先等待 terminalManager.shutdown 并停止各服务", async () => {
  const events = [];
  const startup = createStartupState();
  startup.stopMaintenance = () => events.push("stopMaintenance");
  startup.stopUpdates = () => events.push("stopUpdates");
  await shutdownAppServices({
    terminalSwarm: { shutdown: () => events.push("terminalSwarm") },
    terminalManager: {
      shutdown: async () => {
        events.push("terminal:start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("terminal:done");
      },
      killAll: () => events.push("terminal:killAll"),
    },
    channelManager: { killAllChannels: () => events.push("channels") },
    antigravityAcp: { dispose: () => events.push("acp") },
  }, { startup, timeoutMs: 400 });

  assert.equal(startup.quitting, true);
  assert.equal(events.includes("stopMaintenance"), true);
  assert.equal(events.includes("stopUpdates"), true);
  assert.equal(events.includes("terminalSwarm"), true);
  assert.equal(events.includes("terminal:start"), true);
  assert.equal(events.includes("terminal:done"), true);
  assert.equal(events.includes("terminal:killAll"), false);
  assert.equal(events.includes("channels"), true);
  assert.equal(events.includes("acp"), true);
});
