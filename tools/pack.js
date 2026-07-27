// 打包 pi desktop 为绿色（免安装）目录：vendor/electron + src + 必要文件。
// 产物：release/pi-desktop-win32-x64/pi-desktop.exe，双击即用，无需 Node。
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));

function log(msg) {
  process.stdout.write(`[pack] ${msg}\n`);
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function cp(src, dest) {
  fs.cpSync(src, dest, { recursive: true });
}

function main() {
  const vendorDir = path.join(ROOT, "vendor", "electron");
  if (!fs.existsSync(path.join(vendorDir, "electron.exe"))) {
    log("vendor/electron 不存在，先运行 node tools/prepare-electron.js 或 pnpm start 一次");
    process.exit(1);
  }

  const outName = `${PKG.name}-${process.platform}-${process.arch}`;
  const outDir = path.join(ROOT, "release", outName);
  rmrf(outDir);
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 拷贝 Electron 运行时
  log("拷贝 Electron 运行时…");
  cp(vendorDir, outDir);

  // 2) 内置应用：resources/app/
  const appDir = path.join(outDir, "resources", "app");
  fs.mkdirSync(appDir, { recursive: true });
  log("拷贝应用源码…");
  cp(path.join(ROOT, "src"), path.join(appDir, "src"));
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(appDir, "package.json"));

  // 3) 重命名可执行文件
  const exeOld = path.join(outDir, "electron.exe");
  const exeNew = path.join(outDir, `${PKG.name}.exe`);
  fs.renameSync(exeOld, exeNew);
  log(`已生成 ${path.relative(ROOT, exeNew)}`);

  // 4) 压缩成 zip（可选，通过 --zip 开关）
  if (process.argv.includes("--zip")) {
    const zipPath = path.join(ROOT, "release", `${outName}.zip`);
    fs.rmSync(zipPath, { force: true });
    log("压缩 release zip（PowerShell Compress-Archive）…");
    const cmd = `Compress-Archive -Path '${outDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
    execFileSync("powershell", ["-NoProfile", "-Command", cmd], { stdio: "inherit" });
    log(`已生成 ${path.relative(ROOT, zipPath)}`);
  }

  log("完成。目录：" + path.relative(ROOT, outDir));
}

main();
