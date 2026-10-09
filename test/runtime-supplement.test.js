"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { ARCHIVE_NAME, applyRuntimeSupplement, runtimeSupplement } = require("../tools/runtime-supplement");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "runtime-supplement-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app"), runtime = path.join(app, "runtime");
  const relative = path.join("pi", "node_modules", "chalk", "source", "vendor");
  fs.mkdirSync(path.join(runtime, relative), { recursive: true });
  fs.writeFileSync(path.join(runtime, relative, "index.js"), "complete vendor dependency");
  const archive = path.join(runtime, ARCHIVE_NAME);
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  const result = spawnSync(tar, ["-czf", archive.replace(/\\/g, "/"), "-C", runtime.replace(/\\/g, "/"), relative.replace(/\\/g, "/")], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(path.join(runtime, "bundle.json"), JSON.stringify({ schema: 1, supplement: { sha256, size: fs.statSync(archive).size } }));
  const target = path.join(root, "restored-pi");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "keep.txt"), "existing application");
  return { root, app, archive, target };
}

test("兼容归档恢复旧更新器跳过的内部 vendor，同时保留目标其余文件", (t) => {
  const { app, target } = fixture(t);
  assert.equal(applyRuntimeSupplement(app, "pi", target), true);
  assert.equal(fs.readFileSync(path.join(target, "node_modules", "chalk", "source", "vendor", "index.js"), "utf8"), "complete vendor dependency");
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "existing application");
  assert.throws(() => applyRuntimeSupplement(app, "../outside", target), /目标无效/);
});

test("兼容归档被截断或篡改时拒绝解压与修改运行时", (t) => {
  const { app, archive, target } = fixture(t);
  const bytes = fs.readFileSync(archive);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(archive, bytes);
  assert.throws(() => runtimeSupplement(app), /校验失败/);
  assert.throws(() => applyRuntimeSupplement(app, "pi", target), /校验失败/);
  assert.deepEqual(fs.readdirSync(target), ["keep.txt"]);
});
