"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { AppConfigStore } = require("../src/main/app-config-store");
const { ModelsStore, describeProviders, providerFamily } = require("../src/main/models-store");
const { registerRuntimeIpc } = require("../src/main/runtime-ipc");
const { ResourceReloader } = require("../src/main/resource-reloader");
const { UpdateController } = require("../src/main/update-controller");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-services-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("AppConfigStore owns project order plus pinned projects and sessions", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);

  assert.deepEqual(store.read(), {});
  const project = path.join(dir, "one");
  const second = path.join(dir, "two");
  const third = path.join(dir, "three");
  store.rememberCwd(project);
  store.addProject(project);
  store.addProject(second);
  store.addProject(third);
  assert.deepEqual(store.getProjects(), [third, second, project]);

  assert.deepEqual(store.setProjectPinned(project, true), {
    projects: [project, third, second],
    pinnedProjects: [project],
  });
  assert.deepEqual(store.reorderProjects([project, second, third]), {
    projects: [project, second, third],
    pinnedProjects: [project],
  });
  store.rememberCwd(third);
  assert.deepEqual(store.getProjectState(), {
    projects: [project, second, third],
    pinnedProjects: [project],
  }, "visiting a project must not overwrite the user's order");

  store.setPinned("session.jsonl", true);

  assert.deepEqual(store.getPinned(), ["session.jsonl"]);
  assert.deepEqual(store.setPinned("session.jsonl", false), []);

  store.removeProject(project);
  assert.deepEqual(store.getProjectState(), {
    projects: [second, third],
    pinnedProjects: [],
  });
});

test("AppConfigStore persists Codex sessions with a kernel mapping", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);

  const saved = store.setCodexSession({
    file: "codex-thread-1",
    id: "thread-1",
    cwd: path.join(dir, "project"),
    title: "Fix persistence",
    mtime: 42,
  });

  assert.equal(saved.file, "codex-thread-1");
  assert.equal(store.getSessionKernel("codex-thread-1"), "codex");
  assert.deepEqual(store.getCodexSessions(), [{
    file: "codex-thread-1",
    id: "thread-1",
    cwd: path.join(dir, "project"),
    timestamp: saved.timestamp,
    name: null,
    title: "Fix persistence",
    model: null,
    thinkingLevel: "off",
    mtime: 42,
    size: 0,
    kernel: "codex",
  }]);

  assert.equal(store.removeCodexSession("codex-thread-1"), true);
  assert.deepEqual(store.getCodexSessions(), []);
  assert.equal(store.getSessionKernel("codex-thread-1"), null);
});

test("旧版本的 dsh 占位标题（dsh 会话 <id 前 8 位>）不再出现在会话列表里", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);
  store.setDshSession({ file: "dsh-0dfda80a", id: "0dfda80a", cwd: dir, title: "dsh 会话 0dfda80a", mtime: 7 });
  store.setDshSession({ file: "dsh-real-1", id: "real-1", cwd: dir, title: "真实的对话", mtime: 8 });

  assert.deepEqual(store.getDshSessions().map((session) => session.file), ["dsh-real-1"]);
});

test("AppConfigStore keeps dsh sessions in their own index next to Codex", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);

  const saved = store.setDshSession({
    file: "dsh-0dfda80a",
    id: "0dfda80a",
    cwd: path.join(dir, "project"),
    title: "DeepSeek 会话",
    model: { id: "deepseek-flash", name: "DeepSeek-V41-Flash", provider: "deepseek-official", reasoning: true },
    thinkingLevel: "low",
    mtime: 7,
  });

  assert.equal(saved.kernel, "dsh");
  assert.equal(store.getSessionKernel("dsh-0dfda80a"), "dsh");
  assert.deepEqual(store.getDshSessions(), [{
    file: "dsh-0dfda80a",
    id: "0dfda80a",
    cwd: path.join(dir, "project"),
    timestamp: saved.timestamp,
    name: null,
    title: "DeepSeek 会话",
    model: {
      id: "deepseek-flash",
      name: "DeepSeek-V41-Flash",
      provider: "deepseek-official",
      reasoning: true,
      supportedReasoningEfforts: [],
    },
    thinkingLevel: "low",
    mtime: 7,
    size: 0,
    kernel: "dsh",
  }]);
  // 两个外部内核的索引互不干扰
  assert.deepEqual(store.getCodexSessions(), []);
  store.setCodexSession({ file: "codex-thread-1", id: "thread-1", title: "Codex 会话", mtime: 8 });
  assert.deepEqual(store.getDshSessions().map((session) => session.file), ["dsh-0dfda80a"]);
  assert.deepEqual(store.getCodexSessions().map((session) => session.file), ["codex-thread-1"]);

  assert.equal(store.removeExternalSession("dsh-0dfda80a"), true);
  assert.deepEqual(store.getDshSessions(), []);
  assert.equal(store.getSessionKernel("dsh-0dfda80a"), null);
  assert.deepEqual(store.getCodexSessions().map((session) => session.file), ["codex-thread-1"]);
});

