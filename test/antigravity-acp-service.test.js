"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");

const {
  createAntigravityAcpService,
  readAntigravityPermissionSummary,
  runAgyUsage,
} = require("../src/main/antigravity-acp-service");
const { AppConfigStore } = require("../src/main/app-config-store");

function createFakeProc() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.emit("exit", null, "SIGTERM");
    proc.emit("close", null, "SIGTERM");
  };
  return proc;
}

function makeUsagePayload(remaining = 0.94) {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon",
            buckets: [
              {
                id: "gemini-5h",
                name: "5h",
                window: "5h",
                remaining_fraction: remaining,
                reset_time: "2026-12-07T18:34:00Z",
              },
            ],
          },
        ],
      },
    },
  });
}

function wireFakeAcpProbe(proc, { version = "1.5.25", modelId = "gemini-4-neon" } = {}) {
  let buf = "";
  proc.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        proc.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            agentInfo: { name: "Antigravity ACP Server", version },
            authMethods: [],
            agentCapabilities: { promptCapabilities: { image: true } },
          },
        })}\n`);
      } else if (msg.method === "session/new") {
        proc.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "sess-1",
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: modelId,
                options: [{ value: modelId, name: "Gemini 4 Neon" }],
              },
            ],
          },
        })}\n`);
      } else if (msg.method === "session/close" || msg.method === "auth/logout") {
        proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
      }
    }
  });
}

test("runAgyUsage resolves as soon as complete JSON arrives on stdout without waiting for process close", async () => {
  const proc = createFakeProc();
  const promise = runAgyUsage("/fake/agy", {
    spawnFn: () => proc,
    timeoutMs: 5000,
    gracefulExitMs: 5000,
    now: () => 1700000000000,
  });

  proc.stdout.write(`${makeUsagePayload(0.88)}\n`);

  const usage = await promise;
  assert.equal(usage.fetchedAt, 1700000000000);
  assert.equal(usage.groups.length, 1);
  assert.equal(usage.groups[0].buckets[0].remainingPercent, 88);
  assert.equal(usage.groups[0].buckets[0].usedPercent, 12);
  // 子进程未被立即强杀，可自行完成内部清理后正常退出
  assert.equal(proc.killed, false);

  proc.emit("exit", 0, null);
  proc.emit("close", 0, null);
});

test("runAgyUsage falls through to close when stdout carries non-SUCCESS error JSON", async () => {
  const proc = createFakeProc();
  const promise = runAgyUsage("/fake/agy", {
    spawnFn: () => proc,
    timeoutMs: 5000,
  });

  proc.stdout.write(`${JSON.stringify({ status: "ERROR", error: "unauthenticated" })}\n`);
  proc.emit("close", 1, null);

  await assert.rejects(promise, /尚未登录 Google Antigravity/);
});

