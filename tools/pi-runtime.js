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
const { ensureNode, npmCliPath, resolveNodeForSpawn } = require("./node-runtime");
const runtimeHealthCache = require("./runtime-health-cache");
const { missingUndeclaredDeps, ensureUndeclaredDeps } = require("./pi-missing-deps");
const { SUPPORTED_PI_VERSION, validatePiRuntime } = require("./pi-compatibility");
const { bundledRuntimeDir } = require("../src/main/runtime-root");
const { applyRuntimeSupplement } = require("./runtime-supplement");

const BUNDLED_ROOT = process.env.PI_DESKTOP_BUNDLED_ROOT || path.join(__dirname, "..");
const ROOT = process.env.PI_DESKTOP_RUNTIME_ROOT || BUNDLED_ROOT;
const PKG_NAME = "@earendil-works/pi-coding-agent";
const PI_DIR = path.join(ROOT, "vendor", "pi");
const BUNDLED_PI_DIR = bundledRuntimeDir(BUNDLED_ROOT, "pi");
const PI_PACKAGE_DIR = path.join(ROOT, "vendor", "pi-runtime");
const NPM_REGISTRY = "https://registry.npmjs.org";
const MIRROR_REGISTRY = "https://registry.npmmirror.com";

const LOCK_FILE = path.join(ROOT, "vendor", ".pi-update.lock");
const HEALTH_STAMP_FILE = path.join(ROOT, "vendor", ".pi-health.json");
const LOCK_STALE_MS = 10 * 60 * 1000; // 进程崩溃遗留的锁超过该时长可被抢走
const LOCK_WAIT_MS = 120000;
const LOCK_RETRY_MS = 1000;
const HEALTH_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
  return piCliAt(PI_DIR) || piCliAt(BUNDLED_PI_DIR);
}

/** 冒烟校验内置 pi 能否真正启动：文件存在 ≠ 可用。
 *  新旧混杂的 vendor/pi、或与 Node 运行时版本不兼容（Node 20 跑要求 >=22 的
 *  新版 pi），一启动就崩；仅靠 package.json 版本号判断会把这些状态当
 *  “已是最新”而永不修复。解释器必须与实际运行 pi 的一致（打包的便携 Node），
 *  由调用方传入。 */
function smokeCheckVendored(nodeExe) {
  const cli = vendoredCli();
  if (!cli || !nodeExe) return false;
  try {
    validatePiRuntime(path.dirname(path.dirname(cli)), nodeExe, { writeStamp: false });
    return true;
  } catch { return false; }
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
  if (!fs.existsSync(PI_DIR)) {
    const backup = entries.find((name) => /^pi\.bak-\d+$/.test(name));
    if (backup) fs.renameSync(path.join(vendorDir, backup), PI_DIR);
  }
  for (const name of entries) {
    if (/^pi\.(new|bak)-\d+$/.test(name)) {
      fs.rmSync(path.join(vendorDir, name), { recursive: true, force: true });
    }
  }
}

function swapPiDir(stagingDir, { validate = (dir) => validatePiRuntime(dir, resolveNodeForSpawn() || process.execPath) } = {}) {
  validate(stagingDir);
  const backupDir = `${PI_DIR}.bak-${process.pid}`;
  fs.rmSync(backupDir, { recursive: true, force: true });
  const hadOld = fs.existsSync(PI_DIR);
  if (hadOld) fs.renameSync(PI_DIR, backupDir); // 文件被占用时在此失败，旧树原样保留
  try {
    fs.renameSync(stagingDir, PI_DIR);
    validate(PI_DIR);
  } catch (err) {
    if (fs.existsSync(PI_DIR)) fs.rmSync(PI_DIR, { recursive: true, force: true });
    if (hadOld) fs.renameSync(backupDir, PI_DIR); // 最终启动验证失败也回滚
    throw err;
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
}

function vendoredVersion() {
  const activeDir = piCliAt(PI_DIR) ? PI_DIR : BUNDLED_PI_DIR;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(activeDir, "package.json"), "utf8"));
    return pkg.version || null;
  } catch {
    return null;
  }
}

