"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync } = require("child_process");

const KERNELS = Object.freeze({
  pi: Object.freeze({ id: "pi", label: "内置 Pi", capabilities: Object.freeze({ rpc: true, tools: true, history: true, model: true, thinking: true, extensions: true }) }),
  codex: Object.freeze({ id: "codex", label: "本机 Codex", capabilities: Object.freeze({ rpc: true, tools: true, history: true, model: true, thinking: true, extensions: false }) }),
  dsh: Object.freeze({
    id: "dsh",
    label: "DeepSeek Harness",
    capabilities: Object.freeze({ rpc: true, tools: true, history: true, model: true, thinking: true, extensions: false, fork: false }),
  }),
});

/** 是否为已注册的内核 id（会话归属、配置与用量记录都以此为准） */
function isKernelId(value) {
  return typeof value === "string" && Object.hasOwn(KERNELS, value);
}

// 外部内核的会话在桌面端用虚拟文件名表示（真正的会话 id 存在内核自己的存储里）。
const VIRTUAL_SESSION_PREFIX = Object.freeze({ codex: "codex-", dsh: "dsh-" });
const EXTERNAL_KERNEL_IDS = Object.freeze(Object.keys(VIRTUAL_SESSION_PREFIX));

// DeepSeek Harness 仍是开发者预览：ACP profile 与配置目录都可能变，低于该版本拒绝启动。
const MINIMUM_DSH_VERSION = "0.1.5";
const DSH_ACP_PROTOCOL_VERSION = 1;

function kernelConfig(config) {
  const value = config && typeof config === "object" ? config : {};
  const id = Object.prototype.hasOwnProperty.call(KERNELS, value.id) ? value.id : "pi";
  const normalized = { id, path: typeof value.path === "string" ? value.path.trim() : "" };
  if (id !== "pi") normalized.permissionMode = normalizePermissionMode(value.permissionMode || value.permission || value.permissions);
  return normalized;
}

/** 虚拟会话文件名 → 所属外部内核（codex/dsh）；普通 pi 会话文件返回 null。 */
function kernelForVirtualSession(file) {
  if (typeof file !== "string") return null;
  for (const id of EXTERNAL_KERNEL_IDS) {
    if (file.startsWith(VIRTUAL_SESSION_PREFIX[id])) return id;
  }
  return null;
}

function virtualSessionFile(kernel, sessionId) {
  const prefix = VIRTUAL_SESSION_PREFIX[kernel];
  if (!prefix) throw new Error(`内核 ${kernel} 没有虚拟会话命名空间`);
  const id = String(sessionId || "").trim();
  if (!id) throw new Error(`${kernel} 未返回会话 id`);
  return `${prefix}${id}`;
}

/** 从虚拟会话文件名取回内核侧会话 id。 */
function virtualSessionId(file) {
  const kernel = kernelForVirtualSession(file);
  return kernel ? file.slice(VIRTUAL_SESSION_PREFIX[kernel].length) : null;
}

/**
 * `dsh --version` 输出形如 `0.1.5-rc.2`；只比较前三段数字，预发布后缀不参与。
 * 无法解析时返回 null，由调用方决定是否拒绝。
 */
