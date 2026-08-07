"use strict";

const fs = require("node:fs");
const path = require("node:path");

function fileIdentity(file) {
  const stat = fs.statSync(file);
  return {
    path: path.resolve(file),
    size: stat.size,
    mtimeMs: Math.trunc(stat.mtimeMs),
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
