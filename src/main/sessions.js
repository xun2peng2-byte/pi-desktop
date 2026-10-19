// Lists pi sessions from the session storage directory, grouped by project
// cwd. Keeps the header, first user title and latest session_info; append-only
// updates resume at the last complete JSONL record instead of rescanning.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const readline = require("readline");
const ChatReference = require("../renderer/chat-reference");
const DatabaseReference = require("../renderer/database-reference");
const { findSessionFiles, mapConcurrent } = require("./session-files");
const { kernelForVirtualSession, isKernelId } = require("./agent-kernels");
const { scanLines } = require("./session-history");

const META_CACHE_VERSION = 2;

// 会话列表元数据跨重启复用。正文变化时仍由 size + mtime 精确失效。
const metaCache = new Map();
let metaCacheFile = null;
let metaCacheLoaded = false;
let metaCacheDirty = false;
let metaCacheSavePromise = Promise.resolve();
let sessionKernelResolver = null;
let externalSessionResolver = null;
let configuredSessionsRoot = null;
let sessionPathMapper = (value) => value;

function configureSessionPathMapper(mapper) { sessionPathMapper = mapper; }

function configureSessionStorageRoot(root) {
  configuredSessionsRoot = typeof root === "string" && root.trim() ? path.resolve(root) : null;
}

function sessionStorageEnvironment() {
  return configuredSessionsRoot ? { PI_CODING_AGENT_SESSION_DIR: configuredSessionsRoot } : {};
}

function configureSessionKernelResolver(resolver) {
  sessionKernelResolver = typeof resolver === "function" ? resolver : null;
}

function configureExternalSessionResolver(resolver) {
  externalSessionResolver = typeof resolver === "function" ? resolver : null;
}

function resolveSessionKernel(file) {
  try {
    const kernel = sessionKernelResolver ? sessionKernelResolver(file) : null;
    if (isKernelId(kernel)) return kernel;
    // 外部内核（codex/dsh）的会话只能用虚拟文件名索引；未登记的虚拟会话返回 null，
    // 不去猜它属于哪个内核。
    if (kernelForVirtualSession(file)) return null;
    return typeof file === "string" ? "pi" : null;
  } catch {
    return kernelForVirtualSession(file) ? null : typeof file === "string" ? "pi" : null;
  }
}

function getAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function getSessionsRoot() {
  return configuredSessionsRoot || process.env.PI_CODING_AGENT_SESSION_DIR || path.join(getAgentDir(), "sessions");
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

async function readSessionMeta(file, { size, previous = null } = {}) {
  let meta = previous ? { ...previous } : null;
  let scannedBytes = previous?.scannedBytes || 0;
  try {
    await scanLines(file, (line, offset, length) => {
      const complete = offset + length < size;
      if (complete) scannedBytes = offset + length + 1;
      if (!line.length || (meta?.firstTitle && !line.includes('"session_info"'))) return;
      let entry;
      try { entry = JSON.parse(line.toString("utf8")); }
      catch (error) { if (!complete) return; throw error; }
      if (!meta && entry.type === "session") {
        meta = { id: entry.id || null, cwd: entry.cwd || null, timestamp: entry.timestamp || null,
          name: null, firstTitle: null, ...(isKernelId(entry.kernel) ? { kernel: entry.kernel } : {}) };
      }
      if (!meta) return;
      if (entry.type === "session_info" && typeof entry.name === "string") meta.name = entry.name || null;
      if (!meta.firstTitle && entry.type === "message" && entry.message?.role === "user") {
        meta.firstTitle = sessionTitleFromMessage(entry.message) || null;
      }
    }, { start: scannedBytes, endExclusive: size });
  } catch (error) {
    console.warn(`[pi-desktop] session metadata read failed: ${error.message}`);
    return null;
  }
  return meta ? { ...meta, scannedBytes, title: meta.name || meta.firstTitle || "(empty session)" } : null;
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
    const previous = hit && stat.size > hit.size ? hit.meta : null;
    meta = await readSessionMeta(file, { size: stat.size, previous });
    if (meta) {
      metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
      metaCacheDirty = true;
    }
  }
  if (!meta) return null;
  const kernel = meta.kernel || resolveSessionKernel(file);
  return {
    file,
    id: meta.id,
    cwd: sessionPathMapper(meta.cwd),
    timestamp: meta.timestamp,
    name: meta.name,
    title: meta.title,
    mtime: stat.mtimeMs,
    size: stat.size,
    ...(kernel ? { kernel } : {}),
  };
}

