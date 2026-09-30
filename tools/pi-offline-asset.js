// 开发仓库的 pi 离线兜底包（assets/pi-runtime-v<版本>-<平台>.tar.gz）。
//
// vendor/pi 装好后由 npm 联网兜底更新，离线/无网时 installFromOfflineTgz 会解压这个包
// 顶上来。包名带版本号，pi 一升级就必须重打，否则离线路径会退回旧版 pi —— 旧版没有
// 桌面端依赖的导出（convertResponsesMessages 等），扩展会直接报 “is not a function”。
// 所以这里把打包动作脚本化，并顺手删掉其它版本的旧包（installFromOfflineTgz 只按
// 文件名排序取最新，残留旧版会在 0.9/0.10 这种版本号下被误选）。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PI_DIR = path.join(ROOT, "vendor", "pi");
const ASSETS_DIR = path.join(ROOT, "assets");
const PACKAGE_DIR_NAME = "pi-coding-agent";
const PRUNE_DIRS = ["docs", "examples"];
const ASSET_PATTERN = /^pi-runtime-v(.+)-([a-z0-9]+-[a-z0-9]+)\.tar\.gz$/;

function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function assetName(version, platform) {
  return `pi-runtime-v${version}-${platform}.tar.gz`;
}

function systemTar() {
  const candidate = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return process.platform === "win32" && fs.existsSync(candidate) ? candidate : "tar";
}

/** vendor/pi 的版本号（离线包版本必须逐字一致，测试按此断言）。 */
function vendoredPiVersion(piDir = PI_DIR) {
  return JSON.parse(fs.readFileSync(path.join(piDir, "package.json"), "utf8")).version;
}

/** 打包内容：与发布包一致地裁掉 sourcemap 与文档目录（曾由手工打包保证）。 */
function copyPruned(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(sourceDir, targetDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (from, to) => {
      if (from === sourceDir) return true;
      const relative = path.relative(sourceDir, from);
      const top = relative.split(path.sep)[0];
      if (PRUNE_DIRS.includes(top)) return false;
      return !from.endsWith(".map");
    },
  });
}

function removeStaleAssets(platform, keep, assetsDir) {
  const removed = [];
  for (const name of fs.readdirSync(assetsDir)) {
    const match = ASSET_PATTERN.exec(name);
    if (!match || match[2] !== platform || name === keep) continue;
    fs.rmSync(path.join(assetsDir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

function listArchive(tar, archive) {
  const result = spawnSync(tar, ["-tzf", archive.replace(/\\/g, "/")], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr || "无法读取离线包");
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

/** 自检：包名、入口、裁剪结果必须与 test/offline-runtime-asset.test.js 的断言一致。 */
function verifyArchive(tar, archive, version) {
  const entries = listArchive(tar, archive);
  const prefix = `${PACKAGE_DIR_NAME}/`;
  if (!entries.includes(`${prefix}dist/cli.js`)) throw new Error("离线包缺少 dist/cli.js");
  const bad = entries.find((entry) => entry.endsWith(".map")
    || entry.startsWith(`${prefix}docs/`)
    || entry.startsWith(`${prefix}examples/`));
  if (bad) throw new Error(`离线包残留应裁剪内容：${bad}`);
  const manifest = spawnSync(tar, ["-xOf", archive.replace(/\\/g, "/"), `${prefix}package.json`], { encoding: "utf8" });
  if (manifest.status !== 0) throw new Error(manifest.stderr || "离线包缺少 package.json");
  if (JSON.parse(manifest.stdout).version !== version) throw new Error("离线包内 pi 版本与 vendor/pi 不一致");
  return entries.length;
}

function buildOfflineAsset({ piDir = PI_DIR, assetsDir = ASSETS_DIR, platform = platformKey(), log = () => {} } = {}) {
  if (!fs.existsSync(path.join(piDir, "dist", "cli.js"))) throw new Error(`vendor/pi 不可用：${piDir}`);
  const version = vendoredPiVersion(piDir);
  const name = assetName(version, platform);
  const archive = path.join(assetsDir, name);
  const staging = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-offline-asset-"));
  try {
    copyPruned(piDir, path.join(staging, PACKAGE_DIR_NAME));
    fs.mkdirSync(path.join(staging, "pi"), { recursive: true }); // 与既有包布局一致
    fs.mkdirSync(assetsDir, { recursive: true });
    const tar = systemTar();
    const result = spawnSync(
      tar,
      ["-czf", archive.replace(/\\/g, "/"), "-C", staging.replace(/\\/g, "/"), PACKAGE_DIR_NAME, "pi"],
      { stdio: "pipe" }
    );
    if (result.status !== 0) throw new Error(String(result.stderr || "打包失败"));
    const entries = verifyArchive(tar, archive, version);
    const removed = removeStaleAssets(platform, name, assetsDir);
    log(`已生成 ${name}（${entries} 项，约 ${Math.round(fs.statSync(archive).size / 1024 / 1024)} MB）`);
    if (removed.length) log(`已删除旧离线包：${removed.join("、")}`);
    return { name, archive, version, entries, removed };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const result = buildOfflineAsset({ log: (message) => process.stdout.write(`[pi-offline-asset] ${message}\n`) });
  process.stdout.write(`[pi-offline-asset] ${result.archive}\n`);
}

module.exports = { assetName, buildOfflineAsset, platformKey, vendoredPiVersion };
