"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ARCHIVE_NAME = "vendor-supplement.tar.gz";

function runtimeSupplement(appRoot) {
  const marker = path.join(appRoot, "runtime", "bundle.json");
  if (!fs.existsSync(marker)) return null;
  const bundle = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (!bundle.supplement) return null;
  const { sha256, size } = bundle.supplement;
  if (!/^[a-f0-9]{64}$/.test(sha256 || "") || !Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024 * 1024) {
    throw new Error("运行时兼容归档清单无效");
  }
  const archive = path.join(appRoot, "runtime", ARCHIVE_NAME);
  if (fs.statSync(archive).size !== size || crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex") !== sha256) {
    throw new Error("运行时兼容归档校验失败");
  }
  return { archive, sha256, nodeDirectories: bundle.supplement.nodeDirectories };
}

function applyRuntimeSupplement(appRoot, name, destination) {
  const supplement = runtimeSupplement(appRoot);
  if (!supplement) return false;
  if (!["pi", "node"].includes(name)) throw new Error("运行时兼容归档目标无效");
  const staging = fs.mkdtempSync(path.join(path.dirname(destination), ".runtime-supplement-"));
  try {
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const unpacked = spawnSync(tar, ["-xzf", supplement.archive.replace(/\\/g, "/"), "-C", staging.replace(/\\/g, "/")], { encoding: "utf8", windowsHide: true });
    if (unpacked.error || unpacked.status !== 0) throw new Error(`解压运行时兼容归档失败：${unpacked.error?.message || unpacked.stderr}`);
    const source = path.join(staging, name);
    if (fs.existsSync(source)) fs.cpSync(source, destination, { recursive: true, dereference: true });
    return true;
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

module.exports = { ARCHIVE_NAME, applyRuntimeSupplement, runtimeSupplement };