test("antigravity status supports stale-while-revalidate and deduplicates background probe", async () => {
  let currentNow = 10_000;
  let probeSpawns = 0;
  const deferredProbes = [];

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    loadCache: () => ({
      connected: true,
      version: "1.5.24",
      models: [{ provider: "antigravity-acp", id: "old-model", name: "Old Model" }],
      modes: [],
    }),
    statusTtlMs: 60_000,
    now: () => currentNow,
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ["acp"]);
      probeSpawns += 1;
      const proc = createFakeProc();
      deferredProbes.push(proc);
      return proc;
    },
  });

  // 磁盘快照在首次核验前 cachedAt=0，allowStale:true 应秒返并触发一次后台探测
  const stale = await service.status({ allowStale: true });
  assert.equal(stale.connected, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.version, "1.5.24");
  assert.equal(probeSpawns, 1);

  // 紧接着请求正式状态应复用同一个 in-flight 探测，不再重复拉起子进程
  const followUp = service.status({ refresh: false });
  assert.equal(probeSpawns, 1);

  wireFakeAcpProbe(deferredProbes[0], { version: "1.5.25", modelId: "gemini-4-neon" });
  // 重放 initialize（在 wireFakeAcpProbe 挂上之前已写入 stdin）
  deferredProbes[0].stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
      authMethods: [],
      agentCapabilities: { promptCapabilities: { image: true } },
    },
  })}\n`);

  const fresh = await followUp;
  assert.equal(fresh.stale, false);
  assert.equal(fresh.version, "1.5.25");
  assert.equal(fresh.models[0].id, "gemini-4-neon");

  // TTL 内再次调用直接命中缓存，不再拉起子进程
  currentNow += 10_000;
  const cached = await service.status({ allowStale: true });
  assert.equal(cached.stale, false);
  assert.equal(cached.version, "1.5.25");
  assert.equal(probeSpawns, 1);
});

test("antigravity usage caches results, supports stale-while-revalidate, persists, and clears on logout", async () => {
  let currentNow = 100_000;
  let usageSpawns = 0;
  let persistedUsage = {
    description: null,
    groups: [
      {
        name: "Gemini Models",
        description: null,
        limitReached: false,
        buckets: [{ id: "g-5h", name: "5h", window: "5h", windowMinutes: 300, remainingFraction: 0.9, remainingPercent: 90, usedPercent: 10, limitReached: false, resetsAt: null, description: null }],
      },
    ],
    fetchedAt: 10_000, // 超过 usageTtlMs，属于过期缓存
  };
  const pendingUsageProcs = [];

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    loadCache: () => ({ connected: true, version: "1.5.25", models: [], modes: [] }),
    loadUsageCache: () => persistedUsage,
    saveUsageCache: (next) => { persistedUsage = next; },
    usageTtlMs: 30_000,
    now: () => currentNow,
    spawnFn: (_bin, args) => {
      const proc = createFakeProc();
      if (args[0] === "usage") {
        usageSpawns += 1;
        pendingUsageProcs.push(proc);
      } else if (args[0] === "acp") {
        wireFakeAcpProbe(proc);
      }
      return proc;
    },
  });

  // 1. 磁盘快照已过期，allowStale:true 应立刻返回旧配额并后台触发一次刷新
  const stale = await service.usage({ allowStale: true });
  assert.equal(stale.cached, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.groups[0].buckets[0].usedPercent, 10);
  assert.equal(usageSpawns, 1);

  // 2. 紧随其后的正式请求复用同一个 in-flight 进程
  const pendingFresh = service.usage({ refresh: false });
  assert.equal(usageSpawns, 1);

  pendingUsageProcs[0].stdout.write(`${makeUsagePayload(0.75)}\n`);
  pendingUsageProcs[0].emit("close", 0, null);

  const fresh = await pendingFresh;
  assert.equal(fresh.cached, false);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.groups[0].buckets[0].usedPercent, 25);
  assert.equal(persistedUsage.groups[0].buckets[0].usedPercent, 25);

  // 3. TTL 内再次打开面板直接秒返缓存，不启子进程
  currentNow += 5_000;
  const hit = await service.usage({ allowStale: true });
  assert.equal(hit.cached, true);
  assert.equal(hit.stale, false);
  assert.equal(hit.groups[0].buckets[0].usedPercent, 25);
  assert.equal(usageSpawns, 1);

  // 4. 点手动刷新（refresh:true）强制绕过缓存
  const forcedPromise = service.usage({ refresh: true });
  assert.equal(usageSpawns, 2);
  pendingUsageProcs[1].stdout.write(`${makeUsagePayload(0.7)}\n`);
  pendingUsageProcs[1].emit("close", 0, null);
  const forced = await forcedPromise;
  assert.equal(forced.cached, false);
  assert.equal(forced.groups[0].buckets[0].usedPercent, 30);

  // 5. 登出后必须清空配额缓存，防止旧账号配额残留
  await service.logout();
  assert.equal(persistedUsage, null);
});

test("AppConfigStore persists and clears antigravityAcpUsageCache", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-usage-cache-"));
  try {
    const store = new AppConfigStore(path.join(dir, "config.json"));
    assert.equal(store.getAntigravityAcpUsageCache(), null);

    const saved = store.setAntigravityAcpUsageCache({
      description: "Pro Plan",
      groups: [{ name: "Gemini Models", buckets: [] }],
      fetchedAt: 1700000123456,
    });
    assert.equal(saved.fetchedAt, 1700000123456);
    assert.deepEqual(store.getAntigravityAcpUsageCache(), {
      description: "Pro Plan",
      groups: [{ name: "Gemini Models", buckets: [] }],
      fetchedAt: 1700000123456,
    });

    store.setAntigravityAcpUsageCache(null);
    assert.equal(store.getAntigravityAcpUsageCache(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("antigravity status reuses live ACP runtime without spawning probe unless refresh:true", async () => {
  let probeSpawns = 0;
  let liveRuntime = {
    version: "1.5.25",
    models: [{ provider: "antigravity-acp", id: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
    modes: [{ id: "auto", name: "Auto" }],
  };

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    getLiveRuntime: () => liveRuntime,
    loadUsageCache: () => ({
      description: null,
      groups: [{ name: "Gemini Models", buckets: [] }],
      fetchedAt: 50_000,
    }),
    usageTtlMs: 600_000,
    now: () => 60_000,
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ["acp"]);
      probeSpawns += 1;
      const proc = createFakeProc();
      wireFakeAcpProbe(proc, { version: "1.5.26", modelId: "gemini-4-neon" });
      return proc;
    },
  });

  // 有活跃 ACP 频道时直接零子进程秒返，并随状态附带已缓存配额供前端首屏直出
  const snap = await service.status({ allowStale: true });
  assert.equal(snap.connected, true);
  assert.equal(snap.stale, false);
  assert.equal(snap.version, "1.5.25");
  assert.equal(snap.models[0].id, "gemini-4-carbon");
  assert.equal(snap.cachedUsage?.stale, false);
  assert.equal(probeSpawns, 0);

  // 用户手动点「刷新模型列表」（refresh:true）仍执行真实探测
  const forced = await service.status({ refresh: true });
  assert.equal(probeSpawns, 1);
  assert.equal(forced.version, "1.5.26");
  assert.equal(forced.models[0].id, "gemini-4-neon");
});

test("antigravity serializes status probe and usage fetch to prevent concurrent agy contention", async () => {
  let activeProcs = 0;
  let maxConcurrentProcs = 0;
  const spawned = [];

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    loadCache: () => ({
      connected: true,
      version: "1.5.25",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      modes: [],
    }),
    now: () => 100_000,
    spawnFn: (_bin, args) => {
      const proc = createFakeProc();
      activeProcs += 1;
      if (activeProcs > maxConcurrentProcs) maxConcurrentProcs = activeProcs;
      const finish = () => { activeProcs = Math.max(0, activeProcs - 1); };
      proc.once("close", finish);
      spawned.push({ args, proc });
      return proc;
    },
  });

  // 先触发冷状态探测，紧接着触发配额查询：配额子进程必须等状态探测结束后再启动
  const statusPromise = service.status({ refresh: false });
  const usagePromise = service.usage({ refresh: false });
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ["acp"]);

  wireFakeAcpProbe(spawned[0].proc, { version: "1.5.25", modelId: "gemini-4-neon" });
  spawned[0].proc.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
      authMethods: [],
      agentCapabilities: { promptCapabilities: { image: true } },
    },
  })}\n`);

  await statusPromise;
  // 状态探测退出后，配额子进程才被拉起，全程最大并发为 1
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args, ["usage", "--json"]);
  assert.equal(maxConcurrentProcs, 1);

  spawned[1].proc.stdout.write(`${makeUsagePayload(0.8)}\n`);
  spawned[1].proc.emit("close", 0, null);
  const usage = await usagePromise;
  assert.equal(usage.groups[0].buckets[0].usedPercent, 20);
});

