// 便携 Node 运行时管理：为「没有全局 Node」的机器按平台自动下载一个项目内
// 私有的 Node（vendor/node/），用于运行 pi CLI 与 npm 安装包。
// 全程不污染系统，仅写入项目 vendor/ 目录（git 忽略）。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const NODE_DIR = path.join(ROOT, "vendor", "node");
const NODE_MIRROR = "https://npmmirror.com/mirrors/node";
// 与 Electron 43 内置 Node 同代，保证稳定；如需升级改这里即可
const FALLBACK_NODE_VERSION = "v24.11.0";

function log(msg) {
  process.stdout.write(`[node-runtime] ${msg}\n`);
}

function platformDirName() {
  const p = process.platform === "win32" ? "win" : process.platform;
  const a = process.arch === "x64" ? "x64" : process.arch;
  return `${p}-${a}`;
}

function nodeExePath() {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  return path.join(NODE_DIR, platformDirName(), "node-v" + resolvedVersion() + `-${platformDirName()}`, exe);
}

let _version = null;
function resolvedVersion() {
  if (_version) return _version;
  const vFile = path.join(NODE_DIR, "version.txt");
  let v;
  try {
    v = fs.readFileSync(vFile, "utf8").trim();
  } catch {
    v = FALLBACK_NODE_VERSION;
  }
  // 缓存的必须是去掉 v 前缀的值（否则第二次调用返回带 v 的版本号，拼出 vv24.x 的下载地址）
  _version = v.replace(/^v/, "");
  return _version;
}

/** 是否已有可用的便携 Node */
function hasLocalNode() {
  return fs.existsSync(nodeExePath());
}

/** 校验某个 node 可执行文件是否可用（主版本 >= 18） */
function nodeVersionOk(exe) {
  try {
    const r = spawnSync(exe, ["--version"], { encoding: "utf8" });
    if (r.status !== 0) return false;
    const m = /^v(\d+)/.exec((r.stdout || "").trim());
    return !!m && Number(m[1]) >= 18;
  } catch {
    return false;
  }
}

/** 当前系统是否已有 node（且主版本 >= 18）；返回 node 可执行文件完整路径 */
function systemNode() {
  const r = spawnSync("node", ["--version"], { encoding: "utf8" });
  if (r.status === 0) {
    const m = /^v(\d+)/.exec((r.stdout || "").trim());
    if (m && Number(m[1]) >= 18) {
      // 解析 node 完整路径（Windows 的 npm 是 .cmd 无法直接 spawn，统一走 node+npm-cli.js）
      const where = spawnSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8" });
      const first = (where.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) return first;
    }
  }
  // GUI 方式启动（双击 .app / electron .）时 PATH 很简，探一下常见安装位置
  if (process.platform !== "win32") {
    for (const p of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
      if (fs.existsSync(p) && nodeVersionOk(p)) return p;
    }
  }
  return null;
}

// resolveNodeForSpawn 的结果缓存：找到后不再重复探测（spawnSync 会阻塞主进程）
let _resolvedNode;

/**
 * 解析一个可直接 spawn 的真实 Node 可执行文件：便携 Node（vendor/node）优先，
 * 其次系统 Node；都找不到返回 null（调用方可回退到 Electron 二进制 +
 * ELECTRON_RUN_AS_NODE=1）。
 *
 * 为什么不用 Electron 二进制跑 pi 子进程：即使带 ELECTRON_RUN_AS_NODE=1，
 * macOS 上 Electron 二进制仍会作为 GUI 应用向 LaunchServices 注册，Dock 与
 * 活动监视器会多出图标；真实 node 是纯后台进程，无此问题。
 */
function resolveNodeForSpawn() {
  if (_resolvedNode) return _resolvedNode;
  let found = null;
  if (hasLocalNode()) found = nodeExePath();
  else found = systemNode();
  if (found) _resolvedNode = found; // 只缓存成功结果，便携 Node 下载完成后仍能被后续探测到
  return found;
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          file.close(() => fs.unlink(dest, () => {}));
          return download(new URL(res.headers.location, url).toString(), dest).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          file.close(() => fs.unlink(dest, () => {}));
          return reject(new Error(`下载失败 HTTP ${res.statusCode}: ${url}`));
        }
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
      })
      .on("error", (err) => {
        file.close(() => fs.unlink(dest, () => {}));
        reject(err);
      });
  });
}

