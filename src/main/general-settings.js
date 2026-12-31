"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { AgentEnvironment } = require("./agent-environment");

const TERMINAL_SUGGEST_MODES = ["auto", "manual", "off"];
const TERMINAL_AI_THINKING = ["off", "low", "medium", "high"];
// 智能界面（```dil）：rich = 模型按需主动生成；simple = 只在用户明确要求时生成；off = 不生成（历史界面照常显示）
const INTELLIGENT_UI_MODES = ["rich", "simple", "off"];

function readGeneralSettings(config, defaultCwd) {
  const value = config.generalSettings || {};
  return {
    fullAccess: value.fullAccess === true,
    agentEnvironment: value.agentEnvironment === "wsl" ? "wsl" : "native",
    wslDistribution: typeof value.wslDistribution === "string" ? value.wslDistribution : "",
    emptyProjectCwd: typeof value.emptyProjectCwd === "string" && value.emptyProjectCwd.trim() ? value.emptyProjectCwd : defaultCwd,
    defaultFileOpener: typeof value.defaultFileOpener === "string" ? value.defaultFileOpener : "system",
    customFileOpener: typeof value.customFileOpener === "string" ? value.customFileOpener : "",
    terminalSuggest: TERMINAL_SUGGEST_MODES.includes(value.terminalSuggest) ? value.terminalSuggest : "auto",
    // 终端 AI 生成命令：模型留空表示跟随当前聊天会话；思考默认关闭，优先速度。
    reviewModel: typeof value.reviewModel === "string" ? value.reviewModel : "",
    terminalAiModel: typeof value.terminalAiModel === "string" ? value.terminalAiModel : "",
    terminalTitleModel: typeof value.terminalTitleModel === "string" ? value.terminalTitleModel : "",
    terminalAiThinking: TERMINAL_AI_THINKING.includes(value.terminalAiThinking) ? value.terminalAiThinking : "off",
    intelligentUi: INTELLIGENT_UI_MODES.includes(value.intelligentUi) ? value.intelligentUi : "rich",
  };
}

/** 桌面设置和已配对手机共用。独立保存，即使其他设置已失效，也能随时撤销授权。 */
function saveFullAccess({ configStore, sendToRenderer }, { fullAccess, confirmed }) {
  if (typeof fullAccess !== "boolean") throw new Error("请单独设置完全权限");
  if (fullAccess && confirmed !== true) throw new Error("请先确认开启完全权限");
  const config = configStore.read();
  config.generalSettings = { ...config.generalSettings, fullAccess };
  configStore.writeStrict(config);
  sendToRenderer?.("pi:event", { type: "__full_access__", enabled: fullAccess });
}

