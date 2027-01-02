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
const SWARM_MODE_NEEDLE = Buffer.from('"swarm_mode_change"');
const ROLE_KEY_NEEDLE = Buffer.from('"role"');
const USER_ROLE_TAIL = Buffer.from('user"');
const ASSISTANT_ROLE_TAIL = Buffer.from('assistant"');
const UNICODE_ESC_NEEDLE = Buffer.from("\\u");
const ESCAPED_ROLE_KEY_NEEDLES = [
  Buffer.from('"\\u0072'),
  Buffer.from('"r\\u'),
  Buffer.from('"ro\\u'),
  Buffer.from('"rol\\u'),
];
const SEARCH_LIST_CACHE_TTL_MS = 1500;

// 会话列表元数据跨重启复用。正文变化时仍由 size + mtime 精确失效。
const metaCache = new Map();
const headerCache = new Map();
const HEADER_CACHE_LIMIT = 256;
const listSessionsInflight = new Map();
let metaCacheFile = null;
let metaCacheLoadPromise = null;
let metaCacheDirty = false;
let metaCacheSavePromise = Promise.resolve();
let configuredSessionsRoot = null;
let sessionPathMapper = (value) => value;
let searchSessionListCache = null;

function rememberHeaderCache(file, mtimeMs, size, header) {
  headerCache.delete(file);
  headerCache.set(file, { mtimeMs, size, header });
  while (headerCache.size > HEADER_CACHE_LIMIT) {
    headerCache.delete(headerCache.keys().next().value);
  }
}

function invalidateSessionListCache() {
  searchSessionListCache = null;
}

/** 同步可能整体替换文件，不能沿用旧索引的增量偏移。 */
function invalidateSyncedSession(file) {
  metaCache.delete(file);
  headerCache.delete(file);
  dropSearchText(file);
  metaCacheDirty = true;
  invalidateSessionListCache();
}

function configureSessionPathMapper(mapper) {
  sessionPathMapper = mapper;
  headerCache.clear();
  searchSessionListCache = null;
}

