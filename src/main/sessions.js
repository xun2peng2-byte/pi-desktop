// Lists pi sessions from the session storage directory, grouped by project
// cwd. Reads only the head of each .jsonl file to extract the header, the
// display name (session_info) and the first user message for a title.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const readline = require("readline");
const ChatReference = require("../renderer/chat-reference");
const DatabaseReference = require("../renderer/database-reference");

const SESSION_SCAN_CONCURRENCY = 8;
const META_CACHE_VERSION = 1;

// 会话列表元数据跨重启复用。正文变化时仍由 size + mtime 精确失效。
const metaCache = new Map();
let metaCacheFile = null;
let metaCacheLoaded = false;
let metaCacheDirty = false;
let metaCacheSavePromise = Promise.resolve();

function getAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function getSessionsRoot() {
  return process.env.PI_CODING_AGENT_SESSION_DIR || path.join(getAgentDir(), "sessions");
}

function messageText(message) {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

function sessionTitleFromMessage(message) {
  const chatReferences = ChatReference.parse(messageText(message));
  const databaseReferences = DatabaseReference.parse(chatReferences.text);
  const visibleText = databaseReferences.text.trim();
  if (visibleText) return visibleText.split("\n")[0].slice(0, 120);
  const labels = [...chatReferences.references, ...databaseReferences.references]
    .map((reference) => String(reference.label || "").trim())
    .filter(Boolean);
  return labels.length ? labels.map((label) => `@${label}`).join(" ").slice(0, 120) : "";
}

async function readSessionMeta(file) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let header = null;
  let name = null;
  let title = null;
  let lines = 0;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines++;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!header) {
        if (entry.type === "session") header = entry;
        else continue; // header must be first
      }
      if (entry.type === "session_info" && entry.name) name = entry.name;
      if (!title && entry.type === "message" && entry.message && entry.message.role === "user") {
        title = sessionTitleFromMessage(entry.message) || null;
      }
      if (title && lines > 400) break; // good enough; don't scan huge files forever
      if (lines > 2000) break;
    }
  } catch {
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
  if (!header) return null;
  return {
    id: header.id || null,
    cwd: header.cwd || null,
    timestamp: header.timestamp || null,
    name,
    title: name || title || "(empty session)",
  };
}

async function walkJsonlFiles(root) {
  const out = [];
  async function walk(dir, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  }
  await walk(root, 0);
  return out;
}

function configureSessionMetadataCache(file) {
  metaCacheFile = typeof file === "string" && file ? path.resolve(file) : null;
  metaCache.clear();
  metaCacheLoaded = false;
  metaCacheDirty = false;
  metaCacheSavePromise = Promise.resolve();
}

function validCachedEntry(entry) {
  return !!(
    entry && typeof entry.file === "string" && Number.isFinite(entry.mtimeMs) &&
    Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.meta && typeof entry.meta === "object"
  );
}

async function loadMetadataCache() {
  if (metaCacheLoaded || !metaCacheFile) return;
  metaCacheLoaded = true;
  try {
    const stored = JSON.parse(await fsp.readFile(metaCacheFile, "utf8"));
    if (!stored || stored.version !== META_CACHE_VERSION || !Array.isArray(stored.entries)) return;
    for (const entry of stored.entries) {
      if (!validCachedEntry(entry)) continue;
      metaCache.set(entry.file, { mtimeMs: entry.mtimeMs, size: entry.size, meta: entry.meta });
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") console.warn(`[pi-desktop] session metadata cache ignored: ${error.message}`);
  }
}

async function writeMetadataCache() {
  if (!metaCacheFile || !metaCacheDirty) return;
  metaCacheDirty = false;
  const entries = [...metaCache].map(([file, value]) => ({ file, ...value }));
  const payload = JSON.stringify({ version: META_CACHE_VERSION, entries });
  const target = metaCacheFile;
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(temp, payload);
    await fsp.rm(target, { force: true });
    await fsp.rename(temp, target);
  } catch (error) {
    metaCacheDirty = true;
    await fsp.rm(temp, { force: true }).catch(() => {});
    console.warn(`[pi-desktop] session metadata cache write failed: ${error.message}`);
  }
}

function persistMetadataCache() {
  metaCacheSavePromise = metaCacheSavePromise.then(writeMetadataCache, writeMetadataCache);
  return metaCacheSavePromise;
}

/** @param {string} file 会话文件；读取并缓存列表所需元数据。 */
async function sessionListEntry(file) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return null;
  }
  const hit = metaCache.get(file);
  let meta = hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size ? hit.meta : null;
  if (!meta) {
    meta = await readSessionMeta(file);
    if (meta) {
      metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
      metaCacheDirty = true;
    }
  }
  if (!meta) return null;
  return {
    file,
    id: meta.id,
    cwd: meta.cwd,
    timestamp: meta.timestamp,
    name: meta.name,
    title: meta.title,
    mtime: stat.mtimeMs,
    size: stat.size,
  };
}

/**
 * 以固定并发执行异步映射，减少会话首次扫描的串行等待和磁盘争用。
 * @param {object[]} items 输入项。
 * @param {number} concurrency 并发工作数。
 * @param {(item: object) => Promise<object>} mapper 映射函数。
 */
async function mapConcurrent(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/** Returns sessions sorted by recency (mtime desc). */
async function listSessions() {
  await loadMetadataCache();
  const root = getSessionsRoot();
  const files = await walkJsonlFiles(root);
  const seen = new Set(files);
  for (const key of metaCache.keys()) {
    if (!seen.has(key)) {
      metaCache.delete(key);
      metaCacheDirty = true;
    }
  }
  const entries = await mapConcurrent(files, SESSION_SCAN_CONCURRENCY, sessionListEntry);
  const sessions = entries.filter(Boolean);
  sessions.sort((a, b) => b.mtime - a.mtime);
  await persistMetadataCache();
  return sessions;
}

/** 会话文件里是否已有任何消息（user/assistant）。
 *  pi 在首条助手消息前不落盘，但保险起见落盘后也以内容为准确认「空会话」，
 *  读取失败按「有消息」处理，避免误删。 */
async function sessionHasMessages(file) {
  let stream;
  try {
    stream = fs.createReadStream(file, { encoding: "utf8" });
  } catch {
    return true;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && entry.type === "message") return true;
      } catch {
        continue;
      }
    }
    return false;
  } catch {
    return true; // 读不出内容时不删
  } finally {
    rl.close();
    stream.destroy();
  }
}

/** 只读文件头取会话的 cwd（跨项目重挂时用于起正确目录的进程） */
async function readSessionCwd(file) {
  const stream = fs.createReadStream(file, { encoding: "utf8", start: 0, end: 4096 });
  let first = "";
  try {
    for await (const chunk of stream) {
      first += chunk;
      if (first.includes("\n")) break;
    }
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
  try {
    const header = JSON.parse(first.split("\n")[0]);
    return header && header.cwd ? header.cwd : null;
  } catch {
    return null;
  }
}

module.exports = {
  configureSessionMetadataCache,
  listSessions,
  readSessionCwd,
  sessionHasMessages,
  getAgentDir,
  getSessionsRoot,
  sessionTitleFromMessage,
};
