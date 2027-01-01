"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { verifyWindowsRuntime, spawnHelper, UPDATE_EXCLUDES, UPDATE_EXCLUDE_DIRS } = require("../src/main/updater");
const { PID_POLL_MS, run: runHelper } = require("../src/main/windows-update-helper");

function directory(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-update-rollback-"));
  const dir = path.join(root, "中文 %PATH% & !");
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

test("完整运行时清单必须绑定应用版本、Windows 平台与当前架构", async (t) => {
  const root = directory(t);
  assert.equal(await verifyWindowsRuntime(root, "1.5.24"), null);
  write(path.join(root, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.23", platform: "win32", arch: process.arch }));
  await assert.rejects(() => verifyWindowsRuntime(root, "1.5.24"), /不匹配/);
  write(path.join(root, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.24", platform: "darwin", arch: process.arch }));
  await assert.rejects(() => verifyWindowsRuntime(root, "1.5.24"), /不匹配/);
});

test("Windows 替换后运行时校验失败回滚旧文件，中文与 shell 特殊路径保持原样", { skip: process.platform !== "win32" }, async (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(target, "old-only.txt"), "old version");
  write(path.join(target, "vendor", "pi", "legacy.txt"), "legacy runtime");
  write(path.join(source, "new-only.txt"), "new version");
  write(path.join(source, "tools", "pi-runtime-worker.js"), "process.exit(1);");
  fs.copyFileSync(process.execPath, path.join(source, "verify-node.exe"));
  write(path.join(root, "user-data", "keep.txt"), "user data");
  const helper = { src: source, dst: target, restart: false, pid: 999999, nodeRelative: "verify-node.exe" };
  assert.ok(path.relative(root, source) === "source" && path.relative(root, target) === "target");
  const result = await spawnHelper(helper, { sync: true });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.23");
  assert.equal(fs.readFileSync(path.join(target, "old-only.txt"), "utf8"), "old version");
  assert.equal(fs.existsSync(path.join(target, "new-only.txt")), false);
  assert.equal(fs.readFileSync(path.join(target, "vendor", "pi", "legacy.txt"), "utf8"), "legacy runtime");
  assert.equal(fs.readFileSync(path.join(root, "user-data", "keep.txt"), "utf8"), "user data");
});

test("新版更新器保留顶层旧 vendor，但完整复制依赖内部的 vendor", { skip: process.platform !== "win32" }, async (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(target, "vendor", "legacy.txt"), "old unmanaged runtime");
  write(path.join(source, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "complete dependency");
  write(path.join(source, "tools", "pi-runtime-worker.js"), "process.exit(require('fs').existsSync(require('path').join(__dirname,'../runtime/pi/chalk/source/vendor/index.js'))?0:1);");
  fs.copyFileSync(process.execPath, path.join(source, "verify-node.exe"));
  const helper = { src: source, dst: target, restart: false, pid: 999999, nodeRelative: "verify-node.exe" };
  assert.ok(path.relative(root, source) === "source" && path.relative(root, target) === "target");
  const result = await spawnHelper(helper, { sync: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(path.join(target, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "utf8"), "complete dependency");
  assert.equal(fs.readFileSync(path.join(target, "vendor", "legacy.txt"), "utf8"), "old unmanaged runtime");
});

test("Windows 原地增量辅助程序仅备份替换变更/删除文件、清理空目录并保留顶层 vendor 与未变更文件", { skip: process.platform !== "win32" }, async (t) => {
  assert.equal(PID_POLL_MS, 50);
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(target, "src", "keep.js"), "untouched");
  write(path.join(target, "src", "change.js"), "old code");
  write(path.join(target, "src", "obsolete", "dead.js"), "remove me");
  write(path.join(target, "vendor", "legacy.txt"), "keep top-level vendor");
  write(path.join(target, "assets", "electron-v43.zip"), "keep dev cache");
  write(path.join(target, "runtime", "pi", "chalk", "source", "vendor", "old.js"), "remove nested vendor");

  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(source, "src", "change.js"), "new code");
  write(path.join(source, "src", "added.js"), "brand new");
  write(path.join(source, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "updated nested vendor");
  // 若 verifyRuntime=false 时仍错误触发校验脚本，测试会失败
  write(path.join(target, "tools", "pi-runtime-worker.js"), "process.exit(1);");
  fs.copyFileSync(process.execPath, path.join(target, "verify-node.exe"));

  const result = await spawnHelper({
    mode: "inplace-delta",
    src: source,
    dst: target,
    restart: false,
    pid: 999999,
    applyFiles: ["package.json", "src/change.js", "src/added.js", "runtime/pi/chalk/source/vendor/index.js"],
    deleteFiles: ["src/obsolete/dead.js", "runtime/pi/chalk/source/vendor/old.js"],
    nodeRelative: "verify-node.exe",
    verifyRuntime: false,
  }, { sync: true });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.24");
  assert.equal(fs.readFileSync(path.join(target, "src", "keep.js"), "utf8"), "untouched");
  assert.equal(fs.readFileSync(path.join(target, "src", "change.js"), "utf8"), "new code");
  assert.equal(fs.readFileSync(path.join(target, "src", "added.js"), "utf8"), "brand new");
  assert.equal(fs.existsSync(path.join(target, "src", "obsolete", "dead.js")), false);
  assert.equal(fs.existsSync(path.join(target, "src", "obsolete")), false);
  assert.equal(fs.readFileSync(path.join(target, "vendor", "legacy.txt"), "utf8"), "keep top-level vendor");
  assert.equal(fs.readFileSync(path.join(target, "assets", "electron-v43.zip"), "utf8"), "keep dev cache");
  assert.equal(fs.existsSync(path.join(target, "runtime", "pi", "chalk", "source", "vendor", "old.js")), false);
  assert.equal(fs.readFileSync(path.join(target, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "utf8"), "updated nested vendor");
  // 未触及文件未进入 backup-app
  assert.equal(fs.existsSync(path.join(root, "backup-app", "src", "keep.js")), false);
  assert.equal(fs.existsSync(path.join(root, "backup-app", "src", "change.js")), true);
});

test("Windows 原地增量运行时校验失败时原子回滚修改、删除与新增文件", { skip: process.platform !== "win32" }, async (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(target, "old-only.txt"), "old version");
  write(path.join(target, "vendor", "pi", "legacy.txt"), "legacy runtime");
  write(path.join(root, "user-data", "keep.txt"), "user data");

  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(source, "new-dir", "new-only.txt"), "new version");
  write(path.join(source, "tools", "pi-runtime-worker.js"), "process.exit(1);");
  fs.copyFileSync(process.execPath, path.join(source, "verify-node.exe"));

  const result = await spawnHelper({
    mode: "inplace-delta",
    src: source,
    dst: target,
    restart: false,
    pid: 999999,
    applyFiles: ["package.json", "new-dir/new-only.txt", "tools/pi-runtime-worker.js", "verify-node.exe"],
    deleteFiles: ["old-only.txt"],
    nodeRelative: "verify-node.exe",
    verifyRuntime: true,
  }, { sync: true });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.23");
  assert.equal(fs.readFileSync(path.join(target, "old-only.txt"), "utf8"), "old version");
  assert.equal(fs.existsSync(path.join(target, "new-dir", "new-only.txt")), false);
  assert.equal(fs.existsSync(path.join(target, "new-dir")), false);
  assert.equal(fs.existsSync(path.join(target, "verify-node.exe")), false);
  assert.equal(fs.readFileSync(path.join(target, "vendor", "pi", "legacy.txt"), "utf8"), "legacy runtime");
  assert.equal(fs.readFileSync(path.join(root, "user-data", "keep.txt"), "utf8"), "user data");
});

test("Windows 原地增量辅助程序成功且开启 cleanupRoot 时清理 pi-desktop-update-* 暂存目录", { skip: process.platform !== "win32" }, async (t) => {
  const outer = directory(t);
  const staging = path.join(outer, "pi-desktop-update-test1");
  const source = path.join(staging, "app");
  const target = path.join(outer, "installed");
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));

  const result = await spawnHelper({
    mode: "inplace-delta",
    src: source,
    dst: target,
    restart: false,
    pid: 999999,
    applyFiles: ["package.json"],
    deleteFiles: [],
    verifyRuntime: false,
    cleanupRoot: true,
  }, { sync: true });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.24");
  assert.equal(fs.existsSync(staging), false);
});

test("Windows 原地增量辅助程序拒绝删除顶层 vendor 或受保护文件且保留原文件", { skip: process.platform !== "win32" }, async (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(target, "vendor", "legacy.txt"), "protected");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));

  const result = await spawnHelper({
    mode: "inplace-delta",
    src: source,
    dst: target,
    restart: false,
    pid: 999999,
    applyFiles: ["package.json"],
    deleteFiles: ["vendor/legacy.txt"],
    verifyRuntime: false,
  }, { sync: true });

  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(path.join(target, "vendor", "legacy.txt"), "utf8"), "protected");
});

