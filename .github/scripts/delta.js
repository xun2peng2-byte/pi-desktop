"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { INDEX } = require("../../src/main/update-delta");
const { GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { verifyManifest } = require("../../src/main/update-signature");

const BASE_INDEX_SCHEMA = 1;
const ALWAYS_INCLUDE_FILES = new Set(["package.json", "runtime/bundle.json", "update.json"]);
const PRESERVED_BASE_PREFIXES = ["runtime/", "node_modules/"];
const NON_DESKTOP_PREFIXES = [
  "android/",
  "docs/",
  "pycharm-plugin/",
  "deploy/pi-remote-release/",
  "test/",
];
const NON_DESKTOP_EXACT = new Set([".onedev-buildspec.yml"]);

const hashBuffer = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const hashFile = (file) => {
  const stat = fs.statSync(file);
  if (stat.size <= 4 * 1024 * 1024) return hashBuffer(fs.readFileSync(file));
  const digest = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer))) digest.update(buffer.subarray(0, bytes));
    return digest.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
};

function canonicalEntries(obj) {
  if (!obj || typeof obj !== "object") return {};
  return Object.fromEntries(Object.keys(obj).sort().map((key) => [key, obj[key]]));
}

// 这些构建输入发生变化时，重新生成完整的运行时基准（与已有基准 v1.5.38 的 runtimeKey 算法严格保持一致）。
function runtimeKey({ cwd } = {}) {
  const files = execFileSync("git", ["ls-files", "-s", "--", "native", "tools/pi-*", "tools/node-runtime.js",
    "tools/bash-runtime.js", "tools/ssh-runtime.js", "tools/build-native-usage.js", "tools/build-windows-ui.js",
    "tools/package-prune.js", "tools/runtime-supplement.js", "tools/pack.js", "src/main/usage-native.js"], { cwd });
  return crypto.createHash("sha256").update(files).digest("hex");
}

// 影响运行时依赖、Electron 外壳或 Windows 安装器构建输入的指纹（与 package.json version/scripts 解耦）。
function depsKey({ cwd = process.cwd() } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
  const depsSnapshot = JSON.stringify({
    dependencies: canonicalEntries(pkg.dependencies),
    electron: pkg.devDependencies?.electron || "",
  });
  const tracked = execFileSync("git", ["ls-files", "-s", "--", "pnpm-lock.yaml", "assets/icon.ico", "tools/installer"], { cwd });
  return crypto.createHash("sha256").update(depsSnapshot).update("\n").update(tracked).digest("hex");
}

function isDesktopRelevantPath(file) {
  const normalized = String(file || "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized) return false;
  if (NON_DESKTOP_EXACT.has(normalized)) return false;
  if (normalized.endsWith(".md")) return false;
  if (NON_DESKTOP_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  return true;
}

/**
 * 自动决策构建模式：
 * - skip:          仅改动非桌面文件（Android/文档/测试等），跳过发布
 * - full-baseline: 手动刷新、无可用基准、runtimeKey 变化或 Electron 版本变化
 * - win-delta:     手动要求完整发布、或运行时依赖/锁文件/安装器输入变化（复用基准运行时）
 * - fast-delta:    纯代码/资源更新，可在 ubuntu-latest 上 ~15s 发布 patch-<ver>.zip
 */
function classifyBuild({
  refresh = false,
  full = false,
  eventName = "push",
  changedFiles = null,
  baselineManifest = null,
  currentRuntimeKey = "",
  currentDepsKey = "",
  depsChangedVsBaseline = false,
  electronChangedVsBaseline = false,
} = {}) {
  const isManual = eventName === "workflow_dispatch";
  if (!refresh && !full && !isManual && Array.isArray(changedFiles) && changedFiles.length > 0 &&
      changedFiles.every((file) => !isDesktopRelevantPath(file))) {
    return "skip";
  }
  if (refresh || !baselineManifest || currentRuntimeKey !== baselineManifest.runtimeKey || electronChangedVsBaseline) {
    return "full-baseline";
  }
  const depsChanged = baselineManifest.depsKey
    ? currentDepsKey !== baselineManifest.depsKey
    : !!depsChangedVsBaseline;
  if (full || depsChanged) return "win-delta";
  return "fast-delta";
}

function extractZipCrossPlatform(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), [
      "-xf", zipPath.replaceAll("\\", "/"), "-C", destDir.replaceAll("\\", "/"),
    ], { windowsHide: true });
    return;
  }
  try {
    execFileSync("unzip", ["-q", "-o", zipPath, "-d", destDir], { stdio: "pipe" });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    execFileSync("python3", ["-m", "zipfile", "-e", zipPath, destDir], { stdio: "pipe" });
  }
}

