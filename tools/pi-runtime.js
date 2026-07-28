// pi CLI 运行时管理：内置/更新 pi 到 vendor/pi，并解析出可执行的 dist/cli.js。
//
// 优先级：
//   1. vendor/pi/dist/cli.js（随项目分发或自动安装的私有副本）
//   2. PI_CLI_PATH 环境变量
//   3. 全局 npm 安装的 pi（npm i -g @earendil-works/pi-coding-agent）
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawnSync } = require("child_process");
const { ensureNode, npmCliPath } = require("./node-runtime");

const ROOT = path.join(__dirname, "..");
const PKG_NAME = "@earendil-works/pi-coding-agent";
const PI_DIR = path.join(ROOT, "vendor", "pi");
const PI_PACKAGE_DIR = path.join(ROOT, "vendor", "pi-runtime");
const NPM_REGISTRY = "https://registry.npmjs.org";
const MIRROR_REGISTRY = "https://registry.npmmirror.com";

const LOCK_FILE = path.join(ROOT, "vendor", ".pi-update.lock");
const LOCK_STALE_MS = 10 * 60 * 1000; // 进程崩溃遗留的锁超过该时长可被抢走
const LOCK_WAIT_MS = 120000;
const LOCK_RETRY_MS = 1000;
const SMOKE_TIMEOUT_MS = 15000;

function log(msg) {
  process.stdout.write(`[pi-runtime] ${msg}\n`);
}

// stdio inherit 仅在真正有控制台时可用（Electron 主进程是 GUI 进程，inherit 会让子进程拿到无效句柄）
const STDIO = process.stdout && process.stdout.isTTY ? "inherit" : "pipe";

function piCliAt(dir) {
  const p = path.join(dir, "dist", "cli.js");
  return fs.existsSync(p) ? p : null;
}

/** 当前已内置的 pi CLI 路径 */
function vendoredCli() {
  return piCliAt(PI_DIR);
}

/** 冒烟校验内置 pi 能否真正启动：文件存在 ≠ 可用。
 *  新旧混杂的 vendor/pi（如 undici 一半新一半旧）一启动就崩，
 *  仅靠 package.json 版本号判断会把损坏状态当“已是最新”而永不修复。
 *  ELECTRON_RUN_AS_NODE=1 让 Electron 主进程里 process.execPath 退化为 Node；
 *  在真实 Node（start.js 启动器）下该变量被忽略，无副作用。 */
function smokeCheckVendored() {
  const cli = vendoredCli();
  if (!cli) return false;
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  const r = spawnSync(process.execPath, [cli, "--version"], {
    env,
    stdio: "pipe",
    timeout: SMOKE_TIMEOUT_MS,
    windowsHide: true,
  });
  return !r.error && r.status === 0;
}

// ---------------------------------------------------------------------------
// 跨进程互斥：start.js 启动器与 Electron 主进程会同时触发后台更新，
// 并发执行 rm/cp 会把 vendor/pi 撕成新旧文件混杂的状态（undici 报错根因）。
// 用 wx 锁文件串行化；锁带 mtime 陈旧检测，进程崩溃不会永久死锁。
// ---------------------------------------------------------------------------

function tryAcquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(LOCK_FILE, { force: true });
          continue;
        }
      } catch {
        // 锁状态读取失败按被占用处理
      }
      return false;
    }
  }
  return false;
}

async function withUpdateLock(fn) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryAcquireLock()) {
    if (Date.now() >= deadline) throw new Error("另一个进程正在更新 pi，请稍后重试");
    await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(LOCK_FILE, { force: true });
  }
}

// ---------------------------------------------------------------------------
// 原子替换：先 cp/解压到 vendor/pi.new-<pid>，再改名交换。
// 原地 rm+cp 一旦被并发/中断/文件锁打断就会留下新旧混杂的目录；
// 改名交换在任意一步失败时都能回滚到完整旧树，要么全新、要么全旧。
// ---------------------------------------------------------------------------

