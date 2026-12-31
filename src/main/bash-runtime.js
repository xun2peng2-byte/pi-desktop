// 内置 bash 运行时的解析与下发。
//
// 打包形态：安装包内为 git-bash.tar.zst，首次启动时展开到该安装独立的运行时目录。
// 同时支持旧包的 <appRoot>/runtime/bash/<platform>-<arch>/。
// 开发形态：<appRoot>/vendor/bash/<platform>-<arch>/（由 tools/bash-runtime.js 生成）
//
// 解析结果通过 RPC 环境变量交给 pi 进程：desktop-tools 扩展用
// PI_DESKTOP_BASH_PATH 作 bash 工具的 shellPath，并把 pathEntries 前置到
// PATH，使 shell 里的 git/coreutils 来自内置运行时而不是用户机器。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function platformDirName(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function pathKeyOf(env) {
  return Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
}

function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function bashFileName(platform) {
  return platform === "win32" ? "bash.exe" : "bash";
}

function runtimeCandidates(appRoot, platform, arch) {
  const name = bashFileName(platform);
  const relative = path.join("bash", platformDirName(platform, arch), "usr", "bin", name);
  return [
    path.join(appRoot, "runtime", relative),
    path.join(appRoot, "vendor", relative),
  ];
}

function resolveBashRuntime(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const appRoot = options.appRoot || path.join(__dirname, "..", "..");

  const explicit = env.PI_DESKTOP_BASH_PATH;
  const found = [explicit, options.bundledBashPath, ...runtimeCandidates(appRoot, platform, arch)]
    .find((file) => file && existsSync(file));
  if (!found) {
    return { available: false, reason: `没有内置 bash 运行时（${platformDirName(platform, arch)}）` };
  }

  // <root>/usr/bin/bash.exe → <root>
  const root = path.dirname(path.dirname(path.dirname(found)));
  return {
    available: true,
    root,
    bashPath: found,
    gitPath: path.join(root, "mingw64", "bin", platform === "win32" ? "git.exe" : "git"),
    pathEntries: ["usr/bin", "mingw64/bin", "cmd"].map((dir) => path.join(root, ...dir.split("/"))),
  };
}

/** 供 getRpcEnvironment() 展开：内置运行时存在时才注入。 */
function environment(options = {}) {
  const runtime = resolveBashRuntime(options);
  if (!runtime.available) return {};
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const key = pathKeyOf(env);
  const entries = String(env[key] || "").split(path.delimiter).filter(Boolean);
  const missing = runtime.pathEntries.filter((dir) => !entries.some((entry) => samePath(entry, dir, platform)));
  return {
    PI_DESKTOP_BASH_PATH: runtime.bashPath,
    PI_DESKTOP_BASH_GIT: runtime.gitPath,
    PI_DESKTOP_BASH_ROOT: runtime.root,
    ...(missing.length ? { [key]: [...missing, ...entries].join(path.delimiter) } : {}),
  };
}

// 只追加到应用进程，保留已有开发环境的优先级。不要把 MSYS 的 find、sort 等覆盖到系统命令上。
function appendToolPaths(env, directories) {
  const key = pathKeyOf(env);
  const entries = String(env[key] || "").split(";").filter(Boolean);
  for (const dir of directories) {
    if (dir && !entries.some(entry => samePath(entry, dir, "win32"))) entries.push(dir);
  }
  env[key] = entries.join(";");
}

module.exports = { appendToolPaths, environment, platformDirName, resolveBashRuntime };