function createZipCrossPlatform(sourceDir, destZip) {
  fs.mkdirSync(path.dirname(destZip), { recursive: true });
  fs.rmSync(destZip, { force: true });
  const entries = fs.readdirSync(sourceDir);
  if (!entries.length) throw new Error("ZIP 源目录为空：" + sourceDir);
  if (process.platform === "win32") {
    execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), [
      "-a", "-cf", destZip, "-C", sourceDir, ...entries,
    ], { windowsHide: true });
    return;
  }
  const absDest = path.resolve(destZip);
  try {
    execFileSync("zip", ["-q", "-r", absDest, ...entries], { cwd: sourceDir, stdio: "pipe" });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const py = [
      "import os, sys, zipfile",
      "src, dst = sys.argv[1], sys.argv[2]",
      "with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zf:",
      "  for root, _, files in os.walk(src):",
      "    for f in sorted(files):",
      "      full = os.path.join(root, f)",
      "      zf.write(full, os.path.relpath(full, src).replace(os.sep, '/'))",
    ].join("\n");
    execFileSync("python3", ["-c", py, sourceDir, absDest], { stdio: "pipe" });
  }
}

function buildBaseIndexFromDir(dir, baseMeta) {
  const files = {};
  function visit(prefix) {
    for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        visit(name + "/");
        continue;
      }
      if (!entry.isFile()) throw new Error("Unsupported entry in base: " + name);
      files[name] = hashFile(path.join(dir, name));
    }
  }
  visit("");
  const bundlePath = path.join(dir, "runtime", "bundle.json");
  if (!fs.existsSync(bundlePath)) throw new Error("Baseline package missing runtime/bundle.json");
  const bundleJson = JSON.parse(fs.readFileSync(bundlePath, "utf8"));
  return {
    schema: BASE_INDEX_SCHEMA,
    base: {
      version: baseMeta.version,
      assetId: baseMeta.assetId ?? null,
      size: baseMeta.size,
      sha256: baseMeta.sha256,
    },
    bundleJson,
    files,
  };
}

