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
const { findSessionFiles, isListedSessionFile, mapConcurrent } = require("./session-files");
const { scanLines } = require("./session-history");

const META_CACHE_VERSION = 2;
const SESSION_CONTENT_TYPES = new Set(["message", "custom_message", "branch_summary", "compaction"]);
const META_BUFFER_FAST_LIMIT = 2 * 1024 * 1024;
const SESSION_INFO_NEEDLE = Buffer.from('"session_info"');
const USER_NEEDLE = Buffer.from('"user"');
const ASSISTANT_NEEDLE = Buffer.from('"assistant"');
const UNICODE_ESC_NEEDLE = Buffer.from("\\u");

// 会话列表元数据跨重启复用。正文变化时仍由 size + mtime 精确失效。
const metaCache = new Map();
let metaCacheFile = null;
let metaCacheLoadPromise = null;
let metaCacheDirty = false;
let metaCacheSavePromise = Promise.resolve();
let configuredSessionsRoot = null;
let sessionPathMapper = (value) => value;

function configureSessionPathMapper(mapper) { sessionPathMapper = mapper; }

function configureSessionStorageRoot(root) {
  configuredSessionsRoot = typeof root === "string" && root.trim() ? path.resolve(root) : null;
}

function sessionStorageEnvironment() {
  return configuredSessionsRoot ? { PI_CODING_AGENT_SESSION_DIR: configuredSessionsRoot } : {};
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

function sessionBackend(header) {
  if (header?.codex?.threadId) return "codex";
  return header?.acp?.backend === "antigravity-acp" ? "antigravity-acp" : "pi";
}

function applySessionMetaLine(line, complete, metaRef) {
  if (!line.length) return;
  let entry;
  try { entry = JSON.parse(line.toString("utf8")); }
  catch (error) { if (!complete) return; throw error; }
  if (!metaRef.value && entry.type === "session") {
    metaRef.value = { id: entry.id || null, cwd: entry.cwd || null, timestamp: entry.timestamp || null,
      backend: sessionBackend(entry),
      ...(entry.codex?.threadId ? { codexThreadId: entry.codex.threadId } : {}),
      name: null, firstTitle: null, hasMessages: false };
  }
  const meta = metaRef.value;
  if (!meta) return;
  if (entry.type === "session_info" && typeof entry.name === "string") meta.name = entry.name || null;
  if (SESSION_CONTENT_TYPES.has(entry.type)) meta.hasMessages = true;
  if (!meta.firstTitle && entry.type === "message" && entry.message?.role === "user") {
    meta.firstTitle = sessionTitleFromMessage(entry.message) || null;
  }
}

function stripCr(buf) {
  return buf.length && buf[buf.length - 1] === 13 ? buf.subarray(0, -1) : buf;
}

async function readSessionMeta(file, { size, previous = null } = {}) {
  const metaRef = { value: previous ? { ...previous } : null };
  let scannedBytes = previous?.scannedBytes || 0;
  try {
    if (Number.isSafeInteger(size) && size > scannedBytes && size - scannedBytes <= META_BUFFER_FAST_LIMIT) {
      let buffer;
      if (scannedBytes === 0) {
        const raw = await fsp.readFile(file);
        buffer = raw.length > size ? raw.subarray(0, size) : raw;
      } else {
        const handle = await fsp.open(file, "r");
        try {
          const want = size - scannedBytes;
          const raw = Buffer.allocUnsafe(want);
          let total = 0;
          while (total < want) {
            const { bytesRead } = await handle.read(raw, total, want - total, scannedBytes + total);
            if (bytesRead === 0) break;
            total += bytesRead;
          }
          buffer = total === want ? raw : raw.subarray(0, total);
        } finally {
          await handle.close();
        }
      }
      const start = scannedBytes;
      let cursor = 0;
      while (cursor < buffer.length) {
        const meta = metaRef.value;
        if (meta && meta.firstTitle && meta.hasMessages) {
          // 标题和有消息标记已齐备，只直接跳到剩余字节中的 session_info 记录，避免逐行切分。
          let matchPos = buffer.indexOf(SESSION_INFO_NEEDLE, cursor);
          while (matchPos !== -1) {
            const prevNl = buffer.lastIndexOf(10, matchPos);
            const lineStart = prevNl === -1 ? 0 : prevNl + 1;
            const nextNl = buffer.indexOf(10, matchPos);
            const lineEnd = nextNl === -1 ? buffer.length : nextNl;
            const complete = start + lineEnd < size;
            applySessionMetaLine(stripCr(buffer.subarray(lineStart, lineEnd)), complete, metaRef);
            if (nextNl === -1) break;
            matchPos = buffer.indexOf(SESSION_INFO_NEEDLE, nextNl + 1);
          }
          break;
        }
        const newline = buffer.indexOf(10, cursor);
        const lineEnd = newline === -1 ? buffer.length : newline;
        const complete = start + lineEnd < size;
        if (complete) scannedBytes = start + lineEnd + 1;
        applySessionMetaLine(stripCr(buffer.subarray(cursor, lineEnd)), complete, metaRef);
        if (newline === -1) break;
        cursor = newline + 1;
      }
      const lastNl = buffer.lastIndexOf(10);
      if (lastNl !== -1 && start + lastNl + 1 > scannedBytes) {
        scannedBytes = start + lastNl + 1;
      }
    } else {
      await scanLines(file, (line, offset, length) => {
        const complete = offset + length < size;
        if (complete) scannedBytes = offset + length + 1;
        const meta = metaRef.value;
        if (!line.length || (meta?.firstTitle && meta?.hasMessages && !line.includes(SESSION_INFO_NEEDLE))) return;
        applySessionMetaLine(line, complete, metaRef);
      }, { start: scannedBytes, endExclusive: size });
    }
  } catch (error) {
    console.warn(`[pi-desktop] session metadata read failed: ${error.message}`);
    return null;
  }
  const meta = metaRef.value;
  return meta ? { ...meta, scannedBytes, title: meta.name || meta.firstTitle || "(empty session)" } : null;
}

function configureSessionMetadataCache(file) {
  metaCacheFile = typeof file === "string" && file ? path.resolve(file) : null;
  metaCache.clear();
  metaCacheLoadPromise = null;
  metaCacheDirty = false;
  metaCacheSavePromise = Promise.resolve();
}

function validCachedEntry(entry) {
  return !!(
    entry && typeof entry.file === "string" && Number.isFinite(entry.mtimeMs) &&
    Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.meta && typeof entry.meta === "object"
  );
}

// 启动清理和侧栏可能同时请求列表，都等同一次磁盘读取，避免旧缓存覆盖扫描结果。
function loadMetadataCache() {
  if (metaCacheFile) return metaCacheLoadPromise ||= readMetadataCache(metaCacheFile);
}

async function readMetadataCache(file) {
  try {
    const stored = JSON.parse(await fsp.readFile(file, "utf8"));
    if (file !== metaCacheFile || stored?.version !== META_CACHE_VERSION || !Array.isArray(stored.entries)) return;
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
  return {
    file,
    id: meta.id,
    cwd: sessionPathMapper(meta.cwd),
    timestamp: meta.timestamp,
    backend: meta.backend || "pi",
    ...(meta.codexThreadId ? { codexThreadId: meta.codexThreadId } : {}),
    name: meta.name,
    title: meta.title,
    mtime: stat.mtimeMs,
    size: stat.size,
  };
}

async function listedSession(file) {
  if (!await isListedSessionFile(getSessionsRoot(), file)) return null;
  await loadMetadataCache();
  return sessionListEntry(file);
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
      dropSearchText(key);
      metaCacheDirty = true;
    }
  }
  const entries = await mapConcurrent(files, sessionListEntry);
  const sessions = entries.filter(Boolean);
  sessions.sort((a, b) => b.mtime - a.mtime);
  await persistMetadataCache();
  return sessions;
}

