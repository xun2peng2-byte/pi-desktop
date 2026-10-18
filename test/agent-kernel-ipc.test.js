"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { registerAppIpc } = require("../src/main/app-ipc");

function registerHandlers(overrides = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  registerAppIpc({
    ipcMain,
    app: { getPath: () => "/home" },
    BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    clipboard: { writeText() {} },
    getWindow: () => null,
    getStartupRecoveryResult: () => ({ restored: [], failed: [] }),
    loadConfig: () => ({ lastCwd: "/project" }),
    resolvePiCli: () => "/pi/cli.js",
    getProjects: () => [],
    getProjectState: () => ({ projects: [], pinnedProjects: [] }),
    configStore: { addProject() {}, removeProject() {}, setProjectPinned() {}, reorderProjects() {} },
    appearanceStore: { getState: () => ({}) },
    emptyProjectCwd: "/empty",
    channelManager: { getCurrentCwd: () => "/project", switchKernel: async () => {} },
    ...overrides,
  });
  return handlers;
}

test("kernel IPC rebuilds channels before persisting the new kernel", async () => {
  const order = [];
  let current = { id: "pi", path: "" };
  const handlers = registerHandlers({
    getAgentKernel: () => current,
    validateAgentKernel: (value) => ({ id: value.id, path: value.path || "", ...(value.id === "codex" ? { permissionMode: value.permissionMode || "workspace" } : {}) }),
    saveAgentKernel: (value) => { order.push("save"); current = value; },
    channelManager: {
      getCurrentCwd: () => "/project",
      switchKernel: async (value, { commit }) => {
        order.push(`prepare:${value.id}`);
        assert.equal(current.id, "pi");
        commit();
        order.push("activate");
        return { bundle: { kernel: value.id } };
      },
    },
  });
  const result = await handlers.get("agentKernel:set")(null, { id: "codex" });
  assert.deepEqual(result, { ok: true, kernel: { id: "codex", path: "", permissionMode: "workspace" }, bundle: { kernel: "codex" } });
  assert.deepEqual(order, ["prepare:codex", "save", "activate"]);
});

test("kernel IPC 不持久化失败、取消和已过期的切换", async () => {
  let saved = false;
  let stale = false;
  const handlers = registerHandlers({
    getAgentKernel: () => ({ id: "pi" }),
    saveAgentKernel: () => { saved = true; },
    channelManager: { switchKernel: async () => {
      if (stale) throw Object.assign(new Error("navigation changed"), { stale: true });
      throw new Error("handshake failed");
    } },
  });
  assert.deepEqual(await handlers.get("agentKernel:set")(null, { id: "dsh" }), { ok: false, error: "handshake failed" });
  stale = true;
  assert.deepEqual(await handlers.get("agentKernel:set")(null, { id: "dsh" }), { ok: false, error: "navigation changed", stale: true });
  assert.equal(saved, false);
});

test("permission IPC hot-applies the mode and persists the returned kernel", async () => {
  const applied = [];
  let current = { id: "dsh", path: "", permissionMode: "workspace" };
  const handlers = registerHandlers({
    getAgentKernel: () => current,
    saveAgentPermissionMode: (mode) => {
      applied.push(mode);
      current = { ...current, permissionMode: mode };
      return current;
    },
  });
  const result = await handlers.get("agentKernel:setPermission")(null, "full-access");
  assert.deepEqual(result, { ok: true, kernel: { id: "dsh", path: "", permissionMode: "full-access" } });
  assert.deepEqual(applied, ["full-access"]);
  assert.equal(current.permissionMode, "full-access");
});

test("permission IPC surfaces kernel-side rejection instead of silently ignoring it", async () => {
  const handlers = registerHandlers({
    getAgentKernel: () => ({ id: "dsh", path: "", permissionMode: "workspace" }),
    saveAgentPermissionMode: () => { throw new Error("DeepSeek Harness 不支持「read-only」权限档位"); },
  });
  assert.deepEqual(await handlers.get("agentKernel:setPermission")(null, "read-only"), {
    ok: false,
    error: "DeepSeek Harness 不支持「read-only」权限档位",
  });

  // 旧版本没有该依赖时必须显式失败，而不是静默忽略用户的权限选择。
  const legacy = registerHandlers({ getAgentKernel: () => ({ id: "dsh", path: "" }) });
  assert.deepEqual(await legacy.get("agentKernel:setPermission")(null, "full-access"), {
    ok: false,
    error: "当前版本不支持权限档位设置",
  });
});
