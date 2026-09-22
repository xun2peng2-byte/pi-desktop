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

test("message clipboard writes escaped text and every embedded image atomically", async () => {
  const { handlers, ipcMain } = createIpc();
  const writes = [];
  const image = { isEmpty: () => false };
  registerAppIpc({
    ipcMain,
    clipboard: { write: (data) => writes.push(data) },
    nativeImage: { createFromDataURL: () => image },
  });
  const copy = handlers.get("clipboard:writeMessage");
  const png = "data:image/png;base64,YQ==";
  const jpeg = "data:image/jpeg;base64,Yg==";
  const text = '<script> & "文字"\n第二行';
  assert.deepEqual(await copy(null, { text, images: [png, jpeg] }), { ok: true });
  assert.deepEqual(writes[0], {
    text,
    html: `<div style="white-space:pre-wrap">&lt;script&gt; &amp; "文字"<br>第二行</div><img src="${png}" alt=""><img src="${jpeg}" alt="">`,
  });
  assert.deepEqual(await copy(null, { text: "", images: [png], image: png }), { ok: true });
  assert.equal(writes[1].image, image);
  for (const payload of [null, {}, { text: 1, images: [png] }, { text, images: [] },
    { text, images: [null] }, { text, images: ['data:image/png;base64,YQ==" onerror="bad()'] },
    { text, images: ["file:///private.png"] }, { text, images: ["data:image/svg+xml;base64,YQ=="] },
    { text, images: [png], image: jpeg }, { text, images: [png, jpeg], image: png }]) {
    assert.equal((await copy(null, payload)).ok, false);
  }
  image.isEmpty = () => true;
  assert.deepEqual(await copy(null, { text, images: [png], image: png }), { ok: false, error: "无法解码图像" });
  assert.equal(writes.length, 2, "无效数据不能覆盖剪贴板");
  const failing = createIpc();
  registerAppIpc({ ipcMain: failing.ipcMain, clipboard: { write: () => { throw new Error("clipboard unavailable"); } } });
  assert.deepEqual(await failing.handlers.get("clipboard:writeMessage")(null, { text, images: [png] }), {
    ok: false, error: "clipboard unavailable",
  });
});
