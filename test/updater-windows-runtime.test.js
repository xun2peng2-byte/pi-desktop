"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { verifyWindowsRuntime, writeHelperScript, spawnHelper } = require("../src/main/updater");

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

test("完整运行时清单必须绑定应用版本、Windows 平台与当前架构", (t) => {
  const root = directory(t);
  assert.equal(verifyWindowsRuntime(root, "1.5.24"), null);
  write(path.join(root, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.23", platform: "win32", arch: process.arch }));
  assert.throws(() => verifyWindowsRuntime(root, "1.5.24"), /不匹配/);
  write(path.join(root, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.24", platform: "darwin", arch: process.arch }));
  assert.throws(() => verifyWindowsRuntime(root, "1.5.24"), /不匹配/);
});

test("Windows 替换后运行时校验失败回滚旧文件，中文与 shell 特殊路径保持原样", { skip: process.platform !== "win32" }, (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(target, "package.json"), JSON.stringify({ version: "1.5.23" }));
  write(path.join(target, "old-only.txt"), "old version");
  write(path.join(target, "vendor", "pi", "legacy.txt"), "legacy runtime");
  write(path.join(source, "new-only.txt"), "new version");
  write(path.join(source, "tools", "pi-runtime-worker.js"), "process.exit(1);");
  fs.copyFileSync(process.execPath, path.join(source, "verify-node.exe"));
  const dummy = path.join(root, "no-launch.bat");
  write(dummy, "@echo off\r\nexit /b 0\r\n");
  write(path.join(root, "user-data", "keep.txt"), "user data");
  const helper = path.join(root, "apply-update.bat");
  writeHelperScript(helper, { src: source, dst: target, exe: dummy, pid: "999999", nodeRelative: "verify-node.exe" });
  const result = spawnHelper(helper, { sync: true });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version, "1.5.23");
  assert.equal(fs.readFileSync(path.join(target, "old-only.txt"), "utf8"), "old version");
  assert.equal(fs.existsSync(path.join(target, "new-only.txt")), false);
  assert.equal(fs.readFileSync(path.join(target, "vendor", "pi", "legacy.txt"), "utf8"), "legacy runtime");
  assert.equal(fs.readFileSync(path.join(root, "user-data", "keep.txt"), "utf8"), "user data");
});

test("新版更新器保留顶层旧 vendor，但完整复制依赖内部的 vendor", { skip: process.platform !== "win32" }, (t) => {
  const root = directory(t), source = path.join(root, "source"), target = path.join(root, "target");
  write(path.join(source, "package.json"), JSON.stringify({ version: "1.5.24" }));
  write(path.join(target, "vendor", "legacy.txt"), "old unmanaged runtime");
  write(path.join(source, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "complete dependency");
  write(path.join(source, "tools", "pi-runtime-worker.js"), "process.exit(require('fs').existsSync(require('path').join(__dirname,'../runtime/pi/chalk/source/vendor/index.js'))?0:1);");
  fs.copyFileSync(process.execPath, path.join(source, "verify-node.exe"));
  const dummy = path.join(root, "no-launch.bat"), helper = path.join(root, "apply-update.bat");
  write(dummy, "@echo off\r\nexit /b 0\r\n");
  writeHelperScript(helper, { src: source, dst: target, exe: dummy, pid: "999999", nodeRelative: "verify-node.exe" });
  const result = spawnHelper(helper, { sync: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(path.join(target, "runtime", "pi", "chalk", "source", "vendor", "index.js"), "utf8"), "complete dependency");
  assert.equal(fs.readFileSync(path.join(target, "vendor", "legacy.txt"), "utf8"), "old unmanaged runtime");
});
