"use strict";

const path = require("node:path");
const { Workbench, sidecar } = require("./core");
const { EvidenceStore } = require("./store");
const { inspectPE } = require("./workspace");

function install({ app, ipcMain, dialog, shell, root, getWindow, idle, agentDir, nodePath }) {
  if (app.isPackaged || !process.argv.some((arg) => arg === "--workbench" || arg === "--dev")) {
    throw new Error("开发者工作台仅供 --workbench / --dev 源码环境使用");
  }
  const store = new EvidenceStore(path.join(app.getPath("userData"), "dev-workbench"));
  const invoke = (request, signal) => sidecar({ root, agentDir, nodePath, request, signal });
  const manager = new Workbench({ root, store, nodePath, idle,
    generate: (request) => invoke({ ...request, signal: undefined, action: "generate" }, request.signal),
    onUpdate: (run) => { const win = getWindow(); if (win && !win.isDestroyed()) win.webContents.send("devworkbench:event", run); },
  });
  let modelRequest = null;
  let confirming = false;
  let closing = false;
  const consent = async (message, detail) => {
    if (confirming) throw new Error("请先处理当前确认框");
    confirming = true;
    try {
      const result = await dialog.showMessageBox(getWindow(), { type: "warning", title: "开发者工作台 · 授权",
        message, detail, buttons: ["取消", "确认"], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    } finally { confirming = false; }
  };
  ipcMain.handle("devworkbench:request", async (_event, action, input) => {
    if (closing) throw new Error("工作台正在关闭");
    switch (action) {
      case "status": return { root, runs: store.list().map(({ id, startedAt, state, prompt }) => ({ id, startedAt, state, prompt })), profiles: store.profiles() };
      case "run": {
        const run = manager.active?.id === input ? manager.active : store.get(input);
        if (!run) throw new Error("任务不存在");
        return run;
      }
      case "models":
        if (!modelRequest) modelRequest = invoke({ action: "models" }).finally(() => { modelRequest = null; });
        return modelRequest;
      case "start":
        if (input?.mode === "ai" && !await consent("将所列源码和需求发送给选定的模型？",
          `供应商：${String(input.provider || "")} / ${String(input.model || "")}\n${(Array.isArray(input.paths) ? input.paths : []).join("\n")}\n仅生成提案；不会在此阶段执行代码或修改文件。`)) return null;
        return manager.start(input);
      case "approve": {
        const run = manager.active;
        if (!run || run.id !== input || run.state !== "awaiting_approval") throw new Error("审批任务不存在");
        if (!await consent("批准本次源码写入及研发流水线？",
          `${run.changes.map((c) => c.path).join("\n") || "不修改源码"}\n步骤：${run.steps.map((s) => s.name).join(" → ")}\n测试/构建会执行本仓库代码，不是 OS 沙箱。请先审阅提案；失败保留现场，不自动发布。`)) return null;
        return manager.approve(input);
      }
      case "cancel": return manager.cancel(input);
      case "restore":
        if (!await consent("按事务备份恢复源码？", "只有文件仍与本次写入哈希一致时才恢复；检测到后续修改将拒绝，避免覆盖你的工作。")) return null;
        return manager.restore(input);
      case "reveal": {
        const run = store.get(input);
        if (!run) throw new Error("任务不存在");
        shell.showItemInFolder(path.join(store.runDir(run.id), "run.json"));
        return true;
      }
      case "inspect": {
        const selected = await dialog.showOpenDialog(getWindow(), { title: "选择你有权研究的离线 EXE / DLL 本地副本",
          properties: ["openFile"], filters: [{ name: "Windows PE", extensions: ["exe", "dll"] }] });
        if (selected.canceled || !selected.filePaths[0]) return null;
        const result = inspectPE(selected.filePaths[0]);
        // Reusable identity evidence only; never label a fingerprint as a verified trainer.
        store.profile(result);
        return result;
      }
      default: throw new Error("未知工作台操作");
    }
  });
  app.on("before-quit", (event) => {
    if (!manager.busy()) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    manager.stop().finally(() => app.quit());
  });
  app.on("will-quit", () => store.close());
  return manager;
}

module.exports = { install };
