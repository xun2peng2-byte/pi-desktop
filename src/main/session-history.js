// 会话历史分页读取器：流式建立轻量索引，只把当前页正文送入渲染进程。
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const crypto = require("crypto");
const path = require("path");
const { createFileChangeCollector } = require("../renderer/turn-summary");
const { NOTICE_PREFIX, RESTART_NOTICE_PREFIX, LEGACY_NOTICE_PREFIX } = require("./auto-continue");

const DEFAULT_PAGE_SIZE = 40;
const HISTORY_CACHE_LIMIT = 8;
const DISK_CACHE_LIMIT = 64;
const DISK_CACHE_VERSION = 4;
const PERSIST_DELAY_MS = 50;
const DISPLAY_ENTRY_TYPES = new Set(["message", "custom_message", "branch_summary", "compaction"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write", "apply_patch"]);
const HIDDEN_USER_PREFIXES = [NOTICE_PREFIX, RESTART_NOTICE_PREFIX, LEGACY_NOTICE_PREFIX];
const SCAN_BUFFER_FAST_LIMIT = 2 * 1024 * 1024;
const COALESCE_GAP_BYTES = 64 * 1024;
const COALESCE_MAX_CHUNK_BYTES = 2 * 1024 * 1024;
let nextSnapshotId = 0;
// 仅随内存索引存活，不写进磁盘索引。带有 details、嵌套调用等额外数据时仍从原文件取。
const toolHeaders = new WeakMap();
const TOOL_HEADER_FIELDS = new Set(["role", "toolCallId", "toolName", "timestamp", "isError"]);
/**
 * 管理会话文件索引和分页读取。
 * 索引只保留条目关系及字节位置；消息正文按页读取，不缓存完整历史。
 */
class SessionHistoryStore {
  /** @param {{pageSize?: number, cacheLimit?: number, cacheDir?: string}} [options] 分页与索引缓存配置。 */
  constructor(options = {}) {
    this.pageSize = options.pageSize || DEFAULT_PAGE_SIZE;
    this.cacheLimit = options.cacheLimit || HISTORY_CACHE_LIMIT;
    this.cacheDir = typeof options.cacheDir === "string" && options.cacheDir ? path.resolve(options.cacheDir) : null;
    this.cache = new Map();
    this.refreshInflight = new Map();
    this.persistPending = new Map();
    this.persistWrites = new Map();
  }

  /**
   * 读取最近一页并刷新文件索引。
   * @param {string} file 会话 JSONL 的绝对路径。
   * @returns {Promise<object>} 消息页、游标和总数。
   */
  async readInitialPage(file, options = {}) {
    const index = await this.currentSnapshot(file);
    const leafId = options.leafId || index.leafId;
    // 切换时预览 IPC 和频道加载同时读同一页。按索引、分支和工具展开方式合并，
    // 完成后只保留弱引用，避免索引常驻整页正文或图片。
    const revision = `${index.id}:${options.lazyTools !== false}:${leafId || ""}`;
    if (index.initialPage?.revision === revision) {
      const page = index.initialPage.pending || index.initialPage.result.deref();
      if (page) return page;
    }
    const snapshot = snapshotForBranch(index, leafId);
    const end = snapshot.entries.length;
    const start = initialPageStart(snapshot.entries, end, this.pageSize);
    const read = { revision, pending: readPage(snapshot, end, end - start, options) };
    index.initialPage = read;
    try {
      const page = await read.pending;
      if (snapshot.sessionMeta) page.sessionMeta = snapshot.sessionMeta;
      page.revision = revision;
      read.result = new WeakRef(page);
      return page;
    } finally {
      read.pending = null;
      if (!read.result && index.initialPage === read) delete index.initialPage;
    }
  }

  /** 悬停只预热索引，不再读取并丢弃整页消息。 */
  async prepare(file) {
    const { entries, leafId } = await this.currentSnapshot(file);
    const total = entries.length;
    return { total, cursor: { position: initialPageStart(entries, total, this.pageSize), leafId } };
  }

  /** 汇总当前分支的全部文件修改，包括分页和压缩之前的记录；不读取无关工具输出。 */
  async readFileChanges(file, options = {}) {
    const snapshot = await this.currentSnapshot(file);
    const leafId = options.leafId && snapshot.entryById.has(options.leafId) ? options.leafId : null;
    const key = leafId || "latest";
    if (!snapshot.fileChangeReads) snapshot.fileChangeReads = new Map();
    if (!snapshot.fileChangeReads.has(key)) {
      const branch = leafId ? buildBranch(snapshot.entryById, leafId) : snapshot.branchEntries;
      const read = (async () => {
        const candidateResultIds = new Set();
        const candidates = [];
        for (const entry of branch) {
          const isFileCall = entry.hasFileToolCall === true
            || (entry.hasFileToolCall === undefined && entry.toolCallIds && entry.toolCallIds.length > 0);
          if (isFileCall) {
            candidates.push(entry);
            if (entry.toolCallIds) {
              for (const id of entry.toolCallIds) candidateResultIds.add(id);
            }
          } else if (entry.hasNestedCalls || (entry.toolCallId && candidateResultIds.has(entry.toolCallId))) {
            candidates.push(entry);
          }
        }
        if (!candidates.length) return [];
        const collector = createFileChangeCollector();
        const handle = await fsp.open(file, "r");
        try {
          const spans = coalesceDescriptorSpans(candidates);
          for (const span of spans) {
            const buffer = Buffer.allocUnsafe(span.end - span.start);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, span.start);
            if (bytesRead !== buffer.length) throw new Error("会话历史读取不完整");
            for (const entry of span.entries) {
              const isFileCall = entry.hasFileToolCall === true
                || (entry.hasFileToolCall === undefined && entry.toolCallIds && entry.toolCallIds.length > 0);
              if (!isFileCall && !entry.hasNestedCalls && !collector.needsResult(entry.toolCallId)) continue;
              const start = entry.offset - span.start;
              const slice = buffer.subarray(start, start + entry.length);
              collector.accept(entryToMessage(JSON.parse(slice.toString("utf8")), entry, false));
            }
          }
          return collector.records();
        } finally { await handle.close(); }
      })();
      snapshot.fileChangeReads.set(key, read);
      read.catch(() => snapshot.fileChangeReads.delete(key));
    }
    return snapshot.fileChangeReads.get(key);
  }

  /** @private 所有入口共享同版本索引。只有最新一次构建可回填缓存和调度写盘。 */
  async currentSnapshot(file) {
    validateFile(file);
    const stat = await fsp.stat(file);
    const current = this.cache.get(file);
    if (current && current.size === stat.size && current.mtimeMs === stat.mtimeMs) {
      this.touch(file, current);
      return current;
    }
    const signature = `${stat.size}:${stat.mtimeMs}`;
    const inflight = this.refreshInflight.get(file);
    if (inflight && inflight.signature === signature) return inflight.promise;
    const promise = resolveSnapshot(file, stat, current, this.cacheDir).then(({ snapshot, changed }) => {
      if (this.refreshInflight.get(file)?.promise === promise) {
        this.touch(file, snapshot);
        if (changed && snapshot.incompleteAt == null) this.queuePersist(snapshot);
      }
      return snapshot;
    }).finally(() => {
      if (this.refreshInflight.get(file)?.promise === promise) this.refreshInflight.delete(file);
    });
    this.refreshInflight.set(file, { signature, promise });
    return promise;
  }

  /**
   * 从稳定索引继续读取更早一页。
   * @param {string} file 会话文件路径。
   * @param {{position: number, leafId: string|null}} cursor 上一页的位置及固定分支。
   * @returns {Promise<object>} 更早的消息页。
   */
  async readOlderPage(file, cursor, options = {}) {
    validateCursor(cursor);
    const snapshot = await this.currentSnapshot(file);
    const branch = snapshotForBranch(snapshot, cursor.leafId);
    return readPage(branch, Math.min(cursor.position, branch.entries.length), this.pageSize, options);
  }

  /**
   * 读取单条历史消息，用于展开被延迟的工具输出。
   * @param {string} file 会话文件路径。
   * @param {string} entryId 历史条目 ID。
   * @returns {Promise<object>} 完整消息。
   */
  async readMessage(file, entryId) {
    if (typeof entryId !== "string" || !entryId) throw new TypeError("会话历史条目 ID 无效");
    const snapshot = await this.currentSnapshot(file);
    const descriptor = snapshot.entryById.get(entryId);
    if (!descriptor) throw new Error("会话历史条目不存在");
    const [message] = await readMessages(file, [descriptor], false);
    return message;
  }

  /** 按 toolCallId 恢复一次子代理调用及结果，供独立子代理标签跨重启加载。 */
  async readToolExchange(file, toolCallId) {
    if (typeof toolCallId !== "string" || !toolCallId) throw new TypeError("工具调用 ID 无效");
    const snapshot = await this.currentSnapshot(file);

    let callDescriptor = null;
    let resultDescriptor = null;
    for (let index = snapshot.branchEntries.length - 1; index >= 0; index--) {
      const descriptor = snapshot.branchEntries[index];
      if (!resultDescriptor && descriptor.toolCallId === toolCallId) resultDescriptor = descriptor;
      if (!callDescriptor && descriptor.toolCallIds.includes(toolCallId)) callDescriptor = descriptor;
      if (callDescriptor && resultDescriptor) break;
    }
    if (!callDescriptor && !resultDescriptor) throw new Error("子代理调用不存在或已不在当前分支");

    const messages = await readMessages(file, [callDescriptor, resultDescriptor].filter(Boolean), false);
    let call = null;
    let result = null;
    for (const message of messages) {
      if (message && message.role === "assistant") {
        call = (message.content || []).find((part) => part && part.type === "toolCall" && part.id === toolCallId) || null;
      } else if (message && message.role === "toolResult" && message.toolCallId === toolCallId) {
        result = message;
      }
    }
    if ((call && call.name !== "subagent") || (result && result.toolName && result.toolName !== "subagent")) {
      throw new Error("该工具调用不是子代理");
    }
    return { call, result };
  }

  /** 读取会话当前分支中最近的用户/助手正文与摘要，供显式 @ 对话引用。 */
  async readReferenceMessages(file, limit = 64) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new TypeError("引用消息数量无效");
    const snapshot = await this.currentSnapshot(file);
    const descriptors = snapshot.entries
      .filter((entry) => entry.hasDisplayText || ["compaction", "branch_summary"].includes(entry.type))
      .slice(-limit);
    return readMessages(file, descriptors, false);
  }

  /** @param {string} file 会话文件路径；清除其索引缓存。 */
  invalidate(file) {
    this.cache.delete(file);
    this.refreshInflight.delete(file);
    const pending = this.persistPending.get(file);
    if (pending) clearTimeout(pending.timer);
    this.persistPending.delete(file);
  }

  /** @private 在首屏返回后合并写入持久索引，避免索引序列化阻塞会话切换。 */
  queuePersist(snapshot) {
    if (!this.cacheDir) return;
    const current = this.persistPending.get(snapshot.file);
    if (current) clearTimeout(current.timer);
    const timer = setTimeout(() => {
      this.persistPending.delete(snapshot.file);
      const previous = this.persistWrites.get(snapshot.file) || Promise.resolve();
      const write = previous.catch(() => {}).then(() => persistSnapshot(this.cacheDir, snapshot));
      this.persistWrites.set(snapshot.file, write);
      write.catch((error) => {
        console.warn(`[pi-desktop] session history index write failed: ${error.message}`);
      }).finally(() => {
        if (this.persistWrites.get(snapshot.file) === write) this.persistWrites.delete(snapshot.file);
      });
    }, PERSIST_DELAY_MS);
    if (typeof timer.unref === "function") timer.unref();
    this.persistPending.set(snapshot.file, { timer });
  }
  /** @private 保持最近使用顺序，并回收不活跃索引。 */
  touch(file, snapshot) {
    this.cache.delete(file);
    this.cache.set(file, snapshot);
    while (this.cache.size > this.cacheLimit) {
      this.cache.delete(this.cache.keys().next().value);
    }
  }
}

