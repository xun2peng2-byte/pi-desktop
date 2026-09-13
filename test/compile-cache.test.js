"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  compileCacheKey,
  isOlderCacheKey,
  piVersionForCli,
  pruneCompileCaches,
  resolveCompileCachePath,
} = require("../src/main/compile-cache");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-compile-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, "userData");
  fs.mkdirSync(userData, { recursive: true });
  return { root, userData };
}

test("缓存目录按 Node 版本 + pi 版本共享，不受安装路径影响", () => {
  const key = compileCacheKey({ nodeVersion: "24.11.0", piVersion: "0.85.1" });

  assert.equal(key, "node24.11.0-pi0.85.1");
  assert.equal(
    resolveCompileCachePath({ userData: "/data", key, env: {} }),
    path.join("/data", "compile-cache", key)
  );
  assert.equal(
    resolveCompileCachePath({ userData: "/data", key, env: { NODE_COMPILE_CACHE: "/custom" } }),
    "/custom",
    "显式指定的缓存目录优先"
  );
});

test("pi 版本从 CLI 同级包描述读取，缺失时降级为 unknown", (t) => {
  const { root } = fixture(t);
  const cli = path.join(root, "vendor", "pi", "dist", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(path.join(root, "vendor", "pi", "package.json"), JSON.stringify({ version: "0.85.1" }));

  assert.equal(piVersionForCli(cli), "0.85.1");
  assert.equal(piVersionForCli(path.join(root, "missing", "dist", "cli.js")), "unknown");
  assert.equal(piVersionForCli(null), "unknown");
});

test("启动清理只保留当前 key，并回收旧版按安装路径隔离的缓存", (t) => {
  const { userData } = fixture(t);
  const cacheRoot = path.join(userData, "compile-cache");
  const current = path.join(cacheRoot, "node24.11.0-pi0.85.1");
  const stale = path.join(cacheRoot, "node22.9.0-pi0.80.0");
  const custom = path.join(cacheRoot, "my-own-cache");
  const legacy = path.join(userData, "runtimes", "abc123", "compile-cache");
  const otherRuntime = path.join(userData, "runtimes", "abc123", "vendor");
  for (const dir of [current, stale, custom, legacy, otherRuntime]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(current, "entry.blob"), "keep");
  fs.writeFileSync(path.join(stale, "entry.blob"), "drop");
  fs.writeFileSync(path.join(custom, "entry.blob"), "keep");
  fs.writeFileSync(path.join(legacy, "entry.blob"), "drop");
  fs.writeFileSync(path.join(otherRuntime, "cli.js"), "keep");

  const removed = pruneCompileCaches({ userData, currentDir: current });

  assert.equal(removed, 2);
  assert.equal(fs.existsSync(path.join(current, "entry.blob")), true);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(custom), true, "用户自定目录不动");
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(path.join(otherRuntime, "cli.js")), true, "运行时本体不清理");
});

test("旧的缓存 key 才被回收，比当前更新的版本缓存保留", (t) => {
  const { userData } = fixture(t);
  const cacheRoot = path.join(userData, "compile-cache");
  const current = path.join(cacheRoot, "node24.11.0-pi0.85.1");
  const olderNode = path.join(cacheRoot, "node22.20.0-pi0.85.1");
  const newerPi = path.join(cacheRoot, "node24.11.0-pi0.86.0");
  const newerNode = path.join(cacheRoot, "node25.0.0-pi0.85.1");
  for (const dir of [current, olderNode, newerPi, newerNode]) fs.mkdirSync(dir, { recursive: true });

  const removed = pruneCompileCaches({ userData, currentDir: current });

  assert.equal(removed, 1);
  assert.equal(fs.existsSync(olderNode), false, "更旧的 key 回收");
  assert.equal(fs.existsSync(newerPi), true, "并行运行的新 pi 版本缓存不动");
  assert.equal(fs.existsSync(newerNode), true, "并行运行的新 Node 版本缓存不动");
  assert.equal(isOlderCacheKey("node24.11.0-pi0.10.0", "node24.11.0-pi0.9.0"), false, "按数字而非字典序比较");
  assert.equal(isOlderCacheKey("node24.11.0-pi0.9.0", "node24.11.0-pi0.10.0"), true);
});