function configureSessionStorageRoot(root) {
  configuredSessionsRoot = typeof root === "string" && root.trim() ? path.resolve(root) : null;
  searchSessionListCache = null;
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
    const backend = sessionBackend(entry);
    metaRef.value = { id: entry.id || null, cwd: entry.cwd || null, timestamp: entry.timestamp || null,
      backend,
      ...(entry.acp && typeof entry.acp.sessionId === "string" ? { acpSessionId: entry.acp.sessionId } : {}),
      ...(backend === "antigravity-acp" ? { lastSwarmMode: null } : {}),
      ...(entry.codex?.threadId ? { codexThreadId: entry.codex.threadId } : {}),
      name: null, firstTitle: null, hasMessages: false };
  }
  const meta = metaRef.value;
  if (!meta) return;
  if (entry.type === "session_info" && typeof entry.name === "string") meta.name = entry.name || null;
  if (entry.type === "swarm_mode_change" && typeof entry.enabled === "boolean") meta.lastSwarmMode = entry.enabled;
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
          // 标题和有消息标记已齐备，只直接跳到剩余字节中的 session_info / swarm_mode_change 记录，避免逐行切分。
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
          if (meta.backend === "antigravity-acp") {
            const tailSwarm = lastSwarmModeFromBuffer(buffer.subarray(cursor));
            if (typeof tailSwarm === "boolean") meta.lastSwarmMode = tailSwarm;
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
        if (!line.length || (meta?.firstTitle && meta?.hasMessages
          && !line.includes(SESSION_INFO_NEEDLE)
          && !(meta.backend === "antigravity-acp" && line.includes(SWARM_MODE_NEEDLE)))) return;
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

let saveTimer;
function configureSessionMetadataCache(file) {
  clearTimeout(saveTimer);
  saveTimer = null;
  metaCacheFile = typeof file === "string" && file ? path.resolve(file) : null;
  metaCache.clear();
  headerCache.clear();
  metaCacheLoadPromise = null;
  metaCacheDirty = false;
  metaCacheSavePromise = Promise.resolve();
  searchSessionListCache = null;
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

function flushMetadataCache() {
  clearTimeout(saveTimer);
  saveTimer = null;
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
  const root = getSessionsRoot();
  const inflight = listSessionsInflight.get(root);
  if (inflight) return inflight;
  const task = (async () => {
    await loadMetadataCache();
    const files = await findSessionFiles(root);
    const seen = new Set(files);
    for (const key of metaCache.keys()) {
      if (!seen.has(key)) {
        metaCache.delete(key);
        headerCache.delete(key);
        dropSearchText(key);
        metaCacheDirty = true;
      }
    }
    const entries = await mapConcurrent(files, sessionListEntry);
    const sessions = entries.filter(Boolean);
    sessions.sort((a, b) => b.mtime - a.mtime);
    searchSessionListCache = { root, at: Date.now(), sessions };
    if (metaCacheDirty && !saveTimer) {
      saveTimer = setTimeout(() => { saveTimer = null; void flushMetadataCache(); }, 400);
      saveTimer.unref?.();
    }
    return sessions;
  })().finally(() => {
    if (listSessionsInflight.get(root) === task) listSessionsInflight.delete(root);
  });
  listSessionsInflight.set(root, task);
  return task;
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

function lastSwarmModeFromBuffer(buffer) {
  let pos = buffer.lastIndexOf(SWARM_MODE_NEEDLE);
  while (pos !== -1) {
    const prevNl = buffer.lastIndexOf(10, pos);
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    const nextNl = buffer.indexOf(10, pos);
    const lineEnd = nextNl === -1 ? buffer.length : nextNl;
    try {
      const entry = JSON.parse(stripCr(buffer.subarray(lineStart, lineEnd)).toString("utf8"));
      if (entry?.type === "swarm_mode_change" && typeof entry.enabled === "boolean") {
        return entry.enabled;
      }
    } catch { /* ignore malformed/partial line */ }
    if (prevNl <= 0) break;
    pos = buffer.lastIndexOf(SWARM_MODE_NEEDLE, prevNl - 1);
  }
  return null;
}

async function readAcpSwarmMode(file) {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    if (stat.size <= META_BUFFER_FAST_LIMIT) {
      const raw = await fsp.readFile(file);
      return lastSwarmModeFromBuffer(raw);
    }
    let last = null;
    await scanLines(file, (line) => {
      if (!line.length || !line.includes(SWARM_MODE_NEEDLE)) return;
      try {
        const entry = JSON.parse(line.toString("utf8"));
        if (entry?.type === "swarm_mode_change" && typeof entry.enabled === "boolean") {
          last = entry.enabled;
        }
      } catch { /* ignore */ }
    }, { endExclusive: stat.size });
    return last;
  } catch {
    return null;
  }
}

/** 只读文件头取会话的 cwd 与后端信息（跨项目/跨后端重挂时用于拉起对应引擎） */
async function readSessionHeader(file) {
  let stat = null;
  try {
    stat = await fsp.stat(file);
  } catch {
    return { cwd: null, backend: "pi", acpSessionId: null };
  }
  const cachedHeader = headerCache.get(file);
  if (cachedHeader && cachedHeader.mtimeMs === stat.mtimeMs && cachedHeader.size === stat.size) {
    return cachedHeader.header;
  }
  const cachedMeta = metaCache.get(file);
  if (cachedMeta && cachedMeta.mtimeMs === stat.mtimeMs && cachedMeta.size === stat.size && cachedMeta.meta) {
    const meta = cachedMeta.meta;
    const backend = meta.backend || "pi";
    if (backend !== "antigravity-acp" || "lastSwarmMode" in meta) {
      const result = {
        cwd: meta.cwd ? sessionPathMapper(meta.cwd) : null,
        backend,
        acpSessionId: typeof meta.acpSessionId === "string" ? meta.acpSessionId : null,
        ...(typeof meta.lastSwarmMode === "boolean" ? { swarmMode: meta.lastSwarmMode, lastSwarmMode: meta.lastSwarmMode } : {}),
      };
      rememberHeaderCache(file, stat.mtimeMs, stat.size, result);
      return result;
    }
  }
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
    let swarmMode = null;
    if (backend === "antigravity-acp") {
      swarmMode = await readAcpSwarmMode(file);
    }
    const result = {
      cwd: header && header.cwd ? sessionPathMapper(header.cwd) : null,
      backend,
      acpSessionId,
      ...(typeof swarmMode === "boolean" ? { swarmMode, lastSwarmMode: swarmMode } : {}),
    };
    rememberHeaderCache(file, stat.mtimeMs, stat.size, result);
    return result;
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
  searchTextCacheChars -= previous.cacheSize;
}

function cacheSearchText(file, entry) {
  dropSearchText(file);
  const chars = entry.cacheSize ??= entry.text.length + entry.hay.length +
    entry.targets.reduce((sum, target) => sum + 48 + (target.toolCallId?.length || 0), 0);
  if (chars > SEARCH_TEXT_CACHE_CHARS) return entry;
  searchTextCache.set(file, entry);
  searchTextCacheChars += chars;
  while (searchTextCacheChars > SEARCH_TEXT_CACHE_CHARS) {
    dropSearchText(searchTextCache.keys().next().value);
  }
  return entry;
}

function isJsonWhitespaceByte(byte) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13;
}

function matchesBufferAt(buf, offset, needle) {
  if (offset + needle.length > buf.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    if (buf[offset + i] !== needle[i]) return false;
  }
  return true;
}

const SEARCH_BUFFER_FAST_LIMIT = 4 * 1024 * 1024;

function isSearchableRoleAt(buf, roleKeyPos, limitEnd) {
  let cursor = roleKeyPos + ROLE_KEY_NEEDLE.length;
  while (cursor < limitEnd && isJsonWhitespaceByte(buf[cursor])) cursor += 1;
  if (cursor >= limitEnd || buf[cursor] !== 58) return false; // ':'
  cursor += 1;
  while (cursor < limitEnd && isJsonWhitespaceByte(buf[cursor])) cursor += 1;
  if (cursor >= limitEnd || buf[cursor] !== 34) return false; // '"'
  const valStart = cursor + 1;
  if (matchesBufferAt(buf, valStart, USER_ROLE_TAIL) || matchesBufferAt(buf, valStart, ASSISTANT_ROLE_TAIL)) {
    return true;
  }
  const closeQuote = buf.indexOf(34, valStart);
  const bound = closeQuote === -1 || closeQuote > limitEnd ? limitEnd : closeQuote;
  const esc = buf.indexOf(92, valStart);
  return esc !== -1 && esc < bound;
}

/**
 * 字节级预过滤：仅放行包含 `"role": "user"|"assistant"`（或其转义形式）的 JSONL 行，
 * 避免 toolResult 中大量 ANSI `\u001b` 或正文文本里的 `"user"` 触发整行 UTF-8 解码与 JSON.parse。
 */
function mayBeSearchableMessageLine(line) {
  let pos = line.indexOf(ROLE_KEY_NEEDLE, 0);
  while (pos !== -1) {
    if (isSearchableRoleAt(line, pos, line.length)) return true;
    pos = line.indexOf(ROLE_KEY_NEEDLE, pos + ROLE_KEY_NEEDLE.length);
  }
  // 极少数键名本身使用 \u 转义的情形（如 "\u0072ole"）。
  if (line.length <= 4096) return line.includes(UNICODE_ESC_NEEDLE);
  for (const needle of ESCAPED_ROLE_KEY_NEEDLES) {
    if (line.includes(needle)) return true;
  }
  return false;
}

const { clean: cleanSearchText, searchFields } = require("./search-fields");

function parseSearchableLine(line, parts) {
  let entry;
  try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
  const role = entry?.message?.role;
  if (entry?.type !== "message" || (role !== "user" && role !== "assistant")) return;
  const text = cleanSearchText(messageText(entry.message));
  if (text) parts.push({ text, kind: "message" });
  parts.push(...searchFields(entry.message));
}

/** 单遍 Buffer 扫描：按 `"role"` 定位候选行，避免对海量 toolResult 行逐行切片与重复扫盘。 */
function collectSearchPartsFromBuffer(buffer, parts) {
  const len = buffer.length;
  const hasEscapedRoleKey = ESCAPED_ROLE_KEY_NEEDLES.some((needle) => buffer.includes(needle));
  if (hasEscapedRoleKey) {
    let cursor = 0;
    while (cursor < len) {
      const nl = buffer.indexOf(10, cursor);
      const end = nl === -1 ? len : nl;
      const line = stripCr(buffer.subarray(cursor, end));
      if (line.length && mayBeSearchableMessageLine(line)) parseSearchableLine(line, parts);
      if (nl === -1) break;
      cursor = nl + 1;
    }
    return;
  }
  let pos = buffer.indexOf(ROLE_KEY_NEEDLE, 0);
  while (pos !== -1) {
    const nextNl = buffer.indexOf(10, pos);
    const lineEnd = nextNl === -1 ? len : nextNl;
    if (isSearchableRoleAt(buffer, pos, lineEnd)) {
      const prevNl = buffer.lastIndexOf(10, pos);
      const lineStart = prevNl === -1 ? 0 : prevNl + 1;
      parseSearchableLine(stripCr(buffer.subarray(lineStart, lineEnd)), parts);
      if (nextNl === -1) break;
      pos = buffer.indexOf(ROLE_KEY_NEEDLE, nextNl + 1);
      continue;
    }
    pos = buffer.indexOf(ROLE_KEY_NEEDLE, pos + ROLE_KEY_NEEDLE.length);
  }
}

/** 会话的 user/assistant 正文及其小写副本（供大小写不敏感搜索），按 mtime+size 缓存 */
async function sessionSearchText({ file, mtime, size }, signal) {
  const hit = searchTextCache.get(file);
  if (hit && hit.mtimeMs === mtime && hit.size === size) return cacheSearchText(file, hit);
  const parts = [];
  try {
    if (Number.isSafeInteger(size) && size > 0 && size <= SEARCH_BUFFER_FAST_LIMIT) {
      if (signal?.aborted) return null;
      const raw = await fsp.readFile(file, signal ? { signal } : undefined);
      if (signal?.aborted) return null;
      const buffer = raw.length > size ? raw.subarray(0, size) : raw;
      collectSearchPartsFromBuffer(buffer, parts);
    } else {
      await scanLines(file, (line) => {
        if (!mayBeSearchableMessageLine(line)) return;
        parseSearchableLine(line, parts);
      }, { endExclusive: size, signal });
    }
  } catch (error) {
    if (!signal?.aborted && error.code !== "ENOENT") console.warn(`[pi-desktop] session search failed: ${error.message}`);
    return null;
  }
  const targets = [];
  let offset = 0;
  const text = parts.map(({ text, kind, toolCallId }) => {
    if (kind !== "message") targets.push({ start: offset, end: offset + text.length, kind, toolCallId });
    offset += text.length + 1;
    return text;
  }).join("\n");
  return cacheSearchText(file, { mtimeMs: mtime, size, text, targets, hay: text.toLowerCase() });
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

function matchSessionEntry(session, entry, needle) {
  if (!entry?.text) return null;
  const { text, hay } = entry;
  const at = hay.indexOf(needle);
  if (at === -1) return null;
  let count = 1;
  let from = at + needle.length;
  while (count < 99 && (from = hay.indexOf(needle, from)) !== -1) {
    count++;
    from += needle.length;
  }
  const target = entry.targets?.find(t => at >= t.start && at < t.end);
  return {
    ...(target ? { kind: target.kind, toolCallId: target.toolCallId } : {}),
    file: session.file,
    title: session.title,
    cwd: session.cwd,
    mtime: session.mtime,
    snippet: searchSnippet(text, at, needle.length),
    count,
  };
}

async function listSessionsForSearch() {
  const root = getSessionsRoot();
  if (
    searchSessionListCache
    && searchSessionListCache.root === root
    && Date.now() - searchSessionListCache.at < SEARCH_LIST_CACHE_TTL_MS
  ) {
    // 列表缓存只省去目录遍历。短时间内已有会话可能继续追加，旧 size 会截断正文。
    const updated = await mapConcurrent(searchSessionListCache.sessions, session => sessionListEntry(session.file));
    return updated.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  }
  return listSessions();
}

/** 在会话正文、可见思考与工具调用中搜索 query，按 mtime 倒序返回至多 limit 条。 */
async function searchSessionContents(query, { limit = 30, signal } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle || signal?.aborted) return [];
  const sessions = await listSessionsForSearch(); // 复用短 TTL 列表快照与标题/cwd/mtime 元数据
  const matches = [];

  // 同步快路径：按 mtime 倒序直接消费已命中 searchTextCache 的前缀会话，避免突发按键时的无谓异步调度。
  let next = 0;
  while (next < sessions.length && matches.length < limit) {
    if (signal?.aborted) return [];
    const session = sessions[next];
    if (session.size > SEARCH_FILE_SIZE_LIMIT) {
      next += 1;
      continue;
    }
    const hit = searchTextCache.get(session.file);
    if (!hit || hit.mtimeMs !== session.mtime || hit.size !== session.size) break;
    next += 1;
    const matched = matchSessionEntry(session, cacheSearchText(session.file, hit), needle);
    if (matched) matches.push(matched);
  }
  if (matches.length >= limit || next >= sessions.length) {
    return signal?.aborted ? [] : matches;
  }

  const workerCount = Math.min(8, sessions.length - next);
  async function worker() {
    while (next < sessions.length) {
      if (signal?.aborted || matches.length >= limit) break;
      const session = sessions[next++];
      if (session.size > SEARCH_FILE_SIZE_LIMIT) continue;
      const entry = await sessionSearchText(session, signal);
      if (signal?.aborted) break;
      const matched = matchSessionEntry(session, entry, needle);
      if (matched) matches.push(matched);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker));
  if (signal?.aborted) return [];
  matches.sort((a, b) => b.mtime - a.mtime);
  return matches.slice(0, limit);
}

/** 导出会话为 Markdown：只含 user/assistant 正文（工具调用/思考不导出）。 */
async function* markdownChunks(file, { title } = {}) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let header = "# " + (title || "会话导出") + "\n";
  let started = false;
  try {
    for await (const line of rl) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!started && entry?.type === "session") {
        if (entry.cwd) header += "\n- 项目：`" + entry.cwd + "`";
        if (entry.timestamp) header += "\n- 开始时间：" + entry.timestamp;
      }
      if (entry?.type !== "message" || !["user", "assistant"].includes(entry.message?.role)) continue;
      const text = messageText(entry.message).trim();
      if (!text) continue;
      if (!started) yield header;
      started = true;
      yield "\n\n---\n\n## " + (entry.message.role === "user" ? "❯ 用户" : "pi") + "\n\n" + text;
    }
    if (!started) yield header + "\n\n---\n\n";
    yield "\n";
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function sessionToMarkdown(file, options = {}) {
  if (!options.destination) {
    let text = "";
    for await (const chunk of markdownChunks(file, options)) text += chunk;
    return text;
  }
  const { pipeline } = require("node:stream/promises");
  const destination = path.resolve(options.destination);
  if (destination.toLowerCase() === path.resolve(file).toLowerCase()) throw new Error("不能覆盖原会话");
  const temp = destination + "." + require("node:crypto").randomUUID() + ".tmp";
  try {
    await pipeline(markdownChunks(file, options), fs.createWriteStream(temp, { flags: "wx" }));
    await fsp.rename(temp, destination);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

module.exports = {
  flushMetadataCache,
  invalidateSessionListCache,
  invalidateSyncedSession,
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
