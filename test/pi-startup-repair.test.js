"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-startup-repair-"));
  const app = path.join(root, "app"), writable = path.join(root, "writable");
  const seed = path.join(app, "runtime", "pi"), pi = path.join(writable, "vendor", "pi");
  fs.cpSync(path.join(__dirname, "..", "vendor", "pi"), seed, { recursive: true, dereference: true });
  fs.cpSync(seed, pi, { recursive: true, dereference: true });
  fs.rmSync(path.join(pi, "node_modules", "cross-spawn"), { recursive: true, force: true });
  fs.writeFileSync(path.join(pi, "keep-old.txt"), "old runtime");
  fs.writeFileSync(path.join(writable, "auth.json"), "{}");
  fs.writeFileSync(path.join(writable, "session.jsonl"), "saved session");
  const sourceNode = require("../tools/node-runtime").resolveNodeForSpawn();
  const version = spawnSync(sourceNode, ["--version"], { encoding: "utf8" }).stdout.trim();
  const nodeRoot = path.join(app, "runtime", "node");
  fs.mkdirSync(nodeRoot, { recursive: true });
  fs.writeFileSync(path.join(nodeRoot, "version.txt"), version);
  const { nodeExeAt } = require("../tools/node-runtime");
  const node = nodeExeAt(nodeRoot);
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.copyFileSync(sourceNode, node);
  const malformedNode = path.join(writable, "vendor", "node");
  fs.mkdirSync(malformedNode);
  fs.writeFileSync(path.join(malformedNode, "version.txt"), "../broken");

  const names = ["PI_DESKTOP_RUNTIME_ROOT", "PI_DESKTOP_BUNDLED_ROOT", "PI_CLI_PATH"];
  const before = names.map((name) => process.env[name]);
  process.env.PI_DESKTOP_RUNTIME_ROOT = writable;
  process.env.PI_DESKTOP_BUNDLED_ROOT = app;
  delete process.env.PI_CLI_PATH;
  const modules = [require.resolve("../tools/pi-runtime"), require.resolve("../tools/node-runtime")];
  for (const file of modules) delete require.cache[file];
  const runtime = require("../tools/pi-runtime");
  t.after(() => {
    names.forEach((name, index) => {
      if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index];
    });
    for (const file of modules) delete require.cache[file];
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { runtime, seed, pi, writable };
}

test("同版本 Pi 缺失 cross-spawn 时从完整更新包离线恢复，不使用系统 Node/npm", async (t) => {
  const { runtime, pi, writable } = fixture(t);
  const repaired = await runtime.ensureHealthyVendored();
  assert.equal(repaired.action, "repaired");
  assert.equal(repaired.source, "bundled-seed");
  assert.equal(repaired.version, "1.0.0");
  assert.equal(fs.existsSync(path.join(pi, "node_modules", "cross-spawn", "package.json")), true);
  assert.equal(fs.existsSync(path.join(pi, "keep-old.txt")), false);
  assert.equal(fs.existsSync(path.join(writable, "vendor", "pi-runtime")), false, "恢复不调用 npm 安装");
  assert.equal(fs.readFileSync(path.join(writable, "auth.json"), "utf8"), "{}");
  assert.equal(fs.readFileSync(path.join(writable, "session.jsonl"), "utf8"), "saved session");
  assert.equal((await runtime.ensureHealthyVendored()).action, "none");
});

test("包内恢复种子也损坏时拒绝替换并保留旧运行时与用户数据", async (t) => {
  const { runtime, seed, pi, writable } = fixture(t);
  fs.rmSync(path.join(seed, "node_modules", "cross-spawn"), { recursive: true, force: true });
  await assert.rejects(runtime.ensureHealthyVendored(), /cross-spawn|恢复失败/);
  assert.equal(fs.readFileSync(path.join(pi, "keep-old.txt"), "utf8"), "old runtime");
  assert.equal(fs.readFileSync(path.join(writable, "auth.json"), "utf8"), "{}");
  assert.equal(fs.readFileSync(path.join(writable, "session.jsonl"), "utf8"), "saved session");
});