function extractTar(tarPath, destDir) {
  // 显式 System32 bsdtar + 正斜杠路径：PATH 里的 GNU tar 会把 C: 路径当远程主机；
  // stdio 仅在有控制台时 inherit（Electron 主进程是 GUI 进程）
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tar = fs.existsSync(sysTar) ? sysTar : "tar";
  const stdio = process.stdout && process.stdout.isTTY ? "inherit" : "pipe";
  const r = spawnSync(tar, ["-xzf", tarPath.replace(/\\/g, "/"), "-C", destDir.replace(/\\/g, "/")], { stdio });
  if (r.status !== 0) throw new Error("tar 解压 Node 失败");
}

/** 确保有可用的便携 Node；返回 node 可执行路径。 */
async function ensureNode() {
  // 1) 已有便携 Node
  if (hasLocalNode()) return nodeExePath();

  // 2) 优先复用系统 Node（>=18），避免重复下载
  const sys = systemNode();
  if (sys) {
    log(`复用系统 Node：${sys}`);
    return sys;
  }

  // 3) 下载便携 Node 到 vendor/node/
  const ver = resolvedVersion();
  const plat = platformDirName();
  const distName = `node-v${ver}-${plat}`;
  const url = `${NODE_MIRROR}/v${ver}/${distName}.tar.gz`;
  const tmpDir = path.join(NODE_DIR, "tmp");
  const tarPath = path.join(tmpDir, `${distName}.tar.gz`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(path.join(NODE_DIR, plat), { recursive: true });

  log(`下载便携 Node v${ver}（${plat}）…`);
  log(url);
  await download(url, tarPath);
  log("解压中…");
  extractTar(tarPath, path.join(NODE_DIR, plat));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Windows zip 包与 tar.gz 目录结构不同：node-vX-win-x64/ 下直接是 node.exe
  // 官方 tar.gz 为 node-vX-*/bin/node；zip 为 node-vX-*/node.exe
  // 统一处理：若 node.exe 不在根而在 bin/，则建立兼容结构
  const exePath = nodeExePath();
  if (!fs.existsSync(exePath)) {
    // 尝试常见布局
    const root = path.join(NODE_DIR, plat, distName);
    const binExe = path.join(root, "bin", process.platform === "win32" ? "node.exe" : "node");
    if (fs.existsSync(binExe)) {
      fs.mkdirSync(path.dirname(exePath), { recursive: true });
      fs.cpSync(root, path.dirname(exePath), { recursive: true });
    }
  }
  if (!fs.existsSync(exePath)) throw new Error("便携 Node 解压后未找到可执行文件");
  log(`便携 Node v${ver} 就绪`);
  return exePath;
}

/** Node 自带的 npm-cli.js（系统 Node 与便携 Node 布局一致） */
function npmCliPath(nodeExe) {
  const dir = path.dirname(nodeExe);
  const candidates = [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const cli of candidates) {
    if (fs.existsSync(cli)) return cli;
  }
  // Homebrew 等布局：bin/node 是符号链接，npm 装在独立前缀（如 /opt/homebrew/lib/node_modules/npm）。
  // 最可靠的定位方式是 realpath PATH 上的 npm shim——它本身就是指向 npm-cli.js 的符号链接。
  const npmShim = npmShimOnPath();
  if (npmShim) return npmShim;
  return null;
}

function npmShimOnPath() {
  const where = spawnSync(process.platform === "win32" ? "where" : "which", ["npm"], { encoding: "utf8" });
  const first = (where.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  if (!first) return null;
  try {
    const real = fs.realpathSync(first);
    if (/npm-cli\.js$/i.test(real) && fs.existsSync(real)) return real;
  } catch {
    // shim 解析失败按未找到处理
  }
  return null;
}

module.exports = { ensureNode, hasLocalNode, systemNode, resolveNodeForSpawn, nodeExePath, npmCliPath, ROOT };