test("AppConfigStore persists the Codex Fast mode preference", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);

  assert.equal(store.getCodexFastMode(), false);
  assert.equal(store.setCodexFastMode(true), true);
  assert.equal(store.getCodexFastMode(), true);
  assert.equal(store.setCodexFastMode(false), false);
  assert.equal(store.getCodexFastMode(), false);
});

test("AppConfigStore hides legacy unnamed empty Codex sessions", (t) => {
  const dir = tempDir(t);
  const store = new AppConfigStore(path.join(dir, "config.json"), dir);
  store.write({ codexSessions: {
    "codex-empty": { file: "codex-empty", title: "(empty session)", name: null },
    "codex-named": { file: "codex-named", title: "(empty session)", name: "Scratch" },
  } });

  assert.deepEqual(store.getCodexSessions().map((session) => session.file), ["codex-named"]);
});

test("AppConfigStore remembers an empty workspace without treating it as a project", (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, "project");
  const emptyProject = path.join(dir, "empty-project");
  const store = new AppConfigStore(path.join(dir, "config.json"), project, {
    excludedProjects: [emptyProject],
  });

  store.rememberCwd(project);
  store.rememberCwd(emptyProject);
  store.addProject(emptyProject);

  const config = store.read();
  assert.equal(config.lastCwd, emptyProject);
  assert.deepEqual(config.recentCwds, [project]);
  assert.deepEqual(store.getProjects(), [project]);
});

test("AppConfigStore keeps navigation usable with corrupt or unwritable state", (t) => {
  const dir = tempDir(t);
  const corruptFile = path.join(dir, "corrupt.json");
  fs.writeFileSync(corruptFile, "{not-json");
  const recovering = new AppConfigStore(corruptFile, "fallback-project");

  assert.deepEqual(recovering.read(), {});
  assert.deepEqual(recovering.getProjects(), ["fallback-project"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(corruptFile, "utf8")).projects, ["fallback-project"]);

  const unwritableTarget = path.join(dir, "config-as-directory");
  fs.mkdirSync(unwritableTarget);
  const bestEffort = new AppConfigStore(unwritableTarget, "fallback-project");
  assert.deepEqual(bestEffort.read(), {});
  assert.doesNotThrow(() => bestEffort.rememberCwd("another-project"));
  assert.deepEqual(bestEffort.getProjects(), ["fallback-project"]);
});

test("AppConfigStore serves isolated snapshots from its in-memory cache", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "config.json");
  const store = new AppConfigStore(file, dir);
  store.write({ nested: { enabled: true } });

  const snapshot = store.read();
  snapshot.nested.enabled = false;

  assert.equal(store.read().nested.enabled, true);
});

test("ModelsStore preserves unrelated model configuration", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.json");
  fs.writeFileSync(file, JSON.stringify({ defaultModel: "existing", providers: { old: { name: "Old" } } }));
  const store = new ModelsStore(dir);

  store.saveProviders({ batch: { name: "Batch" } });
  store.saveProvider("new", "old", { name: "New" });
  let json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(json.defaultModel, "existing");
  assert.deepEqual(Object.keys(json.providers), ["batch", "new"]);

  store.deleteProvider("new");
  json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(json.defaultModel, "existing");
  assert.deepEqual(json.providers, { batch: { name: "Batch" } });
});