/** @param {string} file 待验证的会话文件路径。 */
function validateFile(file) {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) {
    throw new TypeError("会话历史路径必须是 .jsonl 文件");
  }
}

/** 分页必须携带分支，不能在缓存淘汰后猜测用户当时看到的叶子。 */
function validateCursor(cursor) {
  if (!cursor || !Number.isSafeInteger(cursor.position) || cursor.position < 0
    || !(cursor.leafId === null || (typeof cursor.leafId === "string" && cursor.leafId))) {
    throw new TypeError("会话历史游标无效");
  }
}

function extractBranchSessionMeta(branch) {
  let provider = null;
  let modelId = null;
  let thinkingLevel = null;
  for (const entry of branch) {
    if (!entry) continue;
    if (entry.modelProvider && entry.modelId) {
      provider = entry.modelProvider;
      modelId = entry.modelId;
    } else if (entry.modelId && !entry.modelProvider) {
      modelId = entry.modelId;
    }
    if (entry.thinkingLevel) thinkingLevel = entry.thinkingLevel;
  }
  if (!modelId && !thinkingLevel) return null;
  return {
    ...(modelId ? { model: { ...(provider ? { provider } : {}), id: modelId } } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function snapshotForBranch(snapshot, leafId) {
  if (leafId === snapshot.leafId) return snapshot;
  if (!snapshot.entryById.has(leafId)) throw new Error("会话历史分支不存在，请重新加载会话");
  const branch = buildBranch(snapshot.entryById, leafId);
  return {
    ...snapshot, leafId,
    entries: contextEntries(branch).filter((entry) => DISPLAY_ENTRY_TYPES.has(entry.type) && entry.role !== "system"),
    branchEntries: branch.filter((entry) => DISPLAY_ENTRY_TYPES.has(entry.type)),
    sessionMeta: extractBranchSessionMeta(branch),
  };
}

/** 首屏尽量补齐最新用户轮次，但超长轮次必须保持分页，避免老会话一次性渲染数百条。 */
function initialPageStart(entries, endExclusive, pageSize) {
  const nominalStart = Math.max(0, endExclusive - pageSize);
  if (nominalStart === 0) return 0;

  for (let index = nominalStart; index < endExclusive; index++) {
    if (entries[index] && entries[index].turnStart) return index;
  }
  // ponytail: 首屏最多两页；更长的单轮通过向上分页恢复。
  const expansionLimit = Math.max(0, endExclusive - pageSize * 2);
  for (let index = nominalStart - 1; index >= expansionLimit; index--) {
    if (entries[index] && entries[index].turnStart) return index;
  }
  return nominalStart;
}
/**
 * 流式扫描 JSONL，构建当前叶子分支的显示条目索引。
 * @param {string} file 会话文件路径。
 * @param {import("fs").Stats} stat 文件状态。
 */
async function buildSnapshot(file, stat, current) {
  const start = current?.incompleteAt ?? current?.size ?? 0;
  const { descriptors, incompleteAt } = await scanDescriptors(file, start, stat.size);
  const all = current ? [...current.allEntries, ...descriptors] : descriptors;
  const snapshot = snapshotFromDescriptors(file, stat, all);
  if (incompleteAt != null) snapshot.incompleteAt = incompleteAt;
  return snapshot;
}

function snapshotFromDescriptors(file, stat, all) {
  const byId = new Map();
  let leafId = null;
  for (const descriptor of all) {
    if (descriptor.id) byId.set(descriptor.id, descriptor);
    leafId = descriptor.id || leafId;
  }
  const branch = buildBranch(byId, leafId);
  return {
    id: ++nextSnapshotId,
    file,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    leafId,
    allEntries: all,
    entries: contextEntries(branch).filter((entry) => DISPLAY_ENTRY_TYPES.has(entry.type) && entry.role !== "system"),
    branchEntries: branch.filter((entry) => DISPLAY_ENTRY_TYPES.has(entry.type)),
    sessionMeta: extractBranchSessionMeta(branch),
    entryById: byId,
  };
}

async function resolveSnapshot(file, stat, current, cacheDir) {
  if (current && stat.size > current.size && Array.isArray(current.allEntries)) {
    try {
      return { snapshot: await buildSnapshot(file, stat, current), changed: true };
    } catch (error) {
      console.warn(`[pi-desktop] session history append index rebuilt: ${error.message}`);
    }
  }
  if (!current && cacheDir) {
    const persisted = await loadPersistedSnapshot(cacheDir, file, stat);
    if (persisted) return { snapshot: persisted, changed: false };
  }
  return { snapshot: await buildSnapshot(file, stat), changed: true };
}

async function scanDescriptors(file, start, endExclusive) {
  const descriptors = [];
  let incompleteAt = null;
  await scanLines(file, (line, offset, length) => {
    if (!line.length) return;
    let entry;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch (error) {
      // 与追加写并发时只暂缓末尾未换行的半条，下一次从其起点续读；完整坏行仍报错。
      if (!offset || offset + length !== endExclusive) throw error;
      incompleteAt = offset;
      return;
    }
    if (!entry || entry.type === "session") return;
    const descriptor = describeEntry(entry, offset, length);
    if (descriptor.role === "toolResult") rememberToolHeader(descriptor, entry.message);
    descriptors.push(descriptor);
  }, { start, endExclusive });
  return { descriptors, incompleteAt };
}

/** @param {object} entry 原始条目；返回不含正文的索引描述。 */
function describeEntry(entry, offset, length) {
  const message = entry.type === "message" ? entry.message : null;
  const toolCalls = message && message.role === "assistant" && Array.isArray(message.content)
    ? message.content.filter((part) => part && part.type === "toolCall" && typeof part.id === "string")
    : [];
  const userText = message && message.role === "user" ? messageText(message).trim() : "";
  const modelProvider = entry.type === "model_change"
    ? (typeof entry.provider === "string" && entry.provider ? entry.provider : null)
    : message && message.role === "assistant" && typeof message.provider === "string" && message.provider
      ? message.provider
      : null;
  const modelId = entry.type === "model_change"
    ? (typeof (entry.modelId || entry.model) === "string" && (entry.modelId || entry.model) ? (entry.modelId || entry.model) : null)
    : message && message.role === "assistant" && typeof message.model === "string" && message.model
      ? message.model
      : null;
  const thinkingLevel = entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string" && entry.thinkingLevel
    ? entry.thinkingLevel
    : null;
  return {
    id: entry.id || null,
    parentId: entry.parentId || null,
    type: entry.type,
    role: message ? message.role : null,
    turnStart: !!(message && message.role === "user" && !HIDDEN_USER_PREFIXES.some((prefix) => userText.startsWith(prefix))),
    hasDisplayText: !!(message && ["user", "assistant"].includes(message.role) && messageHasText(message)),
    toolCallId: message && message.role === "toolResult" && typeof message.toolCallId === "string" ? message.toolCallId : null,
    toolCallIds: toolCalls.map((part) => part.id),
    hasFileToolCall: toolCalls.some((part) => FILE_CHANGE_TOOLS.has(part.name)),
    hasNestedCalls: !!(message && message.role === "toolResult" && message.nestedCalls && Array.isArray(message.nestedCalls.calls)),
    outputLineCount: message && ["toolResult", "bashExecution"].includes(message.role) ? messageLineCount(message) : 0,
    firstKeptEntryId: entry.firstKeptEntryId || null,
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    offset,
    length,
  };
}

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function messageHasText(message) {
  if (typeof message.content === "string") return !!message.content.trim();
  return Array.isArray(message.content) && message.content.some(
    (part) => part && part.type === "text" && typeof part.text === "string" && part.text.trim(),
  );
}

/** @param {Map<string, object>} byId 条目索引；@param {string|null} leafId 当前叶子。 */
function buildBranch(byId, leafId) {
  const reversed = [];
  const seen = new Set();
  let current = leafId ? byId.get(leafId) : null;
  while (current) {
    if (seen.has(current.id)) throw new Error("会话历史包含循环 parentId");
    seen.add(current.id);
    reversed.push(current);
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  return reversed.reverse();
}

/** @param {object[]} branch 当前分支；返回与 pi 一致的 compaction 上下文条目。 */
function contextEntries(branch) {
  let compaction = null;
  for (const entry of branch) {
    if (entry.type === "compaction") compaction = entry;
  }
  if (!compaction) return branch;
  const compactionIndex = branch.indexOf(compaction);
  const kept = [];
  let keeping = false;
  for (let index = 0; index < compactionIndex; index++) {
    if (branch[index].id === compaction.firstKeptEntryId) keeping = true;
    if (keeping) kept.push(branch[index]);
  }
  return [compaction, ...kept, ...branch.slice(compactionIndex + 1)];
}

/**
 * 读取一个消息页。
 * @param {object} snapshot 稳定索引快照。
 * @param {number} endExclusive 当前页结束游标。
 * @param {number} pageSize 每页最大条目数。
 */
async function readPage(snapshot, endExclusive, pageSize, options = {}) {
  const start = Math.max(0, endExclusive - pageSize);
  const descriptors = snapshot.entries.slice(start, endExclusive);
  const messages = await readMessages(snapshot.file, descriptors, options.lazyTools !== false);
  const nextEntry = snapshot.entries[endExclusive];
  return {
    messages,
    cursor: { position: start, leafId: snapshot.leafId },
    hasMore: start > 0,
    total: snapshot.entries.length,
    remaining: start,
    partialStart: start > 0 && descriptors[0] && !descriptors[0].turnStart,
    partialEnd: endExclusive < snapshot.entries.length && nextEntry && !nextEntry.turnStart,
  };
}

/** 将相邻或接近的条目字节区间合并为少量连续读块，保持原条目顺序。 */
function coalesceDescriptorSpans(descriptors) {
  const spans = [];
  for (const descriptor of descriptors) {
    const start = descriptor.offset;
    const end = descriptor.offset + descriptor.length;
    const last = spans[spans.length - 1];
    if (last && start >= last.end && start - last.end <= COALESCE_GAP_BYTES && end - last.start <= COALESCE_MAX_CHUNK_BYTES) {
      last.end = end;
      last.entries.push(descriptor);
    } else {
      spans.push({ start, end, entries: [descriptor] });
    }
  }
  return spans;
}

/** @param {string} file 会话文件；@param {object[]} descriptors 当前页字节范围。 */
async function readMessages(file, descriptors, lazyTools = true) {
  if (!descriptors.length) return [];
  const results = new Array(descriptors.length);
  const toRead = [];
  for (let index = 0; index < descriptors.length; index++) {
    const descriptor = descriptors[index];
    const header = lazyTools && toolHeaders.get(descriptor);
    if (header) results[index] = lazyToolMessage(header, descriptor);
    else toRead.push({ index, descriptor });
  }
  if (!toRead.length) return results;
  const handle = await fsp.open(file, "r");
  try {
    const spans = [];
    for (const item of toRead) {
      const start = item.descriptor.offset;
      const end = start + item.descriptor.length;
      const last = spans[spans.length - 1];
      if (last && start >= last.end && start - last.end <= COALESCE_GAP_BYTES && end - last.start <= COALESCE_MAX_CHUNK_BYTES) {
        last.end = end;
        last.items.push(item);
      } else {
        spans.push({ start, end, items: [item] });
      }
    }
    for (const span of spans) {
      const buffer = Buffer.allocUnsafe(span.end - span.start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, span.start);
      if (bytesRead !== buffer.length) throw new Error("会话历史读取不完整");
      for (const { index, descriptor } of span.items) {
        const start = descriptor.offset - span.start;
        const slice = buffer.subarray(start, start + descriptor.length);
        results[index] = entryToMessage(JSON.parse(slice.toString("utf8")), descriptor, lazyTools);
      }
    }
    return results;
  } finally {
    await handle.close();
  }
}

function rememberToolHeader(descriptor, message) {
  const { content, ...header } = message;
  for (const [key, value] of Object.entries(header)) {
    if (value !== null && (!TOOL_HEADER_FIELDS.has(key) || typeof value === "object")) return;
  }
  toolHeaders.set(descriptor, header);
}

function lazyToolMessage(header, descriptor) {
  return { ...header, content: [], __historyEntryId: descriptor.id, __outputLineCount: descriptor.outputLineCount };
}

/** @param {object} entry 会话条目；@param {object} descriptor 索引描述；@param {boolean} lazyTools 是否延迟工具正文。 */
function entryToMessage(entry, descriptor, lazyTools) {
  if (entry.type === "message") {
    const source = entry.message;
    const message = source && source.role === "user"
      ? { ...source, __historyEntryId: descriptor.id }
      : source && source.role === "assistant"
        ? { ...source, __historyEndedAt: new Date(entry.timestamp).getTime() }
        : source;
    if (lazyTools && message) {
      if (message.role === "toolResult") {
        rememberToolHeader(descriptor, message);
        return lazyToolMessage(message, descriptor);
      }
      if (message.role === "bashExecution") {
        return { ...message, output: "", __historyEntryId: descriptor.id, __outputLineCount: descriptor.outputLineCount };
      }
    }
    if (message && ["user", "assistant", "toolResult"].includes(message.role) && message.content == null) {
      return { ...message, content: [] };
    }
    return message;
  }
  const timestamp = new Date(entry.timestamp).getTime();
  if (entry.type === "custom_message") {
    return { role: "custom", customType: entry.customType, content: entry.content || [], display: entry.display, details: entry.details, timestamp };
  }
  if (entry.type === "branch_summary") {
    return { role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp };
  }
  return { role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore, timestamp };
}

/** @param {object} message 工具或直接命令结果；返回与展示文本一致的行数。 */
function messageLineCount(message) {
  if (!message) return 0;
  let text = "";
  if (message.role === "bashExecution") {
    text = typeof message.output === "string" ? message.output : "";
  } else if (Array.isArray(message.content)) {
    const texts = message.content.filter((part) => part && part.type === "text").map((part) => part.text || "");
    text = texts.join("\n");
  }
  if (!text) return 0;
  let count = 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

function createAbortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function scanBufferLines(buffer, startOffset, visit) {
  let cursor = 0;
  let newline = buffer.indexOf(10, cursor);
  while (newline !== -1) {
    visit(stripCarriageReturn(buffer.subarray(cursor, newline)), startOffset + cursor, newline - cursor);
    cursor = newline + 1;
    newline = buffer.indexOf(10, cursor);
  }
  if (cursor < buffer.length) {
    visit(stripCarriageReturn(buffer.subarray(cursor)), startOffset + cursor, buffer.length - cursor);
  }
}

async function readRangeBuffer(file, start, length, signal) {
  if (signal?.aborted) throw createAbortError();
  if (start === 0) {
    const raw = await fsp.readFile(file, signal ? { signal } : undefined);
    return raw.length > length ? raw.subarray(0, length) : raw;
  }
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      if (signal?.aborted) throw createAbortError();
      const { bytesRead } = await handle.read(buffer, total, length - total, start + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total === length ? buffer : buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/**
 * 以 Buffer 为单位切分 JSONL，避免一次性读取整个大会话文件。
 * 中小文件（<= 2MB）直接按单次缓冲扫描，避免为每个小会话建立 ReadStream 与异步迭代器开销。
 * @param {string} file 文件路径。
 * @param {(line: Buffer, offset: number, length: number) => void} visit 行处理函数。
 */
async function scanLines(file, visit, options = {}) {
  const start = Number.isSafeInteger(options.start) ? options.start : 0;
  const endExclusive = Number.isSafeInteger(options.endExclusive) ? options.endExclusive : null;
  if (endExclusive !== null && endExclusive <= start) return;
  if (options.signal?.aborted) throw createAbortError();
  if (endExclusive !== null && endExclusive - start <= SCAN_BUFFER_FAST_LIMIT) {
    const buffer = await readRangeBuffer(file, start, endExclusive - start, options.signal);
    if (options.signal?.aborted) throw createAbortError();
    scanBufferLines(buffer, start, visit);
    return;
  }
  const stream = fs.createReadStream(file, {
    start,
    signal: options.signal,
    ...(endExclusive === null ? {} : { end: endExclusive - 1 }),
  });
  const parts = [];
  let pendingLength = 0;
  let lineStart = start;
  let chunkStart = start;
  for await (const chunk of stream) {
    let cursor = 0;
    let newline = chunk.indexOf(10, cursor);
    while (newline !== -1) {
      const segment = chunk.subarray(cursor, newline);
      const line = pendingLength ? Buffer.concat([...parts, segment], pendingLength + segment.length) : segment;
      visit(stripCarriageReturn(line), lineStart, chunkStart + newline - lineStart);
      parts.length = 0;
      pendingLength = 0;
      cursor = newline + 1;
      lineStart = chunkStart + cursor;
      newline = chunk.indexOf(10, cursor);
    }
    if (cursor < chunk.length) {
      const remainder = chunk.subarray(cursor);
      parts.push(remainder);
      pendingLength += remainder.length;
    }
    chunkStart += chunk.length;
  }
  if (pendingLength) visit(stripCarriageReturn(Buffer.concat(parts, pendingLength)), lineStart, pendingLength);
}

function diskCachePath(cacheDir, file) {
  const key = crypto.createHash("sha256").update(file).digest("hex");
  return path.join(cacheDir, `${key}.json`);
}

function isNullableString(value) {
  return value === null || typeof value === "string";
}

function validPersistedDescriptor(descriptor, fileSize) {
  return !!(
    descriptor && typeof descriptor.type === "string" &&
    Number.isSafeInteger(descriptor.offset) && descriptor.offset >= 0 &&
    Number.isSafeInteger(descriptor.length) && descriptor.length >= 0 &&
    Number.isSafeInteger(descriptor.offset + descriptor.length) &&
    descriptor.offset + descriptor.length <= fileSize &&
    isNullableString(descriptor.id) && isNullableString(descriptor.parentId) &&
    isNullableString(descriptor.role) && isNullableString(descriptor.toolCallId) &&
    isNullableString(descriptor.firstKeptEntryId) &&
    Array.isArray(descriptor.toolCallIds) && descriptor.toolCallIds.every((id) => typeof id === "string")
  );
}

async function loadPersistedSnapshot(cacheDir, file, stat) {
  const cacheFile = diskCachePath(cacheDir, file);
  try {
    const stored = JSON.parse(await fsp.readFile(cacheFile, "utf8"));
    if (
      !stored || stored.version !== DISK_CACHE_VERSION || stored.file !== file ||
      stored.size !== stat.size || stored.mtimeMs !== stat.mtimeMs || !Array.isArray(stored.entries)
    ) return null;
    if (!stored.entries.every((entry) => validPersistedDescriptor(entry, stat.size))) {
      throw new Error("index contains invalid descriptors");
    }
    return snapshotFromDescriptors(file, stat, stored.entries);
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      console.warn(`[pi-desktop] session history index ignored: ${error.message}`);
      await fsp.rm(cacheFile, { force: true }).catch(() => {});
    }
    return null;
  }
}

async function persistSnapshot(cacheDir, snapshot) {
  await fsp.mkdir(cacheDir, { recursive: true });
  const target = diskCachePath(cacheDir, snapshot.file);
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify({
    version: DISK_CACHE_VERSION,
    file: snapshot.file,
    size: snapshot.size,
    mtimeMs: snapshot.mtimeMs,
    entries: snapshot.allEntries,
  });
  await fsp.writeFile(temp, payload);
  await fsp.rename(temp, target);
  await pruneDiskCache(cacheDir);
}

async function pruneDiskCache(cacheDir) {
  const names = (await fsp.readdir(cacheDir)).filter((name) => name.endsWith(".json"));
  if (names.length <= DISK_CACHE_LIMIT) return;
  const records = await Promise.all(names.map(async (name) => {
    const file = path.join(cacheDir, name);
    return { file, mtimeMs: (await fsp.stat(file)).mtimeMs };
  }));
  records.sort((left, right) => right.mtimeMs - left.mtimeMs);
  await Promise.all(records.slice(DISK_CACHE_LIMIT).map((record) => fsp.rm(record.file, { force: true })));
}

/** @param {Buffer} line JSONL 行；移除 CRLF 中的 CR。 */
function stripCarriageReturn(line) {
  return line.length && line[line.length - 1] === 13 ? line.subarray(0, -1) : line;
}

module.exports = { SessionHistoryStore, scanLines };
