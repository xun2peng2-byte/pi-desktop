"use strict";

const fs = require("node:fs");
const path = require("node:path");

const EXECUTABLE_NAMES = Object.freeze([
  "pycharm64.exe",
  "pycharm.exe",
  "pycharm.bat",
  "pycharm.cmd",
  "pycharm.sh",
  "pycharm64",
  "pycharm",
]);
const MAX_SCAN_DEPTH = 6;

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => String(value)))];
}

function homeFor({ env = process.env, home = "" } = {}) {
  return home || env.HOME || env.USERPROFILE || "";
}

function searchRoots({ platform = process.platform, env = process.env, home = "", pathApi = path } = {}) {
  const userHome = homeFor({ env, home });
  if (platform === "win32") {
    return unique([
      env.ProgramFiles && pathApi.join(env.ProgramFiles, "JetBrains"),
      env.ProgramW6432 && pathApi.join(env.ProgramW6432, "JetBrains"),
      env["ProgramFiles(x86)"] && pathApi.join(env["ProgramFiles(x86)"], "JetBrains"),
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, "Programs", "JetBrains"),
      env.LOCALAPPDATA && pathApi.join(env.LOCALAPPDATA, "JetBrains", "Toolbox", "apps", "PyCharm"),
      env.APPDATA && pathApi.join(env.APPDATA, "JetBrains", "Toolbox", "apps", "PyCharm"),
    ]);
  }
  if (platform === "darwin") {
    return unique([
      "/Applications",
      "/System/Applications",
      userHome && pathApi.join(userHome, "Applications"),
      userHome && pathApi.join(userHome, "Library", "Application Support", "JetBrains", "Toolbox", "apps", "PyCharm"),
    ]);
  }
  return unique([
    "/opt",
    "/usr/local",
    "/snap/pycharm-community/current/bin",
    "/snap/pycharm-professional/current/bin",
    userHome && pathApi.join(userHome, ".local", "share", "JetBrains", "Toolbox", "apps", "PyCharm"),
    userHome && pathApi.join(userHome, ".cache", "JetBrains", "Toolbox", "apps", "PyCharm"),
  ]);
}

function isExecutableName(name) {
  return EXECUTABLE_NAMES.some((candidate) => candidate.toLowerCase() === String(name).toLowerCase());
}

function appExecutable(appPath, pathApi = path, fsApi = fs) {
  return ["pycharm", "pycharm64", "pycharm.sh"]
    .map((name) => pathApi.join(appPath, "Contents", "MacOS", name))
    .find((candidate) => fsApi.existsSync(candidate)) || null;
}

function scanRoot(root, options, output, depth = 0) {
  const { fsApi = fs, pathApi = path, platform = process.platform } = options;
  let entries;
  try {
    entries = fsApi.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = pathApi.join(root, entry.name);
    if (entry.isFile() && isExecutableName(entry.name)) output.push(target);
    if (!entry.isDirectory()) continue;
    if (platform === "darwin" && entry.name.toLowerCase().endsWith(".app")) {
      const executable = appExecutable(target, pathApi, fsApi);
      if (executable) output.push(executable);
      continue;
    }
    if (depth < MAX_SCAN_DEPTH) scanRoot(target, options, output, depth + 1);
  }
}

function normalizeExecutable(candidate, { platform = process.platform, fsApi = fs, pathApi = path } = {}) {
  if (typeof candidate !== "string" || !candidate) return null;
  const resolved = pathApi.resolve(candidate);
  let stat;
  try {
    stat = fsApi.statSync(resolved);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    if (platform === "darwin" && resolved.toLowerCase().endsWith(".app")) return appExecutable(resolved, pathApi, fsApi);
    const names = platform === "win32" ? ["pycharm64.exe", "pycharm.exe", "pycharm.bat"] : ["pycharm.sh", "pycharm"];
    return names.map((name) => pathApi.join(resolved, "bin", name)).find((file) => fsApi.existsSync(file)) || null;
  }
  return isExecutableName(pathApi.basename(resolved)) ? resolved : null;
}

function findExecutables({ platform = process.platform, env = process.env, home = "", fsApi = fs, pathApi = path } = {}) {
  const output = [];
  for (const root of searchRoots({ platform, env, home, pathApi })) scanRoot(root, { platform, fsApi, pathApi }, output);
  return unique(output.map((candidate) => normalizeExecutable(candidate, { platform, fsApi, pathApi })));
}

function parseRegistryInstallLocations(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:\([^)]*\)|InstallLocation|InstallDir)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i))
    .filter(Boolean)
    .map((match) => match[1]);
}

module.exports = {
  findPycharmExecutables: (options) => findExecutables({
    ...options,
    fsApi: options?.fs || fs,
    pathApi: options?.path || path,
  }),
  normalizePycharmExecutable: (candidate, options) => normalizeExecutable(candidate, {
    ...options,
    fsApi: options?.fs || fs,
    pathApi: options?.path || path,
  }),
  parseRegistryInstallLocations,
};