test("ModelsStore saves and clears the visionModel config without touching providers", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.json");
  fs.writeFileSync(file, JSON.stringify({ providers: { opencode: { name: "opencode" } } }));
  const store = new ModelsStore(dir);

  assert.equal(store.read().visionModel, null);
  store.saveVisionModel({ provider: "opencode", model: "mimo-v2.5" });
  assert.deepEqual(store.read().visionModel, { provider: "opencode", model: "mimo-v2.5" });
  let json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(json.providers, { opencode: { name: "opencode" } }, "供应商配置不受影响");
  assert.deepEqual(json.visionModel, { provider: "opencode", model: "mimo-v2.5" });

  store.saveVisionModel(null);
  assert.equal(store.read().visionModel, null);
  json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(json.visionModel, undefined, "清空后不再保留 visionModel 键");
});

test("ModelsStore saves multiple API keys as a provider family", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.json");
  const store = new ModelsStore(dir);
  store.saveProviders({
    keep: { name: "Keep" },
    packycode: { name: "packycode", apiKey: "old", models: [{ id: "m1" }] },
  });

  store.saveProviderFamily("packycode", {
    packycode: { name: "packycode", apiKey: "aaa", keyLabel: "主账号", models: [{ id: "m1" }] },
    "packycode__k2": { name: "packycode", apiKey: "bbb", keyLabel: "工作", models: [{ id: "m1" }] },
  });
  let json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(json.providers.keep.name, "Keep");
  assert.equal(json.providers.packycode.family, "packycode");
  assert.equal(json.providers.packycode.keyLabel, "主账号");
  assert.equal(json.providers["packycode__k2"].family, "packycode");
  assert.equal(json.providers["packycode__k2"].apiKey, "bbb");
  assert.deepEqual(describeProviders(json.providers).providerMeta.packycode, {
    family: "packycode",
    keyLabel: "主账号",
  });
  assert.equal(providerFamily("packycode__k2", json.providers["packycode__k2"]), "packycode");

  store.saveProviderFamily("packycode", {
    packycode: { name: "packycode", apiKey: "aaa", models: [{ id: "m1" }] },
  });
  json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(json.providers.packycode.family, undefined);
  assert.equal(json.providers["packycode__k2"], undefined);

  store.saveProviderFamily("packycode", {
    packycode: { name: "packycode", apiKey: "aaa", keyLabel: "主账号", models: [{ id: "m1" }] },
    "packycode__k2": { name: "packycode", apiKey: "bbb", keyLabel: "工作", models: [{ id: "m1" }] },
  });
  store.deleteProvider("packycode");
  json = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(json.providers, { keep: { name: "Keep" } });
});

test("ModelsStore does not overwrite an unrelated provider key", (t) => {
  const dir = tempDir(t);
  const store = new ModelsStore(dir);
  store.saveProviders({
    packycode: { name: "packycode", apiKey: "aaa" },
    "packycode__k2": { name: "Other", apiKey: "other" },
  });

  assert.throws(
    () => store.saveProviderFamily("packycode", {
      packycode: { name: "packycode", apiKey: "aaa" },
      "packycode__k2": { name: "packycode", apiKey: "bbb" },
    }),
    /供应商 Key ID 已存在/
  );
  assert.equal(store.read().providers["packycode__k2"].apiKey, "other");
});

