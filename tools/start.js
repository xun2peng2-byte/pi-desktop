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
  // 自愈：vendor/pi 缺失、损坏或与打包 Node 不兼容都会在这里修复；
  // 全程只用打包的便携 Node（缺失时自动下载），不复用用户系统环境
  // 最近一次完整冒烟通过且运行时文件未变化时，跳过重复的 `pi --version`
  // 子进程；Electron 主进程仍会在首屏后执行完整校验并刷新指纹。
  await piRuntime.ensureHealthyVendored({ useCachedCheck: true });
  const resolved = piRuntime.resolvePiCli({ preferVendored: true });
  if (!resolved) throw new Error("pi CLI 安装后仍不可用");
  return resolved;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  // 依赖自愈：更新只换代码，node_modules 不会跟着变；缺依赖时应用启动即崩
  const deps = require("./app-deps");
  const staleReason = deps.dependenciesOutOfDate(ROOT);
  if (staleReason) {
    log(`依赖有变化（${staleReason}），正在安装，首次会比较慢…`);
    const installed = await deps.installDependencies(ROOT);
    log(installed.ok ? "依赖已同步" : `依赖安装失败：${installed.error}（可手动执行 ${installed.command}）`);
  }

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

  if (!process.env.PI_DESKTOP_TEST_RUN) {
    // Windows 开发运行时也准备自包含 sshpass + OpenSSH；失败不阻断聊天等非 SSH 功能。
    try {
      const ssh = await require("./ssh-runtime").ensureSshpass();
      if (ssh.available) log(`SSH: sshpass v${ssh.version} + OpenSSH ${ssh.openSshVersion}${ssh.downloaded ? "（已准备）" : ""}`);
    } catch (err) {
      log(`sshpass 准备失败，SSH 模块暂不可用：${err.message}`);
    }
  }

  // 启动应用（通过 PI_CLI_PATH 告诉主进程用哪个 pi）
  try { require("./build-windows-ui").buildWindowsUi(); }
  catch (error) { log("Windows 熄屏和窗口调试组件准备失败：" + error.message); }
  const env = { ...process.env, PI_CLI_PATH: pi.cli };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron.exe, [...electron.args, ...process.argv.slice(2)], {
    cwd: ROOT,
    env,
    stdio: "inherit",
    // Electron creates the first BrowserWindow in this process. On Windows,
    // CREATE_NO_WINDOW (the implementation behind `windowsHide: true`) also
    // makes that GUI window invisible, leaving a running but apparently stuck
    // application. Electron itself does not open a console, so keep the child
    // visible and only hide the helper processes spawned by the runtime code.
    windowsHide: false,
  });
  child.on("error", (err) => {
    process.stderr.write(`[pi-desktop] 启动失败：${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    // 0x80000003 / STATUS_BREAKPOINT：Chromium 在初始化阶段直接断点退出。
    // 最常见原因是项目目录被打了「低完整性」标签（目录被低完整性沙箱处理过就会
    // 如此）：目录里的 electron.exe 只能以低完整性级别启动，拿不到初始化 Chromium
    // 沙箱所需的权限，于是立刻崩溃且不打印任何日志。
    if (!signal && (code === 2147483651 || code === -2147483645)) {
      log("Electron 崩溃（0x80000003）：项目目录可能带有「低完整性」标签。");
      log(`修复：icacls "${ROOT}" /setintegritylevel (OI)(CI)M /T /C /Q`);
    }
    process.exit(signal ? 0 : (code ?? 0));
  });
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));

  if (!process.env.PI_DESKTOP_TEST_RUN) {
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
}

main().catch((err) => {
  process.stderr.write(`[pi-desktop] 启动异常：${err.message}\n`);
  process.exit(1);
});