/** 解析最终应使用的 pi CLI：只用打包的 vendor/pi（PI_CLI_PATH 为开发显式指定）。
 *  刻意不回退用户全局安装的 pi——其自带的运行时要求与本应用打包的 Node 不一定匹配。 */
function resolvePiCli({ preferVendored = true } = {}) {
  if (preferVendored) {
    const v = vendoredCli();
    if (v) return { cli: v, source: "vendored", version: vendoredVersion() };
  }
  if (process.env.PI_CLI_PATH && fs.existsSync(process.env.PI_CLI_PATH)) {
    return { cli: process.env.PI_CLI_PATH, source: "env" };
  }
  return null;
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

/** 打包应用的离线兜底：从不可变的包内 Pi 种子恢复到 userData。 */
function installFromBundledSeed(current, options) {
  if (path.resolve(BUNDLED_PI_DIR) === path.resolve(PI_DIR)) {
    throw new Error("当前运行环境没有独立的包内 Pi 恢复种子");
  }
  if (!piCliAt(BUNDLED_PI_DIR)) throw new Error("包内 Pi 恢复种子缺少 dist/cli.js");
  const stagingDir = freshStagingDir();
  fs.cpSync(BUNDLED_PI_DIR, stagingDir, { recursive: true, verbatimSymlinks: true });
  applyRuntimeSupplement(BUNDLED_ROOT, "pi", stagingDir);
  if (!piCliAt(stagingDir)) throw new Error("复制后的 Pi 恢复种子结构异常");
  swapPiDir(stagingDir, options);
  const version = vendoredVersion();
  log(`pi-coding-agent ${version} 已从包内种子恢复`);
  return { updated: true, version, source: "bundled-seed", previous: current };
}

/** 开发仓库离线兜底：从 assets 压缩包恢复（发布包会裁掉该开发资产）。 */
function installFromOfflineTgz(current) {
  const plat = `${process.platform}-${process.arch}`;
  const assets = fs
    .readdirSync(path.join(BUNDLED_ROOT, "assets"))
    .filter((f) => f === `pi-runtime-v${SUPPORTED_PI_VERSION}-${plat}.tar.gz`);
  if (!assets.length) {
    throw new Error("assets/ 无匹配的开发离线运行时包");
  }
  const tgz = path.join(BUNDLED_ROOT, "assets", assets.sort().reverse()[0]);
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

/** npm 子进程环境：绕开用户全局代理等配置干扰，统一走镜像源 */
function npmEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Keep runtime repair independent of the signed-in user's npm cache,
  // which can be read-only for a CI job or an isolated desktop process.
  if (!env.npm_config_cache && !env.NPM_CONFIG_CACHE)
    env.npm_config_cache = path.join(ROOT, "vendor", ".pi-npm-cache");
  env.npm_config_registry = env.GITHUB_ACTIONS === "true" ? NPM_REGISTRY : MIRROR_REGISTRY;
  env.npm_config_electron_mirror = "https://npmmirror.com/mirrors/electron/";
  return env;
}

/** 补齐上游漏声明、npm 因此不会装的运行时依赖（详见 pi-missing-deps.js）。
 *  缺了才联网；装不上只记日志，不阻塞启动。 */
async function ensureVendoredDeps(piDir = PI_DIR) {
  if (!piCliAt(piDir) || !missingUndeclaredDeps(piDir).length) return { ok: true, installed: [] };
  const nodeExe = resolveNodeForSpawn() || (await ensureNode());
  const result = ensureUndeclaredDeps(piDir, { nodeExe, npmCli: npmCliPath(nodeExe), env: npmEnv() });
  if (result.installed.length) log(`已补装 pi 漏声明的依赖：${result.installed.join("、")}`);
  if (!result.ok) log(`pi 依赖补装失败：${result.reason}`);
  return result;
}

/** 把 npm 提升到 vendor/pi-runtime/node_modules 的依赖补进 <piDir>/node_modules。
 *  包自带 npm-shrinkwrap.json 时（≤1.0.0）npm 把依赖嵌套装进包目录，只拷包目录就够；
 *  1.0.4 起上游不再发布 shrinkwrap，依赖全被提升到顶层，只拷包目录会丢光依赖，
 *  `pi --mode rpc` 一启动就 ERR_MODULE_NOT_FOUND。pi-runtime 只装了 pi 一个包，
 *  顶层其余条目就是它的完整依赖闭包；包内已嵌套的同名依赖是 pi 指定的版本，保留不覆盖。 */
function copyHoistedDeps(hoistedDir, piDir) {
  const copied = [];
  let entries;
  try {
    entries = fs.readdirSync(hoistedDir, { withFileTypes: true });
  } catch {
    return copied;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue; // .bin 垫片与 .package-lock.json 指向旧位置，不带
    const names = entry.name.startsWith("@") && entry.isDirectory()
      ? fs.readdirSync(path.join(hoistedDir, entry.name)).map((name) => `${entry.name}/${name}`)
      : [entry.name];
    for (const name of names) {
      if (name === PKG_NAME) continue;
      const dest = path.join(piDir, "node_modules", name);
      if (fs.existsSync(dest)) continue;
      fs.cpSync(path.join(hoistedDir, name), dest, { recursive: true, verbatimSymlinks: true });
      copied.push(name);
    }
  }
  return copied;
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
  const latest = SUPPORTED_PI_VERSION;
  if (!force && current && latest && current === latest) {
    const nodeExe = resolveNodeForSpawn() || (await ensureNode());
    const activeDir = piCliAt(PI_DIR) ? PI_DIR : BUNDLED_PI_DIR;
    try {
      const check = validatePiRuntime(activeDir, nodeExe, { writeStamp: false });
      return { updated: false, version: current, source: "vendored", verified: true, checkedAt: check.checkedAt };
    } catch (error) {
      log(`当前 Pi 校验失败，重新恢复完整运行时：${error.message}`);
      force = true;
    }
  }
  log(`安装 pi-coding-agent ${latest || ""} …`);

  // 发布包优先从随本次更新携带的完整种子恢复，不依赖用户 npm、系统 Node 或网络。
  if (path.resolve(BUNDLED_PI_DIR) !== path.resolve(PI_DIR) && piCliAt(BUNDLED_PI_DIR)) {
    try { return installFromBundledSeed(current); }
    catch (error) { log(`包内 Pi 恢复失败：${error.message}`); }
  }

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

    const env = npmEnv();

    // 统一走 node + npm-cli.js（Windows 的 npm 是 .cmd，无法直接 spawn）
    const r = spawnSync(nodeExe, [npmCli, "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: PI_PACKAGE_DIR,
      env,
      stdio: STDIO,
      timeout: 180000,
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`npm install 退出码 ${r.status}`);

    const installedDir = path.join(PI_PACKAGE_DIR, "node_modules", "@earendil-works", "pi-coding-agent");
    if (!fs.existsSync(installedDir)) throw new Error("安装后未找到 pi 包目录");

    // 上游漏声明的依赖 npm 不会装（0.85.0 的 @earendil-works/pi-server 即如此），
    // 补在拷贝源里，随后面的原子交换一起生效
    const deps = ensureUndeclaredDeps(installedDir, { nodeExe, npmCli, env });
    if (deps.installed.length) log(`已补装 pi 漏声明的依赖：${deps.installed.join("、")}`);
    if (!deps.ok) log(`pi 依赖补装失败：${deps.reason}`);

    // 用 vendor/pi 做稳定路径：复制到暂存目录后原子交换
    const stagingDir = freshStagingDir();
    fs.cpSync(installedDir, stagingDir, { recursive: true, verbatimSymlinks: true });
    const hoisted = copyHoistedDeps(path.join(PI_PACKAGE_DIR, "node_modules"), stagingDir);
    if (hoisted.length) log(`已带上 npm 提升到顶层的 ${hoisted.length} 个依赖`);
    swapPiDir(stagingDir, { validate: (dir) => validatePiRuntime(dir, nodeExe) });

    const version = vendoredVersion();
    log(`pi-coding-agent ${version} 就绪`);
    return { updated: true, version, source: "vendored", previous: current };
  } catch (err) {
    log(`在线安装不可用：${err.message}`);
    if (current && !force) throw new Error(`候选升级失败，现有 Pi ${current} 已保留：${err.message}`);
    const recoveryErrors = [];
    try {
      return installFromBundledSeed(current);
    } catch (seedError) {
      recoveryErrors.push(`包内种子恢复失败：${seedError.message}`);
    }
    try {
      return installFromOfflineTgz(current);
    } catch (archiveError) {
      recoveryErrors.push(`开发离线包恢复失败：${archiveError.message}`);
    }
    throw new Error(`在线安装失败：${err.message}；${recoveryErrors.join("；")}`);
  }
}

/** 引导自愈：vendor/pi 缺失或冒烟失败（损坏 / 与打包 Node 不兼容）→ 强制重装。
 *  冒烟与实际运行统一使用打包的便携 Node（缺失时先下载），全程不碰用户系统环境。
 *  PI_CLI_PATH 显式指定时不管理 vendor（开发调试出口）。 */
function healthFingerprintFiles(nodeExe, cli = vendoredCli()) {
  const activeDir = path.dirname(path.dirname(cli));
  const files = [nodeExe, cli, path.join(activeDir, "package.json"), path.join(__dirname, "pi-candidate-check.mjs")];
  // 发布态校验涵盖实际加载的 Pi 模块、补丁及桌面扩展，升级、替换或丢文件后重新自检。
  if (process.env.PI_DESKTOP_BUNDLED_ROOT) {
    files.push(path.join(activeDir, "dist"), path.join(activeDir, "node_modules"),
      path.join(BUNDLED_ROOT, "src", "main"), path.join(BUNDLED_ROOT, "tools"),
      path.join(BUNDLED_ROOT, "runtime", "bundle.json"));
  }
  return files;
}

async function ensureHealthyVendored({ useCachedCheck = false, cacheMaxAgeMs = HEALTH_CACHE_MAX_AGE_MS, preparedNode } = {}) {
  const cli = vendoredCli();
  const nodeExe = preparedNode || resolveNodeForSpawn() || (await ensureNode());
  if (useCachedCheck && cli && vendoredVersion() === SUPPORTED_PI_VERSION) {
    if (runtimeHealthCache.isFresh(
      HEALTH_STAMP_FILE,
      healthFingerprintFiles(nodeExe, cli),
      cacheMaxAgeMs,
    )) {
      return { action: "none", cached: true };
    }
  }

  if (cli) {
    if (smokeCheckVendored(nodeExe)) {
      runtimeHealthCache.write(HEALTH_STAMP_FILE, healthFingerprintFiles(nodeExe, cli));
      return { action: "none", cached: false };
    }
    log("vendor/pi 已损坏或与打包 Node 不兼容（冒烟启动失败），正在强制重装…");
    return { action: "repaired", ...(await installOrUpdatePi({ force: true })) };
  }
  if (process.env.PI_CLI_PATH && fs.existsSync(process.env.PI_CLI_PATH)) return { action: "none" };
  log("未检测到内置 pi CLI，正在安装…");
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
    // 后台仅发现新版，绝不改写仍有运行频道使用的目录。
    const latest = await latestVersion();
    const current = vendoredVersion();
    const r = { latest, current, supportedVersion: SUPPORTED_PI_VERSION, hasUpdate: !!latest && latest !== current, updated: false };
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
  ensureVendoredDeps,
  copyHoistedDeps,
  installFromBundledSeed,
  backgroundUpdate,
  ensureHealthyVendored,
  healthFingerprintFiles,
  smokeCheckVendored,
  vendoredVersion,
  latestVersion,
  swapPiDir,
  HEALTH_CACHE_MAX_AGE_MS,
  HEALTH_STAMP_FILE,
  PI_DIR,
};
