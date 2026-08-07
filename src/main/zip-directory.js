"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
const { Transform, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function updateCrc(crc, chunk) {
  let value = crc >>> 0;
  for (let index = 0; index < chunk.length; index += 1) {
    value = CRC_TABLE[(value ^ chunk[index]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}

function dosTimestamp(date) {
  const value = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, value.getFullYear()));
  return {
    date: ((year - 1980) << 9) | ((value.getMonth() + 1) << 5) | value.getDate(),
    time: (value.getHours() << 11) | (value.getMinutes() << 5) | Math.floor(value.getSeconds() / 2),
  };
}

function localHeader(entry, descriptor) {
  const name = Buffer.from(entry.name, "utf8");
  if (name.length > MAX_UINT16) throw new Error(`ZIP 路径过长：${entry.name}`);
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800 | (descriptor ? 0x0008 : 0), 6);
  header.writeUInt16LE(entry.directory ? 0 : 8, 8);
  header.writeUInt16LE(entry.time, 10);
  header.writeUInt16LE(entry.date, 12);
  header.writeUInt32LE(descriptor ? 0 : entry.crc || 0, 14);
  header.writeUInt32LE(descriptor ? 0 : entry.compressedSize || 0, 18);
  header.writeUInt32LE(descriptor ? 0 : entry.size || 0, 22);
  header.writeUInt16LE(name.length, 26);
  name.copy(header, 30);
  return header;
}

function dataDescriptor(entry) {
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(entry.crc, 4);
  descriptor.writeUInt32LE(entry.compressedSize, 8);
  descriptor.writeUInt32LE(entry.size, 12);
  return descriptor;
}

function centralHeader(entry) {
  const name = Buffer.from(entry.name, "utf8");
  const header = Buffer.alloc(46 + name.length);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(0x0314, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0x0800 | (entry.directory ? 0 : 0x0008), 8);
  header.writeUInt16LE(entry.directory ? 0 : 8, 10);
  header.writeUInt16LE(entry.time, 12);
  header.writeUInt16LE(entry.date, 14);
  header.writeUInt32LE(entry.crc || 0, 16);
  header.writeUInt32LE(entry.compressedSize || 0, 20);
  header.writeUInt32LE(entry.size || 0, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt32LE((((entry.mode || (entry.directory ? 0o40755 : 0o100644)) & 0xffff) << 16) >>> 0, 38);
  header.writeUInt32LE(entry.offset, 42);
  name.copy(header, 46);
  return header;
}

async function listEntries(root) {
  const entries = [];
  async function visit(directory, relative) {
    const children = await fsp.readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const absolute = path.join(directory, child.name);
      const childRelative = relative ? `${relative}/${child.name}` : child.name;
      if (child.isSymbolicLink()) throw new Error(`dist 中包含不支持的符号链接：${childRelative}`);
      const stat = await fsp.stat(absolute);
      const stamp = dosTimestamp(stat.mtime);
      if (child.isDirectory()) {
        entries.push({ absolute, name: `${childRelative}/`, directory: true, mode: stat.mode, ...stamp });
        await visit(absolute, childRelative);
      } else if (child.isFile()) {
        if (stat.size > MAX_UINT32) throw new Error(`文件超过 ZIP 4 GiB 限制：${childRelative}`);
        entries.push({ absolute, name: childRelative, directory: false, mode: stat.mode, ...stamp });
      }
    }
  }
  await visit(root, "");
  if (entries.length > MAX_UINT16) throw new Error("dist 文件数量超过 ZIP 65535 项限制");
  return entries;
}

async function createZipFromDirectory(sourceDirectory, outputFile, options = {}) {
  const source = await fsp.realpath(sourceDirectory);
  const stat = await fsp.stat(source);
  if (!stat.isDirectory()) throw new Error("dist 不是目录");
  const entries = await listEntries(source);
  await fsp.mkdir(path.dirname(outputFile), { recursive: true });

  let handle;
  let offset = 0;
  const write = async (chunk) => {
    if (offset + chunk.length > MAX_UINT32) throw new Error("dist.zip 超过标准 ZIP 4 GiB 限制");
    const { bytesWritten } = await handle.write(chunk, 0, chunk.length, offset);
    if (bytesWritten !== chunk.length) throw new Error("写入 dist.zip 时发生短写");
    offset += bytesWritten;
  };

  try {
    handle = await fsp.open(outputFile, "wx");
    for (let index = 0; index < entries.length; index += 1) {
      if (options.signal && options.signal.aborted) throw options.signal.reason || new Error("打包已取消");
      const entry = entries[index];
      entry.offset = offset;
      await write(localHeader(entry, !entry.directory));
      if (!entry.directory) {
        let crc = 0xffffffff;
        let size = 0;
        let compressedSize = 0;
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            crc = updateCrc(crc, chunk);
            callback(null, chunk);
          },
        });
        const sink = new Writable({
          write(chunk, _encoding, callback) {
            write(chunk).then(() => {
              compressedSize += chunk.length;
              callback();
            }, callback);
          },
        });
        const streams = [
          fs.createReadStream(entry.absolute),
          meter,
          zlib.createDeflateRaw({ level: zlib.constants.Z_BEST_COMPRESSION }),
          sink,
        ];
        if (options.signal) await pipeline(...streams, { signal: options.signal });
        else await pipeline(...streams);
        entry.crc = (crc ^ 0xffffffff) >>> 0;
        entry.size = size;
        entry.compressedSize = compressedSize;
        await write(dataDescriptor(entry));
      }
      if (typeof options.onProgress === "function") {
        options.onProgress({ completed: index + 1, total: entries.length, name: entry.name });
      }
    }

    const centralOffset = offset;
    for (const entry of entries) await write(centralHeader(entry));
    const centralSize = offset - centralOffset;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralOffset, 16);
    await write(end);
    await handle.sync();
    return { entries: entries.length, bytes: offset };
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    handle = null;
    await fsp.rm(outputFile, { force: true }).catch(() => {});
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = { createZipFromDirectory, updateCrc };