function buildBaseIndex(zipPath, baseMeta) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-base-index-"));
  try {
    extractZipCrossPlatform(zipPath, temp);
    return buildBaseIndexFromDir(temp, baseMeta);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function validateBaseIndex(index, expectedBase = null) {
  if (!index || index.schema !== BASE_INDEX_SCHEMA || !index.base || !index.bundleJson || !index.files) return false;
  if (index.bundleJson.schema !== 1 || typeof index.files !== "object" || !Object.keys(index.files).length) return false;
  if (!expectedBase) return true;
  if (expectedBase.version && index.base.version !== expectedBase.version) return false;
  if (expectedBase.sha256 && index.base.sha256 !== expectedBase.sha256) return false;
  if (expectedBase.size && index.base.size !== expectedBase.size) return false;
  if (expectedBase.assetId && index.base.assetId && index.base.assetId !== expectedBase.assetId) return false;
  return true;
}

function normalizeTextEol(buf, toCrlf) {
  if (!buf.length || buf.includes(0)) return null;
  const text = buf.toString("utf8");
  if (Buffer.compare(Buffer.from(text, "utf8"), buf) !== 0) return null;
  if (!text.includes("\n")) return null;
  const converted = toCrlf ? text.replace(/\r?\n/g, "\r\n") : text.replace(/\r\n/g, "\n");
  const out = Buffer.from(converted, "utf8");
  return Buffer.compare(out, buf) === 0 ? null : out;
}

function matchesBaseWithEolParity(buf, digest, baseHash) {
  if (!baseHash) return false;
  if (digest === baseHash) return true;
  const crlf = normalizeTextEol(buf, true);
  if (crlf && hashBuffer(crlf) === baseHash) return true;
  const lf = normalizeTextEol(buf, false);
  if (lf && hashBuffer(lf) === baseHash) return true;
  return false;
}

/**
 * 面向快路径的索引式增量构建（无需解压 124MB 基准包，支持 Linux 构建 Windows 补丁）：
 * - runtime/**（除 runtime/bundle.json）与 node_modules/** 直接从 baseIndex.files 写入 .pi-reuse.json
 * - 暂存的应用文件与 baseIndex.files 比对时支持 LF/CRLF 行尾哈希等价匹配，避免跨平台行尾差异膨胀补丁
 * - package.json、runtime/bundle.json、update.json 始终写入补丁包
 */
function buildFastPatch({ appDir, baseIndex, target, zipPath } = {}) {
  if (!validateBaseIndex(baseIndex)) throw new Error("Invalid baseline index");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const reused = [];
  const staged = new Set();
  let changed = 0;

  function visit(prefix) {
    for (const entry of fs.readdirSync(path.join(appDir, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        visit(name + "/");
        continue;
      }
      if (!entry.isFile()) throw new Error("Unsupported entry: " + name);
      staged.add(name);
      const src = path.join(appDir, name);
      const buf = fs.readFileSync(src);
      const digest = hashBuffer(buf);
      const baseHash = baseIndex.files[name];
      if (!ALWAYS_INCLUDE_FILES.has(name) && matchesBaseWithEolParity(buf, digest, baseHash)) {
        reused.push([name, baseHash]);
      } else {
        const dest = path.join(target, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        changed++;
      }
    }
  }
  visit("");

  for (const [name, baseHash] of Object.entries(baseIndex.files)) {
    if (staged.has(name)) continue;
    if (PRESERVED_BASE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      reused.push([name, baseHash]);
    }
  }
  reused.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  fs.writeFileSync(path.join(target, INDEX), JSON.stringify(reused));
  if (zipPath) createZipCrossPlatform(target, zipPath);
  console.log("Fast patch: " + changed + " changed, " + reused.length + " reusable files");
  return { changed, reused: reused.length };
}

function prepareBase(dir, release, github, {
  cacheZip = process.env.PI_BASE_ZIP_CACHE,
  extract = true,
  publicKey = GITHUB_PUBLIC_KEY,
  refresh = process.env.REFRESH_RUNTIME === "true",
} = {}) {
  const key = runtimeKey();
  const dKey = depsKey();
  const full = { key, depsKey: dKey, refresh: true };
  if (!release || refresh) return full;
  const tag = release.tag_name;
  const get = (name) => {
    const dest = path.join(dir, name);
    fs.rmSync(dest, { force: true });
    github("release", "download", tag, "--pattern", name, "--dir", dir);
    return dest;
  };
  const m = verifyManifest(JSON.parse(fs.readFileSync(get("latest.json"), "utf8")), publicKey);
  if (m.platform !== "win32" || m.arch !== "x64" || m.packageType !== "app-files" ||
    tag !== "v" + m.version || m.url !== "app-" + m.version + ".zip") throw new Error("Invalid GitHub base release");
  if (key !== m.runtimeKey) return full;
  const asset = release.assets.find(a => a.name === m.url);
  if (!Number.isSafeInteger(asset?.id)) throw new Error("Missing base asset");

  // 优先复用缓存的基准包（PI_BASE_ZIP_CACHE 可以是目录或文件路径），校验通过后免去 124MB 下载。
  let cacheFile = null;
  if (cacheZip) {
    const isDir = fs.statSync(cacheZip, { throwIfNoEntry: false })?.isDirectory() || !cacheZip.toLowerCase().endsWith(".zip");
    cacheFile = isDir ? path.join(cacheZip, m.url) : cacheZip;
  }
  const candidates = [cacheFile, path.join(dir, m.url)].filter(Boolean);
  let zip = null;
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).size === m.size && hashFile(candidate) === m.sha256) {
        zip = candidate;
        console.log("Reusing cached baseline zip: " + candidate);
        break;
      }
    } catch {
      // Cache miss or mismatch; fall through to download.
    }
  }
  if (!zip) {
    zip = get(m.url);
    if (fs.statSync(zip).size !== m.size || hashFile(zip) !== m.sha256) throw new Error("GitHub base checksum mismatch");
    if (cacheFile && path.resolve(cacheFile) !== path.resolve(zip)) {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.rmSync(cacheFile, { force: true });
      try { fs.linkSync(zip, cacheFile); }
      catch { fs.copyFileSync(zip, cacheFile); }
    }
  }
  if (extract) {
    const dest = path.join(dir, "base");
    fs.rmSync(dest, { recursive: true, force: true });
    extractZipCrossPlatform(zip, dest);
  }
  return {
    key,
    depsKey: dKey,
    refresh: false,
    base: { version: m.version, assetId: asset.id, sha256: m.sha256, size: m.size },
  };
}

function buildPatch(source, base, target, { baseIndex } = {}) {
  const files = [];
  let changed = 0;
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const indexMap = baseIndex?.files || null;
  function visit(prefix) {
    for (const entry of fs.readdirSync(path.join(source, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        visit(name + "/");
        continue;
      }
      if (!entry.isFile()) throw new Error("Unsupported entry: " + name);
      const src = path.join(source, name);
      const digest = hashFile(src);
      let baseHash = null;
      if (indexMap) {
        baseHash = indexMap[name] || null;
      } else {
        const prev = path.join(base, name);
        if (fs.statSync(prev, { throwIfNoEntry: false })?.isFile()) baseHash = hashFile(prev);
      }
      if (baseHash && baseHash === digest) {
        files.push([name, digest]);
      } else {
        const dest = path.join(target, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        changed++;
      }
    }
  }
  visit("");
  fs.writeFileSync(path.join(target, INDEX), JSON.stringify(files));
  console.log("Patch: " + changed + " changed, " + files.length + " reusable files");
  return { changed, reused: files.length };
}

module.exports = {
  BASE_INDEX_SCHEMA,
  ALWAYS_INCLUDE_FILES,
  prepareBase,
  runtimeKey,
  depsKey,
  isDesktopRelevantPath,
  classifyBuild,
  buildBaseIndex,
  buildBaseIndexFromDir,
  validateBaseIndex,
  buildFastPatch,
  buildPatch,
  createZipCrossPlatform,
  extractZipCrossPlatform,
  hashFile,
  hashBuffer,
};
