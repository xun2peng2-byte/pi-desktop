// 智能启动 pi desktop：无需 pnpm install，自动备好 Electron + pi CLI 后启动。
//
// 启动顺序：
//   1. Electron 运行时：vendor/electron → assets/*.zip 解压 → node_modules
//   2. pi CLI：vendor/pi（自动安装/更新，无 Node 时自动下载便携 Node）
//   3. 后台静默：每天检查一次 pi 新版本，下次启动生效
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const ELECTRON_VERSION = (PKG.devDependencies?.electron || "").replace(/^[~^]/, "") || "43.2.0";

function log(msg) {
  process.stdout.write(`[pi-desktop] ${msg}\n`);
}

// ---------------------------------------------------------------------------
// Electron 解析
// ---------------------------------------------------------------------------

function vendorElectronExe() {
  const dir = path.join(ROOT, "vendor", "electron");
  const exe =
    process.platform === "win32"
      ? path.join(dir, "electron.exe")
      : process.platform === "darwin"
        ? path.join(dir, "Electron.app", "Contents", "MacOS", "Electron")
        : path.join(dir, "electron");
  return fs.existsSync(exe) ? exe : null;
}

function npmElectronCli() {
  const p = path.join(ROOT, "node_modules", "electron", "cli.js");
  return fs.existsSync(p) && fs.existsSync(path.join(ROOT, "node_modules", "electron", "dist")) ? p : null;
}

function findBundledElectronZip() {
  const assets = path.join(ROOT, "assets");
  const exact = path.join(assets, `electron-v${ELECTRON_VERSION}-${process.platform}-${process.arch}.zip`);
  if (fs.existsSync(exact)) return exact;
  try {
    const hit = fs
      .readdirSync(assets)
      .find((f) => f.startsWith("electron-v") && f.includes(`-${process.platform}-${process.arch}.zip`));
    if (hit) return path.join(assets, hit);
  } catch {
    // ignore
  }
  return null;
}

function unzip(zipFile, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    const cmd = `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    const r = spawnSync("powershell", ["-NoProfile", "-Command", cmd], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("Expand-Archive 失败");
  } else {
    const r = spawnSync("unzip", ["-q", "-o", zipFile, "-d", destDir], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("unzip 失败");
  }
}

function resolveElectron() {
  const vendored = vendorElectronExe();
  if (vendored) return { exe: vendored, args: ["."] };

  const zip = findBundledElectronZip();
  if (zip) {
    log(`首次运行，正在解压内置 Electron 运行时（约 10 秒）…`);
    try {
      unzip(zip, path.join(ROOT, "vendor", "electron"));
      const exe = vendorElectronExe();
      if (exe) return { exe, args: ["."] };
    } catch (err) {
      log(`解压失败：${err.message}，尝试其他方式…`);
    }
  }

  const npmCli = npmElectronCli();
  if (npmCli) return { exe: process.execPath, args: [npmCli, "."] };
  return null;
}

// ---------------------------------------------------------------------------
// pi CLI 准备
// ---------------------------------------------------------------------------

async function ensurePi() {
  const piRuntime = require("./pi-runtime");
  const resolved = piRuntime.resolvePiCli({ preferVendored: true });
  // 内置副本要做冒烟校验：更新中断/并发会让 vendor/pi 变成新旧混杂，一启动就崩
  if (resolved && resolved.source === "vendored") {
    if (piRuntime.smokeCheckVendored()) return resolved;
    log("内置 pi 已损坏（冒烟启动失败），正在强制重装…");
    await piRuntime.installOrUpdatePi({ force: true });
  } else if (resolved) {
    return resolved; // 全局/env 的 pi 可用时不动 vendor（维持既有行为）
  } else {
    log("未检测到 pi CLI，正在自动安装（首次约 30 秒）…");
    await piRuntime.installOrUpdatePi();
  }
  const again = piRuntime.resolvePiCli({ preferVendored: true });
  if (!again) throw new Error("pi CLI 安装后仍不可用");
  return again;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const electron = resolveElectron();
  if (!electron) {
    process.stderr.write(
      "\n[pi-desktop] 未找到 Electron 运行时。请任选其一：\n" +
        "  A. 运行 pnpm install（自动从镜像下载 Electron）\n" +
        `  B. 向维护者索取 assets/electron-v${ELECTRON_VERSION}-${process.platform}-${process.arch}.zip 放入项目 assets/ 目录\n\n`
    );
    process.exit(1);
  }

  // 准备 pi（可能自动下载便携 Node + 安装 pi）
  let pi;
  try {
    pi = await ensurePi();
  } catch (err) {
    process.stderr.write(`\n[pi-desktop] pi CLI 准备失败：${err.message}\n`);
    process.stderr.write("可尝试手动：npm i -g @earendil-works/pi-coding-agent\n\n");
    process.exit(1);
  }
  log(`pi CLI: ${pi.source} ${pi.version ? "v" + pi.version : ""}`);

  // 启动应用（通过 PI_CLI_PATH 告诉主进程用哪个 pi）
  const env = { ...process.env, PI_CLI_PATH: pi.cli };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron.exe, [...electron.args, ...process.argv.slice(2)], {
    cwd: ROOT,
    env,
    stdio: "inherit",
    windowsHide: false,
  });
  child.on("error", (err) => {
    process.stderr.write(`[pi-desktop] 启动失败：${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.exit(signal ? 0 : (code ?? 0));
  });
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));

  // 后台静默更新 pi（不阻塞启动；下次启动生效）
  setImmediate(async () => {
    try {
      const r = await require("./pi-runtime").backgroundUpdate();
      if (r && r.updated) log(`pi 已后台更新到 v${r.version}，重启应用后生效`);
    } catch {
      // ignore
    }
  });
}

main().catch((err) => {
  process.stderr.write(`[pi-desktop] 启动异常：${err.message}\n`);
  process.exit(1);
});
