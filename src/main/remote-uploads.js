"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { createHash, randomUUID } = require("node:crypto");

const MAX_TOTAL = 64 * 1024 * 1024;
const CHUNK = 256 * 1024;
const EXPIRY = 15 * 60 * 1000;
const MAX_FILES = 8;

// Paths are chosen by the host. The mobile client gets a single-use batch ID,
// scoped to its device and subscribed conversation, never a writable path.
function entry(item, index) {
  if (typeof item?.name !== "string" || !Number.isSafeInteger(item.size) || item.size < 0 ||
      typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error("附件信息无效");
  const name = item.name.replace(/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069<>:"/\\|?*]/g, "_")
    .trim().slice(0, 120).replace(/[. ]+$/, "");
  if (!name) throw new Error("附件文件名无效");
  // A numeric prefix avoids collisions and reserved device names on Windows.
  return { name: (index + 1) + "-" + name, size: item.size, sha256: item.sha256, hash: createHash("sha256"), offset: 0 };
}

class RemoteUploads {
  constructor(root) {
    this.root = root;
    this.pending = new Map();
    // Recover temporary batches left by a crash without touching submitted files.
    this.cleanStale().catch(() => {});
  }

  async cleanStale() {
    for (const item of await fs.readdir(this.root, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^\.incoming-[a-f0-9-]{36}$/.test(item.name)) continue;
      const dir = path.join(this.root, item.name);
      const stat = await fs.lstat(dir);
      if (stat.isDirectory() && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000)
        await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async begin(device, file, files) {
    if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw new Error("一次最多上传 8 个文件");
    const entries = files.map(entry);
    if (entries.reduce((sum, item) => sum + item.size, 0) > MAX_TOTAL) throw new Error("附件总大小不能超过 64 MiB");
    if (this.pending.size >= 8) throw new Error("正在上传的附件过多，请稍后重试");
    this.cancel(device, file);
    const id = randomUUID();
    const dir = path.join(this.root, ".incoming-" + id);
    const batch = { id, device, file, dir, entries, index: 0, busy: true };
    this.pending.set(id, batch);
    try {
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      await fs.mkdir(dir, { mode: 0o700 });
      if (!this.pending.has(id)) throw new Error("上传已取消");
      batch.busy = false;
      this.touch(batch);
      return { uploadId: id, chunkSize: CHUNK };
    } catch (error) {
      this.discard(batch);
      throw error;
    }
  }

  touch(batch) {
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this.discard(batch), EXPIRY);
    batch.timer.unref();
  }

  find(device, file, id) {
    const batch = this.pending.get(id);
    if (!batch || batch.device !== device || batch.file !== file || batch.busy) throw new Error("上传已失效，请重新发送");
    return batch;
  }

  async write(device, file, { uploadId, index, offset, data }) {
    const batch = this.find(device, file, uploadId);
    const target = batch.entries[index];
    if (batch.index !== index || !target || offset !== target.offset || typeof data !== "string"
        || data.length > Math.ceil(CHUNK / 3) * 4) throw new Error("附件分块无效");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length !== Math.min(CHUNK, target.size - offset) || bytes.toString("base64") !== data)
      throw new Error("附件分块大小不符");
    batch.busy = true;
    try {
      await fs.writeFile(path.join(batch.dir, target.name), bytes, { flag: offset ? "a" : "wx", mode: 0o600 });
      if (!this.pending.has(batch.id)) throw new Error("上传已取消");
      target.hash.update(bytes);
      target.offset += bytes.length;
      if (target.offset === target.size) {
        if (target.hash.digest("hex") !== target.sha256) throw new Error("附件校验失败，请重新发送");
        batch.index++;
      }
      this.touch(batch);
      return { offset: target.offset };
    } catch (error) {
      this.discard(batch);
      throw error;
    } finally { batch.busy = false; }
  }

  async take(device, file, id) {
    const batch = this.find(device, file, id);
    if (batch.index !== batch.entries.length) throw new Error("附件尚未上传完成");
    this.pending.delete(id);
    clearTimeout(batch.timer);
    const dir = path.join(this.root, id);
    try {
      await fs.rename(batch.dir, dir);
    } catch (error) {
      this.discard(batch);
      throw error;
    }
    const lines = batch.entries.map(item => '- "' + path.join(dir, item.name) + '"');
    return "我附加了以下文件（可用工具直接读取）：\n" + lines.join("\n");
  }

  discard(batch) {
    this.pending.delete(batch.id);
    clearTimeout(batch.timer);
    fs.rm(batch.dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }

  cancel(device, file, id) {
    for (const batch of this.pending.values()) {
      if ((!device || batch.device === device) && (!file || batch.file === file) && (!id || batch.id === id)) this.discard(batch);
    }
  }
}

module.exports = { RemoteUploads };
