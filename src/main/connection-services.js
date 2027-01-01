"use strict";

const path = require("node:path");
const { readGeneralSettings } = require("./general-settings");
const { PiRpcClient } = require("./rpc-client");
const { SshManager } = require("./ssh-manager");

function createConnectionServices({ app, ipcMain, dialog, safeStorage, dbManager, systemProxy, configStore, defaultEmptyProjectCwd, APP_ROOT, loadConfig, saveConfig, sendToRenderer, getWindow, windows, resolvePiCli, askSession }) {
  require("./tool-review").reviewer.configure({
    directory: app.getPath("userData"),
    isFullAccess: () => configStore.getFullAccess(),
    model: () => configStore.load().generalSettings?.reviewModel,
    generate: request => require("./pi-oneshot").runPiOneShot(request),
    confirm: async ({ connection, command, review, signal, sessionFile }) => {
      if (signal?.aborted) return false;
      // 有会话时在会话内确认，手机也能批准。侧聊等入口没有会话，仍用系统对话框。
      const answer = sessionFile && askSession(sessionFile, { method: "confirm", title: "SSH 命令确认",
        message: [review.reason, connection, command].join("\n\n") }, signal);
      if (answer) return (await answer).confirmed === true;
      const reply = await dialog.showMessageBox(getWindow() || undefined, {
        title: "SSH 命令确认", type: "warning", message: review.reason,
        detail: String(connection) + "\n\n" + command, buttons: ["拒绝", "执行本次命令"],
        cancelId: 0, defaultId: 0, noLink: true, signal,
      });
      return reply.response === 1;
    },
  });
  const credentialCodec = {
    encrypt(value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用，无法保存凭据");
      return safeStorage.encryptString(value).toString("base64");
    },
    decrypt(value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用");
      return safeStorage.decryptString(Buffer.from(value, "base64"));
    },
  };

  // 数据库管理（数据源 / 连接 / 驱动 / AI SQL）
  dbManager.registerIpc({
    loadConfig,
    saveConfig,
    sendToRenderer,
    secretCodec: credentialCodec,
    getProxyEnv: () => systemProxy.environment(),
  });

  // SSH 密码和私钥口令仅以 Electron safeStorage 密文落盘；Pi 扩展经本机令牌代理执行，
  // 无法从配置、工具参数或工具结果中读取明文凭据。
  const sshDataDir = path.join(app.getPath("userData"), "ssh");
  const sshManager = new SshManager({
    file: path.join(sshDataDir, "connections.json"),
    dataDir: sshDataDir,
    appRoot: APP_ROOT,
    codec: credentialCodec,
    sendToRenderer,
    // 隔离测试运行（runIsolatedTest）给了临时 HOME；macOS 的 app.getPath("home") 不看 HOME，
    // 不改的话测试会去读真实的 ~/.ssh/config。
    homeDir: process.env.PI_DESKTOP_TEST_RUN === "1" && process.env.HOME ? process.env.HOME : app.getPath("home"),
    pickImportDirectory: async (defaultPath) => {
      const result = await dialog.showOpenDialog(getWindow() || undefined, {
        title: "选择 SSH 配置文件夹",
        defaultPath,
        properties: ["openDirectory"],
      });
      return result.canceled ? null : result.filePaths[0] || null;
    },
    pickKeyFile: async (defaultPath) => {
      const result = await dialog.showOpenDialog(getWindow() || undefined, {
        title: "选择 SSH 私钥",
        defaultPath,
        properties: ["openFile"],
      });
      return result.canceled ? null : result.filePaths[0] || null;
    },
    pickUploadPaths: async () => {
      const result = await dialog.showOpenDialog(getWindow() || undefined, {
        title: "选择要上传的文件",
        properties: ["openFile", "multiSelections"],
      });
      return result.canceled ? [] : result.filePaths;
    },
    pickDownloadDirectory: async () => {
      const result = await dialog.showOpenDialog(getWindow() || undefined, {
        title: "选择保存位置",
        defaultPath: app.getPath("downloads"),
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : result.filePaths[0] || null;
    },
    hasWindow: () => [...windows].some((target) => target && !target.isDestroyed()),
    // SSH 工作区的终端 AI 助手：每个终端一个专用 pi RPC 进程，模型 / 思考跟随常规设置里的终端 AI。
    assistant: {
      createClient: () => new PiRpcClient(),
      resolveCliPath: resolvePiCli,
      cwd: app.getPath("userData"),
      getEnv: () => systemProxy.environment(),
      settings: () => {
        const settings = readGeneralSettings(configStore.load(), defaultEmptyProjectCwd);
        return { model: settings.terminalAiModel, thinking: settings.terminalAiThinking };
      },
    },
  });
  sshManager.registerIpc(ipcMain);
  return { credentialCodec, sshManager };
}

module.exports = { createConnectionServices };
