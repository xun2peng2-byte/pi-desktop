// 便携 Node 运行时管理：为「没有全局 Node」的机器按平台自动下载一个项目内
// 私有的 Node（vendor/node/），用于运行 pi CLI 与 npm 安装包。
// 全程不污染系统，仅写入项目 vendor/ 目录（git 忽略）。
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawnSync } = require("child_process");
const { nodeVersionSupported } = require("./pi-compatibility");
const { bundledRuntimeDir } = require("../src/main/runtime-root");
const { applyRuntimeSupplement, runtimeSupplement } = require("./runtime-supplement");

const BUNDLED_ROOT = process.env.PI_DESKTOP_BUNDLED_ROOT || path.join(__dirname, "..");
const ROOT = process.env.PI_DESKTOP_RUNTIME_ROOT || BUNDLED_ROOT;
const NODE_DIR = path.join(ROOT, "vendor", "node");
const BUNDLED_NODE_DIR = bundledRuntimeDir(BUNDLED_ROOT, "node");
const NODE_DOWNLOAD_BASES = process.env.GITHUB_ACTIONS === "true"
  ? ["https://nodejs.org/dist"]
  : ["https://npmmirror.com/mirrors/node", "https://nodejs.org/dist"];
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

function nodeExeAt(nodeDir) {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  let version;
  try { version = fs.readFileSync(path.join(nodeDir, "version.txt"), "utf8").trim().replace(/^v/, ""); }
  catch { version = resolvedVersion(); }
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("内置 Node 版本文件格式错误");
  const root = path.join(nodeDir, platformDirName(), "node-v" + version + `-${platformDirName()}`);
  // Windows 包布局：node.exe 直接在根；官方 tar.gz（mac/linux）：bin/node
  const direct = path.join(root, exe);
  const underBin = path.join(root, "bin", exe);
  if (fs.existsSync(underBin) && !fs.existsSync(direct)) return underBin;
  return direct;
}

function nodeExePath() {
  return nodeExeAt(NODE_DIR);
}

function bundledNodeExePath() {
  return nodeExeAt(BUNDLED_NODE_DIR);
}

let _version = null;
function resolvedVersion() {
  if (_version) return _version;
  const versionFiles = [path.join(NODE_DIR, "version.txt"), path.join(BUNDLED_NODE_DIR, "version.txt")];
  let v;
  for (const file of versionFiles) {
    try {
      v = fs.readFileSync(file, "utf8").trim();
      if (!/^v?\d+\.\d+\.\d+$/.test(v) || !nodeVersionSupported(v)) { v = null; continue; }
      break;
    } catch {
      // Try the bundled seed, then the fixed fallback.
    }
  }
  if (!v) v = FALLBACK_NODE_VERSION;
  // 缓存的必须是去掉 v 前缀的值（否则第二次调用返回带 v 的版本号，拼出 vv24.x 的下载地址）
  _version = v.replace(/^v/, "");
  return _version;
}

/** 是否已有可用的便携 Node */
function hasLocalNode() {
  try { return fs.existsSync(nodeExePath()); } catch { return false; }
}

/** 校验某个 node 可执行文件是否满足 pi 的最低版本要求 */
function nodeVersionOk(exe) {
  try {
    const r = spawnSync(exe, ["--version"], { encoding: "utf8" });
    if (r.status !== 0) return false;
    return nodeVersionSupported((r.stdout || "").trim());
  } catch {
    return false;
  }
}

// resolveNodeForSpawn 的结果缓存：找到后不再重复探测（spawnSync 会阻塞主进程）
let _resolvedNode;

