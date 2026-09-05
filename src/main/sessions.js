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
const { findSessionFiles, mapConcurrent } = require("./session-files");

const META_CACHE_VERSION = 1;

// 会话列表元数据跨重启复用。正文变化时仍由 size + mtime 精确失效。
const metaCache = new Map();
let metaCacheFile = null;
let metaCacheLoaded = false;
let metaCacheDirty = false;
let metaCacheSavePromise = Promise.resolve();
let sessionKernelResolver = null;
let externalSessionResolver = null;
let configuredSessionsRoot = null;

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
    if (kernel === "pi" || kernel === "codex") return kernel;
    // Filesystem-backed sessions are Pi sessions. Codex sessions use the
    // virtual codex-<threadId> index and never reach this path.
    return typeof file === "string" && !file.startsWith("codex-") ? "pi" : null;
  } catch {
    return typeof file === "string" && !file.startsWith("codex-") ? "pi" : null;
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

async function readSessionMeta(file) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let header = null;
  let name = null;
  let title = null;
  let kernel = null;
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
      if (entry.type === "session" && (entry.kernel === "pi" || entry.kernel === "codex")) kernel = entry.kernel;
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
    ...(kernel ? { kernel } : {}),
  };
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
  const kernel = meta.kernel || resolveSessionKernel(file);
  return {
    file,
    id: meta.id,
    cwd: meta.cwd,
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

/** 扫描全部会话文件，返回没有任何消息（user/assistant）条目的文件。
 *  用于清理旧版「发送即落盘」补丁在频道池冷启动时留下的空会话文件。 */
async function listMessagelessSessions() {
  const files = await findSessionFiles(getSessionsRoot());
  const results = await mapConcurrent(files, async (file) => (await sessionHasMessages(file) ? null : file));
  return results.filter(Boolean);
}

module.exports = {
  configureSessionStorageRoot,
  sessionStorageEnvironment,
  configureSessionMetadataCache,
  configureSessionKernelResolver,
  configureExternalSessionResolver,
  listSessions,
  readSessionCwd,
  sessionHasMessages,
  listMessagelessSessions,
  getAgentDir,
  getSessionsRoot,
  sessionTitleFromMessage,
};