test("antigravity usage invalidates early when a bucket reset_time has passed", async () => {
  const resetIso = "2026-12-07T15:00:00Z";
  const resetMs = Date.parse(resetIso);
  let currentNow = resetMs - 60_000; // 重置前 1 分钟抓取
  let usageSpawns = 0;

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    usageTtlMs: 10 * 60 * 1000,
    now: () => currentNow,
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ["usage", "--json"]);
      usageSpawns += 1;
      const proc = createFakeProc();
      queueMicrotask(() => {
        proc.stdout.write(`${JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [{
                name: "Gemini Models",
                buckets: [{
                  id: "gemini-5h",
                  name: "5h",
                  window: "5h",
                  remaining_fraction: usageSpawns === 1 ? 0.5 : 1.0,
                  reset_time: usageSpawns === 1 ? resetIso : "2026-12-07T20:00:00Z",
                }],
              }],
            },
          },
        })}\n`);
        proc.emit("close", 0, null);
      });
      return proc;
    },
  });

  const beforeReset = await service.usage();
  assert.equal(beforeReset.groups[0].buckets[0].usedPercent, 50);
  assert.equal(usageSpawns, 1);

  // 仍在 10 分钟 TTL 内且尚未到 reset_time：直接命中缓存
  currentNow = resetMs - 10_000;
  const stillFresh = await service.usage();
  assert.equal(stillFresh.cached, true);
  assert.equal(usageSpawns, 1);

  // 刚跨过 reset_time（即使仅过了 61 秒 < 10 分钟 TTL）：自动判定过期并重抓新窗口配额
  currentNow = resetMs + 1_000;
  const afterReset = await service.usage();
  assert.equal(usageSpawns, 2);
  assert.equal(afterReset.cached, false);
  assert.equal(afterReset.groups[0].buckets[0].usedPercent, 0);
});

