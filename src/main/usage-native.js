"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const PROTOCOL_VERSION = 1;
const NATIVE_ROOT = path.join("runtime", "native", "usage-parser");
const BINARY_BASENAME = "pi-usage-parser";
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 1000;

function platformDirName(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function binaryName(platform = process.platform) {
  return platform === "win32" ? `${BINARY_BASENAME}.exe` : BINARY_BASENAME;
}

function nativeUsageParserDir(appRoot, platform = process.platform, arch = process.arch) {
  return path.join(appRoot, NATIVE_ROOT, platformDirName(platform, arch));
}

function nativeUsageParserPath(appRoot, platform = process.platform, arch = process.arch) {
  return path.join(nativeUsageParserDir(appRoot, platform, arch), binaryName(platform));
}

function nativeUsageParserMetadataPath(appRoot, platform = process.platform, arch = process.arch) {
  return path.join(nativeUsageParserDir(appRoot, platform, arch), "SOURCE.json");
}

function bundledAppRoot() {
  if (process.env.PI_DESKTOP_BUNDLED_ROOT) return process.env.PI_DESKTOP_BUNDLED_ROOT;
  const packagedRoot = process.resourcesPath && path.join(process.resourcesPath, "app");
  if (packagedRoot && fs.existsSync(path.join(packagedRoot, "package.json"))) return packagedRoot;
  return path.resolve(__dirname, "..", "..");
}

function resolveNativeUsageParser({ appRoot = bundledAppRoot(), platform = process.platform, arch = process.arch } = {}) {
  const override = String(process.env.PI_DESKTOP_USAGE_PARSER_PATH || "").trim();
  if (override) {
    try {
      verifyNativeUsageParserFile({
        binary: override,
        metadataFile: path.join(path.dirname(override), "SOURCE.json"),
        platform,
        arch,
        expectedBinary: path.basename(override),
      });
      return override;
    } catch {
      return null;
    }
  }
  try {
    const result = verifyNativeUsageParserBundle({ appRoot, platform, arch });
    return result.available ? result.path : null;
  } catch {
    return null;
  }
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function verifyNativeUsageParserFile({ binary, metadataFile, platform, arch, expectedBinary }) {
  if (!fs.existsSync(binary)) throw new Error("Rust 用量解析器二进制不存在");
  if (!fs.existsSync(metadataFile)) throw new Error("Rust 用量解析器缺少 SOURCE.json 校验清单");
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
  } catch (error) {
    throw new Error(`Rust 用量解析器 SOURCE.json 无法读取：${error.message || error}`);
  }
  if (metadata.schema !== 1 || metadata.component !== "usage-parser") {
    throw new Error("Rust 用量解析器 SOURCE.json 版本或组件不匹配");
  }
  if (metadata.platform !== platform || metadata.arch !== arch || metadata.binary !== expectedBinary) {
    throw new Error("Rust 用量解析器 SOURCE.json 平台信息不匹配");
  }
  if (!/^[a-f0-9]{64}$/i.test(String(metadata.sha256 || ""))) {
    throw new Error("Rust 用量解析器 SOURCE.json 缺少有效 SHA-256");
  }
  if (sha256(binary).toLowerCase() !== String(metadata.sha256).toLowerCase()) {
    throw new Error("Rust 用量解析器二进制 SHA-256 校验失败");
  }
  return metadata;
}

/**
 * Verify an optional bundled worker. A missing worker is valid because the
 * JavaScript parser remains the compatibility path for development installs.
 */
function verifyNativeUsageParserBundle({ appRoot, platform = process.platform, arch = process.arch } = {}) {
  if (!appRoot) throw new TypeError("native usage parser appRoot is required");
  const root = path.join(appRoot, NATIVE_ROOT);
  if (!fs.existsSync(root)) return { available: false, missing: true };

  const expectedDir = platformDirName(platform, arch);
  const unexpected = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== expectedDir)
    .map((entry) => entry.name);
  if (unexpected.length) throw new Error(`包含非目标 Rust 用量解析器架构：${unexpected.join(", ")}`);

  const binary = nativeUsageParserPath(appRoot, platform, arch);
  const metadataFile = nativeUsageParserMetadataPath(appRoot, platform, arch);
  const hasBinary = fs.existsSync(binary);
  const hasMetadata = fs.existsSync(metadataFile);
  if (!hasBinary) throw new Error("Rust 用量解析器目录缺少目标平台二进制");
  if (!hasMetadata) throw new Error("Rust 用量解析器缺少 SOURCE.json 校验清单");
  const metadata = verifyNativeUsageParserFile({
    binary,
    metadataFile,
    platform,
    arch,
    expectedBinary: binaryName(platform),
  });
  return { available: true, path: binary, metadata };
}

function nativeTimeoutMs() {
  const configured = Number(process.env.PI_DESKTOP_USAGE_NATIVE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured >= 1000
    ? Math.min(configured, 10 * 60 * 1000)
    : DEFAULT_TIMEOUT_MS;
}

function parseSessionFilesNative(files, {
  executable = resolveNativeUsageParser(),
  args = [],
  env = process.env,
  timeoutMs = nativeTimeoutMs(),
} = {}) {
  if (!Array.isArray(files)) return Promise.reject(new TypeError("native usage parser files must be an array"));
  if (!files.length) return Promise.resolve(new Map());
  if (!executable) return null;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    return Promise.reject(new TypeError("native usage parser arguments are invalid"));
  }
  if (files.some((file) => typeof file !== "string" || !file)) {
    return Promise.reject(new TypeError("native usage parser file path is invalid"));
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }

    const decoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* process may already be gone */ }
      reject(new Error("Rust 用量解析器超时"));
    }, timeoutMs);

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };

    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        try { child.kill(); } catch { /* process may already be gone */ }
        finish(new Error("Rust 用量解析器输出过大"));
        return;
      }
      stdout += decoder.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      stdout += decoder.end();
      if (settled) return;
      if (code !== 0) {
        const detail = stderr.trim();
        finish(new Error(`Rust 用量解析器退出失败（code=${code}, signal=${signal || ""}）${detail ? `：${detail}` : ""}`));
        return;
      }
      const line = stdout.split(/\r?\n/).find((item) => item.trim());
      if (!line) {
        finish(new Error("Rust 用量解析器没有返回结果"));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(line);
      } catch (error) {
        finish(new Error(`Rust 用量解析器返回了无效 JSON：${error.message || error}`));
        return;
      }
      if (!payload || payload.protocol !== PROTOCOL_VERSION || payload.ok !== true || !Array.isArray(payload.sessions)) {
        finish(new Error("Rust 用量解析器返回协议不匹配"));
        return;
      }
      const sessions = new Map();
      for (const session of payload.sessions) {
        if (!session || typeof session.file !== "string" || !Array.isArray(session.records)) continue;
        sessions.set(session.file, session);
      }
      finish(null, sessions);
    });

    const request = JSON.stringify({ protocol: PROTOCOL_VERSION, files }) + "\n";
    child.stdin.end(request, (error) => {
      if (error) finish(error);
    });
  });
}

module.exports = {
  BINARY_BASENAME,
  NATIVE_ROOT,
  PROTOCOL_VERSION,
  binaryName,
  nativeUsageParserDir,
  nativeUsageParserMetadataPath,
  nativeUsageParserPath,
  parseSessionFilesNative,
  platformDirName,
  resolveNativeUsageParser,
  sha256,
  verifyNativeUsageParserBundle,
  verifyNativeUsageParserFile,
};