test("model price changes notify the usage dashboard immediately", async () => {
  const handlers = new Map();
  const modelChanges = [];
  const importSelections = [];
  const rendererEvents = [];
  const piCalls = [];
  let restarts = 0;
  registerRuntimeIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getVersion: () => "1.0.0" },
    resolvePiCli: () => null,
    modelsStore: {
      read: () => ({ providers: {} }),
      saveProvider: (...args) => modelChanges.push(["save", ...args]),
      saveProviderFamily: (...args) => modelChanges.push(["family", ...args]),
      saveProviders: (...args) => modelChanges.push(["batch", ...args]),
      deleteProvider: (...args) => modelChanges.push(["delete", ...args]),
    },
    providerAutomation: {
      discoverModels: async (config) => ({ models: [{ id: config.baseUrl }], discoveredCount: 1 }),
      enrichModels: async (_config, models) => ({ models, enrichedCount: 0 }),
      scanCcSwitch: () => ({ found: true, candidates: [{ id: "imported", agent: "codex", name: "Imported" }] }),
      importCcSwitch: async (store, selectedIds) => {
        importSelections.push(selectedIds);
        store.saveProviders({ imported: { models: [] } });
        return { found: true, imported: 1, skipped: 0 };
      },
    },
    resourceReloader: {
      restartIdleChannels: async () => {
        restarts += 1;
        return { restarted: true };
      },
      installPi: async (maintenance) => ({ installed: await maintenance.install() }),
    },
    piMaintenance: {
      latestVersion: async () => {
        piCalls.push("latest");
        return "2.0.0";
      },
      install: async () => {
        piCalls.push("install");
        return "2.0.0";
      },
    },
    sendToRenderer: (...args) => rendererEvents.push(args),
  });

  assert.deepEqual(
    await handlers.get("modelsConfig:saveProvider")({}, "routercode", null, { models: [] }),
    { ok: true, restarted: true }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:saveProviderFamily")({}, "packycode", { packycode: { models: [] } }),
    { ok: true, restarted: true }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:deleteProvider")({}, "routercode"),
    { ok: true, restarted: true }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:scanCcSwitch")({}),
    { ok: true, found: true, candidates: [{ id: "imported", agent: "codex", name: "Imported" }] }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:importCcSwitch")({}, ["imported"]),
    { ok: true, found: true, imported: 1, skipped: 0, restarted: true }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:discover")({}, { baseUrl: "auto-model" }),
    { ok: true, models: [{ id: "auto-model" }], discoveredCount: 1 }
  );
  assert.deepEqual(
    await handlers.get("modelsConfig:enrich")({}, {}, [{ id: "manual" }]),
    { ok: true, models: [{ id: "manual" }], enrichedCount: 0 }
  );
  assert.deepEqual(await handlers.get("pi:checkUpdate")(), {
    ok: true,
    latest: "2.0.0",
    current: null,
    hasUpdate: false,
    supportedVersion: "0.99.1",
    canInstall: true,
  });
  assert.deepEqual(await handlers.get("pi:update")(), { ok: true, installed: "2.0.0" });
  assert.deepEqual(modelChanges, [
    ["save", "routercode", null, { models: [] }],
    ["family", "packycode", { packycode: { models: [] } }],
    ["delete", "routercode"],
    ["batch", { imported: { models: [] } }],
  ]);
  assert.deepEqual(importSelections, [["imported"]]);
  assert.equal(restarts, 4);
  assert.deepEqual(piCalls, ["latest", "install"]);
  assert.deepEqual(rendererEvents, [
    ["pi:event", { type: "__usage_updated__", reason: "model_pricing" }],
    ["pi:event", { type: "__usage_updated__", reason: "model_pricing" }],
    ["pi:event", { type: "__usage_updated__", reason: "model_pricing" }],
    ["pi:event", { type: "__usage_updated__", reason: "model_pricing" }],
  ]);
});

test("vision:describe routes image description through the opencode MiMo model", async () => {
  const handlers = new Map();
  const visionCalls = [];
  const visionModelSaved = [];
  registerRuntimeIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getVersion: () => "1.0.0" },
    resolvePiCli: () => null,
    modelsStore: {
      read: () => ({
        providers: {
          opencode: {
            baseUrl: "https://opencode.ai/zen/go/v1",
            apiKey: "sk-vision",
            models: [{ id: "mimo-v2-omni", input: ["text", "image"] }],
          },
        },
        visionModel: { provider: "opencode", model: "mimo-v2-omni" },
      }),
      saveVisionModel: (visionModel) => visionModelSaved.push(visionModel),
    },
    providerAutomation: {
      fetch: async (url, options) => {
        visionCalls.push({ url, options });
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "图片里有红色按钮" } }] }) };
      },
    },
    resourceReloader: {},
    piMaintenance: {},
    sendToRenderer: () => {},
  });

  const result = await handlers.get("vision:describe")({}, {
    text: "这图里有什么？",
    images: [{ data: "AAAA", mimeType: "image/png" }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.description, "图片里有红色按钮");
  assert.equal(result.providerId, "opencode");
  assert.equal(result.modelId, "mimo-v2-omni", "应使用用户配置的识图模型");
  assert.equal(visionCalls.length, 1);
  assert.equal(visionCalls[0].url, "https://opencode.ai/zen/go/v1/chat/completions");
  assert.equal(JSON.parse(visionCalls[0].options.body).messages[0].content[1].image_url.url, "data:image/png;base64,AAAA");

  const saved = await handlers.get("modelsConfig:setVisionModel")({}, { provider: "opencode", model: "mimo-v2.5" });
  assert.equal(saved.ok, true);
  assert.deepEqual(visionModelSaved, [{ provider: "opencode", model: "mimo-v2.5" }]);
});