test("scheduleUsageRefresh debounces post-turn background refresh, respects cooldown, and notifies listeners", async () => {
  let currentNow = 200_000;
  let usageSpawns = 0;
  const pushed = [];
  const timers = [];

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    getLiveRuntime: () => ({
      version: "1.5.25",
      models: [{ provider: "antigravity-acp", id: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
      modes: [],
    }),
    onUsageUpdated: (snapshot) => pushed.push(snapshot),
    usageBgDebounceMs: 1500,
    usageBgMinIntervalMs: 45_000,
    now: () => currentNow,
    setTimeoutFn: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ["usage", "--json"]);
      usageSpawns += 1;
      const proc = createFakeProc();
      queueMicrotask(() => {
        proc.stdout.write(`${makeUsagePayload(usageSpawns === 1 ? 0.9 : 0.82)}\n`);
        proc.emit("close", 0, null);
      });
      return proc;
    },
  });

  // 首轮 ACP 对话完成：按默认防抖 1500ms 调度后台静默刷新
  assert.equal(service.scheduleUsageRefresh(), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 1500);

  timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(usageSpawns, 1);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].groups[0].buckets[0].usedPercent, 10);

  // 10 秒后紧接着又完成两轮短对话：合并为一个定时器，并等待剩余 35s 冷却期后再抓
  currentNow += 10_000;
  service.scheduleUsageRefresh();
  service.scheduleUsageRefresh();
  const activeTimers = timers.slice(1).filter((item) => !item.cleared);
  assert.equal(activeTimers.length, 1);
  assert.equal(activeTimers[0].delay, 35_000);

  currentNow += 35_000;
  activeTimers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(usageSpawns, 2);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].groups[0].buckets[0].usedPercent, 18);
  service.dispose();
});