/**
 * 解析一个可直接 spawn 的真实 Node 可执行文件：只用打包的便携 Node（vendor/node）。
 * 刻意不复用用户系统 Node——其版本不可控（如 Node 20 跑不动要求 >=22 的新版 pi）。
 * 找不到返回 null（调用方回退 Electron 二进制 + ELECTRON_RUN_AS_NODE=1，
 * 也是打包内容，且与便携 Node 同代）。
 *
 * 为什么不用 Electron 二进制跑 pi 子进程：即使带 ELECTRON_RUN_AS_NODE=1，
 * macOS 上 Electron 二进制仍会作为 GUI 应用向 LaunchServices 注册，Dock 与
 * 活动监视器会多出图标；真实 node 是纯后台进程，无此问题。
 */
function resetNodeResolution() { _version = null; _resolvedNode = null; }

function resolveNodeForSpawn({ preferBundled = false } = {}) {
  if (preferBundled && nodeVersionOk(bundledNodeExePath())) return bundledNodeExePath();
  if (_resolvedNode) return _resolvedNode;
  let found = null;
  if (hasLocalNode() && nodeVersionOk(nodeExePath())) found = nodeExePath();
  if (!found && nodeVersionOk(bundledNodeExePath())) found = bundledNodeExePath();
  if (found) _resolvedNode = found; // 只缓存成功结果，便携 Node 下载完成后仍能被后续探测到
  return found;
}

function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          // 必须先关闭并删除占位文件再递归写同一路径：否则外层 unlink 与内层
          // createWriteStream 竞争，会把内层正在写入的文件删掉（已实测复现）
          file.close(() =>
            fs.unlink(dest, () => {
              if (redirects <= 0) return reject(new Error("下载重定向次数过多"));
              resolve(download(new URL(res.headers.location, url).toString(), dest, redirects - 1));
            })
          );
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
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

function extractArchive(archivePath, destDir, archiveType) {
  // 显式 System32 bsdtar + 正斜杠路径：PATH 里的 GNU tar 会把 C: 路径当远程主机；
  // stdio 仅在有控制台时 inherit（Electron 主进程是 GUI 进程）
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tar = fs.existsSync(sysTar) ? sysTar : "tar";
  const stdio = process.stdout && process.stdout.isTTY ? "inherit" : "pipe";
  const extractFlag = archiveType === "zip" ? "-xf" : "-xzf";
  const r = spawnSync(
    tar,
    [extractFlag, archivePath.replace(/\\/g, "/"), "-C", destDir.replace(/\\/g, "/")],
    { stdio }
  );
  if (r.status !== 0) throw new Error(`${archiveType} 解压 Node 失败`);
}

/** 确保打包的便携 Node 可用（没有就下载）；返回 node 可执行路径。
 *  刻意不复用用户系统 Node：版本不可控，新版 pi 要求 Node >= 22。 */