function freshStagingDir() {
  const dir = `${PI_DIR}.new-${process.pid}`;
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

/** 清理历史崩溃遗留的 pi.new-* / pi.bak-* 临时目录 */
function cleanStaleSwapDirs() {
  const vendorDir = path.dirname(PI_DIR);
  let entries;
  try {
    entries = fs.readdirSync(vendorDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (/^pi\.(new|bak)-\d+$/.test(name)) {
      fs.rmSync(path.join(vendorDir, name), { recursive: true, force: true });
    }
  }
}

function swapPiDir(stagingDir) {
  const backupDir = `${PI_DIR}.bak-${process.pid}`;
  fs.rmSync(backupDir, { recursive: true, force: true });
  const hadOld = fs.existsSync(PI_DIR);
  if (hadOld) fs.renameSync(PI_DIR, backupDir); // 文件被占用时在此失败，旧树原样保留
  try {
    fs.renameSync(stagingDir, PI_DIR);
  } catch (err) {
    if (hadOld && !fs.existsSync(PI_DIR)) fs.renameSync(backupDir, PI_DIR); // 回滚
    throw err;
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
}

function vendoredVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PI_DIR, "package.json"), "utf8"));
    return pkg.version || null;
  } catch {
    return null;
  }
}

/** 全局安装的 pi（复用现有 pi-path.js 的解析逻辑） */
function globalCli() {
  try {
    const { resolvePiCli } = require("../src/main/pi-path");
    return resolvePiCli();
  } catch {
    return null;
  }
}