/** Returns sessions sorted by recency (mtime desc). */
async function listSessions() {
  await loadMetadataCache();
  const root = getSessionsRoot();
  const files = await findSessionFiles(root);
  const seen = new Set(files);
  for (const key of metaCache.keys()) {
    if (!seen.has(key)) {
      metaCache.delete(key);
      metaCacheDirty = true;
    }
  }
  const entries = await mapConcurrent(files, sessionListEntry);
  const sessions = entries.filter(Boolean);
  if (externalSessionResolver) {
    try {
      const external = await externalSessionResolver();
      const known = new Set(sessions.map((session) => session.file));
      for (const session of Array.isArray(external) ? external : []) {
        if (!session || typeof session.file !== "string" || known.has(session.file)) continue;
        sessions.push({
          file: session.file,
          id: session.id || null,
          cwd: session.cwd || null,
          timestamp: session.timestamp || null,
          name: session.name || null,
          title: session.title || "(empty session)",
          mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
          size: Number.isSafeInteger(session.size) ? session.size : 0,
          ...(session.kernel ? { kernel: session.kernel } : {}),
        });
      }
    } catch {
      // External indexes are best-effort; filesystem sessions remain available.
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  await persistMetadataCache();
  return sessions;
}

/** 会话文件里是否已有任何消息（user/assistant）。 *  pi 在首条助手消息前不落盘，但保险起见落盘后也以内容为准确认「空会话」，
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
    return header && header.cwd ? sessionPathMapper(header.cwd) : null;
  } catch {
    return null;
  }
}

/** 扫描全部会话文件，返回没有任何消息（user/assistant）条目的文件。
 *  用于清理旧版「发送即落盘」补丁在频道池冷启动时留下的空会话文件。 */
async function listMessagelessSessions() {
  const files = await findSessionFiles(getSessionsRoot());
  const results = await mapConcurrent(files, async (file) => (await sessionHasMessages(file) ? null : file));
  return results.filter(Boolean);
}

// ---------------------------------------------------------------------------
// 跨会话全文搜索：抽取 user/assistant 正文，按 mtime+size 内存缓存
// ---------------------------------------------------------------------------

// 按字符数限额的 LRU：会话数超过条目上限时整表清空会让每次搜索都重读全部会话文件。
const SEARCH_TEXT_CACHE_CHARS = 32 * 1024 * 1024; // 原文与小写副本合计
const SEARCH_FILE_SIZE_LIMIT = 25 * 1024 * 1024; // ponytail: 超大会话跳过，避免单次搜索卡死
const searchTextCache = new Map(); // file -> { mtimeMs, size, text, hay }（Map 插入顺序即最近使用顺序）
let searchTextCacheChars = 0;

function cacheSearchText(file, entry) {
  const previous = searchTextCache.get(file);
  if (previous) {
    searchTextCache.delete(file);
    searchTextCacheChars -= previous.text.length * 2;
  }
  searchTextCache.set(file, entry);
  searchTextCacheChars += entry.text.length * 2; // 原文 + 小写副本
  for (const [oldest, value] of searchTextCache) {
    if (searchTextCacheChars <= SEARCH_TEXT_CACHE_CHARS || oldest === file) break;
    searchTextCache.delete(oldest);
    searchTextCacheChars -= value.text.length * 2;
  }
  return entry;
}

/** 会话的 user/assistant 正文及其小写副本（供大小写不敏感搜索），按 mtime+size 缓存 */
async function sessionSearchText(file, stat) {
  const hit = searchTextCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return cacheSearchText(file, hit);
  let text = "";
  try {
    const raw = await fsp.readFile(file, "utf8");
    const parts = [];
    for (const line of raw.split("\n")) {
      if (!line.includes('"message"')) continue; // 便宜粗筛，减少 JSON.parse 次数
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || entry.type !== "message" || !entry.message) continue;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const t = messageText(entry.message);
      if (t) parts.push(t);
    }
    text = parts.join("\n");
  } catch {
    text = "";
  }
  return cacheSearchText(file, { mtimeMs: stat.mtimeMs, size: stat.size, text, hay: text.toLowerCase() });
}

function searchSnippet(text, at, needleLen) {
  const start = Math.max(0, at - 50);
  const end = Math.min(text.length, at + needleLen + 70);
  return (
    (start > 0 ? "…" : "") +
    text.slice(start, end).replace(/\s+/g, " ").trim() +
    (end < text.length ? "…" : "")
  );
}

/** 在全部会话的 user/assistant 正文中搜索 query，按 mtime 倒序返回至多 limit 条。 */
async function searchSessionContents(query, { limit = 30 } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return [];
  const sessions = await listSessions(); // 复用标题/cwd/mtime 元数据；codex- 虚拟会话 stat 失败自然跳过
  const matches = [];
  await mapConcurrent(sessions, async (session) => {
    if (matches.length >= limit) return; // best-effort 提前退出（并发 worker 下非精确）
    let stat;
    try {
      stat = await fsp.stat(session.file);
    } catch {
      return;
    }
    if (stat.size > SEARCH_FILE_SIZE_LIMIT) return;
    const { text, hay } = await sessionSearchText(session.file, stat);
    if (!text) return;
    const at = hay.indexOf(needle);
    if (at === -1) return;
    let count = 1;
    let from = at + needle.length;
    while (count < 99 && (from = hay.indexOf(needle, from) ) !== -1) {
      count++;
      from += needle.length;
    }
    matches.push({
      file: session.file,
      title: session.title,
      cwd: session.cwd,
      mtime: session.mtime,
      snippet: searchSnippet(text, at, needle.length),
      count,
    });
  });
  matches.sort((a, b) => b.mtime - a.mtime);
  return matches.slice(0, limit);
}

/** 导出会话为 Markdown：只含 user/assistant 正文（工具调用/思考不导出）。 */
async function sessionToMarkdown(file, { title } = {}) {
  const raw = await fsp.readFile(file, "utf8");
  let cwd = "";
  let started = "";
  const parts = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      cwd = entry.cwd || cwd;
      started = entry.timestamp || started;
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(entry.message).trim();
    if (!text) continue;
    parts.push(`## ${role === "user" ? "❯ 用户" : "pi"}\n\n${text}`);
  }
  const meta = [
    `# ${title || "会话导出"}`,
    "",
    cwd ? `- 项目：\`${cwd}\`` : null,
    started ? `- 开始时间：${started}` : null,
  ].filter((line) => line !== null).join("\n");
  return meta + "\n\n---\n\n" + parts.join("\n\n---\n\n") + "\n";
}

module.exports = {
  configureSessionPathMapper,
  configureSessionStorageRoot,
  sessionStorageEnvironment,
  configureSessionMetadataCache,
  configureSessionKernelResolver,
  configureExternalSessionResolver,
  listSessions,
  searchSessionContents,
  sessionToMarkdown,
  readSessionCwd,
  sessionHasMessages,
  listMessagelessSessions,
  getAgentDir,
  getSessionsRoot,
  sessionTitleFromMessage,
};