test("provider-manager renders fresh cachedUsage on first paint without extra usage IPC and applies live push updates", async () => {
  let usageIpcCalls = 0;
  const elements = new Map();
  const makeNode = (id = "") => {
    const node = {
      id,
      innerHTML: "",
      disabled: false,
      isConnected: true,
      attributes: new Map(),
      classList: {
        set: new Set(),
        add(cls) { this.set.add(cls); },
        remove(cls) { this.set.delete(cls); },
        contains(cls) { return this.set.has(cls); },
      },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) || null; },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith("#")) return elements.get(sel.slice(1)) || null;
        if (sel === ".prov-nav") return makeNode("prov-nav");
        return null;
      },
      querySelectorAll() { return []; },
    };
    if (id) elements.set(id, node);
    return node;
  };

  const panel = makeNode("prov-panel");
  Object.defineProperty(panel, "innerHTML", {
    get() { return this._html || ""; },
    set(html) {
      this._html = html;
      const metaMatch = html.match(/id="prov-agy-meta">([\s\S]*?)<\/span><button/);
      if (metaMatch) {
        const metaNode = elements.get("prov-agy-meta") || makeNode("prov-agy-meta");
        metaNode.innerHTML = metaMatch[1];
      }
      const usageMatch = html.match(/id="pv-agy-usage" aria-live="polite">([\s\S]*?)<\/div><\/div><div class="prov-option">/);
      if (usageMatch) {
        const usageNode = elements.get("pv-agy-usage") || makeNode("pv-agy-usage");
        usageNode.innerHTML = usageMatch[1];
      }
      if (html.includes('id="pv-agy-usage-refresh"') && !elements.has("pv-agy-usage-refresh")) {
        makeNode("pv-agy-usage-refresh");
      }
    },
  });
  makeNode("pv-close");
  const overlay = makeNode("providers-overlay");
  const modal = makeNode("providers-modal");

  const context = vm.createContext({
    window: {},
    state: {},
    els: { providersOverlay: overlay, providersModal: modal },
    escapeHtml: (s) => String(s),
    updatePickerLabels: () => {},
    toast: () => {},
    showErrorToast: () => {},
    api: {
      readModelsConfig: async () => ({ ok: true, providers: {} }),
      getChatGPTStatus: async () => ({ ok: true, connected: false }),
      piModelCatalog: async () => ({ ok: true, models: [], credentials: [] }),
      getAntigravityAcpStatus: async () => ({
        ok: true,
        installed: true,
        connected: true,
        stale: false,
        version: "1.5.25",
        models: [{ id: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
        permissionMode: "inherit",
        cachedUsage: {
          groups: [{
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Carbon",
            limitReached: false,
            buckets: [{ window: "5h", windowMinutes: 300, usedPercent: 4.5, remainingPercent: 95.5, resetsAt: null }],
          }],
          fetchedAt: 1700000000000,
          cached: true,
          stale: false,
        },
      }),
      getAntigravityAcpUsage: async () => {
        usageIpcCalls += 1;
        return { ok: true, groups: [], fetchedAt: 1700000001000 };
      },
    },
  });

  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/provider-manager.js"), "utf8");
  vm.runInContext(source, context);
  await context.window.openProviderManager({ page: "accounts" });

  // 1. cachedUsage 未过期时首屏直出配额进度条，零额外 getAntigravityAcpUsage IPC 调用、无「刷新中」
  assert.equal(usageIpcCalls, 0);
  assert.match(elements.get("pv-agy-usage").innerHTML, /4\.5%/);
  assert.doesNotMatch(elements.get("prov-agy-meta").innerHTML, /刷新中/);

  // 2. 主进程后台轮次刷新完成后推送新配额，已打开的面板原地实时更新
  context.window.onAntigravityUsageUpdated({
    groups: [{
      name: "Gemini Models",
      description: "Models within this group: Gemini 4 Carbon",
      limitReached: false,
      buckets: [{ window: "5h", windowMinutes: 300, usedPercent: 12.3, remainingPercent: 87.7, resetsAt: null }],
    }],
    fetchedAt: 1700000060000,
  });
  assert.match(elements.get("pv-agy-usage").innerHTML, /12\.3%/);
});