test("进程内直测 windows-update-helper：原地增量替换、失败回滚、路径防护与暂存清理", { skip: process.platform !== "win32" }, async (t) => {
  const outer = directory(t);
  const staging = path.join(outer, "pi-desktop-update-direct");
  const source = path.join(staging, "app");
  const target = path.join(outer, "installed");
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(target, "old", "drop.txt"), "old");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(source, "added", "new.txt"), "new");

  let readyCount = 0;
  await runHelper({
    mode: "inplace-delta",
    src: source,
    dst: target,
    pid: 999999,
    restart: false,
    applyFiles: ["package.json", "added/new.txt"],
    deleteFiles: ["old/drop.txt"],
    excludes: UPDATE_EXCLUDES,
    excludeDirs: UPDATE_EXCLUDE_DIRS,
    verifyRuntime: false,
    cleanupRoot: true,
    signalReady: () => { readyCount++; },
  });
  assert.equal(readyCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.24");
  assert.equal(fs.existsSync(path.join(target, "old")), false);
  assert.equal(fs.existsSync(staging), false);

  // 触发回滚分支（缺失源文件路径导致 copyFileSync 报错，恢复旧文件并删除已创建的新文件）
  const staging2 = path.join(outer, "pi-desktop-update-rollback");
  const source2 = path.join(staging2, "app");
  write(path.join(source2, "package.json"), JSON.stringify({ version: "1.5.25" }));
  write(path.join(source2, "extra", "created.txt"), "will rollback");
  await assert.rejects(() => runHelper({
    mode: "inplace-delta",
    src: source2,
    dst: target,
    pid: 999999,
    restart: false,
    applyFiles: ["package.json", "extra/created.txt", "missing-in-stage.txt"],
    deleteFiles: ["added/new.txt"],
    excludes: UPDATE_EXCLUDES,
    excludeDirs: UPDATE_EXCLUDE_DIRS,
    verifyRuntime: false,
    cleanupRoot: true,
    signalReady: () => {},
  }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.24");
  assert.equal(fs.readFileSync(path.join(target, "added", "new.txt"), "utf8"), "new");
  assert.equal(fs.existsSync(path.join(target, "extra", "created.txt")), false);
  assert.equal(fs.existsSync(staging2), true, "失败时保留暂存目录与日志便于排查");

  // 拒绝越界路径与受保护路径
  await assert.rejects(() => runHelper({
    mode: "inplace-delta",
    src: source2,
    dst: target,
    pid: 999999,
    restart: false,
    applyFiles: ["../evil.txt"],
    deleteFiles: [],
    excludes: UPDATE_EXCLUDES,
    excludeDirs: UPDATE_EXCLUDE_DIRS,
    signalReady: () => {},
  }), /文件路径无效/);
});