/** 只有可完整解析且带会话头的文件才参与空会话清理。半行可能仍在写入，保留原文件。 */
async function sessionHasMessages(file) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let hasHeader = false;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (!hasHeader && entry?.type !== "session") return true;
      hasHeader = true;
      if (!entry?.type || SESSION_CONTENT_TYPES.has(entry.type)) return true;
    }
    return !hasHeader;
  } catch {
    return true; // 读不出内容时不删
  } finally {
    rl.close();
    stream.destroy();
  }
}

/** 只读文件头取会话的 cwd 与后端信息（跨项目/跨后端重挂时用于拉起对应引擎） */
async function readSessionHeader(file) {
  const stream = fs.createReadStream(file, { encoding: "utf8", start: 0, end: 4096 });
  let first = "";
  try {
    for await (const chunk of stream) {
      first += chunk;
      if (first.includes("\n")) break;
    }
  } catch {
    return { cwd: null, backend: "pi", acpSessionId: null };
  } finally {
    stream.destroy();
  }
  try {
    const header = JSON.parse(first.split("\n")[0]);
    const backend = sessionBackend(header);
    const acpSessionId = header && header.acp && typeof header.acp.sessionId === "string" ? header.acp.sessionId : null;
    return {
      cwd: header && header.cwd ? sessionPathMapper(header.cwd) : null,
      backend,
      acpSessionId,
    };
  } catch {
    return { cwd: null, backend: "pi", acpSessionId: null };
  }
}

