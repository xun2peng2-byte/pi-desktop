"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { readGeneralSettings } = require("./general-settings");
const bashRuntime = require("./bash-runtime");
const { TerminalManager } = require("./terminal-manager");
const { ShellIntegration } = require("./shell-integration");
const { TerminalCompletion } = require("./terminal-completion");
const { TerminalHistory } = require("./terminal-history");
const { TerminalAi } = require("./terminal-ai");
const { TerminalWorkflows } = require("./terminal-workflows");
const { TerminalSwarmService } = require("./terminal-swarm");

function createTerminalServices({ app, ipcMain, configStore, defaultEmptyProjectCwd, APP_ROOT, smokeLog, startup, sendToRenderer, antigravityAcp }) {
  const terminalSuggestMode = () => readGeneralSettings(configStore.load(), defaultEmptyProjectCwd).terminalSuggest;
  const terminalWorkflows = new TerminalWorkflows({
    file: path.join(app.getPath("userData"), "terminal-workflows.json"),
  });
  const terminalManager = new TerminalManager({
    pty: () => require("node-pty"),
    fs,
    path,
    platform: process.platform,
    env: process.env,
    homeDir: app.getPath("home"),
    integration: new ShellIntegration({
      fs,
      path,
      targetDir: path.join(app.getPath("userData"), "shell-integration"),
      enabled: () => terminalSuggestMode() !== "off",
    }),
    completion: new TerminalCompletion({ homeDir: app.getPath("home"), history: new TerminalHistory() }),
    ai: new TerminalAi({
      homeDir: app.getPath("home"),
      settings: () => {
        const settings = readGeneralSettings(configStore.load(), defaultEmptyProjectCwd);
        return { model: settings.terminalAiModel, thinking: settings.terminalAiThinking, titleModel: settings.terminalTitleModel };
      },
    }),
    workflows: terminalWorkflows,
    bundledBashPath: bashRuntime.resolveBashRuntime({ appRoot: APP_ROOT }).bashPath,
    suggestMode: terminalSuggestMode,
  });
  terminalManager.registerIpc(ipcMain);
  // 在 Pi 维护进程执行同步自检期间流式解压，不阻塞主线程或等待代理配置。
  const bashReady = app.isPackaged && process.platform === "win32"
    ? require("../../tools/prepare-bash").prepareBash(APP_ROOT, process.env.PI_DESKTOP_RUNTIME_ROOT)
      .then(file => {
        if (file) terminalManager.setBundledBashPath(file);
        if (file) smokeLog("startup Git Bash ready");
      }, error => {
        smokeLog(error.message);
        startup.startupWarnings.push(error.message);
        sendToRenderer("pi:event", { type: "extension_ui_request", method: "notify", notifyType: "warning", message: error.message });
      })
    : null;
  const terminalSwarm = new TerminalSwarmService({
    terminalManager,
    antigravityService: antigravityAcp,
    platform: process.platform,
    homeDir: process.env.PI_DESKTOP_TEST_RUN === "1" && process.env.HOME ? process.env.HOME : app.getPath("home"),
  });
  terminalSwarm.registerIpc(ipcMain);
  return { terminalManager, terminalSwarm, bashReady };
}

module.exports = { createTerminalServices };
