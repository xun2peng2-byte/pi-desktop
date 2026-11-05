"use strict";

// Agent 内核设置：当前内核、各内核的 CLI 路径与权限档位的读取、校验与持久化。
// 本机与 WSL 两套配置键分开存放（wsl* 前缀），切换运行环境互不覆盖。

const { spawn: defaultSpawn } = require("child_process");
const {
  kernelConfig, resolveKernelExecutable, buildKernelLaunch, probeKernelVersion, KERNELS,
  normalizePermissionMode, permissionModesForKernel,
} = require("./agent-kernels");
const { readDshProfileConfig } = require("./dsh-config");
const { errorText } = require("./error-text");

function createKernelSettings({ configStore, agentRuntime, resolvePiCli, getChannelManager, resolveStartupCwd, spawn = defaultSpawn }) {
  const getAgentKernel = (environment = agentRuntime.environment) => {
    const config = configStore.load();
    return kernelConfig(environment === "wsl" ? config.wslAgentKernel || { ...config.agentKernel, path: "" } : config.agentKernel);
  };
  // DeepSeek Harness 的 CLI 路径单独持久化：切到 Pi/Codex 时 agentKernel.path 会换成别的内核的
  // 路径，不能拿它当 dsh 的配置源（Codex 曾经踩过这个坑，见 agent-kernels 的候选路径注释）。
  const getDshPath = () => {
    const value = configStore.load()[agentRuntime.isWsl ? "wslDshPath" : "dshPath"];
    return typeof value === "string" ? value.trim() : "";
  };
  const getDshKernel = () => ({ id: "dsh", path: getDshPath() });
  const getKernelConfig = (id) => {
    const config = configStore.load();
    const current = getAgentKernel();
    const saved = config[agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels"]?.[id];
    const next = kernelConfig(saved || (current.id === id ? current : { id }));
    if (id === "dsh" && !next.path) next.path = getDshPath();
    return next;
  };
  const getAgentKernelStatus = () => {
    const kernel = getAgentKernel();
    if (agentRuntime.isWsl) {
      try { return { kernel, available: true, executable: agentRuntime.resolveExecutable(kernel), error: null }; }
      catch (error) { return { kernel, available: false, executable: null, error: error.message }; }
    }
    if (kernel.id === "pi") return { kernel, available: !!resolvePiCli(), executable: resolvePiCli() || null, error: null };
    try {
      const source = kernel.id === "dsh" && !kernel.path ? getDshKernel() : kernel;
      const executable = resolveKernelExecutable(source);
      return { kernel: { ...kernel, path: source.path }, available: true, executable, error: null };
    } catch (error) {
      return { kernel, available: false, executable: null, error: errorText(error) };
    }
  };
  const validateAgentKernel = (value) => {
    const next = kernelConfig({ ...getKernelConfig(kernelConfig(value).id), ...value });
    if (next.id === "dsh" && !next.path) next.path = getDshPath();
    if (agentRuntime.isWsl) agentRuntime.resolveExecutable(next);
    else if (next.id !== "pi") resolveKernelExecutable(next);
    return next;
  };
  const saveAgentKernel = (value) => {
    const next = validateAgentKernel(value);
    configStore.update((config) => {
      const key = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
      const previous = getAgentKernel();
      config[key] = { ...config[key], [previous.id]: previous, [next.id]: next };
      config[agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel"] = next;
      if (next.id === "dsh" && next.path) config[agentRuntime.isWsl ? "wslDshPath" : "dshPath"] = next.path;
    });
    return next;
  };
  const saveDshPath = (value) => {
    const next = String(value || "").trim();
    if (next) {
      if (agentRuntime.isWsl) agentRuntime.resolveExecutable({ id: "dsh", path: next });
      else resolveKernelExecutable({ id: "dsh", path: next });
    }
    configStore.update((config) => {
      config[agentRuntime.isWsl ? "wslDshPath" : "dshPath"] = next;
      const preferences = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
      config[preferences] = { ...config[preferences], dsh: { ...getKernelConfig("dsh"), path: next } };
      const key = agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel";
      if (kernelConfig(config[key]).id === "dsh") config[key] = { id: "dsh", path: next, permissionMode: kernelConfig(config[key]).permissionMode };
    });
    return { path: next };
  };
  // 权限档位是内核级设置：不重启进程池，直接把新档位下发给在跑的适配器
  // （dsh 立即影响后续权限请求，codex 下一轮 turn/start 生效），并持久化给之后新建的频道。
  // 内核以「当前正在说话」的为准：从列表点开外部内核会话会隐含切内核，此时配置档位也要对齐，
  // 否则会出现界面按 dsh 显示权限、主进程却按 pi 拒绝的矛盾。
  const saveAgentPermissionMode = (value) => {
    const active = getChannelManager().getActiveKernel();
    const modes = permissionModesForKernel(active.id);
    if (!modes.length) throw new Error(`${KERNELS[active.id].label} 不支持权限档位设置`);
    const mode = normalizePermissionMode(value);
    if (!modes.includes(mode)) throw new Error(`${KERNELS[active.id].label} 不支持「${mode}」权限档位`);
    getChannelManager().setPermissionMode(mode);
    const current = getAgentKernel();
    // 路径沿用各自内核的配置源：dsh 的绝对路径单独存在 dshPath，别被空 path 覆盖掉。
    let path = active.id === current.id ? current.path : "";
    if (active.id === "dsh" && !path) path = getDshPath();
    const next = { id: active.id, path, permissionMode: mode };
    configStore.update((config) => {
      config[agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel"] = next;
      const key = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
      config[key] = { ...config[key], [next.id]: next };
    });
    return next;
  };

  async function getDshStatus() {
    const kernel = getDshKernel();
    let executable = null;
    let version = null;
    let error = null;
    let configProfiles = [];
    try {
      executable = agentRuntime.isWsl ? agentRuntime.resolveExecutable(kernel) : resolveKernelExecutable(kernel);
      version = (await probeKernelVersion(kernel, { runtime: agentRuntime })).version;
      configProfiles = readDshProfileConfig({ runtime: agentRuntime }).profiles;
    } catch (probeError) {
      error = errorText(probeError);
    }
    return {
      available: !error,
      executable,
      version,
      path: kernel.path,
      error,
      configProfiles,
      // 只数桌面端自己索引过的会话：dsh 自己的会话表里全是各客户端启动时留下的空会话。
      sessions: configStore.getDshSessions().length,
    };
  }

  async function openDshWeb() {
    // 同样走 buildKernelLaunch：Windows 上 npm 的 dsh 是 .cmd，spawn 会 EINVAL。
    const launch = buildKernelLaunch(getDshKernel(), { launchArgs: ["web"], runtime: agentRuntime, cwd: resolveStartupCwd() });
    const child = spawn(launch.executable, launch.args, { detached: true, stdio: "ignore", windowsHide: false, cwd: resolveStartupCwd(), windowsVerbatimArguments: launch.windowsVerbatimArguments === true });
    child.unref();
    return { ok: true, executable: launch.executable };
  }

  return {
    getAgentKernel, getDshPath, getDshKernel, getKernelConfig, getAgentKernelStatus, validateAgentKernel,
    saveAgentKernel, saveDshPath, saveAgentPermissionMode, getDshStatus, openDshWeb,
  };
}

module.exports = { createKernelSettings };
