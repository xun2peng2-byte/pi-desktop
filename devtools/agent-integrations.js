"use strict";

// 开发期 Agent 集成开关：破限提示词、metis-reverse 逆向 MCP、Seep 交给模型。
// 只在源码运行期由 main.js 的 DEV_WORKBENCH 段加载；打包时 devtools/ 整体删除，安装包里
// 既没有这些代码，也没有对应的扩展与默认人设。

const fs = require("node:fs");
const path = require("node:path");
const metisCore = require("./metis/metis-core");
const { SeepIntegration } = require("./seep");
const { errorText } = require("../src/main/error-text");

function installAgentIntegrations({ ipcMain, dialog, configStore, userData, getAgentDir, getWindow, confirmRunningSessions, restartChannels }) {
  // ---------------------------------------------------------------------------
  // 破限提示词开关（机制移植自 ZiChuanLan/pi-purge）：把 pi 自身的系统提示词换成
  // config.purge.persona 指向的人设文件。与发布功能同一种存在方式：只在源码运行期（任何
  // 未打包启动）可用，打包时 removeDevelopmentWorkbench 删除 devtools/ 并剥离本段，
  // 安装包里既没有代码也没有扩展与默认人设。
  const PURGE_MODES = Object.freeze(["strict", "replace", "append"]);
  const PURGE_PERSONA_DEFAULT = path.join(__dirname, "purge", "persona.md");
  const readPurge = () => {
    const value = configStore.read().purge || {};
    return {
      enabled: value.enabled === true,
      mode: PURGE_MODES.includes(value.mode) ? value.mode : "strict",
      persona: typeof value.persona === "string" && value.persona.trim() ? value.persona.trim() : PURGE_PERSONA_DEFAULT,
    };
  };
  const purgeEnvironment = () => {
    const purge = readPurge();
    if (!purge.enabled) return {};
    return { PI_DESKTOP_PURGE: "1", PI_DESKTOP_PURGE_MODE: purge.mode, PI_DESKTOP_PURGE_PERSONA: purge.persona };
  };
  const setPurge = async (patch) => {
    const input = patch && typeof patch === "object" ? patch : {};
    const next = readPurge();
    if ("enabled" in input) next.enabled = input.enabled === true;
    if ("mode" in input) {
      if (!PURGE_MODES.includes(input.mode)) throw new Error(`未知破限模式：${input.mode}`);
      next.mode = input.mode;
    }
    if ("persona" in input) {
      const value = String(input.persona || "").trim();
      if (value && !path.isAbsolute(value)) throw new Error("人设文件必须是绝对路径");
      next.persona = value ? value : PURGE_PERSONA_DEFAULT;
    }
    if (next.enabled && !fs.existsSync(next.persona)) throw new Error(`人设文件不存在：${next.persona}`);
    if (!await confirmRunningSessions("切换破限提示词")) return { canceled: true };
    configStore.update((config) => { config.purge = next; });
    // 与系统代理同一条重启路径：闲置频道立即重建，忙碌的等本轮结束后重连。
    restartChannels("purge-changed");
    return { canceled: false };
  };
  ipcMain.handle("purge:get", () => ({ ok: true, ...readPurge() }));
  ipcMain.handle("purge:set", async (_event, patch) => {
    try {
      return { ok: true, ...await setPurge(patch), ...readPurge() };
    } catch (error) {
      return { ok: false, error: errorText(error), ...readPurge() };
    }
  });

  // metis-reverse 逆向 MCP 开关（Wholiver/metis-reverse）：与破限提示词同一种存在方式，只在
  // 源码运行期可用。服务由 devtools/metis/extension.ts 按会话 registerMcpServer，不写 mcp.json，
  // 所以打包版与普通 pi 都看不到它；仓库与 .venv 放在 config.metis.root（默认 userData 下）。

  const METIS_ROOT_DEFAULT = path.join(userData, "dev-workbench", "metis-reverse");
  let metisInstalling = null;
  const readMetis = () => {
    const value = configStore.read().metis || {};
    const root = typeof value.root === "string" && value.root.trim() ? value.root.trim() : METIS_ROOT_DEFAULT;
    return { enabled: value.enabled === true, skill: value.skill !== false, root, installing: !!metisInstalling, ...metisCore.metisStatus(root) };
  };
  const metisEnvironment = () => {
    const metis = readMetis();
    if (!metis.enabled) return {};
    // *_DIR 结尾：WSL 内核下 agentEnv 会自动换成 /mnt/... 路径。
    return { PI_DESKTOP_METIS: "1", PI_DESKTOP_METIS_DIR: metis.root, PI_DESKTOP_METIS_SKILL: metis.skill ? "1" : "0" };
  };
  const setMetis = async (patch) => {
    const input = patch && typeof patch === "object" ? patch : {};
    const current = readMetis();
    const next = { ...current };
    if ("enabled" in input) next.enabled = input.enabled === true;
    if ("skill" in input) next.skill = input.skill === true;
    if ("root" in input) {
      const value = String(input.root || "").trim();
      if (value && !path.isAbsolute(value)) throw new Error("metis-reverse 目录必须是绝对路径");
      next.root = value ? value : METIS_ROOT_DEFAULT;
    }
    if (next.enabled) {
      if (metisInstalling) throw new Error("metis-reverse 正在安装，完成后再开启");
      const status = metisCore.metisStatus(next.root);
      if (!status.cloned) throw new Error(`目录里没有 metis-reverse：${next.root}。先点“安装”，或选择已有仓库`);
      if (!status.ready) throw new Error(`依赖尚未安装：先点“安装”，或在 ${next.root} 执行 uv ${metisCore.SYNC_ARGS.join(" ")}`);
      const problem = metisCore.piSettingsProblem(getAgentDir());
      if (problem) throw new Error(problem);
    }
    const save = () => configStore.update((config) => { config.metis = { enabled: next.enabled, skill: next.skill, root: next.root }; });
    // 关着时改目录或技能不影响任何会话，不必打断。
    if (!current.enabled && !next.enabled) { save(); return { canceled: false }; }
    if (!await confirmRunningSessions("切换 metis-reverse")) return { canceled: true };
    save();
    restartChannels("metis-changed");
    return { canceled: false };
  };
  const metisResult = async (fn) => {
    try {
      return { ok: true, ...await fn(), ...readMetis() };
    } catch (error) {
      return { ok: false, error: errorText(error), ...readMetis() };
    }
  };
  ipcMain.handle("metis:get", () => ({ ok: true, ...readMetis() }));
  ipcMain.handle("metis:set", (_event, patch) => metisResult(() => setMetis(patch)));
  ipcMain.handle("metis:choose", async () => {
    const selected = await dialog.showOpenDialog(getWindow(), { title: "选择 metis-reverse 仓库目录", properties: ["openDirectory", "createDirectory"] });
    if (selected.canceled || !selected.filePaths[0]) return { ok: true, canceled: true, ...readMetis() };
    return metisResult(() => setMetis({ root: selected.filePaths[0] }));
  });
  ipcMain.handle("metis:install", async () => {
    if (metisInstalling) return { ok: false, error: "metis-reverse 正在安装", ...readMetis() };
    let failure = null;
    metisInstalling = metisCore.installMetis(readMetis().root);
    try {
      await metisInstalling;
    } catch (error) {
      failure = error;
    } finally {
      metisInstalling = null;
    }
    return failure
      ? { ok: false, error: errorText(failure), ...readMetis() }
      : { ok: true, ...readMetis() };
  });

  // 工作台 Seep MCP 交给模型：仓库与 Python 仍在开发者工作台的 Seep 连接设置里配置
  // （dev-workbench/seep.json），这里只决定 pi 会话是否注册它，让模型按用户需求自动调用。

  const seepStatus = () => new SeepIntegration(path.join(userData, "dev-workbench")).status();
  const readSeepAgent = () => ({ enabled: (configStore.read().seepAgent || {}).enabled === true, ...seepStatus() });
  const seepEnvironment = () => {
    const seep = readSeepAgent();
    if (!seep.enabled) return {};
    return { PI_DESKTOP_SEEP: "1", PI_DESKTOP_SEEP_DIR: seep.root, PI_DESKTOP_SEEP_PYTHON_PATH: seep.python };
  };
  const setSeepAgent = async (patch) => {
    const enabled = !!(patch && patch.enabled === true);
    if (enabled === readSeepAgent().enabled) return { canceled: false };
    if (enabled) {
      const status = seepStatus();
      if (!status.mcpAvailable) throw new Error(`还没有可用的 Seep 仓库：先在开发者工作台“Seep 工具 → 连接设置”里获取或选择（${status.root}）`);
      const problem = metisCore.piSettingsProblem(getAgentDir());
      if (problem) throw new Error(problem);
    }
    if (!await confirmRunningSessions("切换 Seep 交给模型")) return { canceled: true };
    configStore.update((config) => { config.seepAgent = { enabled }; });
    restartChannels("seep-changed");
    return { canceled: false };
  };
  ipcMain.handle("seepAgent:get", () => ({ ok: true, ...readSeepAgent() }));
  ipcMain.handle("seepAgent:set", async (_event, patch) => {
    try {
      return { ok: true, ...await setSeepAgent(patch), ...readSeepAgent() };
    } catch (error) {
      return { ok: false, error: errorText(error), ...readSeepAgent() };
    }
  });

  return {
    environment: () => ({ ...purgeEnvironment(), ...metisEnvironment(), ...seepEnvironment() }),
  };
}

module.exports = { installAgentIntegrations };
