"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { registerAppIpc } = require("../src/main/app-ipc");

function createIpc() {
  const handlers = new Map();
  return { handlers, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
}

test("app IPC exposes startup state and routes shell controls", async () => {
  const { handlers, ipcMain } = createIpc();
  const calls = [];
  const window = {
    minimize: () => calls.push("minimize"),
    isMaximized: () => false,
    maximize: () => calls.push("maximize"),
    close: () => calls.push("close"),
    isDestroyed: () => false,
    isFocused: () => false,
    flashFrame: (value) => calls.push(`flash:${value}`),
  };
  const configStore = {
    addProject: (value) => calls.push(`add:${value}`),
    removeProject: (value) => calls.push(`remove:${value}`),
    setProjectPinned: (value, pinned) => calls.push(`pin:${value}:${pinned}`),
    reorderProjects: (value) => calls.push(`reorder:${value.join(",")}`),
  };
  registerAppIpc({
    ipcMain,
    app: { getPath: () => "/home" },
    BrowserWindow: { fromWebContents: () => "sender-window" },
    dialog: {
      showOpenDialog: async (parent, options) => {
        calls.push(`picker:${parent}:${options.defaultPath}`);
        return { canceled: false, filePaths: ["/project"] };
      },
    },
    clipboard: { writeText: (value) => calls.push(`clipboard:${value}`) },
    getWindow: () => window,
    getStartupRecoveryReady: async () => calls.push("recovery-ready"),
    getStartupRecoveryResult: () => ({ restored: ["one"], failed: [] }),
    loadConfig: () => ({ lastCwd: "/last", recentCwds: ["/recent"] }),
    resolveStartupCwd: () => "/last",
    resolvePiCli: () => "/pi/cli.js",
    getProjects: () => ["/project"],
    getProjectState: () => ({ projects: ["/project"], pinnedProjects: ["/project"] }),
    configStore,
    appearanceStore: { getState: () => ({ theme: "dark" }) },
    emptyProjectCwd: "/empty",
    channelManager: { getCurrentCwd: () => "/current" },
  });

  assert.deepEqual(await handlers.get("app:init")(), {
    piFound: true,
    cliPath: "/pi/cli.js",
    cwd: "/last",
    emptyProjectCwd: "/empty",
    recentCwds: ["/recent"],
    projects: ["/project"],
    pinnedProjects: ["/project"],
    appearance: { theme: "dark" },
    home: "/home",
    versions: { electron: process.versions.electron, node: process.versions.node },
    restartRecovery: { restored: ["one"], failed: [] },
    systemProxyEnabled: false,
    systemProxyUrl: null,
  });
  assert.equal(await handlers.get("folder:pick")({ sender: {} }), "/project");
  await handlers.get("window:minimize")();
  await handlers.get("window:maximize")();
  await handlers.get("window:close")();
  await handlers.get("window:flash")();
  await handlers.get("projects:add")(null, "/new");
  await handlers.get("projects:remove")(null, "/old");
  await handlers.get("projects:setPinned")(null, "/new", 1);
  await handlers.get("projects:reorder")(null, ["/new", "/old"]);
  assert.deepEqual(await handlers.get("projects:list")(), ["/project"]);
  assert.deepEqual(await handlers.get("projects:state")(), { projects: ["/project"], pinnedProjects: ["/project"] });
  assert.deepEqual(await handlers.get("clipboard:writeText")(null, "copied"), { ok: true });
  assert.deepEqual(await handlers.get("clipboard:writeText")(null, 1), { ok: false });
  assert.deepEqual(calls, [
    "recovery-ready",
    "picker:sender-window:/current",
    "minimize",
    "maximize",
    "close",
    "flash:true",
    "add:/new",
    "remove:/old",
    "pin:/new:true",
    "reorder:/new,/old",
    "clipboard:copied",
  ]);
});

test("app IPC defaults startup cwd to the empty workspace", async () => {
  const { handlers, ipcMain } = createIpc();
  registerAppIpc({
    ipcMain,
    app: { getPath: () => "/home" },
    BrowserWindow: { fromWebContents: () => null },
    dialog: {},
    clipboard: {},
    getWindow: () => null,
    getStartupRecoveryReady: async () => {},
    getStartupRecoveryResult: () => null,
    loadConfig: () => ({}),
    resolveStartupCwd: () => "/empty",
    resolvePiCli: () => null,
    getProjectState: () => ({ projects: [], pinnedProjects: [] }),
    configStore: {},
    appearanceStore: { getState: () => ({}) },
    emptyProjectCwd: "/empty",
    channelManager: {},
  });

  assert.equal((await handlers.get("app:init")()).cwd, "/empty");
});