function npmVersionOk(executable) {
  const cli = npmCliPath(executable);
  if (!cli) return false;
  const home = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || require("os").tmpdir(), "node-health-"));
  try {
    const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMP", "TEMP"]);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase()))), HOME: home, USERPROFILE: home };
    const result = spawnSync(executable, [cli, "--version", `--userconfig=${path.join(home, "empty.npmrc")}`], { cwd: home, env, encoding: "utf8", timeout: 15000, windowsHide: true });
    return !result.error && result.status === 0;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

function restoreBundledNode() {
  const supplement = runtimeSupplement(BUNDLED_ROOT);
  if (!supplement || path.resolve(NODE_DIR) === path.resolve(BUNDLED_NODE_DIR)) return null;
  // 只有旧更新器丢失了嵌套 vendor 目录才需要恢复一份 Node。
  // 首次安装直接使用只读包内的 Node/npm，避免在用户目录重复写入整个发行版。
  if (!hasLocalNode() && supplement.nodeDirectories?.every(dir => fs.existsSync(path.join(BUNDLED_NODE_DIR, dir)))) {
    const bundled = bundledNodeExePath();
    if (nodeVersionOk(bundled) && npmVersionOk(bundled)) return bundled;
  }
  const stamp = path.join(NODE_DIR, ".runtime-supplement");
  let restoredHash;
  try { restoredHash = fs.readFileSync(stamp, "utf8").trim(); } catch { /* First restoration. */ }
  if (restoredHash === supplement.sha256 && hasLocalNode() && nodeVersionOk(nodeExePath()) && npmVersionOk(nodeExePath())) return nodeExePath();
  fs.mkdirSync(path.dirname(NODE_DIR), { recursive: true });
  const staging = `${NODE_DIR}.new-${process.pid}`, backup = `${NODE_DIR}.bak-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(BUNDLED_NODE_DIR, staging, { recursive: true, dereference: true });
  try {
    applyRuntimeSupplement(BUNDLED_ROOT, "node", staging);
    const candidate = nodeExeAt(staging);
    if (!nodeVersionOk(candidate) || !npmVersionOk(candidate)) throw new Error("包内 Node/npm 启动校验失败");
    fs.writeFileSync(path.join(staging, ".runtime-supplement"), supplement.sha256);
    fs.rmSync(backup, { recursive: true, force: true });
    const hadOld = fs.existsSync(NODE_DIR);
    if (hadOld) fs.renameSync(NODE_DIR, backup);
    try { fs.renameSync(staging, NODE_DIR); }
    catch (error) { if (hadOld) fs.renameSync(backup, NODE_DIR); throw error; }
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch { log("旧 Node 备份正在使用，暂时保留"); }
    resetNodeResolution();
    log("完整 Node/npm 已从包内恢复");
    return nodeExePath();
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

async function ensureNode({ restoreBundled = false } = {}) {
  if (restoreBundled) {
    const restored = restoreBundledNode();
    if (restored) return restored;
  }
  if (hasLocalNode() && nodeVersionOk(nodeExePath())) return nodeExePath();
  if (nodeVersionOk(bundledNodeExePath())) return bundledNodeExePath();

  // 下载便携 Node 到 vendor/node/
  const ver = resolvedVersion();
  const plat = platformDirName();
  const distName = `node-v${ver}-${plat}`;
  // Node 的 Windows 发行包是 zip；macOS/Linux 才提供 tar.gz。
  const archiveType = process.platform === "win32" ? "zip" : "tar.gz";
  const urls = NODE_DOWNLOAD_BASES.map((base) => `${base}/v${ver}/${distName}.${archiveType}`);
  const tmpDir = path.join(NODE_DIR, "tmp");
  const archivePath = path.join(tmpDir, `${distName}.${archiveType}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(path.join(NODE_DIR, plat), { recursive: true });

  log(`下载便携 Node v${ver}（${plat}）…`);
  let downloadError;
  for (const url of urls) {
    log(url);
    try {
      await download(url, archivePath);
      downloadError = null;
      break;
    } catch (err) {
      downloadError = err;
      log(`下载源不可用：${err.message}`);
    }
  }
  if (downloadError) throw downloadError;
  log("解压中…");
  extractArchive(archivePath, path.join(NODE_DIR, plat), archiveType);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // 布局探测由 nodeExePath() 统一处理（Windows 根布局 / 官方 tar.gz 的 bin/ 布局）
  const exePath = nodeExePath();
  if (!fs.existsSync(exePath)) throw new Error("便携 Node 解压后未找到可执行文件");
  log(`便携 Node v${ver} 就绪`);
  return exePath;
}

/** 打包 Node 自带的 npm-cli.js（不探测 PATH 上的 npm——那是用户环境，版本不可控） */
function npmCliPath(nodeExe) {
  const dir = path.dirname(nodeExe);
  const candidates = [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), // Windows：node.exe 同级
    path.join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), // tar.gz 布局：bin/node → ../lib
  ];
  for (const cli of candidates) {
    if (fs.existsSync(cli)) return cli;
  }
  return null;
}

module.exports = {
  ensureNode,
  nodeExeAt,
  resetNodeResolution,
  download,
  hasLocalNode,
  resolveNodeForSpawn,
  resolvedVersion,
  nodeExePath,
  npmCliPath,
  platformDirName,
  ROOT,
};
