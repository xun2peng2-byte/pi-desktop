// Windows 系统目录 PATH 兜底：父进程（IDE / 精简 shell / 重启器）可能以缺失 System32 的 PATH 启动 Electron，
// 导致终端内 CLI、ACP、pi 子进程找不到 cmd / powershell / reg 等系统命令。
"use strict";

function systemRootOf(env) {
  return String(env?.SystemRoot || env?.SYSTEMROOT || env?.windir || env?.WINDIR || "C:\\Windows").replace(/[\\/]+$/, "");
}

function expandWindowsEnvVars(value, env) {
  const lookup = new Map();
  for (const [k, v] of Object.entries(env || {})) {
    const low = k.toLowerCase();
    if (low === "path") continue;
    if (typeof v === "string") lookup.set(low, v);
  }
  const root = systemRootOf(env);
  if (!lookup.has("systemroot")) lookup.set("systemroot", root);
  if (!lookup.has("windir")) lookup.set("windir", root);
  return String(value || "").replace(/%([^%]+)%/g, (match, name) => {
    const found = lookup.get(String(name).toLowerCase());
    return found !== undefined ? found : match;
  });
}

function windowsSystemDirs(env) {
  const root = systemRootOf(env);
  return [
    `${root}\\System32`,
    root,
    `${root}\\System32\\Wbem`,
    `${root}\\System32\\WindowsPowerShell\\v1.0`,
    `${root}\\System32\\OpenSSH`,
  ];
}

function normPathEntry(entry) {
  return String(entry || "").trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * 确保 env 中仅有一个 PATH 键，原地展开未展开的 %SystemRoot% 等变量（如注册表 Path 被误改为 REG_SZ 时），
 * 并补齐缺失的 Windows 系统目录（追加到末尾，不改变用户已有优先级）。
 * 原地修改并返回 env；非 win32 直接返回。
 */
function ensureWindowsSystemPath(env, platform = process.platform) {
  if (platform !== "win32" || !env) return env;
  const keys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
  const pathKey = keys.find((k) => k === "Path") || keys[0] || "Path";
  const entries = [];
  for (const k of keys) {
    for (const part of expandWindowsEnvVars(env[k] || "", env).split(";")) {
      const clean = part.trim().replace(/^"|"$/g, "");
      if (clean) entries.push(clean);
    }
  }
  const seen = new Set();
  const out = [];
  for (const part of [...entries, ...windowsSystemDirs(env)]) {
    const norm = normPathEntry(part);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(part);
  }
  for (const k of keys) if (k !== pathKey) delete env[k];
  env[pathKey] = out.join(";");
  return env;
}

function windowsSystemExe(name, env = process.env) {
  return `${systemRootOf(env)}\\System32\\${name}`;
}

module.exports = { ensureWindowsSystemPath, expandWindowsEnvVars, windowsSystemDirs, windowsSystemExe };
