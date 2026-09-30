"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const CRATE_ROOT = path.join(ROOT, "native", "usage-parser");
const MANIFEST = path.join(CRATE_ROOT, "Cargo.toml");
const PKG = require(path.join(ROOT, "package.json"));
const {
  binaryName,
  nativeUsageParserDir,
  nativeUsageParserPath,
  sha256,
  verifyNativeUsageParserBundle,
  PROTOCOL_VERSION,
} = require("../src/main/usage-native");

function log(message) {
  process.stdout.write(`[native-usage] ${message}\n`);
}

function warn(message) {
  process.stderr.write(`[native-usage] warning: ${message}\n`);
}

function cargoCommand() {
  return process.env.PI_DESKTOP_CARGO || (process.platform === "win32" ? "cargo.exe" : "cargo");
}

function cargoAvailable() {
  const result = spawnSync(cargoCommand(), ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return !result.error && result.status === 0;
}

function metadataFor(binary) {
  return {
    schema: 1,
    component: "usage-parser",
    platform: process.platform,
    arch: process.arch,
    binary: binaryName(),
    sha256: sha256(binary),
    packageVersion: PKG.version,
    protocol: PROTOCOL_VERSION,
  };
}

function installBinary(source, { root = ROOT } = {}) {
  const destinationDir = nativeUsageParserDir(root);
  const destination = nativeUsageParserPath(root);
  const parent = path.dirname(destinationDir);
  const stage = path.join(parent, `.prepare-${process.pid}-${Date.now()}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  try {
    const stagedBinary = path.join(stage, binaryName());
    fs.copyFileSync(source, stagedBinary);
    if (process.platform !== "win32") fs.chmodSync(stagedBinary, 0o755);
    fs.writeFileSync(path.join(stage, "SOURCE.json"), JSON.stringify(metadataFor(stagedBinary), null, 2) + "\n");
    fs.rmSync(destinationDir, { recursive: true, force: true });
    fs.mkdirSync(parent, { recursive: true });
    fs.renameSync(stage, destinationDir);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return destination;
}

function tryExisting(root = ROOT) {
  try {
    const result = verifyNativeUsageParserBundle({ appRoot: root });
    return result.available && result.metadata.protocol === PROTOCOL_VERSION ? result.path : null;
  } catch {
    return null;
  }
}

function buildNativeUsageParser({ required = false, force = false, root = ROOT } = {}) {
  if (!force) {
    const existing = tryExisting(root);
    if (existing) {
      log(`已存在有效二进制：${path.relative(ROOT, existing)}`);
      return { available: true, path: existing, built: false };
    }
  }

  if (!cargoAvailable()) {
    const message = "未找到 Rust cargo；跳过用量解析器构建，运行时使用 JavaScript 回退";
    if (required) throw new Error(message);
    warn(message);
    return { available: false, reason: "cargo-missing" };
  }

  const result = spawnSync(cargoCommand(), ["build", "--locked", "--release", "--manifest-path", MANIFEST], {
    cwd: CRATE_ROOT,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const message = `Rust 用量解析器构建失败（退出码 ${result.status ?? "unknown"}）`;
    if (required) throw new Error(message);
    warn(`${message}，运行时使用 JavaScript 回退`);
    return { available: false, reason: "build-failed" };
  }

  // Resolve the Cargo output explicitly so a future runtime path change cannot
  // move the build artifact lookup.
  const cargoBinary = path.join(process.env.CARGO_TARGET_DIR || path.join(CRATE_ROOT, "target"), "release", binaryName());
  if (!fs.existsSync(cargoBinary)) {
    const message = `Cargo 构建完成但未找到 ${path.relative(ROOT, cargoBinary)}`;
    if (required) throw new Error(message);
    warn(`${message}，运行时使用 JavaScript 回退`);
    return { available: false, reason: "binary-missing" };
  }
  const installed = installBinary(cargoBinary, { root });
  log(`已生成 ${path.relative(ROOT, installed)}`);
  return { available: true, path: installed, built: true };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  try {
    buildNativeUsageParser({ required: args.has("--required"), force: args.has("--force") });
  } catch (error) {
    console.error(`[native-usage] ${error.message || error}`);
    process.exitCode = 1;
  }
}

module.exports = {
  buildNativeUsageParser,
  cargoAvailable,
  cargoCommand,
  installBinary,
};
