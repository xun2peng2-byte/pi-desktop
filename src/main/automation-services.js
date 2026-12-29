"use strict";

const { Automation } = require("./automation");
const { AgentCoordinator } = require("./agent-coordinator");

function createAutomationServices({ configStore, getProjects, piWorkerManager, sendToRenderer, SILENT_TEST, Notification, getWindow, remoteControl, ipcMain, terminalSwarm, wrapPiWorkerIpc, channelManager, planModeStore }) {
  const automation = new Automation({
    config: configStore, projects: getProjects, workers: piWorkerManager,
    report: (result, notify) => {
      sendToRenderer("automation:result", result);
      if (!notify) return;
      if (!SILENT_TEST) require("./notification-ipc").showSystemNotification({
        Notification, getWindow, sendToRenderer,
      }, { title: result.title, body: "自动化任务" + result.status });
      if (remoteControl.pairing) {
        remoteControl.publish({ type: "automation_result", ...result, detail: result.detail.slice(-500) }).catch(() => {});
        remoteControl.notify("settled");
      }
    },
  });
  automation.register(ipcMain);
  const coordinator = new AgentCoordinator({ workers: piWorkerManager, terminalSwarm, remote: remoteControl });
  remoteControl.coordinator = coordinator;
  ipcMain.handle("agents:request", wrapPiWorkerIpc(async request => {
    const active = channelManager.activeChannel();
    if (!active || active.sessionFile !== request.file) throw new Error("会话已切换");
    if (request.type === "start") {
      if (!piWorkerManager.readSettings().enabled) throw new Error("请先开启协作模式");
      if (planModeStore.isOn(active.sessionFile)) throw new Error("计划模式下不能派发任务");
      const worker = await piWorkerManager.startWorker({ task: request.task, role: request.role,
        model: request.model, worktree: request.worktree, cwd: active.cwd, parentSessionFile: active.sessionFile });
      return { ok: true, worker };
    }
    return { ok: true, ...await coordinator.handle(active.sessionFile, active.cwd, request,
      () => channelManager.activeChannel() === active) };
  }));
  return { automation };
}

module.exports = { createAutomationServices };