/** 只读文件头取会话的 cwd（跨项目重挂时用于起正确目录的进程） */
async function readSessionCwd(file) {
  const header = await readSessionHeader(file);
  return header.cwd;
}

/** 扫描全部会话文件，返回没有任何消息（user/assistant）条目的文件。
 *  复用元数据缓存跳过未变更且已知含消息的文件，避免每次启动全量打开所有历史 JSONL。 */
async function listMessagelessSessions() {
  await loadMetadataCache();
  const files = await findSessionFiles(getSessionsRoot());
  const results = await mapConcurrent(files, async (file) => {
    const hit = metaCache.get(file);
    if (hit && (hit.meta.hasMessages === true || !!hit.meta.firstTitle)) {
      try {
        const stat = await fsp.stat(file);
        if (stat.mtimeMs === hit.mtimeMs && stat.size === hit.size) return null;
      } catch {
        return null;
      }
    }
    return (await sessionHasMessages(file)) ? null : file;
  });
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

function dropSearchText(file) {
  const previous = searchTextCache.get(file);
  if (!previous) return;
  searchTextCache.delete(file);
  searchTextCacheChars -= previous.text.length + previous.hay.length;
}

function cacheSearchText(file, entry) {
  dropSearchText(file);
  const chars = entry.text.length + entry.hay.length;
  if (chars > SEARCH_TEXT_CACHE_CHARS) return entry;
  searchTextCache.set(file, entry);
  searchTextCacheChars += chars;
  while (searchTextCacheChars > SEARCH_TEXT_CACHE_CHARS) {
    dropSearchText(searchTextCache.keys().next().value);
  }
  return entry;
}

/** 会话的 user/assistant 正文及其小写副本（供大小写不敏感搜索），按 mtime+size 缓存 */
async function sessionSearchText({ file, mtime, size }, signal) {
  const hit = searchTextCache.get(file);
  if (hit && hit.mtimeMs === mtime && hit.size === size) return cacheSearchText(file, hit);
  const parts = [];
  try {
    await scanLines(file, (line) => {
      // 先在字节上排除工具输出、图片等大行；转义过的角色名仍交给 JSON 解析。
      if (!line.includes(USER_NEEDLE) && !line.includes(ASSISTANT_NEEDLE) && !line.includes(UNICODE_ESC_NEEDLE)) return;
      let entry;
      try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
      const role = entry?.message?.role;
      if (entry?.type !== "message" || (role !== "user" && role !== "assistant")) return;
      const text = messageText(entry.message);
      if (text) parts.push(text);
    }, { endExclusive: size, signal });
  } catch (error) {
    if (!signal?.aborted && error.code !== "ENOENT") console.warn(`[pi-desktop] session search failed: ${error.message}`);
    return null;
  }
  const text = parts.join("\n");
  return cacheSearchText(file, { mtimeMs: mtime, size, text, hay: text.toLowerCase() });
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
async function searchSessionContents(query, { limit = 30, signal } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle || signal?.aborted) return [];
  const sessions = await listSessions(); // 复用标题/cwd/mtime 元数据
  const matches = [];
  await mapConcurrent(sessions, async (session) => {
    if (signal?.aborted || matches.length >= limit || session.size > SEARCH_FILE_SIZE_LIMIT) return;
    const entry = await sessionSearchText(session, signal);
    if (!entry?.text) return;
    const { text, hay } = entry;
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
  if (signal?.aborted) return [];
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
  listSessions,
  listedSession,
  searchSessionContents,
  sessionToMarkdown,
  readSessionHeader,
  readSessionCwd,
  sessionHasMessages,
  listMessagelessSessions,
  getAgentDir,
  getSessionsRoot,
  sessionTitleFromMessage,
};
