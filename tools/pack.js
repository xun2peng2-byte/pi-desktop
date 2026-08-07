// 打包 pi desktop 为绿色（免安装）目录：vendor/electron + src + 必要文件。
// 产物：release/pi-desktop-win32-x64/pi-desktop.exe，双击即用，无需 Node。
//
// 增量更新发布（--update --update-url=<latest.json 地址>）：
//   1. 在 resources/app/update.json 写入更新服务器地址（随包分发）
//   2. 产出 release/update/app-<version>.zip（resources/app 内容，排除大二进制）
//      与 release/update/latest.json 清单，把这两个文件上传到该地址所在目录即可。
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

function psQuote(p) {
  return `'${p.replace(/'/g, "''")}'`;
}

function psCompress(srcPath, zipPath) {
  const cmd = `Compress-Archive -Path ${psQuote(srcPath)} -DestinationPath ${psQuote(zipPath)} -Force`;
  execFileSync("powershell", ["-NoProfile", "-Command", cmd], { stdio: "inherit" });
}

async function main() {
  const args = process.argv.slice(2);
  const updateMode = args.includes("--update");
  const urlArg = args.find((a) => a.startsWith("--update-url="));
  const manifestUrl = urlArg ? urlArg.slice("--update-url=".length) : PKG.updateUrl || "";
  if (updateMode && !manifestUrl) {
    log("--update 需要更新服务器地址：--update-url=https://example.com/pi-desktop/latest.json");
    log("（也可在 package.json 里配置 updateUrl 字段）");
    process.exit(1);
  }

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
  cp(path.join(ROOT, "assets"), path.join(appDir, "assets")); // 应用图标等资源
  fs.copyFileSync(path.join(ROOT, "release-notes.js"), path.join(appDir, "release-notes.js"));
  // electron 安装包只是开发期缓存（运行时已经在旁边解压好了），不随分发
  for (const f of fs.readdirSync(path.join(appDir, "assets"))) {
    if (/^electron-.*\.zip$/i.test(f)) fs.rmSync(path.join(appDir, "assets", f), { force: true });
  }
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(appDir, "package.json"));

  // 2.1) 内置 pi CLI（用户机器上可能没有 Node/npm，绿色版必须自包含）
  const vendoredPi = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
  if (!fs.existsSync(vendoredPi)) {
    log("vendor/pi 不存在：先运行一次 npm start（会自动安装 pi 到 vendor/pi）");
    process.exit(1);
  }
  log("拷贝内置 pi CLI（vendor/pi）…");
  cp(path.join(ROOT, "vendor", "pi"), path.join(appDir, "vendor", "pi"));

  // 2.2) 主进程运行时需要 tools/pi-runtime.js + node-runtime.js（pi 更新/便携 Node 下载）
  cp(path.join(ROOT, "tools"), path.join(appDir, "tools"));

  // 2.3) 便携 Node 运行时：pi 子进程只跑打包的 Node（用户系统 Node 版本不可控，
  // Node 20 跑要求 >=22 的新版 pi 会直接崩）。打包机缺失时自动下载。
  // 只带当前平台子目录；增量更新不动 vendor/，Node 版本随完整包发布。
  log("准备便携 Node 运行时…");
  const nodeRuntime = require("./node-runtime");
  await nodeRuntime.ensureNode();
  const nodeSrc = path.join(ROOT, "vendor", "node");
  const nodeDst = path.join(appDir, "vendor", "node");
  fs.mkdirSync(nodeDst, { recursive: true });
  const versionTxt = path.join(nodeSrc, "version.txt");
  if (fs.existsSync(versionTxt)) fs.copyFileSync(versionTxt, path.join(nodeDst, "version.txt"));
  const platDir = nodeRuntime.platformDirName();
  cp(path.join(nodeSrc, platDir), path.join(nodeDst, platDir));
  log(`已内置便携 Node（${platDir}）`);

  // 2.4) Windows 原生 sshpass + Win32-OpenSSH：SSH 模块必须随绿色包可用，
  // 不依赖目标机器预装 Git/WSL/OpenSSH。放在 runtime/ 而非 vendor/，确保增量
  // 更新不会被 updater 对 vendor/ 的排除规则过滤；许可证与源码一并复制。
  log("准备内置 sshpass 运行时…");
  const sshRuntime = require("./ssh-runtime");
  const sshPrepared = await sshRuntime.ensureSshpass();
  if (!sshPrepared.available) {
    throw new Error(`当前平台没有可打包的 sshpass：${sshPrepared.reason}`);
  }
  cp(sshRuntime.vendorDir(), path.join(appDir, "runtime", "ssh", sshRuntime.platformDirName()));
  log(`已内置 sshpass v${sshPrepared.version} + Win32-OpenSSH ${sshPrepared.openSshVersion}（${sshRuntime.platformDirName()}）`);

  // 2.5) 更新模式：把更新服务器地址打进包里（后续增量更新包也包含它，换机不丢配置）
  if (updateMode) {
    fs.writeFileSync(
      path.join(appDir, "update.json"),
      JSON.stringify({ manifestUrl }, null, 2) + "\n"
    );
    log(`已写入 update.json → ${manifestUrl}`);
  }

  // 3) 重命名可执行文件
  const exeOld = path.join(outDir, "electron.exe");
  const exeNew = path.join(outDir, `${PKG.name}.exe`);
  fs.renameSync(exeOld, exeNew);
  log(`已生成 ${path.relative(ROOT, exeNew)}`);

  // 4) 压缩成 zip（可选，通过 --zip 开关）
  if (args.includes("--zip")) {
    const zipPath = path.join(ROOT, "release", `${outName}.zip`);
    fs.rmSync(zipPath, { force: true });
    log("压缩 release zip（PowerShell Compress-Archive）…");
    psCompress(outDir, zipPath);
    log(`已生成 ${path.relative(ROOT, zipPath)}`);
  }

  // 5) 增量更新产物：release/update/app-<version>.zip + latest.json
  if (updateMode) {
    const updDir = path.join(ROOT, "release", "update");
    rmrf(updDir);
    fs.mkdirSync(updDir, { recursive: true });

    // 临时组装增量包内容（与 updater.js 的 UPDATE_EXCLUDES / UPDATE_EXCLUDE_DIRS 保持一致）：
    // - assets/electron-*.zip、assets/pi-runtime-*.tar.gz：大二进制不随增量更新分发
    // - vendor/（内置 pi 等）：走 pi 自己的更新通道（关于窗口 → 更新 pi），不随应用增量包
    const stageApp = path.join(updDir, ".stage-app");
    cp(appDir, stageApp);
    rmrf(path.join(stageApp, "vendor"));
    for (const f of fs.readdirSync(path.join(stageApp, "assets"))) {
      if (/^electron-.*\.zip$/i.test(f) || /^pi-runtime-.*\.tar\.gz$/i.test(f)) {
        fs.rmSync(path.join(stageApp, "assets", f), { force: true });
      }
    }

    const appZip = path.join(updDir, `app-${PKG.version}.zip`);
    log("压缩增量更新包…");
    psCompress(path.join(stageApp, "*"), appZip);
    rmrf(stageApp);
    log(`已生成 ${path.relative(ROOT, appZip)}`);

    const baseUrl = manifestUrl.replace(/\/[^/]*$/, "/");
    const manifest = {
      version: PKG.version,
      url: baseUrl + `app-${PKG.version}.zip`,
      notes: process.env.PI_UPDATE_NOTES || "",
      publishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(updDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
    log(`已生成 ${path.relative(ROOT, path.join(updDir, "latest.json"))}`);
    log(`把 release\\update 目录下的文件上传到 ${baseUrl} 即完成发布`);
  }

  log("完成。目录：" + path.relative(ROOT, outDir));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