/** 解析最终应使用的 pi CLI；preferVendored=true 时优先 vendor。 */
function resolvePiCli({ preferVendored = true } = {}) {
  if (preferVendored) {
    const v = vendoredCli();
    if (v) return { cli: v, source: "vendored", version: vendoredVersion() };
  }
  if (process.env.PI_CLI_PATH && fs.existsSync(process.env.PI_CLI_PATH)) {
    return { cli: process.env.PI_CLI_PATH, source: "env" };
  }
  const g = globalCli();
  if (g) return { cli: g, source: "global" };
  return null;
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
          return reject(new Error(`HTTP ${res.statusCode}: ${url}`));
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

async function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${url}`));
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

/** 查询 npm 上 pi 的最新版本 */
async function latestVersion() {
  for (const base of [NPM_REGISTRY, MIRROR_REGISTRY]) {
    try {
      const meta = await fetchJson(`${base}/${PKG_NAME}/latest`);
      if (meta && meta.version) return meta.version;
    } catch {
      // 尝试下一个源
    }
  }
  return null;
}

/** 离线兜底：解压 assets 的完整运行时压缩包（含 node_modules，解压即用） */
function installFromOfflineTgz(current) {
  const plat = `${process.platform}-${process.arch}`;
  const assets = fs
    .readdirSync(path.join(ROOT, "assets"))
    .filter((f) => f.startsWith("pi-runtime-v") && f.includes(`-${plat}.tar.gz`));
  if (!assets.length) {
    throw new Error("在线安装失败，且 assets/ 无匹配的离线运行时包");
  }
  const tgz = path.join(ROOT, "assets", assets.sort().reverse()[0]);
  log(`改用离线运行时包：${path.basename(tgz)}`);
  const stagingDir = freshStagingDir();
  fs.mkdirSync(stagingDir, { recursive: true });
  // 显式 System32 bsdtar + 正斜杠路径：PATH 里的 GNU tar 会把 C: 路径当远程主机，
  // 且 bsdtar 不支持 GNU 的 --force-local 选项
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tar = fs.existsSync(sysTar) ? sysTar : "tar";
  const untar = spawnSync(
    tar,
    ["-xzf", tgz.replace(/\\/g, "/"), "-C", stagingDir.replace(/\\/g, "/"), "--strip-components=1"],
    { stdio: STDIO }
  );
  if (untar.status !== 0) throw new Error("解压离线 pi 运行时失败");
  if (!piCliAt(stagingDir)) throw new Error("离线运行时包结构异常（缺少 dist/cli.js）");
  swapPiDir(stagingDir);
  const version = vendoredVersion();
  log(`pi-coding-agent ${version} 就绪（离线包）`);
  return { updated: true, version, source: "vendored-offline", previous: current };
}

/**
 * 安装/更新 pi 到 vendor/pi：
 *  - 优先 npm 安装（版本最新、依赖正确）
 *  - 在线路径任何一步不可用（无 Node/下载失败/npm 失败）→ 解压 assets tgz 兜底
 */
async function installOrUpdatePi({ force = false } = {}) {
  return withUpdateLock(() => doInstallOrUpdatePi(force));
}

async function doInstallOrUpdatePi(force) {
  cleanStaleSwapDirs();
  const current = vendoredVersion();
  const latest = await latestVersion();
  if (!force && current && latest && current === latest) {
    return { updated: false, version: current, source: "vendored" };
  }
  log(`安装 pi-coding-agent ${latest || ""} …`);

  try {
    const nodeExe = await ensureNode();
    const npmCli = npmCliPath(nodeExe);
    if (!npmCli) throw new Error("未找到 npm（Node 安装不完整）");

    fs.rmSync(PI_PACKAGE_DIR, { recursive: true, force: true });
    fs.mkdirSync(PI_PACKAGE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(PI_PACKAGE_DIR, "package.json"),
      JSON.stringify({ name: "pi-runtime", private: true, dependencies: { [PKG_NAME]: latest || "latest" } }, null, 2)
    );

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // 让 npm 忽略项目 .npmrc 之外的用户全局代理配置干扰，统一走镜像
    env.npm_config_registry = MIRROR_REGISTRY;
    env.npm_config_electron_mirror = "https://npmmirror.com/mirrors/electron/";

    // 统一走 node + npm-cli.js（Windows 的 npm 是 .cmd，无法直接 spawn）
    const r = spawnSync(nodeExe, [npmCli, "install", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: PI_PACKAGE_DIR,
      env,
      stdio: STDIO,
      timeout: 180000,
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`npm install 退出码 ${r.status}`);

    const installedDir = path.join(PI_PACKAGE_DIR, "node_modules", "@earendil-works", "pi-coding-agent");
    if (!fs.existsSync(installedDir)) throw new Error("安装后未找到 pi 包目录");

    // 用 vendor/pi 做稳定路径：复制到暂存目录后原子交换
    const stagingDir = freshStagingDir();
    fs.cpSync(installedDir, stagingDir, { recursive: true });
    swapPiDir(stagingDir);

    const version = vendoredVersion();
    log(`pi-coding-agent ${version} 就绪`);
    return { updated: true, version, source: "vendored", previous: current };
  } catch (err) {
    log(`在线安装不可用：${err.message}`);
    try {
      return installFromOfflineTgz(current);
    } catch (offlineErr) {
      // 两条路径都失败时同时携带两边原因，避免离线错误掩盖在线根因
      throw new Error(`在线安装失败：${err.message}；离线兜底也失败：${offlineErr.message}`);
    }
  }
}

/** 引导自愈：vendor/pi 缺失或冒烟失败（新旧混杂等损坏）→ 强制重装；
 *  全局/env 有可用的 pi 且 vendor 缺失时不动 vendor（维持既有行为）。 */
async function ensureHealthyVendored() {
  if (vendoredCli()) {
    if (smokeCheckVendored()) return { action: "none" };
    log("vendor/pi 已损坏（冒烟启动失败），正在强制重装…");
    return { action: "repaired", ...(await installOrUpdatePi({ force: true })) };
  }
  if (resolvePiCli({ preferVendored: false })) return { action: "none" };
  log("未检测到 pi CLI，正在安装…");
  return { action: "installed", ...(await installOrUpdatePi({ force: true })) };
}

/** 仅做「每天一次」的后台静默更新；失败不阻塞。 */
async function backgroundUpdate({ intervalMs = 24 * 3600 * 1000 } = {}) {
  const stampFile = path.join(ROOT, "vendor", ".pi-last-update-check");
  try {
    const last = Number(fs.readFileSync(stampFile, "utf8"));
    if (Date.now() - last < intervalMs) return { skipped: true };
  } catch {
    // ignore
  }
  try {
    const r = await installOrUpdatePi();
    fs.mkdirSync(path.dirname(stampFile), { recursive: true });
    fs.writeFileSync(stampFile, String(Date.now()));
    return r;
  } catch (err) {
    log(`后台更新失败（不影响本次使用）：${err.message}`);
    return { error: err.message };
  }
}

module.exports = {
  resolvePiCli,
  installOrUpdatePi,
  backgroundUpdate,
  ensureHealthyVendored,
  smokeCheckVendored,
  vendoredVersion,
  latestVersion,
  PI_DIR,
};