function parseKernelVersion(text) {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionAtLeast(actual, minimum) {
  const left = parseKernelVersion(actual);
  const right = parseKernelVersion(minimum);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

function normalizePermissionMode(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (["read-only", ":read-only"].includes(normalized)) return "read-only";
  if (["full-access", "danger-full-access", ":danger-full-access"].includes(normalized)) return "full-access";
  return "workspace";
}

// 各内核可选的权限档位：
//   pi    由内置审批策略控制，桌面端不暴露档位；
//   codex 三档都能映射到 app-server 的 sandbox / approvalPolicy；
//   dsh   的 ACP profile 不暴露沙箱切换，沙箱预设由 dsh 自己（permission-presets）决定，
//         桌面端只能选「把 request_permission 转给用户」还是「自动放行」，只读档位无法在
//         dsh 侧强制，因此不提供（见 docs/dsh-harness/design.html 第七节）。
const KERNEL_PERMISSION_MODES = Object.freeze({
  pi: Object.freeze([]),
  codex: Object.freeze(["read-only", "workspace", "full-access"]),
  dsh: Object.freeze(["workspace", "full-access"]),
});

/** 内核可选的权限档位（已归一化）；不支持权限控制的内核返回空数组。 */
function permissionModesForKernel(kernelId) {
  const modes = KERNEL_PERMISSION_MODES[kernelId];
  return modes ? [...modes] : [];
}

/** 该档位是否适用于该内核：不适用时调用方必须显式失败，而不是静默降级成工作区。 */
function isPermissionModeSupported(kernelId, value) {
  return permissionModesForKernel(kernelId).includes(normalizePermissionMode(value));
}

// 档位 → codex app-server 参数（thread/start 用 sandbox，turn/start 用 sandboxPolicy）
const CODEX_PERMISSION_PARAMS = Object.freeze({
  "read-only": Object.freeze({ sandboxMode: "read-only", sandboxPolicy: "readOnly", approvalPolicy: "on-request" }),
  workspace: Object.freeze({ sandboxMode: "workspace-write", sandboxPolicy: "workspaceWrite", approvalPolicy: "on-request" }),
  "full-access": Object.freeze({ sandboxMode: "danger-full-access", sandboxPolicy: "dangerFullAccess", approvalPolicy: "never" }),
});

function codexPermissionParams(value) {
  return CODEX_PERMISSION_PARAMS[normalizePermissionMode(value)];
}

function sandboxPolicyForMode(value) {
  return { type: codexPermissionParams(value).sandboxPolicy };
}

function sandboxModeForMode(value) {
  return codexPermissionParams(value).sandboxMode;
}

function approvalPolicyForMode(value) {
  return codexPermissionParams(value).approvalPolicy;
}

function findOnPath(command, platform = process.platform, fsImpl = fs, execImpl = execFileSync) {
  if (platform === "win32") {
    const fallback = () => {
      const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
      const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
      const joinWindows = (base, ...parts) => [base.replace(/[\\/]+$/, ""), ...parts]
        .join("\\");
      return [
        joinWindows(home, "bin", `${command}.cmd`),
        joinWindows(home, "bin", `${command}.exe`),
        joinWindows(appData, "npm", `${command}.cmd`),
      ].find((candidate) => fsImpl.existsSync(candidate)) || null;
    };
    try {
      const result = execImpl("where.exe", [command], { encoding: "utf8", windowsHide: true });
      const matches = result.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
      return matches.find((item) => /\.(?:exe|cmd|bat)$/i.test(item)) || fallback() || matches[0] || null;
    } catch {
      return fallback();
    }
  }
  try {
    const result = execImpl("which", [command], { encoding: "utf8" });
    return result.split(/\r?\n/).map((item) => item.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function findDshOnDisk(platform, fsImpl) {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const candidates = platform === "win32"
    ? [
        path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "dsh.cmd"),
        path.join(home, "AppData", "Roaming", "npm", "dsh.cmd"),
      ]
    : [
        path.join(home, ".npm-global", "bin", "dsh"),
        path.join(home, ".local", "bin", "dsh"),
        "/opt/homebrew/bin/dsh",
        "/usr/local/bin/dsh",
        path.join(home, ".bun", "bin", "dsh"),
      ];
  return candidates.find((candidate) => fsImpl.existsSync(candidate)) || null;
}

function resolveKernelExecutable(config, { fsImpl = fs, platform = process.platform } = {}) {
  const normalized = kernelConfig(config);
  const pathApi = platform === "win32" || /^[A-Za-z]:[\\/]/.test(normalized.path) ? path.win32 : path;
  if (normalized.id === "pi") return null;
  if (normalized.path) {
    if (!pathApi.isAbsolute(normalized.path)) throw new Error("Agent CLI 路径必须是绝对路径");
    if (!fsImpl.existsSync(normalized.path)) throw new Error(`Agent CLI 不存在：${normalized.path}`);
    return normalized.path;
  }
  // 从 Dock/开始菜单启动的 Electron 进程拿不到登录 shell 的 PATH，先查常见安装位置。
  const onDisk = normalized.id === "dsh" ? findDshOnDisk(platform, fsImpl) : null;
  if (onDisk) return onDisk;
  const command = normalized.id === "codex" ? "codex" : normalized.id;
  const resolved = findOnPath(command, platform, fsImpl);
  if (!resolved) throw new Error(`找不到 ${KERNELS[normalized.id].label}，请安装 CLI 或配置绝对路径`);
  return resolved;
}

function kernelLaunchArgs(id) {
  return id === "dsh" ? ["--profile", "acp"] : ["app-server"];
}

/** cmd.exe `call` 的命令行：只给含空格的参数加引号，保持既有启动串形状。 */
function windowsCmdLine(args) {
  return args.map((arg) => {
    if (/[&|<>^%!"\r\n]/.test(arg)) throw new Error("Windows CLI 参数包含不安全字符");
    return /\s/.test(arg) ? `"${arg}"` : arg;
  }).join(" ");
}

// Windows 上 npm 全局装的 CLI 是 .cmd，只能交给 cmd.exe 执行；这一句命令行必须 verbatim 传给
// cmd.exe，否则 Node 会把 `call "path" args` 内部的引号转义成 \" 而让 cmd 找不到命令。
function windowsCmdLaunch(executable, args) {
  return {
    executable: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `call "${executable}" ${windowsCmdLine(args)}`],
    windowsVerbatimArguments: true,
  };
}

function buildKernelLaunch(config, options = {}) {
  if (options.runtime && options.runtime.isWsl) {
    return options.runtime.launch(options.runtime.resolveExecutable(config),
      options.launchArgs || kernelLaunchArgs(kernelConfig(config).id),
      { cwd: options.cwd, env: options.runtime.agentEnv(options.env) });
  }
  const executable = resolveKernelExecutable(config, options);
  const args = Array.isArray(options.launchArgs) ? options.launchArgs : kernelLaunchArgs(kernelConfig(config).id);
  if (options.platform === "win32" && path.extname(executable).toLowerCase() === ".cmd") {
    if (/[&|<>^%!]/.test(executable)) throw new Error("Windows CLI 路径包含不安全字符，请配置对应的 exe 或 js 入口");
    if (kernelConfig(config).id !== "codex") {
      // cmd.exe 只是受控启动器：路径已验证为绝对路径且不含 shell 元字符。
      return windowsCmdLaunch(executable, args);
    }
    const codexScript = path.join(path.dirname(executable), "node_modules", "@openai", "codex", "bin", "codex.js");
    const exists = options.fsImpl && typeof options.fsImpl.existsSync === "function"
      ? options.fsImpl.existsSync.bind(options.fsImpl)
      : fs.existsSync;
    if (exists(codexScript)) {
      // codex.js starts the native binary with stdio=inherit and no
      // windowsHide flag. Resolve the native binary so the desktop's hidden
      // process setting reaches the final Codex child.
      const nativePackage = process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
      const targetTriple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
      const packageRoot = path.dirname(path.dirname(codexScript));
      const nativeCandidates = [
        path.join(packageRoot, "node_modules", "@openai", nativePackage, "vendor", targetTriple, "bin", "codex.exe"),
        path.join(packageRoot, "..", nativePackage, "vendor", targetTriple, "bin", "codex.exe"),
      ];
      const nativeExecutable = nativeCandidates.find((candidate) => exists(candidate));
      if (nativeExecutable) return { executable: nativeExecutable, args };
      return { executable: process.execPath, args: [codexScript, ...args] };
    }
    // cmd.exe is used only as a controlled launcher for a validated absolute
    // path; the user path is never concatenated with arbitrary user input.
    return windowsCmdLaunch(executable, args);
  }
  return { executable, args };
}

/**
 * 版本门槛：dsh 处于开发者预览，配置目录与 ACP 细节都可能变。
 * 读不到版本号（老版本没有 --version）按不满足处理，让失败显式暴露。
 */
async function probeKernelVersion(config, { execFileImpl = execFile, platform = process.platform, fsImpl = fs, runtime } = {}) {
  const normalized = kernelConfig(config);
  if (normalized.id !== "dsh") return { kernel: normalized.id, version: null, ok: true };
  // npm 全局安装的 dsh 在 Windows 是 .cmd，execFile 直接拉会 EINVAL，必须走 cmd.exe 包装。
  const launch = buildKernelLaunch(normalized, { platform, fsImpl, runtime, launchArgs: ["--version"] });
  const output = await new Promise((resolve, reject) => {
    execFileImpl(launch.executable, launch.args, { timeout: 10000, windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments === true }, (error, stdout, stderr) => {
      if (error && !stdout && !stderr) reject(error);
      else resolve(`${stdout || ""}${stderr || ""}`);
    });
  });
  const version = parseKernelVersion(output);
  const text = version ? version.join(".") : "";
  if (!version || !versionAtLeast(text, MINIMUM_DSH_VERSION)) {
    throw new Error(`${KERNELS.dsh.label} 版本过低或无法识别（需要 ≥ ${MINIMUM_DSH_VERSION}，检测到 ${text || output.trim() || "未知"}），请升级：npm i -g @deepseek-ai/dsh`);
  }
  return { kernel: "dsh", version: text, ok: true };
}

function capabilityError(kernel, capability) {
  const error = new Error(`${KERNELS[kernel] ? KERNELS[kernel].label : kernel} 不支持：${capability}`);
  error.code = "AGENT_CAPABILITY_UNSUPPORTED";
  error.kernel = kernel;
  error.capability = capability;
  return error;
}

module.exports = {
  KERNELS,
  isKernelId,
  kernelConfig,
  kernelForVirtualSession,
  virtualSessionFile,
  virtualSessionId,
  VIRTUAL_SESSION_PREFIX,
  MINIMUM_DSH_VERSION,
  DSH_ACP_PROTOCOL_VERSION,
  parseKernelVersion,
  versionAtLeast,
  findDshOnDisk,
  probeKernelVersion,
  kernelLaunchArgs,
  normalizePermissionMode,
  KERNEL_PERMISSION_MODES,
  permissionModesForKernel,
  isPermissionModeSupported,
  sandboxPolicyForMode,
  sandboxModeForMode,
  approvalPolicyForMode,
  resolveKernelExecutable,
  buildKernelLaunch,
  capabilityError,
  findOnPath,
};
