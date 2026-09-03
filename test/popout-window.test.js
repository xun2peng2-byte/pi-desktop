"use strict";

// 标签页拆分到小窗：窗口控制按发送者路由 + IPC 守卫信任所有应用窗口。

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { registerAppIpc } = require("../src/main/app-ipc");
const { installIpcSenderGuard } = require("../src/main/ipc-security");

function createIpc() {
  const handlers = new Map();
  return { handlers, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
}

test("窗口控制作用于发起调用的窗口，无发送者时回落主窗口", async () => {
  const { handlers, ipcMain } = createIpc();
  const calls = [];
  const mainWindow = {
    minimize: () => calls.push("main:minimize"),
    isMaximized: () => false,
    maximize: () => calls.push("main:maximize"),
    unmaximize: () => calls.push("main:unmaximize"),
    close: () => calls.push("main:close"),
    isDestroyed: () => false,
    isFocused: () => true,
    flashFrame: (value) => calls.push(`main:flash:${value}`),
  };
  const popoutContents = { id: "popout" };
  const popoutWindow = {
    minimize: () => calls.push("popout:minimize"),
    isMaximized: () => true,
    unmaximize: () => calls.push("popout:unmaximize"),
    close: () => calls.push("popout:close"),
    isDestroyed: () => false,
    isFocused: () => false,
    flashFrame: (value) => calls.push(`popout:flash:${value}`),
  };
  registerAppIpc({
    ipcMain,
    app: { getPath: () => "/home" },
    BrowserWindow: { fromWebContents: (sender) => (sender === popoutContents ? popoutWindow : null) },
    dialog: {},
    clipboard: {},
    getWindow: () => mainWindow,
    getStartupRecoveryReady: async () => {},
    getStartupRecoveryResult: () => null,
    loadConfig: () => ({}),
    resolvePiCli: () => null,
    getProjectState: () => ({ projects: [], pinnedProjects: [] }),
    configStore: {},
    appearanceStore: { getState: () => ({}) },
    emptyProjectCwd: "/empty",
    channelManager: {},
  });

  // 小窗发起：只操作小窗（最大化状态下点窗口按钮应还原小窗，而非主窗口）。
  await handlers.get("window:minimize")({ sender: popoutContents });
  await handlers.get("window:maximize")({ sender: popoutContents });
  await handlers.get("window:close")({ sender: popoutContents });
  await handlers.get("window:flash")({ sender: popoutContents });
  assert.deepEqual(calls, ["popout:minimize", "popout:unmaximize", "popout:close", "popout:flash:true"]);

  // 无发送者（旧调用路径）：回落主窗口。
  calls.length = 0;
  await handlers.get("window:minimize")();
  await handlers.get("window:maximize")();
  await handlers.get("window:close")();
  assert.deepEqual(calls, ["main:minimize", "main:maximize", "main:close"]);
});

test("IPC 守卫信任主窗口与小窗，拒绝其他发送者", async () => {
  const handlers = new Map();
  const ipcMain = { handle: (channel, listener) => handlers.set(channel, listener) };
  const rendererFile = path.resolve("src/renderer/index.html");
  const mainContents = {};
  const popoutContents = {};
  const mainWindow = { isDestroyed: () => false, webContents: mainContents };
  const popoutWindow = { isDestroyed: () => false, webContents: popoutContents };
  installIpcSenderGuard(ipcMain, {
    rendererFile,
    getWindow: () => mainWindow,
    getWindows: () => [mainWindow, popoutWindow],
  });
  ipcMain.handle("detach", (_event, value) => value);
  const frame = { url: `${pathToFileURL(rendererFile)}#popout=abc` };
  assert.equal(await handlers.get("detach")({ sender: mainContents, senderFrame: frame }, "main"), "main");
  assert.equal(await handlers.get("detach")({ sender: popoutContents, senderFrame: frame }, "popout"), "popout");
  assert.throws(() => handlers.get("detach")({ sender: {}, senderFrame: frame }), /非应用页面/);
  assert.throws(
    () => handlers.get("detach")({ sender: popoutContents, senderFrame: { url: "https://evil.example/" } }),
    /非应用页面/
  );
});