test("ResourceReloader stops only idle channels and restores the active session", async () => {
  const stopped = [];
  const idleActive = { sessionFile: "active.jsonl", idle: true, client: { stop: () => stopped.push("active") } };
  const busy = { sessionFile: "busy.jsonl", idle: false, client: { stop: () => stopped.push("busy") } };
  const pool = new Map([[idleActive.sessionFile, idleActive], [busy.sessionFile, busy]]);
  const channels = {
    pool,
    activeChannel: () => idleActive,
    stopStartingChannels() {},
    switchToSession: async (file) => ({ file }),
    connectProject: async (cwd) => ({ cwd }),
    getCurrentCwd: () => "project",
  };
  const reloader = new ResourceReloader(channels, (channel) => Boolean(channel && channel.idle));

  const result = await reloader.restartIdleChannels();
  assert.deepEqual(stopped, ["active"]);
  assert.deepEqual([...pool.keys()], ["busy.jsonl"]);
  assert.deepEqual(result, { restarted: true, bundle: { file: "active.jsonl" } });
});

test("ResourceReloader restores an idle active session after Pi maintenance", async () => {
  const stopped = [];
  const restored = [];
  const active = { sessionFile: "active.jsonl", idle: true, client: { stop: () => stopped.push("active") } };
  const channels = {
    pool: new Map([[active.sessionFile, active]]),
    allChannelsIdle: () => true,
    activeChannel: () => active,
    stopStartingChannels() {},
    switchToSession: async (file) => {
      restored.push(file);
      return { file };
    },
    connectProject: async () => ({}),
    getCurrentCwd: () => "project",
  };
  const reloader = new ResourceReloader(channels, (channel) => Boolean(channel && channel.idle));
  const maintenance = {
    install: async ({ beforeStart }) => {
      beforeStart();
      return { updated: false, version: "1.0.0" };
    },
  };

  const result = await reloader.installPi(maintenance);
  assert.deepEqual(stopped, ["active"]);
  assert.deepEqual(restored, ["active.jsonl"]);
  assert.deepEqual(result, {
    updated: false,
    version: "1.0.0",
    restarted: true,
    bundle: { file: "active.jsonl" },
  });
});

test("UpdateController deduplicates concurrent checks and emits status", async () => {
  let resolveCheck;
  let checks = 0;
  const sent = [];
  const updater = {
    checkForUpdates: () => {
      checks += 1;
      return new Promise((resolve) => { resolveCheck = resolve; });
    },
  };
  const controller = new UpdateController({
    app: { getAppPath: () => "app", getVersion: () => "1.0.0" },
    ipcMain: { handle() {} },
    updater,
    sendToRenderer: (channel, payload) => sent.push([channel, payload]),
    killAllChannels() {},
  });

  const first = controller.check();
  const second = controller.check();
  assert.equal(checks, 1);
  resolveCheck({ behind: 1, ahead: 0, commits: [] });
  assert.deepEqual(await first, await second);
  assert.equal(sent[0][0], "git:updateStatus");
  assert.equal(sent[1][0], "git:updateToast");
});

