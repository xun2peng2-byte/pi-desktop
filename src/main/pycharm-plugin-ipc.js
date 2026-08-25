"use strict";

const path = require("node:path");
const { spawn: defaultSpawn } = require("node:child_process");
const { registerResultHandler } = require("./ipc-result");

const ACTIONS = new Set(["package", "import"]);

function assertRequest(action, operationId) {
  if (!ACTIONS.has(action)) throw new Error("不支持的 PyCharm 插件操作");
  if (typeof operationId !== "string" || !operationId.trim()) throw new Error("缺少 PyCharm 插件操作编号");
}

function createLineForwarder(sendToRenderer, operationId, stream) {
  let pending = "";
  return {
    write(chunk) {
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      lines.filter(Boolean).forEach((line) => sendToRenderer("pycharm-plugin:output", { operationId, line, stream }));
    },
    flush() {
      if (pending) sendToRenderer("pycharm-plugin:output", { operationId, line: pending, stream });
    },
  };
}

function runPycharmPlugin({ action, operationId, appRoot, resolveNode, sendToRenderer, spawn = defaultSpawn }) {
  assertRequest(action, operationId);
  const node = resolveNode() || process.execPath;
  const tool = path.join(appRoot, "tools", "pycharm-plugin.js");
  const env = { ...process.env };
  if (node === process.execPath && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return new Promise((resolve, reject) => {
    const child = spawn(node, [tool, action], { cwd: appRoot, env, windowsHide: true });
    const stdout = createLineForwarder(sendToRenderer, operationId, "stdout");
    const stderr = createLineForwarder(sendToRenderer, operationId, "stderr");
    child.stdout?.on("data", (chunk) => stdout.write(chunk));
    child.stderr?.on("data", (chunk) => stderr.write(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      stdout.flush();
      stderr.flush();
      if (code === 0) resolve({ operationId });
      else reject(new Error(`PyCharm 插件操作失败（退出码 ${code == null ? "未知" : code}）`));
    });
  });
}

function registerPycharmPluginIpc({ ipcMain, appRoot, resolveNode, sendToRenderer, spawn }) {
  registerResultHandler(ipcMain, "pycharmPlugin:run", (_event, action, operationId) =>
    runPycharmPlugin({ action, operationId, appRoot, resolveNode, sendToRenderer, spawn })
  );
}

module.exports = { createLineForwarder, registerPycharmPluginIpc, runPycharmPlugin };
