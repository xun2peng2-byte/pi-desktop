"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { missingUndeclaredDeps, ensureUndeclaredDeps } = require("../tools/pi-missing-deps");

const DEP = "@earendil-works/pi-server";
const SERVER_JS = path.join("dist", "experimental", "server.js");

/** 造一个 vendor/pi 形状的目录：dist/experimental/server.js 里带不带那条 import 可选 */
function makePiDir(t, { imports = true, version = "0.85.0", installed = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-missing-deps-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piDir = path.join(root, "pi");
  fs.mkdirSync(path.join(piDir, "dist", "experimental"), { recursive: true });
  fs.writeFileSync(
    path.join(piDir, SERVER_JS),
    imports ? `import { ServerError } from "${DEP}";\nexport const x = 1;\n` : "export const x = 1;\n"
  );
  fs.writeFileSync(path.join(piDir, "package.json"), JSON.stringify({ version }));
  if (installed) {
    const dir = path.join(piDir, "node_modules", DEP);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  }
  return piDir;
}

/** 假 npm：把包直接落到 scratch 目录，记录收到的 spec */
function fakeNpm({ succeed = true } = {}) {
  const specs = [];
  const spawnSync = (_node, args, options) => {
    specs.push(args[2]);
    if (!succeed) return { status: 1 };
    const dir = path.join(options.cwd, "node_modules", DEP);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: DEP, version: "0.85.0" }));
    fs.writeFileSync(path.join(dir, "marker.txt"), "installed");
    return { status: 0 };
  };
  return { specs, spawnSync };
}

test("补装 dist 引用了但没装上的依赖，版本跟 pi 本体对齐", (t) => {
  const piDir = makePiDir(t);
  const npm = fakeNpm();

  assert.deepEqual(missingUndeclaredDeps(piDir).map((d) => d.name), [DEP]);
  const result = ensureUndeclaredDeps(piDir, {
    nodeExe: "node",
    npmCli: "npm-cli.js",
    spawnSync: npm.spawnSync,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.installed, [DEP]);
  assert.deepEqual(npm.specs, [`${DEP}@0.85.0`]);
  assert.equal(fs.readFileSync(path.join(piDir, "node_modules", DEP, "marker.txt"), "utf8"), "installed");
  assert.equal(missingUndeclaredDeps(piDir).length, 0);
  // 临时安装目录不留垃圾
  assert.deepEqual(fs.readdirSync(path.dirname(piDir)), ["pi"]);
});

test("已经装上时不联网，是纯粹的空操作", (t) => {
  const piDir = makePiDir(t, { installed: true });
  const npm = fakeNpm();
  const result = ensureUndeclaredDeps(piDir, { nodeExe: "node", npmCli: "npm-cli.js", spawnSync: npm.spawnSync });
  assert.deepEqual(result, { ok: true, installed: [] });
  assert.deepEqual(npm.specs, []);
});

test("dist 里没有那条 import 的旧版本不会被硬塞依赖", (t) => {
  const piDir = makePiDir(t, { imports: false });
  const npm = fakeNpm();
  assert.deepEqual(missingUndeclaredDeps(piDir), []);
  const result = ensureUndeclaredDeps(piDir, { nodeExe: "node", npmCli: "npm-cli.js", spawnSync: npm.spawnSync });
  assert.deepEqual(result, { ok: true, installed: [] });
  assert.deepEqual(npm.specs, []);
});

test("npm 装不上时退回 latest，仍失败则只报告不抛异常", (t) => {
  const piDir = makePiDir(t);
  const npm = fakeNpm({ succeed: false });
  const result = ensureUndeclaredDeps(piDir, { nodeExe: "node", npmCli: "npm-cli.js", spawnSync: npm.spawnSync });
  assert.equal(result.ok, false);
  assert.match(result.reason, /install-failed/);
  assert.deepEqual(npm.specs, [`${DEP}@0.85.0`, `${DEP}@latest`]);
  assert.deepEqual(fs.readdirSync(path.dirname(piDir)), ["pi"]);
});

test("没有可用的 npm 时不静默成功", (t) => {
  const piDir = makePiDir(t);
  const result = ensureUndeclaredDeps(piDir);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no npm");
});
