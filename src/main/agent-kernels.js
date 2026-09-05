"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const KERNELS = Object.freeze({
  pi: Object.freeze({ id: "pi", label: "内置 Pi", capabilities: Object.freeze({ rpc: true, tools: true, history: true, model: true, thinking: true, extensions: true }) }),
  codex: Object.freeze({ id: "codex", label: "本机 Codex", capabilities: Object.freeze({ rpc: true, tools: true, history: true, model: true, thinking: true, extensions: false }) }),
});

function kernelConfig(config) {
  const value = config && typeof config === "object" ? config : {};
  const id = value.id === "codex" ? "codex" : "pi";
  const normalized = { id, path: typeof value.path === "string" ? value.path.trim() : "" };
  if (id === "codex") normalized.permissionMode = normalizePermissionMode(value.permissionMode || value.permission || value.permissions);
  return normalized;
}

function normalizePermissionMode(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (["read-only", ":read-only"].includes(normalized)) return "read-only";
  if (["full-access", "danger-full-access", ":danger-full-access"].includes(normalized)) return "full-access";
  return "workspace";
}

function permissionProfileForMode(value) {
  const mode = normalizePermissionMode(value);
  if (mode === "read-only") return ":read-only";
  if (mode === "full-access") return ":danger-full-access";
  return ":workspace";
}

function sandboxPolicyForMode(value) {
  const mode = normalizePermissionMode(value);
  if (mode === "read-only") return { type: "readOnly" };
  if (mode === "full-access") return { type: "dangerFullAccess" };
  return { type: "workspaceWrite" };
}

function sandboxModeForMode(value) {
  const mode = normalizePermissionMode(value);
  if (mode === "read-only") return "read-only";
  if (mode === "full-access") return "danger-full-access";
  return "workspace-write";
}

function approvalPolicyForMode(value) {
  return normalizePermissionMode(value) === "full-access" ? "never" : "on-request";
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

function resolveKernelExecutable(config, { fsImpl = fs, platform = process.platform } = {}) {
  const normalized = kernelConfig(config);
  const pathApi = platform === "win32" || /^[A-Za-z]:[\\/]/.test(normalized.path) ? path.win32 : path;
  if (normalized.id === "pi") return null;
  if (normalized.path) {
    if (!pathApi.isAbsolute(normalized.path)) throw new Error("Agent CLI 路径必须是绝对路径");
    if (!fsImpl.existsSync(normalized.path)) throw new Error(`Agent CLI 不存在：${normalized.path}`);
    return normalized.path;
  }
  const command = normalized.id === "codex" ? "codex" : normalized.id;
  const resolved = findOnPath(command, platform, fsImpl);
  if (!resolved) throw new Error(`找不到 ${KERNELS[normalized.id].label}，请安装 CLI 或配置绝对路径`);
  return resolved;
}

function buildKernelLaunch(config, options = {}) {
  const executable = resolveKernelExecutable(config, options);
  if (options.platform === "win32" && path.extname(executable).toLowerCase() === ".cmd") {
    if (/[&|<>^%!]/.test(executable)) throw new Error("Windows CLI 路径包含不安全字符，请配置对应的 exe 或 js 入口");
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
      if (nativeExecutable) return { executable: nativeExecutable, args: ["app-server"] };
      return { executable: process.execPath, args: [codexScript, "app-server"] };
    }
    // cmd.exe is used only as a controlled launcher for a validated absolute
    // path; the user path is never concatenated with arbitrary user input.
    return { executable: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `call "${executable}" app-server`] };
  }
  return { executable, args: ["app-server"] };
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
  kernelConfig,
  normalizePermissionMode,
  permissionProfileForMode,
  sandboxPolicyForMode,
  sandboxModeForMode,
  approvalPolicyForMode,
  resolveKernelExecutable,
  buildKernelLaunch,
  capabilityError,
  findOnPath,
};
