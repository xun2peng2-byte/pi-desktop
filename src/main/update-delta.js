"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const INDEX = ".pi-reuse.json";
const SHA256_LOWER = /^[a-f0-9]{64}$/;
const RUNTIME_TOOL_FILES = new Set([
  "tools/node-runtime.js",
  "tools/bash-runtime.js",
  "tools/ssh-runtime.js",
  "tools/runtime-supplement.js",
]);

function checkedPath(root, name) {
  if (typeof name !== "string" || /[\\:\0]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("增量更新文件路径无效");
  }
  return path.join(root, name);
}

function normalizeKey(relPath, caseInsensitive) {
  return caseInsensitive ? relPath.toLowerCase() : relPath;
}

function compileExcludePatterns(excludes, caseInsensitive) {
  return (excludes || []).map((pattern) => {
    const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`, caseInsensitive ? "i" : "");
  });
}

/** 判断相对路径变更是否可能影响内置 Node/Pi/Git/SSH 运行时或三方依赖。 */
function isRuntimeImpactPath(relPath) {
  const norm = String(relPath || "").toLowerCase();
  if (norm === "runtime/bundle.json") return false;
  if (norm.startsWith("runtime/")) return true;
  if (norm.startsWith("node_modules/")) return true;
  if (norm.startsWith("tools/pi-")) return true;
  return RUNTIME_TOOL_FILES.has(norm);
}

async function hashRegularFile(filePath) {
  let stat;
  try {
    stat = await fs.promises.lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  if (!stat.isFile()) return null;
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) digest.update(chunk);
  return digest.digest("hex");
}

async function copyVerified(source, dest, hash) {
  try {
    await fs.promises.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(dest)) digest.update(chunk);
  if (digest.digest("hex") === hash) return true;
  await fs.promises.unlink(dest);
  return false;
}

async function collectStagedFiles(stageDir, prefix = "", out = []) {
  const entries = await fs.promises.readdir(path.join(stageDir, prefix), { withFileTypes: true });
  for (const entry of entries) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    checkedPath(stageDir, name);
    if (entry.isDirectory()) {
      await collectStagedFiles(stageDir, name, out);
    } else if (entry.isFile()) {
      out.push(name);
    } else {
      throw new Error("增量更新包含不支持的条目：" + name);
    }
  }
  return out;
}

async function collectObsoleteFiles(installedDir, { keepKeys, excludePatterns, excludeTopDirs, caseInsensitive }, prefix = "", out = []) {
  let entries;
  try {
    entries = await fs.promises.readdir(path.join(installedDir, prefix), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return out;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!prefix && excludeTopDirs.has(normalizeKey(entry.name, caseInsensitive))) continue;
      await collectObsoleteFiles(installedDir, { keepKeys, excludePatterns, excludeTopDirs, caseInsensitive }, name, out);
    } else if (entry.isFile()) {
      if (excludePatterns.some((re) => re.test(entry.name))) continue;
      if (!keepKeys.has(normalizeKey(name, caseInsensitive))) out.push(name);
    }
  }
  return out;
}

// 只在空的暂存目录中组装。清单不再引用的旧文件不会进入新版本。
async function assembleDelta(target, installed, resolveBase, onProgress) {
  const index = path.join(target, INDEX);
  const files = JSON.parse(await fs.promises.readFile(index, "utf8"));
  if (!Array.isArray(files) || !files.length) throw new Error("缺少增量更新文件清单");
  await fs.promises.unlink(index);
  let fallback;
  let cursor = 0;
  let done = 0;
  onProgress?.(0, files.length);
  async function copyNext() {
    while (cursor < files.length) {
      const [name, hash] = files[cursor++];
      const dest = checkedPath(target, name);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      if (!await copyVerified(checkedPath(installed, name), dest, hash)) {
        // 跨版本、文件损坏或某次提交撤销了改动时，只取一次已签名的基准包。
        fallback ||= resolveBase();
        if (!await copyVerified(checkedPath(await fallback, name), dest, hash)) {
          throw new Error("基准包与增量清单不匹配：" + name);
        }
      }
      onProgress?.(++done, files.length);
    }
  }
  await Promise.all(Array.from({ length: 6 }, copyNext));
  return { reused: files.length, usedBase: !!fallback };
}

/**
 * 原地校验 .pi-reuse.json：不把数千个未变更文件复制到暂存目录。
 * 若本地文件缺失或哈希不匹配，按需从基准包只补全缺失/损坏文件到 stageDir；
 * 同时计算精确的 applyFiles、deleteFiles 与 runtimeChanged，供辅助程序最小化替换。
 */
async function prepareInPlaceDelta(stageDir, installedDir, resolveBase, options = {}) {
  const {
    excludes = [],
    excludeDirs = [],
    onProgress,
    concurrency = 16,
    caseInsensitive = process.platform === "win32",
  } = options;
  const index = path.join(stageDir, INDEX);
  const files = JSON.parse(await fs.promises.readFile(index, "utf8"));
  if (!Array.isArray(files) || !files.length) throw new Error("缺少增量更新文件清单");
  await fs.promises.unlink(index);

  const stagedFiles = await collectStagedFiles(stageDir);
  const applyMap = new Map();
  for (const rel of stagedFiles) {
    applyMap.set(normalizeKey(rel, caseInsensitive), rel);
  }

  const reusedKeys = new Set();
  for (const entry of files) {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error("增量更新文件清单格式无效");
    const [name, hash] = entry;
    checkedPath(installedDir, name);
    if (typeof hash !== "string" || !SHA256_LOWER.test(hash)) {
      throw new Error("增量更新文件摘要无效：" + name);
    }
    const key = normalizeKey(name, caseInsensitive);
    if (reusedKeys.has(key) || applyMap.has(key)) {
      throw new Error("增量更新文件清单存在重复路径：" + name);
    }
    reusedKeys.add(key);
  }

  let fallback;
  let cursor = 0;
  let done = 0;
  let reused = 0;
  let repaired = 0;
  onProgress?.(0, files.length);

  async function verifyNext() {
    while (cursor < files.length) {
      const [name, hash] = files[cursor++];
      const installedPath = checkedPath(installedDir, name);
      const actual = await hashRegularFile(installedPath);
      if (actual === hash) {
        reused++;
      } else {
        // 本地缺失、损坏或跨版本时，仅取一次基准包并只提取需要修复的文件到暂存区。
        fallback ||= resolveBase();
        const baseDir = await fallback;
        const dest = checkedPath(stageDir, name);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        if (!await copyVerified(checkedPath(baseDir, name), dest, hash)) {
          throw new Error("基准包与增量清单不匹配：" + name);
        }
        const key = normalizeKey(name, caseInsensitive);
        reusedKeys.delete(key);
        applyMap.set(key, name);
        repaired++;
      }
      onProgress?.(++done, files.length);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, files.length));
  await Promise.all(Array.from({ length: workerCount }, verifyNext));

  const keepKeys = new Set([...reusedKeys, ...applyMap.keys()]);
  const excludePatterns = compileExcludePatterns(excludes, caseInsensitive);
  const excludeTopDirs = new Set((excludeDirs || []).map((dir) => normalizeKey(dir, caseInsensitive)));
  const deleteFiles = await collectObsoleteFiles(installedDir, {
    keepKeys,
    excludePatterns,
    excludeTopDirs,
    caseInsensitive,
  });

  const applyFiles = Array.from(applyMap.values()).sort();
  deleteFiles.sort();
  const runtimeChanged = applyFiles.some(isRuntimeImpactPath) || deleteFiles.some(isRuntimeImpactPath);
  const applyKeys = new Set(applyMap.keys());

  return {
    reused,
    repaired,
    usedBase: !!fallback,
    applyFiles,
    deleteFiles,
    runtimeChanged,
    hasTargetFile: (rel) => keepKeys.has(normalizeKey(rel, caseInsensitive)),
    isAppliedFile: (rel) => applyKeys.has(normalizeKey(rel, caseInsensitive)),
  };
}

module.exports = { assembleDelta, prepareInPlaceDelta, isRuntimeImpactPath, INDEX };
