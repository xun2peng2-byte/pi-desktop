"use strict";

const fs = require("node:fs");
const path = require("node:path");

const WINC_DOWNLOAD_URL = "https://winc.si/downloads";
const EXECUTABLE_NAMES = Object.freeze([
  "winc.exe",
  "winc.cmd",
  "winc.bat",
  "winc",
]);

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => String(value)))];
}

function homeFor({ env = process.env, home = "" } = {}) {
  return home || env.HOME || env.USERPROFILE || "";
}

function isExecutableName(name) {
  return EXECUTABLE_NAMES.some((candidate) => candidate.toLowerCase() === String(name).toLowerCase());
}

function appExecutable(appPath, pathApi = path, fsApi = fs) {
  return ["winc", "Winc"]
    .map((name) => pathApi.join(appPath, "Contents", "MacOS", name))
    .find((candidate) => fsApi.existsSync(candidate)) || null;
}

function candidatePaths({ platform = process.platform, env = process.env, home = "", pathApi = path } = {}) {
  const userHome = homeFor({ env, home });
  if (platform === "win32") {
    return unique([
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, "Programs", "Winc", "winc.exe"),
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, "Winc", "winc.exe"),
      env.ProgramFiles && pathApi.join(env.ProgramFiles, "Winc", "winc.exe"),
      env.ProgramW6432 && pathApi.join(env.ProgramW6432, "Winc", "winc.exe"),
      env["ProgramFiles(x86)"] && pathApi.join(env["ProgramFiles(x86)"], "Winc", "winc.exe"),
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "winc.exe"),
      userHome && pathApi.join(userHome, "scoop", "shims", "winc.exe"),
      userHome && pathApi.join(userHome, "scoop", "apps", "winc", "current", "winc.exe"),
      userHome && pathApi.join(userHome, ".cargo", "bin", "winc.exe"),
    ]);
  }
  if (platform === "darwin") {
    return unique([
      "/Applications/winc.app",
      "/Applications/Winc.app",
      userHome && pathApi.join(userHome, "Applications", "winc.app"),
      userHome && pathApi.join(userHome, "Applications", "Winc.app"),
      "/opt/homebrew/bin/winc",
      "/usr/local/bin/winc",
      userHome && pathApi.join(userHome, ".local", "bin", "winc"),
      userHome && pathApi.join(userHome, ".cargo", "bin", "winc"),
    ]);
  }
  return unique([
    "/usr/bin/winc",
    "/usr/local/bin/winc",
    userHome && pathApi.join(userHome, ".local", "bin", "winc"),
    userHome && pathApi.join(userHome, ".cargo", "bin", "winc"),
    "/opt/winc/winc",
    "/opt/winc/bin/winc",
  ]);
}

function normalizeExecutable(candidate, { platform = process.platform, fsApi = fs, pathApi = path } = {}) {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const resolved = pathApi.resolve(candidate.trim());
  let stat;
  try {
    stat = fsApi.statSync(resolved);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    if (platform === "darwin" && resolved.toLowerCase().endsWith(".app")) {
      return appExecutable(resolved, pathApi, fsApi);
    }
    const rels = platform === "win32"
      ? ["winc.exe", "winc.cmd", "winc.bat", pathApi.join("bin", "winc.exe"), pathApi.join("bin", "winc.cmd")]
      : ["winc", pathApi.join("bin", "winc")];
    return rels.map((rel) => pathApi.join(resolved, rel)).find((file) => fsApi.existsSync(file)) || null;
  }
  if (!stat.isFile()) return null;
  return isExecutableName(pathApi.basename(resolved)) ? resolved : null;
}

function findExecutables({ platform = process.platform, env = process.env, home = "", fsApi = fs, pathApi = path } = {}) {
  const candidates = candidatePaths({ platform, env, home, pathApi });
  return unique(candidates.map((candidate) => normalizeExecutable(candidate, { platform, fsApi, pathApi })));
}

function positiveInt(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function isValidWincSshUrl(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith("ssh://") || trimmed.length > 2048) return false;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  const rest = trimmed.slice("ssh://".length);
  const slashIndex = rest.indexOf("/");
  const authority = slashIndex < 0 ? rest : rest.slice(0, slashIndex);
  return authority.length > 0 && !authority.startsWith("-");
}

/**
 * 构造传给 Winc CLI 的参数列表（不经过 shell 拼接）：
 * - 并排比较：["--diff", left, right]
 * - 添加目录到当前窗口：["-a", dir]
 * - 精准跳转行列：["<path>:<line>[:<col>]"]
 */
function buildWincOpenArgs({ target, line, column, add = false, diff = null, wait = false } = {}) {
  const args = [];
  if (wait) args.push("--wait");
  if (diff && typeof diff === "object" && diff.left && diff.right) {
    args.push("--diff", String(diff.left), String(diff.right));
    return args;
  }
  const rawTarget = String(target || "").trim();
  if (!rawTarget) return args;
  if (add) {
    args.push("-a", rawTarget);
    return args;
  }
  const ln = positiveInt(line);
  const col = ln ? positiveInt(column) : null;
  const spec = ln ? (col ? `${rawTarget}:${ln}:${col}` : `${rawTarget}:${ln}`) : rawTarget;
  args.push(spec);
  return args;
}

module.exports = {
  WINC_DOWNLOAD_URL,
  buildWincOpenArgs,
  isValidWincSshUrl,
  findWincExecutables: (options) => findExecutables({
    ...options,
    fsApi: options?.fs || fs,
    pathApi: options?.path || path,
  }),
  normalizeWincExecutable: (candidate, options) => normalizeExecutable(candidate, {
    ...options,
    fsApi: options?.fs || fs,
    pathApi: options?.path || path,
  }),
};