test("OpenCode Go official login validates the key, saves the provider, and restarts idle channels", async () => {
  const handlers = new Map();
  const modelChanges = [];
  let restarts = 0;
  let goFetch = async () => ({ ok: true, status: 200 });
  registerRuntimeIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getVersion: () => "1.0.0" },
    resolvePiCli: () => null,
    modelsStore: {
      saveProvider: (...args) => modelChanges.push(["save", ...args]),
      deleteProvider: () => {},
    },
    providerAutomation: {
      fetch: (...args) => goFetch(...args),
      discoverModels: async () => ({ models: [], discoveredCount: 0 }),
      enrichModels: async (_config, models) => ({ models, enrichedCount: 0 }),
      scanCcSwitch: () => ({ found: false, candidates: [] }),
      importCcSwitch: async () => ({ found: false, imported: 0 }),
    },
    resourceReloader: {
      restartIdleChannels: async () => {
        restarts += 1;
        return { restarted: true };
      },
    },
    piMaintenance: { latestVersion: async () => null, install: async () => "1.0.0" },
    sendToRenderer: () => {},
  });

  // 校验通过：保存为内置 opencode-go 供应商（只写 name + apiKey，模型由 pi 内置目录提供）
  const ok = await handlers.get("modelsConfig:loginOpenCodeGo")({}, "  op_key_123 ");
  assert.deepEqual(ok, { ok: true, restarted: true, warning: undefined });
  assert.deepEqual(modelChanges, [["save", "opencode-go", null, { name: "OpenCode Go", apiKey: "op_key_123" }]]);
  assert.equal(restarts, 1);

  // 空 Key 拒绝
  const empty = await handlers.get("modelsConfig:loginOpenCodeGo")({}, "  ");
  assert.equal(empty.ok, false);
  assert.match(empty.error, /请粘贴/);
  assert.equal(modelChanges.length, 1);

  // 401：明确报无效，不保存
  goFetch = async () => ({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ error: { message: "invalid api key" } }),
  });
  const rejected = await handlers.get("modelsConfig:loginOpenCodeGo")({}, "op_bad");
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /无效/);
  assert.match(rejected.error, /invalid api key/);
  assert.equal(modelChanges.length, 1);

  // 网络不可达：仍保存，但返回警告
  goFetch = async () => {
    throw new Error("getaddrinfo ENOTFOUND opencode.ai");
  };
  const offline = await handlers.get("modelsConfig:loginOpenCodeGo")({}, "op_key_456");
  assert.equal(offline.ok, true);
  assert.match(offline.warning, /网络不可达/);
  assert.deepEqual(modelChanges.at(-1), ["save", "opencode-go", null, { name: "OpenCode Go", apiKey: "op_key_456" }]);
  assert.equal(restarts, 2);
});

test("Codex account IPC exposes status, OAuth login, usage, and logout", async () => {
  const handlers = new Map();
  const calls = [];
  let restarts = 0;
  registerRuntimeIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getVersion: () => "1.0.0" },
    resolvePiCli: () => null,
    modelsStore: { read: () => ({ providers: {} }) },
    providerAutomation: {},
    resourceReloader: {
      restartIdleChannels: async () => {
        restarts += 1;
        return { restarted: true };
      },
    },
    piMaintenance: {},
    sendToRenderer: () => {},
    codexAccount: {
      status: async () => ({ connected: true }),
      login: async () => {
        calls.push("login");
        return { connected: true };
      },
      usage: async () => ({ planType: "pro", limits: [] }),
      logout: async () => {
        calls.push("logout");
        return { connected: false };
      },
    },
  });

  assert.deepEqual(await handlers.get("codexAccount:status")({}), { ok: true, connected: true });
  assert.deepEqual(await handlers.get("codexAccount:usage")({}), { ok: true, planType: "pro", limits: [] });
  assert.deepEqual(await handlers.get("codexAccount:login")({}), { ok: true, connected: true, restarted: true });
  assert.deepEqual(await handlers.get("codexAccount:logout")({}), { ok: true, connected: false, restarted: true });
  assert.deepEqual(calls, ["login", "logout"]);
  assert.equal(restarts, 2);
});

test("Codex Fast mode IPC persists the preference and updates live channels", async () => {
  const handlers = new Map();
  let fastMode = false;
  let connected = false;
  let updated;
  registerRuntimeIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: { getVersion: () => "1.0.0" },
    resolvePiCli: () => null,
    modelsStore: { read: () => ({ providers: {} }) },
    providerAutomation: {},
    resourceReloader: {},
    piMaintenance: {},
    sendToRenderer: () => {},
    codexAccount: { status: async () => ({ connected }) },
    getCodexFastMode: () => fastMode,
    setCodexFastMode: (value) => { fastMode = value; return fastMode; },
    channelManager: {
      setCodexFastMode: (value) => {
        updated = value;
        return { fastMode: value, updated: 2 };
      },
    },
  });

  assert.deepEqual(await handlers.get("codexAccount:status")({}), { ok: true, connected: false, fastMode: false });
  const rejected = await handlers.get("codexAccount:setFastMode")({}, true);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /官方账户/);
  connected = true;
  assert.deepEqual(await handlers.get("codexAccount:setFastMode")({}, true), {
    ok: true,
    fastMode: true,
    updated: 2,
  });
  assert.equal(fastMode, true);
  assert.equal(updated, true);
});
