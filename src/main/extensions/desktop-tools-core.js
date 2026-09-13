"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const EXTRA_TOOL_NAMES = Object.freeze(["grep", "find", "ls"]);

function envValue(env, name) {
  const target = name.toLowerCase();
  const key = Object.keys(env || {}).find((candidate) => candidate.toLowerCase() === target);
  return key ? env[key] : undefined;
}

function addGitRoot(candidates, root) {
  if (typeof root !== "string" || !root.trim()) return;
  const normalized = path.win32.normalize(root.trim().split(String.fromCharCode(0)).join(""));
  candidates.push(path.win32.join(normalized, "bin", "bash.exe"));
  candidates.push(path.win32.join(normalized, "usr", "bin", "bash.exe"));
}

function addAncestorGitRoots(candidates, location) {
  if (typeof location !== "string" || !location.trim()) return;
  let current = path.win32.normalize(location.trim().split(String.fromCharCode(0)).join(""));
  if (/\.[a-z0-9]+$/i.test(path.win32.basename(current))) current = path.win32.dirname(current);
  for (let depth = 0; depth < 8; depth += 1) {
    addGitRoot(candidates, current);
    const parent = path.win32.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function gitRootForBash(candidate) {
  const binDir = path.win32.dirname(candidate);
  const parentDir = path.win32.dirname(binDir);
  return path.win32.basename(parentDir).toLowerCase() === "usr"
    ? path.win32.dirname(parentDir)
    : parentDir;
}

function firstExisting(candidates, existsSync) {
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const gitBashLauncher = path.win32.join(gitRootForBash(candidate), "git-bash.exe");
      if (existsSync(candidate) && existsSync(gitBashLauncher)) return candidate;
    } catch {
      // Continue through the remaining installation locations.
    }
  }
  return null;
}

/** Resolve Git for Windows only; never return WSL, Cygwin, or generic PATH bash. */
function resolveGitBashPath(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== "win32") return null;

  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const runSync = options.spawnSync || spawnSync;
  const candidates = [];

  for (const root of [
    envValue(env, "ProgramFiles"),
    envValue(env, "ProgramW6432"),
    envValue(env, "ProgramFiles(x86)"),
  ]) {
    if (root) addGitRoot(candidates, path.win32.join(root, "Git"));
  }

  const localAppData = envValue(env, "LocalAppData");
  if (localAppData) addGitRoot(candidates, path.win32.join(localAppData, "Programs", "Git"));
  const userProfile = envValue(env, "UserProfile");
  if (userProfile) addGitRoot(candidates, path.win32.join(userProfile, "scoop", "apps", "git", "current"));

  const systemDrive = envValue(env, "SystemDrive") || "C:";
  addGitRoot(candidates, path.win32.join(`${systemDrive}\\`, "Program Files", "Git"));
  addGitRoot(candidates, path.win32.join(`${systemDrive}\\`, "Program Files (x86)", "Git"));

  const knownPath = firstExisting(candidates, existsSync);
  if (knownPath) return knownPath;

  const commandResults = [];
  try {
    commandResults.push(runSync("git.exe", ["--exec-path"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      shell: false,
    }));
  } catch {
    // Fall through to where.exe discovery.
  }
  try {
    const systemRoot = envValue(env, "SystemRoot");
    const whereExe = systemRoot ? path.win32.join(systemRoot, "System32", "where.exe") : "where.exe";
    commandResults.push(runSync(whereExe, ["git.exe"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      shell: false,
    }));
  } catch {
    // No Git executable is discoverable.
  }

  const discovered = [];
  for (const result of commandResults) {
    if (!result || result.status !== 0 || typeof result.stdout !== "string") continue;
    for (const line of result.stdout.split(/\r?\n/)) addAncestorGitRoots(discovered, line);
  }
  return firstExisting(discovered, existsSync);
}

/** 解析 bash：优先使用内置运行时（主进程通过 PI_DESKTOP_BASH_PATH 下发），
 *  否则回退到用户机器上的 Git for Windows。 */
function resolveBashPath(options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const bundled = envValue(env, "PI_DESKTOP_BASH_PATH");
  if (bundled && existsSync(bundled)) return bundled;
  return resolveGitBashPath(options);
}

function mergeDesktopToolNames(activeNames, availableNames, options = {}) {
  const available = new Set(availableNames);
  const merged = [];
  const seen = new Set();
  for (const name of activeNames) {
    if (options.disableBash && name === "bash") continue;
    if (!seen.has(name)) {
      seen.add(name);
      merged.push(name);
    }
  }
  for (const name of EXTRA_TOOL_NAMES) {
    if (available.has(name) && !seen.has(name)) {
      seen.add(name);
      merged.push(name);
    }
  }
  return merged;
}

function readJsonObject(filePath, readFileSync) {
  try {
    const value = JSON.parse(readFileSync(filePath, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function resolveShellCommandPrefix(cwd, options = {}) {
  const readFileSync = options.readFileSync || fs.readFileSync;
  const agentDir = options.agentDir;
  const configDirName = options.configDirName || ".pi";
  const globalSettings = agentDir
    ? readJsonObject(path.join(agentDir, "settings.json"), readFileSync)
    : {};
  const projectSettings = options.projectTrusted === false
    ? {}
    : readJsonObject(path.join(cwd, configDirName, "settings.json"), readFileSync);
  const value = Object.prototype.hasOwnProperty.call(projectSettings, "shellCommandPrefix")
    ? projectSettings.shellCommandPrefix
    : globalSettings.shellCommandPrefix;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

module.exports = {
  EXTRA_TOOL_NAMES,
  mergeDesktopToolNames,
  resolveBashPath,
  resolveGitBashPath,
  resolveShellCommandPrefix,
};
