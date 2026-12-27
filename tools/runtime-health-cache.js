"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

// 目录 mtime 不能反映子目录内文件的替换。只读元数据，不跟随依赖里的符号链接。
function directoryRevision(directory) {
  const hash = createHash("sha256");
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(target);
      else {
        const stat = fs.lstatSync(target);
        hash.update(`${target}\0${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}\n`);
      }
    }
  }
  visit(directory);
  return hash.digest("hex");
}

function fileIdentity(file) {
  const stat = fs.statSync(file);
  return {
    path: path.resolve(file),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ...(stat.isDirectory() ? { revision: directoryRevision(file) } : {}),
  };
}

function fingerprint(files) {
  return files.map(fileIdentity);
}

function isFresh(stampFile, files, maxAgeMs, now = Date.now()) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return false;
  try {
    const stamp = JSON.parse(fs.readFileSync(stampFile, "utf8"));
    if (!Number.isFinite(stamp.checkedAt) || now - stamp.checkedAt < 0 || now - stamp.checkedAt > maxAgeMs) {
      return false;
    }
    return JSON.stringify(stamp.files) === JSON.stringify(fingerprint(files));
  } catch {
    return false;
  }
}

function write(stampFile, files, now = Date.now()) {
  try {
    fs.mkdirSync(path.dirname(stampFile), { recursive: true });
    fs.writeFileSync(stampFile, JSON.stringify({ checkedAt: now, files: fingerprint(files) }));
    return true;
  } catch {
    return false;
  }
}

module.exports = { fileIdentity, fingerprint, isFresh, write };