function registerGeneralSettingsIpc({ ipcMain, configStore, defaultCwd, activeSettings, openers, dialog, BrowserWindow, getWindow, sendToRenderer, onFullAccess,
  platform = process.platform, createEnvironment = (options) => new AgentEnvironment(options) }) {
  const current = () => readGeneralSettings(configStore.read(), defaultCwd);
  const parent = (event) => BrowserWindow.fromWebContents(event.sender) || getWindow();
  const snapshot = () => {
    const settings = current();
    return { settings, activeSettings, platform, restartRequired: ["agentEnvironment", "wslDistribution", "emptyProjectCwd"].some((key) => settings[key] !== activeSettings[key]) };
  };
  const DISTRO_CACHE_TTL_MS = 30000;
  let distroCache = null; // { value, expiresAt }
  let distroInflight = null;
  const listDistributions = () => {
    const now = Date.now();
    if (distroCache && now < distroCache.expiresAt) return Promise.resolve(distroCache.value);
    if (distroInflight) return distroInflight;
    const run = Promise.resolve()
      .then(() => createEnvironment({ platform }).distributions())
      .then((value) => {
        distroCache = { value, expiresAt: Date.now() + DISTRO_CACHE_TTL_MS };
        return value;
      })
      .finally(() => {
        if (distroInflight === run) distroInflight = null;
      });
    distroInflight = run;
    return run;
  };
  ipcMain.handle("generalSettings:get", async () => {
    const [distributions, defaultOpeners] = await Promise.all([
      listDistributions(),
      openers.listDefaultOpeners(),
    ]);
    return { ok: true, ...snapshot(), distributions, openers: defaultOpeners, reviews: require("./tool-review").reviewer.history };
  });
  ipcMain.handle("generalSettings:pickDirectory", async (event) => {
    const result = await dialog.showOpenDialog(parent(event), { title: "选择无项目任务文件夹", defaultPath: current().emptyProjectCwd, properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0] || null;
  });
  ipcMain.handle("generalSettings:pickApplication", async (event) => {
    const result = await dialog.showOpenDialog(parent(event), { title: "选择默认打开应用", properties: ["openFile"],
      ...(platform === "win32" ? { filters: [{ name: "应用程序", extensions: ["exe", "cmd", "bat", "com"] }] } : {}),
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
  ipcMain.handle("generalSettings:save", async (_event, patch) => {
    try {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("无效设置");
      if (Object.hasOwn(patch, "fullAccess")) {
        if (Object.keys(patch).some(key => !["fullAccess", "confirmed"].includes(key))) throw new Error("请单独设置完全权限");
        saveFullAccess({ configStore, sendToRenderer }, patch);
        onFullAccess?.();
        return { ok: true, ...snapshot() };
      }
      const previous = current();
      const next = { ...previous };
      for (const key of Object.keys(next)) {
        if (!Object.hasOwn(patch, key)) continue;
        if (typeof patch[key] !== "string" || patch[key].includes("\0")) throw new Error("设置值必须是有效文本");
        next[key] = patch[key].trim();
      }
      if (!["native", "wsl"].includes(next.agentEnvironment)) throw new Error("无效智能体环境");
      if (!TERMINAL_SUGGEST_MODES.includes(next.terminalSuggest)) throw new Error("无效终端补全设置");
      if (!TERMINAL_AI_THINKING.includes(next.terminalAiThinking)) throw new Error("无效终端 AI 思考设置");
      if (!INTELLIGENT_UI_MODES.includes(next.intelligentUi)) throw new Error("无效智能界面设置");
      if (next.reviewModel.length > 200 || /[\u0000-\u001f]/.test(next.reviewModel)) throw new Error("无效审查模型");
      if (next.terminalAiModel.length > 200 || /[\u0000-\u001f]/.test(next.terminalAiModel)) throw new Error("无效终端 AI 模型");
      if (next.terminalTitleModel.length > 200 || /[\u0000-\u001f]/.test(next.terminalTitleModel)) throw new Error("无效终端标题模型");
      if (next.agentEnvironment === "wsl" && platform !== "win32") throw new Error("WSL 仅适用于 Windows");
      if (!path.isAbsolute(next.emptyProjectCwd) || !fs.statSync(next.emptyProjectCwd).isDirectory()) throw new Error("请选择已存在的绝对目录");
      fs.accessSync(next.emptyProjectCwd, fs.constants.W_OK);
      if (next.defaultFileOpener === "custom") {
        if (!path.isAbsolute(next.customFileOpener)) throw new Error("请选择有效的打开应用");
        const stat = await fs.promises.stat(next.customFileOpener);
        if (!stat.isFile() && !(platform === "darwin" && stat.isDirectory() && next.customFileOpener.endsWith(".app"))) throw new Error("请选择有效的打开应用");
        if (platform === "win32" && !/\.(exe|cmd|bat|com)$/i.test(next.customFileOpener)) throw new Error("请选择可执行的应用程序");
      } else if (next.defaultFileOpener !== "system") {
        if (!(await openers.listDefaultOpeners()).some((item) => item.id === next.defaultFileOpener)) throw new Error("所选应用不可用，请重新选择");
      }
      if (next.agentEnvironment === "wsl" && (previous.agentEnvironment !== "wsl" || next.wslDistribution !== previous.wslDistribution || next.emptyProjectCwd !== previous.emptyProjectCwd)) {
        const runtime = createEnvironment({ environment: "wsl", distribution: next.wslDistribution, platform });
        await runtime.check();
        runtime.toAgentPath(next.emptyProjectCwd);
      }
      // Re-read after async validation so unrelated configuration updates are preserved.
      const config = configStore.read();
      config.generalSettings = { ...next, fullAccess: config.generalSettings?.fullAccess === true };
      if (previous.emptyProjectCwd !== next.emptyProjectCwd) {
        config.emptyProjectDirectories = [...new Set([...(config.emptyProjectDirectories || []), previous.emptyProjectCwd, next.emptyProjectCwd])];
        if (config.lastCwd === previous.emptyProjectCwd) config.lastCwd = next.emptyProjectCwd;
      }
      configStore.writeStrict(config);
      return { ok: true, ...snapshot() };
    } catch (error) {
      return { ok: false, error: String(error.message || error) };
    }
  });
}

module.exports = { readGeneralSettings, saveFullAccess, registerGeneralSettingsIpc, INTELLIGENT_UI_MODES };
