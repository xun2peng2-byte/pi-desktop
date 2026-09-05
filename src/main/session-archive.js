"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
const { createZipFromDirectory } = require("./zip-directory");

function archiveError(message) {
  return new Error(`会话包无效：${message}`);
}

function safeEntryName(name) {
  const normalized = String(name || "").replace(/\\/g, "/");
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw archiveError("包含非法路径");
  }
  if (normalized.split("/").includes("..")) throw archiveError("包含越界路径");
  return normalized;
}

function findEndRecord(buffer) {
  const start = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw archiveError("缺少 ZIP 结束记录");
}

function readEntries(buffer) {
  const end = findEndRecord(buffer);
  const count = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralOffset = buffer.readUInt32LE(end + 16);
  if (centralOffset + centralSize > end) throw archiveError("目录范围无效");
  const entries = [];
  let offset = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw archiveError("目录条目无效");
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameSize = buffer.readUInt16LE(offset + 28);
    const extraSize = buffer.readUInt16LE(offset + 30);
    const commentSize = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameSize).toString("utf8");
    entries.push({ name: safeEntryName(name), flags, method, compressedSize, size, localOffset });
    offset += 46 + nameSize + extraSize + commentSize;
  }
  return entries;
}

function entryData(buffer, entry) {
  if (entry.flags & 1) throw archiveError("不支持加密条目");
  if (![0, 8].includes(entry.method)) throw archiveError("包含不支持的压缩方式");
  if (buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) throw archiveError("本地条目无效");
  const nameSize = buffer.readUInt16LE(entry.localOffset + 26);
  const extraSize = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameSize + extraSize;
  const compressed = buffer.subarray(start, start + entry.compressedSize);
  const data = entry.method === 8 ? zlib.inflateRawSync(compressed) : compressed;
  if (data.length !== entry.size) throw archiveError("条目大小校验失败");
  return data;
}

async function exportSessionArchive(sessionsRoot, outputFile) {
  const temp = `${outputFile}.${process.pid}.tmp`;
  await fsp.rm(temp, { force: true });
  try {
    const result = await createZipFromDirectory(sessionsRoot, temp);
    await fsp.rm(outputFile, { force: true });
    await fsp.rename(temp, outputFile);
    return { filePath: outputFile, bytes: result.bytes };
  } catch (error) {
    await fsp.rm(temp, { force: true });
    throw error;
  }
}

async function uniqueTarget(root, relative) {
  const directory = path.dirname(relative);
  const extension = path.extname(relative);
  const stem = path.basename(relative, extension);
  let target = path.resolve(root, relative);
  let suffix = 1;
  while (true) {
    try {
      await fsp.access(target);
      target = path.resolve(root, directory, `${stem}-imported-${suffix}${extension}`);
      suffix += 1;
    } catch (error) {
      if (error.code === "ENOENT") return target;
      throw error;
    }
  }
}

async function importSessionArchive(archiveFile, sessionsRoot) {
  const buffer = await fsp.readFile(archiveFile);
  const entries = readEntries(buffer);
  let imported = 0;
  for (const entry of entries) {
    if (entry.name.endsWith("/") || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
    const target = await uniqueTarget(sessionsRoot, entry.name);
    const root = `${path.resolve(sessionsRoot)}${path.sep}`;
    if (!target.startsWith(root)) throw archiveError("目标路径无效");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, entryData(buffer, entry));
    imported += 1;
  }
  if (!imported) throw archiveError("没有找到 JSONL 会话");
  return { imported };
}

module.exports = { exportSessionArchive, importSessionArchive, readEntries, safeEntryName };
