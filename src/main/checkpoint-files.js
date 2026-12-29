"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const { gzip, gunzip } = require("node:zlib");

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const ignore = /^(?:\.git|\.svn|\.hg|\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.venv|node_modules|dist|target|__pycache__|\.cache|\.idea|\.vscode|.*\.(?:key|p12|pem))$/i;
const maxFile = 1024 * 1024;
const maxBytes = 12 * maxFile;

async function safeTarget(root, relative) {
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part) ||
      (process.platform === "win32" && /[\\:]|[. ]$/.test(part)))) throw new Error("文件路径无效或超出当前工作区");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (stat?.isSymbolicLink() || (stat && !stat.isFile() && !stat.isDirectory())) throw new Error("不能恢复链接或特殊文件 " + relative);
    if (stat?.isDirectory() && current === path.join(root, ...parts)) throw new Error("不能用文件覆盖文件夹 " + relative);
  }
  return current;
}

function archivePath(dataDir, snapshot) {
  if (!/^local-[0-9a-f-]{36}$/.test(snapshot.ref)) throw new Error("无效的备份标识");
  return path.join(dataDir, snapshot.ref + ".gz");
}

// Do not create a Git repository or follow links. Abort on overflow rather than
// treating a partially scanned tree as a list of deletions.
async function backup(cwd, dataDir) {
  const root = await fs.realpath(cwd);
  if (root === path.parse(root).root || root === require("node:os").homedir()) return null;
  const entries = [];
  let bytes = 0, visited = 0;
  async function walk(dir, prefix) {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (ignore.test(item.name) || item.isSymbolicLink()) continue;
      if (++visited > 3000) throw new Error("轻量检查点超出 3000 项限制");
      const file = path.join(dir, item.name);
      if (path.resolve(file) === path.resolve(dataDir)) continue;
      const name = prefix + item.name;
      if (item.isDirectory()) { await walk(file, name + "/"); continue; }
      if (!item.isFile()) continue;
      const stat = await fs.lstat(file);
      if (!stat.isFile()) continue;
      if (stat.size > maxFile) { entries.push([name, null]); continue; }
      if ((bytes += stat.size) > maxBytes) throw new Error("轻量检查点超出 12 MiB 限制");
      const content = await fs.readFile(file);
      entries.push([name, createHash("sha256").update(content).digest("hex"), content.toString("base64"), stat.mode]);
    }
  }
  await walk(root, "");
  const snapshot = { root, cwd: root, local: true, pathspec: ".", ref: "local-" + randomUUID() };
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(archivePath(dataDir, snapshot), await compress(JSON.stringify(entries)), { mode: 0o600, flag: "wx" });
  return snapshot;
}

async function unpack(dataDir, snapshot) {
  const payload = await decompress(await fs.readFile(archivePath(dataDir, snapshot)), { maxOutputLength: 20 * maxFile });
  return new Map(JSON.parse(payload).map(([name, hash, data, mode]) => [name, { hash, data, mode }]));
}

async function compare(dataDir, a, b) {
  const [before, after] = await Promise.all([unpack(dataDir, a), unpack(dataDir, b)]);
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter(name => before.get(name)?.hash !== after.get(name)?.hash);
}

async function restore(dataDir, from, to, files) {
  const [source, target] = await Promise.all([unpack(dataDir, from), unpack(dataDir, to)]);
  const changes = [];
  for (const file of files) {
    const dest = await safeTarget(to.root, file);
    const entry = target.get(file);
    if (entry?.hash === null || source.get(file)?.hash === null) throw new Error("超过 1 MiB 的文件无法恢复 " + file);
    const actual = await fs.readFile(dest).catch(error => { if (error.code !== "ENOENT") throw error; });
    if ((actual && createHash("sha256").update(actual).digest("hex")) !== source.get(file)?.hash) throw new Error("文件已更改 " + file);
    changes.push({ dest, entry, actual, mode: source.get(file)?.mode });
  }
  const completed = [];
  try {
    for (const change of changes) {
      const { dest, entry } = change;
      if (entry) {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        const temp = dest + "." + randomUUID();
        try {
          await fs.writeFile(temp, Buffer.from(entry.data, "base64"), { mode: entry.mode & 0o777, flag: "wx" });
          await fs.rename(temp, dest);
        } finally { await fs.rm(temp, { force: true }); }
      } else await fs.unlink(dest);
      completed.push(change);
    }
  } catch (error) {
    for (const { dest, actual, mode } of completed.reverse()) {
      if (actual) await fs.writeFile(dest, actual, { mode });
      else await fs.rm(dest, { force: true });
    }
    throw error;
  }
}

module.exports = { backup, unpack, compare, restore, archivePath, safeTarget };
