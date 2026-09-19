"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AppConfigStore } = require("../src/main/app-config-store");
const { readGeneralSettings, registerGeneralSettingsIpc } = require("../src/main/general-settings");

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-general-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new AppConfigStore(path.join(root, "config.json"), root);
  store.writeStrict({ lastCwd: root, projects: [root], ...options.config });
  const handlers = new Map();
  const activeSettings = readGeneralSettings(store.read(), root);
  registerGeneralSettingsIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    configStore: store, defaultCwd: root, activeSettings, platform: options.platform || "win32",
    getAgentKernel: () => ({ id: "pi" }),
    openers: { listDefaultOpeners: async () => [{ id: "pycharm", label: "PyCharm" }] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    BrowserWindow: { fromWebContents: () => null }, getWindow: () => null,
    createEnvironment: () => ({ distributions: async () => ["Ubuntu"], check: options.check || (async () => {}), toAgentPath: (value) => value }),
  });
  return { root, store, activeSettings, invoke: (method, value) => handlers.get(`generalSettings:${method}`)({ sender: {} }, value) };
}

test("new installations keep native agents and system file openers", async (t) => {
  const { root, invoke } = setup(t);
  const info = await invoke("get");
  assert.equal(info.settings.emptyProjectCwd, root);
  assert.equal(info.settings.agentEnvironment, "native");
  assert.equal(info.settings.defaultFileOpener, "system");
  assert.equal(info.restartRequired, false);
  assert.deepEqual(info.distributions, ["Ubuntu"]);
});

test("directory and environment persist without changing the running workspace", async (t) => {
  const { root, store, activeSettings, invoke } = setup(t);
  const nextDir = path.join(root, "自定义 工作目录");
  fs.mkdirSync(nextDir);
  const result = await invoke("save", { emptyProjectCwd: nextDir, agentEnvironment: "wsl", wslDistribution: "Ubuntu" });
  assert.equal(result.ok, true);
  assert.equal(result.restartRequired, true);
  assert.equal(activeSettings.emptyProjectCwd, root);
  assert.equal(activeSettings.agentEnvironment, "native");
  const restored = new AppConfigStore(store.file, root).read();
  assert.equal(restored.generalSettings.emptyProjectCwd, nextDir);
  assert.equal(restored.lastCwd, nextDir);
  assert.deepEqual(restored.emptyProjectDirectories, [root, nextDir]);
  assert.equal(fs.existsSync(root), true);
});

test("file opener changes apply immediately and cancelling pickers changes nothing", async (t) => {
  const { root, store, invoke } = setup(t);
  assert.equal((await invoke("save", { defaultFileOpener: "pycharm" })).restartRequired, false);
  assert.equal(store.read().generalSettings.defaultFileOpener, "pycharm");
  const custom = path.join(root, "editor.exe");
  fs.writeFileSync(custom, "stub");
  assert.equal((await invoke("save", { defaultFileOpener: "custom", customFileOpener: custom })).ok, true);
  const saved = store.read();
  assert.equal(await invoke("pickDirectory"), null);
  assert.equal(await invoke("pickApplication"), null);
  assert.deepEqual(store.read(), saved);
});

test("unavailable WSL leaves persisted settings untouched", async (t) => {
  const { store, invoke } = setup(t, { check: async () => { throw new Error("WSL 中未找到 Linux 版 node"); } });
  const before = store.read();
  const result = await invoke("save", { agentEnvironment: "wsl" });
  assert.equal(result.ok, false);
  assert.match(result.error, /Linux 版 node/);
  assert.deepEqual(store.read(), before);
});

test("invalid directories, applications and platforms cannot overwrite valid settings", async (t) => {
  const { store, invoke } = setup(t, { platform: "linux" });
  const before = store.read();
  for (const patch of [{ emptyProjectCwd: "relative" }, { defaultFileOpener: "not-installed" }, { defaultFileOpener: "custom", customFileOpener: "missing" }, { agentEnvironment: "wsl" }, { agentEnvironment: "invalid" }, { emptyProjectCwd: 4 }]) {
    assert.equal((await invoke("save", patch)).ok, false);
    assert.deepEqual(store.read(), before);
  }
});

test("async WSL validation preserves unrelated updates and reverting clears restart notice", async (t) => {
  let store;
  const setupResult = setup(t, { check: async () => store.update((config) => { config.pinned = ["new-session"]; }) });
  store = setupResult.store;
  assert.equal((await setupResult.invoke("save", { agentEnvironment: "wsl" })).ok, true);
  assert.deepEqual(store.read().pinned, ["new-session"]);
  assert.equal((await setupResult.invoke("save", { agentEnvironment: "native" })).restartRequired, false);
});

test("write errors are reported instead of claiming settings were saved", async (t) => {
  const { store, invoke } = setup(t);
  store.writeStrict = () => { throw new Error("disk full"); };
  const result = await invoke("save", { defaultFileOpener: "pycharm" });
  assert.deepEqual(result, { ok: false, error: "disk full" });
});