test("AppConfigStore persists thinkingLevels/acpModes and skips no-op antigravityAcpCache writes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-noop-cache-"));
  try {
    const file = path.join(dir, "config.json");
    const store = new AppConfigStore(file);
    let writes = 0;
    const origWrite = store.writeFileAtomic.bind(store);
    store.writeFileAtomic = (cfg) => { writes += 1; return origWrite(cfg); };

    const snap = {
      connected: true,
      version: "1.6.7",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true }],
      modes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
      thinkingLevels: ["low", "medium", "high"],
    };
    store.setAntigravityAcpCache(snap);
    assert.equal(writes, 1);
    const loaded = store.getAntigravityAcpCache();
    assert.deepEqual(loaded.thinkingLevels, ["low", "medium", "high"]);
    assert.deepEqual(loaded.models[0].levels, ["low", "medium", "high"]);
    assert.equal(loaded.acpModes.length, 2);

    // Writing identical snapshot must skip disk write completely.
    store.setAntigravityAcpCache({ ...snap });
    assert.equal(writes, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("antigravity service reuses warm shared host for refresh status and gates background usage when busy", async () => {
  let acpSpawns = 0;
  let usageSpawns = 0;
  let busy = true;

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: () => true,
    isRuntimeBusy: () => busy,
    now: () => 500_000,
    setTimeoutFn: (fn) => { fn(); return { unref() {} }; },
    clearTimeoutFn: () => {},
    spawnFn: (_bin, args) => {
      const proc = createFakeProc();
      if (args[0] === "acp") {
        acpSpawns += 1;
        wireFakeAcpProbe(proc, { version: "1.6.7", modelId: "gemini-4-neon" });
      } else if (args[0] === "usage") {
        usageSpawns += 1;
        queueMicrotask(() => {
          proc.stdout.write(`${makeUsagePayload(0.95)}\n`);
          proc.emit("close", 0, null);
        });
      }
      return proc;
    },
  });

  try {
    await service.warmHost();
    assert.equal(acpSpawns, 1);
    const refreshed = await service.status({ refresh: true });
    assert.equal(refreshed.connected, true);
    assert.equal(acpSpawns, 1, "refresh status must reuse the already-warm shared host");

    // While an ACP channel is busy, scheduleUsageRefresh must not spawn agy usage.
    assert.equal(service.scheduleUsageRefresh(), false);
    assert.equal(usageSpawns, 0);

    busy = false;
    assert.equal(service.scheduleUsageRefresh(), true);
    await new Promise((r) => setImmediate(r));
    assert.equal(usageSpawns, 1);
  } finally {
    service.dispose();
  }
});

test("antigravity service caches binary lookup (60s TTL), caches permission summary by mtime, and keeps warm host on idle grace", async () => {
  let currentNow = 10_000;
  let existsChecks = 0;
  let acpSpawns = 0;

  const service = createAntigravityAcpService({
    binaryPath: "/fake/agy",
    existsSync: (p) => {
      if (p === "/fake/agy") existsChecks += 1;
      return true;
    },
    now: () => currentNow,
    hostIdleGraceMs: 60_000,
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ["acp"]);
      acpSpawns += 1;
      const proc = createFakeProc();
      wireFakeAcpProbe(proc, { version: "1.6.7", modelId: "gemini-4-neon" });
      return proc;
    },
  });

  try {
    // 1. Binary lookup cached within 60s TTL.
    assert.equal(service.resolveBinary(), "/fake/agy");
    assert.equal(service.resolveBinary(), "/fake/agy");
    assert.equal(service.cachedSnapshot().installed, true);
    assert.equal(existsChecks, 1, "repeated resolveBinary/cachedSnapshot hits 60s cache");

    currentNow += 61_000;
    assert.equal(service.resolveBinary(), "/fake/agy");
    assert.equal(existsChecks, 2, "refreshes after 60s TTL");
    service.invalidateBinaryCache();
    assert.equal(service.resolveBinary(), "/fake/agy");
    assert.equal(existsChecks, 3, "invalidateBinaryCache forces refresh");

    // 2. Successful status probe keeps shared host warm during idle grace TTL so next refresh reuses it!
    const snap1 = await service.status({ refresh: true });
    assert.equal(snap1.connected, true);
    assert.equal(acpSpawns, 1);
    assert.equal(service.host.isRunning(), true, "host remains warm after successful connected probe");
    const snap2 = await service.status({ refresh: true });
    assert.equal(snap2.connected, true);
    assert.equal(acpSpawns, 1, "second probe reuses idle-grace warm host with zero extra spawn");

    // 3. Permission summary reads real settings.json and caches cleanly.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-perm-cache-"));
    try {
      const settingsFile = path.join(tmpDir, "settings.json");
      fs.writeFileSync(settingsFile, JSON.stringify({ toolPermission: "default", sandbox: true, permissions: { allow: ["a"], deny: [] } }));
      const p1 = readAntigravityPermissionSummary({ settingsPath: settingsFile });
      const p2 = readAntigravityPermissionSummary({ settingsPath: settingsFile });
      assert.equal(p1.exists, true);
      assert.equal(p1.toolPermission, "default");
      assert.equal(p1.allowCount, 1);
      assert.deepEqual(p1, p2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    service.dispose();
  }
});
