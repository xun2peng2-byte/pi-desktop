"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 768 * 1024;
const ROOT_FILES = new Set(["package.json", "README.md", "eslint.config.js", "release-notes.js"]);
const SOURCE = /^(src|tools|test|docs|devtools)\//;
const TEXT = /\.(?:[cm]?js|tsx?|json|css|html|md|py|rs|toml|ya?ml|txt|cpp|c|h)$/i;
const hash = (data) => crypto.createHash("sha256").update(data).digest("hex");

// Both model output and UI input go through this boundary. No shell paths,
// hidden files, Windows devices/ADS, symlinks or hardlinks are accepted.
function sourcePath(root, relative) {
  if (typeof relative !== "string" || relative.length > 240 || !TEXT.test(relative)
    || (!ROOT_FILES.has(relative) && !SOURCE.test(relative))) throw new Error("仅允许工作区源码路径");
  const parts = relative.split("/");
  if (parts.some((part) => !part || part.startsWith(".") || /[\\<>:"|?*\x00-\x1f]/.test(part)
    || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
    || /^(node_modules|vendor|release|runtime)$/i.test(part))) throw new Error("不安全的源码路径");
  let current = fs.realpathSync(root);
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new Error("不允许链接文件");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return current;
}

function snapshot(root, relative) {
  const file = sourcePath(root, relative);
  try {
    if (!fs.statSync(file).isFile() || fs.statSync(file).size > MAX_FILE) throw new Error("源码文件过大或不是普通文件");
    const data = fs.readFileSync(file);
    if (data.includes(0)) throw new Error("不允许二进制文件");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { path: relative, hash: hash(data), content };
  } catch (error) {
    if (error.code === "ENOENT") return { path: relative, hash: null, content: null };
    throw error;
  }
}

function snapshots(root, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 12) throw new Error("请选择 1–12 个源码文件（新文件也需明确列出）");
  if (new Set(paths.map((p) => String(p).toLowerCase())).size !== paths.length) throw new Error("文件路径重复");
  const files = paths.map((p) => snapshot(root, p));
  if (files.reduce((n, f) => n + Buffer.byteLength(f.content || ""), 0) > MAX_TOTAL) throw new Error("上下文超过 768 KiB，请减少文件");
  return files;
}

function proposal(value, files) {
  if (!value || typeof value.summary !== "string" || !value.summary.trim() || value.summary.length > 10000
    || !Array.isArray(value.changes) || value.changes.length > 12) throw new Error("Agent 提案格式无效");
  const seen = new Set();
  let bytes = 0;
  const changes = value.changes.map((change) => {
    const before = files.find((f) => f.path === change.path);
    if (!before || seen.has(change.path) || typeof change.content !== "string" || change.content.includes("\0")) {
      throw new Error("提案包含未授权文件、重复路径或无效内容");
    }
    seen.add(change.path);
    const size = Buffer.byteLength(change.content);
    bytes += size;
    if (size > MAX_FILE || bytes > MAX_TOTAL) throw new Error("提案超出文件预算");
    return { ...before, after: change.content, afterHash: hash(change.content) };
  }).filter((f) => f.hash !== f.afterHash);
  return { summary: value.summary, changes };
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    let mode = 0o600;
    try { mode = fs.statSync(file).mode & 0o777; } catch (error) { if (error.code !== "ENOENT") throw error; }
    fs.writeFileSync(temp, content, { flag: "wx", mode });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function applyChanges(root, changes, evidenceDir) {
  // Preflight every file before touching any; save exact originals before writes.
  for (const change of changes) {
    if (snapshot(root, change.path).hash !== change.hash) throw new Error(`文件已变化，拒绝覆盖：${change.path}`);
  }
  atomicWrite(path.join(evidenceDir, "transaction.json"), JSON.stringify(changes, null, 2));
  const written = [];
  try {
    for (const change of changes) {
      if (snapshot(root, change.path).hash !== change.hash) throw new Error(`文件已变化：${change.path}`);
      atomicWrite(sourcePath(root, change.path), change.after);
      written.push(change);
    }
  } catch (error) {
    try { restoreChanges(root, written); }
    catch (restoreError) { throw new Error(`${error.message}；恢复冲突：${restoreError.message}；原文件保存在 ${evidenceDir}`); }
    throw error;
  }
}

function restoreChanges(root, changes) {
  for (const change of changes) {
    if (snapshot(root, change.path).hash !== change.afterHash) throw new Error(`恢复会覆盖后续修改，已拒绝：${change.path}`);
  }
  for (const change of changes) {
    const file = sourcePath(root, change.path);
    if (change.content === null) fs.unlinkSync(file);
    else atomicWrite(file, change.content);
  }
}

function inspectPE(file) {
  if (!/\.(exe|dll)$/i.test(file)) throw new Error("请选择离线 EXE / DLL 本地副本");
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw new Error("静态分析仅支持 128 MiB 以内的文件");
  const data = fs.readFileSync(file);
  if (data.length < 64 || data.readUInt16LE(0) !== 0x5a4d) throw new Error("不是有效的 PE 文件");
  const pe = data.readUInt32LE(0x3c);
  if (pe + 24 > data.length || data.readUInt32LE(pe) !== 0x4550) throw new Error("PE 头损坏");
  const count = data.readUInt16LE(pe + 6);
  const optionalSize = data.readUInt16LE(pe + 20);
  const table = pe + 24 + optionalSize;
  if (count > 96 || table + count * 40 > data.length) throw new Error("PE 节表损坏");
  const sections = [];
  for (let i = 0; i < count; i++) {
    const offset = table + i * 40;
    const size = data.readUInt32LE(offset + 16);
    const raw = data.readUInt32LE(offset + 20);
    if (raw + size > data.length) throw new Error("PE 节超出文件范围");
    sections.push({ name: data.subarray(offset, offset + 8).toString("ascii").replace(/\0.*$/, ""),
      rva: data.readUInt32LE(offset + 12), size, fileOffset: raw });
  }
  return { schemaVersion: 1, name: path.basename(file), sha256: hash(data), bytes: data.length,
    machine: `0x${data.readUInt16LE(pe + 4).toString(16)}`, sections,
    status: "fingerprint-only", behaviorVerified: false, inspectedAt: new Date().toISOString() };
}

module.exports = { hash, sourcePath, snapshot, snapshots, proposal, atomicWrite, applyChanges, restoreChanges, inspectPE };
