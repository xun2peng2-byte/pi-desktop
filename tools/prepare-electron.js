// 把仓库 assets/ 里的 Electron zip（或本地 node_modules/electron/dist）
// 解压/拷贝到 vendor/electron，供 pnpm start 与 pnpm pack 使用。
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const ELECTRON_VERSION = (PKG.devDependencies?.electron || "").replace(/^[~^]/, "") || "43.2.0";

function log(msg) {
  process.stdout.write(`[prepare-electron] ${msg}\n`);
}

function runtimePath(root) {
  if (process.platform === "win32") return path.join(root, "electron.exe");
  if (process.platform === "darwin") return path.join(root, "Electron.app", "Contents", "MacOS", "Electron");
  return path.join(root, "electron");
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

function main() {
  const vendorDir = path.join(ROOT, "vendor", "electron");
  if (fs.existsSync(runtimePath(vendorDir))) {
    log("vendor/electron 已就绪：" + path.relative(ROOT, vendorDir));
    return;
  }

  // 1) assets zip 解压
  const assetsDir = path.join(ROOT, "assets");
  const zipName = `electron-v${ELECTRON_VERSION}-${process.platform}-${process.arch}.zip`;
  const zipPath = path.join(assetsDir, zipName);
  if (fs.existsSync(zipPath)) {
    log(`解压 ${zipName} → vendor/electron …`);
    unzip(zipPath, vendorDir);
    log("完成");
    return;
  }

  // 2) node_modules/electron/dist 拷贝
  const distDir = path.join(ROOT, "node_modules", "electron", "dist");
  if (fs.existsSync(runtimePath(distDir))) {
    log(`拷贝 node_modules/electron/dist → vendor/electron …`);
    fs.rmSync(vendorDir, { recursive: true, force: true });
    fs.cpSync(distDir, vendorDir, { recursive: true, verbatimSymlinks: true });
    log("完成");
    return;
  }

  log("未找到 Electron 运行时来源：请把官方 zip 放入 assets/，或先 pnpm install");
  process.exit(1);
}

main();
