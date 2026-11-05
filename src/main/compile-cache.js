// V8 编译缓存目录治理：pi 冷启动约三分之二的时间花在编译扩展 JS，
// 缓存后 2.25s → 0.87s。目录按「Node 版本 + pi 版本」共享，避免换安装路径即冷启动；
// 旧的按安装路径哈希隔离的缓存由启动后台任务回收。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { errorText } = require("./error-text");

const CACHE_DIR = "compile-cache";
const CACHE_KEY_PATTERN = /^node[0-9.]+-pi[0-9A-Za-z.+_-]+$/;
const CACHE_KEY_PARTS = /^node(.+?)-pi(.+)$/;

function compareVersionParts(leftValue, rightValue) {
  const left = String(leftValue).split(".");
  const right = String(rightValue).split(".");
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] || "";
    const b = right[index] || "";
    if (a === b) continue;
    const numeric = Number.parseInt(a, 10);
    const other = Number.parseInt(b, 10);
    if (Number.isFinite(numeric) && Number.isFinite(other) && numeric !== other) return numeric < other ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/** 只回收比自己旧的 key：并行运行的新版本实例的缓存不能被旧实例删掉。 */
function isOlderCacheKey(name, currentName) {
  const stale = CACHE_KEY_PARTS.exec(name);
  const current = CACHE_KEY_PARTS.exec(currentName);
  if (!stale || !current) return false;
  const nodeComparison = compareVersionParts(stale[1], current[1]);
  if (nodeComparison !== 0) return nodeComparison < 0;
  return compareVersionParts(stale[2], current[2]) < 0;
}

function compileCacheKey({ nodeVersion, piVersion }) {
  return `node${nodeVersion || "unknown"}-pi${piVersion || "unknown"}`;
}

function readPackageVersion(manifestFile) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    return typeof manifest.version === "string" && manifest.version ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** pi CLI 入口对应的版本号（dist/cli.js → 包根 package.json）。 */
function piVersionForCli(cliPath) {
  if (!cliPath) return "unknown";
  return readPackageVersion(path.join(path.dirname(path.dirname(cliPath)), "package.json"));
}

function resolveCompileCachePath({ userData, key, env = process.env }) {
  if (env.NODE_COMPILE_CACHE) return env.NODE_COMPILE_CACHE;
  return path.join(userData, CACHE_DIR, key);
}

/**
 * 启动后台清理：只保留当前 key 的缓存目录，并回收旧版按安装路径隔离的
 * runtimes/<安装 id>/compile-cache。
 */
function pruneCompileCaches({ userData, currentDir, log = () => {} }) {
  if (!currentDir) return 0;
  const current = path.resolve(currentDir);
  let removed = 0;
  const list = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  };
  const remove = (target) => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log(`compile cache cleanup failed ${target}: ${errorText(error)}`);
    }
  };

  const cacheRoot = path.dirname(current);
  const currentName = path.basename(current);
  for (const name of list(cacheRoot)) {
    if (!CACHE_KEY_PATTERN.test(name)) continue; // 用户自定的 NODE_COMPILE_CACHE 目录不做清理
    if (!isOlderCacheKey(name, currentName)) continue;
    const target = path.join(cacheRoot, name);
    if (path.resolve(target) !== current) remove(target);
  }

  const runtimesRoot = path.join(userData, "runtimes");
  for (const id of list(runtimesRoot)) {
    const target = path.join(runtimesRoot, id, CACHE_DIR);
    if (path.resolve(target) === current) continue;
    if (fs.existsSync(target)) remove(target);
  }
  return removed;
}

module.exports = {
  compileCacheKey,
  isOlderCacheKey,
  piVersionForCli,
  pruneCompileCaches,
  resolveCompileCachePath,
  CACHE_DIR,
};
