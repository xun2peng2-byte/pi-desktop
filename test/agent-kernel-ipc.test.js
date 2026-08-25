"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { registerAppIpc } = require("../src/main/app-ipc");

test("kernel IPC rebuilds channels before persisting the new kernel", async () => {
  const handlers = new Map();
  const order = [];
  let current = { id: "pi", path: "" };
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  registerAppIpc({
    ipcMain,
    app: { getPath: () => "/home" },
    BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    clipboard: { writeText() {} },
    getWindow: () => null,
    getStartupRecoveryReady: async () => {},
    getStartupRecoveryResult: () => ({ restored: [], failed: [] }),
    loadConfig: () => ({ lastCwd: "/project" }),
    resolvePiCli: () => "/pi/cli.js",
    getAgentKernel: () => current,
    validateAgentKernel: (value) => ({ id: value.id, path: value.path || "", ...(value.id === "codex" ? { permissionMode: value.permissionMode || "workspace" } : {}) }),
    saveAgentKernel: (value) => { order.push("save"); current = value; },
    getProjects: () => [],
    getProjectState: () => ({ projects: [], pinnedProjects: [] }),
    configStore: { addProject() {}, removeProject() {}, setProjectPinned() {}, reorderProjects() {} },
    appearanceStore: { getState: () => ({}) },
    emptyProjectCwd: "/empty",
    channelManager: {
      getCurrentCwd: () => "/project",
      setKernel: async (value) => { order.push(`switch:${value.id}`); assert.equal(current.id, "pi"); },
    },
  });
  const result = await handlers.get("agentKernel:set")(null, { id: "codex" });
  assert.deepEqual(result, { ok: true, kernel: { id: "codex", path: "", permissionMode: "workspace" } });
  assert.deepEqual(order, ["switch:codex", "save"]);
});
