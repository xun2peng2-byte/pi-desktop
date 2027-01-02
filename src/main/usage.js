// Token usage aggregation for the desktop dashboard.
// This module deliberately has no Electron dependency so the parser and
// aggregation rules can be unit-tested in isolation.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { findSessionFiles, mapConcurrent } = require("./session-files");
const { parseSessionFilesNative } = require("./usage-native");
const { AgentUsageSources, AGENTS } = require("./usage-sources");
const { CODEX, GOOGLE } = require("./chat-kernels");
const { quoteUsage, requestMode, serviceMode } = require("./usage-pricing");
const {
  ACP_TIMING_VERSION,
  COMPACT,
  compactUsage,
  calculateTokensPerSecond,
  calculateOverallTokensPerSecond,
  compactRecordFingerprint,
  compactRecordId,
  compactSession,
  compactTiming,
  expandCachedRecord,
  finiteNumber,
  isUsablePersistedTiming,
  normalizePricing,
  optionalDuration,
  repriceUsage,
  sourceLabel,
  textFingerprint,
  usageShape,
} = require("./usage-records");

const MAX_REQUESTS = 10000;
const DEFAULT_NATIVE_MIN_BYTES = 64 * 1024 * 1024;
// 缓存命中率骤降检测（含判定常量）在 usage-records，可单测。
const { markCacheDrops } = require("./usage-records");

const TIMING_FILE_NAME = ".pi-desktop-usage-timings.ndjson";
const TIMING_SCHEMA_VERSION = 3;

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeThinkingLevel(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function normalizeAcpSessionId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function safeAcpSessionId(value) {
  const id = normalizeAcpSessionId(value);
  if (!id) return null;
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "");
  return safe || null;
}

function acpSessionIdFromPiFile(file) {
  const base = path.basename(String(file || ""), ".jsonl");
  const isoMatch = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z_([A-Za-z0-9_-]+)$/.exec(base);
  if (isoMatch) return isoMatch[1];
  const memMatch = /^acp-([A-Za-z0-9._-]+)$/.exec(base);
  return memMatch ? memMatch[1] : null;
}

function recordKey(record) {
  if (record.entryId) return `${record.file || ""}:${record.entryId}`;
  return recordFingerprint(record);
}

// RPC events do not carry the JSONL wrapper entry id. Use the same semantic
// identity when the record is later read from disk so live usage is not counted
// twice during the short window before the session file is flushed.
function recordFingerprint(record) {
  const u = record.usage || {};
  const cost = u.cost || {};
  const sourceIdentity = record.sourceType === "compaction" || record.sourceType === "branchSummary"
    ? `${record.summaryFingerprint || textFingerprint(record.summary)}\u001f${record.tokensBefore || 0}`
    : record.timestamp || 0;
  return [
    record.file || "",
    sourceIdentity,
    record.sourceType || "",
    u.input || 0,
    u.output || 0,
    u.cacheRead || 0,
    u.cacheWrite || 0,
    u.totalTokens || 0,
    cost.total || 0,
  ].join("|");
}

function emptyTotals() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: 0,
    unpriced: 0,
    fastRequests: 0,
    fastTokens: 0,
    fastCost: 0,
    unknownMode: 0,
    requests: 0,
    success: 0,
    firstTokenMs: 0,
    firstTokenSamples: 0,
    totalDurationMs: 0,
    totalDurationSamples: 0,
    tpsOutputTokens: 0,
    tpsDurationMs: 0,
    tpsSamples: 0,
    peakTokensPerSecond: null,
    overallTpsOutputTokens: 0,
    overallTpsDurationMs: 0,
    overallTpsSamples: 0,
    peakOverallTokensPerSecond: null,
  };
}

function addUsage(target, usage, firstTokenMs, totalDurationMs, success, quote) {
  const u = quote ? usage : usageShape(usage);
  if (quote?.source === "missing") target.unpriced += 1;
  const mode = quote?.mode || serviceMode(u.serviceTier);
  if (mode === "fast") {
    target.fastRequests += 1;
    target.fastTokens += u.totalTokens;
    target.fastCost += u.cost.total;
  }
  if (mode === "unknown") target.unknownMode += 1;
  target.input += u.input;
  target.output += u.output;
  target.cacheRead += u.cacheRead;
  target.cacheWrite += u.cacheWrite;
  target.total += u.totalTokens;
  target.cost += u.cost.total;
  target.requests += 1;
  if (success) target.success += 1;
  const first = optionalDuration(firstTokenMs);
  if (first != null) {
    target.firstTokenMs += first;
    target.firstTokenSamples += 1;
  }
  const total = optionalDuration(totalDurationMs);
  if (total != null) {
    target.totalDurationMs += total;
    target.totalDurationSamples += 1;
  }
  const genTps = calculateTokensPerSecond(u.output, first, total);
  if (genTps != null) {
    target.tpsOutputTokens += u.output;
    target.tpsDurationMs += total - first;
    target.tpsSamples += 1;
    if (target.peakTokensPerSecond == null || genTps > target.peakTokensPerSecond) {
      target.peakTokensPerSecond = genTps;
    }
  }
  const overallTps = calculateOverallTokensPerSecond(u.output, total);
  if (overallTps != null) {
    target.overallTpsOutputTokens += u.output;
    target.overallTpsDurationMs += total;
    target.overallTpsSamples += 1;
    if (target.peakOverallTokensPerSecond == null || overallTps > target.peakOverallTokensPerSecond) {
      target.peakOverallTokensPerSecond = overallTps;
    }
  }
}

function medianNumber(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function longestConsecutiveDays(dayIndices) {
  if (!dayIndices.size) return 0;
  const sorted = [...dayIndices].sort((a, b) => a - b);
  let longest = 1;
  let current = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] + 1) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 1;
    }
  }
  return longest;
}

function finalizeTotals(total) {
  const billableInput = total.input + total.cacheRead + total.cacheWrite;
  const avgFirstTokenMs = total.firstTokenSamples ? total.firstTokenMs / total.firstTokenSamples : null;
  const avgTotalDurationMs = total.totalDurationSamples ? total.totalDurationMs / total.totalDurationSamples : null;
  const avgTokensPerSecond = total.tpsDurationMs > 0
    ? (total.tpsOutputTokens * 1000) / total.tpsDurationMs
    : null;
  const avgOverallTokensPerSecond = total.overallTpsDurationMs > 0
    ? (total.overallTpsOutputTokens * 1000) / total.overallTpsDurationMs
    : null;
  return {
    input: total.input,
    output: total.output,
    cacheRead: total.cacheRead,
    cacheWrite: total.cacheWrite,
    total: total.total,
    cost: total.cost,
    unpriced: total.unpriced,
    fastRequests: total.fastRequests,
    fastTokens: total.fastTokens,
    fastCost: total.fastCost,
    unknownMode: total.unknownMode,
    requests: total.requests,
    success: total.success,
    successRate: total.requests ? (total.success / total.requests) * 100 : 0,
    cacheRate: billableInput ? (total.cacheRead / billableInput) * 100 : 0,
    firstTokenSamples: total.firstTokenSamples,
    totalDurationSamples: total.totalDurationSamples,
    avgFirstTokenMs,
    avgTotalDurationMs,
    tpsSamples: total.tpsSamples,
    tpsOutputTokens: total.tpsOutputTokens,
    tpsDurationMs: total.tpsDurationMs,
    avgTokensPerSecond,
    peakTokensPerSecond: total.peakTokensPerSecond,
    overallTpsSamples: total.overallTpsSamples,
    overallTpsOutputTokens: total.overallTpsOutputTokens,
    overallTpsDurationMs: total.overallTpsDurationMs,
    avgOverallTokensPerSecond,
    peakOverallTokensPerSecond: total.peakOverallTokensPerSecond,
    // Keep the original field as a total-duration compatibility alias.
    avgLatencyMs: avgTotalDurationMs == null ? 0 : avgTotalDurationMs,
  };
}

function modelKey(provider, model) {
  return `${provider || "unknown"}/${model || "unknown"}`;
}

function inferProviderModel(timeline, at, explicitProvider, explicitModel) {
  if (explicitProvider || explicitModel) {
    return { provider: explicitProvider || "unknown", model: explicitModel || "unknown" };
  }
  let found = null;
  for (const change of timeline) {
    if (change.timestamp <= at) found = change;
    else break;
  }
  return found
    ? { provider: found.provider || "unknown", model: found.model || "unknown" }
    : { provider: "unknown", model: "unknown" };
}

function inferThinkingLevel(timeline, at, explicitLevel) {
  const explicit = normalizeThinkingLevel(explicitLevel);
  if (explicit) return explicit;
  let found = null;
  for (const change of timeline) {
    if (change.timestamp <= at) found = change;
    else break;
  }
  return found ? normalizeThinkingLevel(found.level) : null;
}

function buildRecord({ file, cwd, entryId, timestamp, provider, model, usage, sourceType, success, status, stopReason, firstTokenMs, totalDurationMs, latencyMs, sessionName, summary, tokensBefore, thinkingLevel }) {
  const u = usageShape(usage);
  const first = optionalDuration(firstTokenMs);
  const total = optionalDuration(totalDurationMs === undefined ? latencyMs : totalDurationMs);
  return {
    id: recordKey({ file, entryId, timestamp, provider, model, usage: u, sourceType, summary, tokensBefore }),
    entryId: entryId || null,
    file,
    cwd: cwd || null,
    sessionName: sessionName || null,
    thinkingLevel: normalizeThinkingLevel(thinkingLevel),
    timestamp,
    provider: provider || "unknown",
    model: model || "unknown",
    sourceType,
    sourceLabel: sourceLabel(sourceType),
    summary: summary || null,
    summaryFingerprint: summary ? textFingerprint(summary) : null,
    tokensBefore: finiteNumber(tokensBefore),
    usage: u,
    status: status || (success ? 200 : 500),
    success: !!success,
    stopReason: stopReason || null,
    firstTokenMs: first,
    totalDurationMs: total,
    tokensPerSecond: calculateTokensPerSecond(u.output, first, total),
    latencyMs: total == null ? 0 : total,
  };
}

const NATIVE_SOURCE_TYPES = new Set(["assistant", "tool", "compaction", "branchSummary", "usage"]);
const NATIVE_RECORD_FIELDS = [
  "entryId", "timestamp", "provider", "model", "usage", "sourceType", "success", "status",
  "stopReason", "firstTokenMs", "totalDurationMs", "summary", "tokensBefore",
];

// Native parsing deliberately stops before pricing and compact-record identity.
// Rebuilding records here keeps the JS and Rust paths on the same dedupe/query contract.
function nativeSessionToParsed(session, file) {
  if (!session || session.file !== file || !Array.isArray(session.records) ||
    !Object.prototype.hasOwnProperty.call(session, "cwd") ||
    !Object.prototype.hasOwnProperty.call(session, "sessionName") ||
    (session.cwd != null && typeof session.cwd !== "string") ||
    (session.sessionName != null && typeof session.sessionName !== "string")) return null;
  const cwd = session.cwd || null;
  const sessionName = session.sessionName || null;
  const acpSessionId = normalizeAcpSessionId(session.acpSessionId);
  const records = [];
  for (const raw of session.records) {
    if (!raw || typeof raw !== "object" || NATIVE_RECORD_FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(raw, field))) return null;
    if (!NATIVE_SOURCE_TYPES.has(raw.sourceType) || typeof raw.provider !== "string" || typeof raw.model !== "string") return null;
    if (typeof raw.timestamp !== "number" || !Number.isFinite(raw.timestamp)) return null;
    if (!raw.usage || typeof raw.usage !== "object" || Array.isArray(raw.usage)) return null;
    if (typeof raw.success !== "boolean" || typeof raw.status !== "number" || !Number.isFinite(raw.status)) return null;
    const firstTokenMs = raw.firstTokenMs == null ? null : Number(raw.firstTokenMs);
    const totalDurationMs = raw.totalDurationMs == null ? null : Number(raw.totalDurationMs);
    if ((firstTokenMs != null && !Number.isFinite(firstTokenMs)) ||
      (totalDurationMs != null && !Number.isFinite(totalDurationMs))) return null;
    records.push(buildRecord({
      file,
      cwd,
      sessionName,
      entryId: raw.entryId,
      timestamp: raw.timestamp,
      provider: raw.provider,
      model: raw.model,
      usage: raw.usage,
      sourceType: raw.sourceType,
      success: raw.success,
      status: raw.status,
      stopReason: raw.stopReason,
      firstTokenMs,
      totalDurationMs,
      summary: raw.summary,
      tokensBefore: raw.tokensBefore,
      // Native 解析器可能尚无 thinkingLevel（旧二进制兼容）：缺失即 null。
      thinkingLevel: raw.thinkingLevel,
    }));
  }
  return { file, cwd, sessionName, ...(acpSessionId ? { acpSessionId } : {}), records };
}

function createSessionParser(file) {
  return {
    file,
    cwd: null,
    sessionName: null,
    isAcp: false,
    acpSessionId: null,
    acpTurnStartedAt: 0,
    lastEventAt: 0,
    timeline: [],
    thinkingTimeline: [],
    records: [],
  };
}

function parseSessionLine(parser, raw) {
  if (!raw || !raw.trim()) return;
  // 快路径：完整闭合且超长、不含 usage 字段的 toolResult 消息只需更新 lastEventAt，无需整行 JSON.parse。
  if (raw.length > 4096 && !raw.includes('"usage"')) {
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.endsWith("}")) {
      const head = raw.slice(0, 512);
      if (/"type"\s*:\s*"message"/.test(head) && /"role"\s*:\s*"toolResult"/.test(head)) {
        let maxTs = parser.lastEventAt;
        // 仅从外层头部（"message": 键前）与尾部闭合处读取外层 timestamp，避免被工具输出/details 里的任意 timestamp 污染。
        const msgKey = /"message"\s*:/.exec(head);
        const outerHead = msgKey ? head.slice(0, msgKey.index) : head;
        const headMatch = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/.exec(outerHead);
        if (headMatch) {
          const ts = timestampMs(headMatch[1] !== undefined ? headMatch[1] : Number(headMatch[2]));
          if (ts > maxTs) maxTs = ts;
        }
        const tail = trimmedEnd.slice(-128);
        const tailMatch = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))\s*\}\s*\}?$/.exec(tail);
        if (tailMatch) {
          const ts = timestampMs(tailMatch[1] !== undefined ? tailMatch[1] : Number(tailMatch[2]));
          if (ts > maxTs) maxTs = ts;
        }
        parser.lastEventAt = maxTs;
        return;
      }
    }
  }
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return;
  }
  if (!entry || typeof entry !== "object") return;
  if (entry.type === "session") {
    parser.cwd = entry.cwd || parser.cwd;
    if (entry.acp && entry.acp.backend === GOOGLE) {
      parser.isAcp = true;
      parser.acpSessionId = normalizeAcpSessionId(entry.acp.sessionId) || parser.acpSessionId;
    }
    return;
  }
  const entryAt = timestampMs(entry.timestamp);
  const previousEventAt = parser.lastEventAt;
  if (entry.type === "session_info") {
    if (entry.name) parser.sessionName = entry.name;
    return;
  }
  if (entry.type === "model_change") {
    parser.timeline.push({
      timestamp: entryAt,
      provider: entry.provider || "unknown",
      model: entry.modelId || entry.model || "unknown",
    });
    return;
  }
  if (entry.type === "thinking_level_change") {
    const level = normalizeThinkingLevel(entry.thinkingLevel);
    if (level && entryAt > 0) parser.thinkingTimeline.push({ timestamp: entryAt, level });
    return;
  }
  if (entry.type === "usage" && entry.usage) {
    const at = entryAt || parser.lastEventAt;
    const identity = inferProviderModel(parser.timeline, at, entry.provider, entry.model);
    const stopReason = typeof entry.stopReason === "string" && entry.stopReason.trim() ? entry.stopReason.trim() : "stop";
    const success = stopReason !== "error" && stopReason !== "aborted";
    parser.records.push(buildRecord({ file: parser.file, cwd: parser.cwd, sessionName: parser.sessionName,
      entryId: entry.id, timestamp: at, ...identity, usage: entry.usage, sourceType: "usage",
      summary: entry.kind || "usage", success, stopReason,
      firstTokenMs: optionalDuration(entry.firstTokenMs),
      totalDurationMs: optionalDuration(entry.totalDurationMs),
      thinkingLevel: inferThinkingLevel(parser.thinkingTimeline, at, entry.thinkingLevel) }));
    return;
  }
  if (entry.type === "message") {
    const message = entry.message || {};
    const at = timestampMs(message.timestamp) || entryAt || parser.lastEventAt;
    const completedAt = entryAt || at;
    parser.lastEventAt = Math.max(parser.lastEventAt, at, completedAt);
    if (message.role === "user") {
      if (at > 0) parser.acpTurnStartedAt = at;
      return;
    }
    if (message.role === "assistant" && message.usage) {
      const identity = inferProviderModel(parser.timeline, at, message.provider, message.model);
      const acpTiming = message.acpTiming && typeof message.acpTiming === "object" ? message.acpTiming : null;
      const isAcpRecord = parser.isAcp || identity.provider === "antigravity-acp";
      const firstTokenMs = optionalDuration(acpTiming && acpTiming.firstTokenMs);
      let totalDurationMs = optionalDuration(acpTiming && acpTiming.totalDurationMs);
      if (totalDurationMs == null) {
        if (isAcpRecord && parser.acpTurnStartedAt > 0 && entryAt && entryAt >= parser.acpTurnStartedAt) {
          totalDurationMs = entryAt - parser.acpTurnStartedAt;
        } else if (entryAt && entryAt >= at) {
          totalDurationMs = entryAt - at;
        }
      }
      parser.records.push(
        buildRecord({
          file: parser.file,
          cwd: parser.cwd,
          sessionName: parser.sessionName,
          entryId: entry.id,
          timestamp: at,
          provider: identity.provider,
          model: identity.model,
          usage: message.usage,
          sourceType: "assistant",
          success: message.stopReason !== "error" && message.stopReason !== "aborted",
          stopReason: message.stopReason,
          firstTokenMs,
          totalDurationMs,
          thinkingLevel: inferThinkingLevel(parser.thinkingTimeline, at, message.thinkingLevel),
        })
      );
      return;
    }
    if (message.role === "toolResult" && message.usage) {
      const identity = message.toolName === "codemode" && message.nestedCalls
        ? { provider: "nested-models", model: "mixed" }
        : inferProviderModel(parser.timeline, at, message.provider || message.details?.providerId, message.model || message.details?.modelId);
      parser.records.push(
        buildRecord({
          file: parser.file,
          cwd: parser.cwd,
          sessionName: parser.sessionName,
          entryId: entry.id,
          timestamp: at,
          provider: identity.provider,
          model: identity.model,
          usage: message.usage,
          sourceType: "tool",
          success: !message.isError,
          stopReason: message.isError ? "error" : "stop",
          totalDurationMs: previousEventAt && completedAt >= previousEventAt ? completedAt - previousEventAt : null,
          thinkingLevel: inferThinkingLevel(parser.thinkingTimeline, at, message.thinkingLevel),
        })
      );
    }
    return;
  }
  if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
    const at = entryAt || parser.lastEventAt;
    const identity = inferProviderModel(parser.timeline, at, entry.provider, entry.model || entry.modelId);
    parser.records.push(
      buildRecord({
        file: parser.file,
        cwd: parser.cwd,
        sessionName: parser.sessionName,
        entryId: entry.id,
        timestamp: at,
        provider: identity.provider,
        model: identity.model,
        usage: entry.usage,
        sourceType: entry.type === "compaction" ? "compaction" : "branchSummary",
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        success: true,
        stopReason: "stop",
        thinkingLevel: inferThinkingLevel(parser.thinkingTimeline, at, entry.thinkingLevel),
      })
    );
    parser.lastEventAt = Math.max(parser.lastEventAt, at);
  }
}

function finishSessionParser(parser) {
  for (const record of parser.records) {
    record.cwd = parser.cwd || record.cwd || null;
    record.sessionName = parser.sessionName || record.sessionName || null;
  }
  return {
    file: parser.file,
    cwd: parser.cwd,
    sessionName: parser.sessionName,
    ...(parser.acpSessionId ? { acpSessionId: parser.acpSessionId } : {}),
    records: parser.records,
  };
}

function parseSessionLines(lines, file) {
  const parser = createSessionParser(file);
  for (const line of lines) parseSessionLine(parser, line);
  return finishSessionParser(parser);
}

async function parseSessionFile(file) {
  const parser = createSessionParser(file);
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) parseSessionLine(parser, line);
  } finally {
    rl.close();
    stream.destroy();
  }
  return finishSessionParser(parser);
}

function aggregateRecords(records, filters = {}) {
  const from = filters.from == null ? 0 : timestampMs(filters.from);
  const to = filters.to == null ? Number.MAX_SAFE_INTEGER : timestampMs(filters.to) || Number.MAX_SAFE_INTEGER;
  const providerFilter = filters.provider && filters.provider !== "all" ? String(filters.provider) : null;
  const modelFilter = filters.model && filters.model !== "all" ? String(filters.model) : null;
  const filtered = records
    .filter((record) => record.timestamp >= from && record.timestamp <= to)
    .filter((record) => !providerFilter || record.provider === providerFilter)
    .filter((record) => !modelFilter || modelKey(record.provider, record.model) === modelFilter || record.model === modelFilter);

  const total = emptyTotals();
  const providers = new Map();
  const models = new Map();
  for (const record of filtered) {
    addUsage(total, record.usage, record.firstTokenMs, record.totalDurationMs, record.success);
    if (!providers.has(record.provider)) providers.set(record.provider, { provider: record.provider, ...emptyTotals() });
    if (!models.has(modelKey(record.provider, record.model))) {
      models.set(modelKey(record.provider, record.model), {
        provider: record.provider,
        model: record.model,
        ...emptyTotals(),
      });
    }
    addUsage(providers.get(record.provider), record.usage, record.firstTokenMs, record.totalDurationMs, record.success);
    addUsage(models.get(modelKey(record.provider, record.model)), record.usage, record.firstTokenMs, record.totalDurationMs, record.success);
  }

  const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), MAX_REQUESTS);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  const includeRequests = filters.includeRequests !== false;
  return {
    range: { from, to },
    summary: finalizeTotals(total),
    providers: [...providers.entries()]
      .map(([provider, item]) => ({ ...finalizeTotals(item), provider }))
      .sort((a, b) => b.total - a.total),
    models: [...models.values()]
      .map((item) => ({ ...finalizeTotals(item), provider: item.provider, model: item.model }))
      .sort((a, b) => b.total - a.total),
    requests: includeRequests
      ? filtered.slice().sort((a, b) => b.timestamp - a.timestamp).slice(offset, offset + limit)
      : [],
    totalRequests: filtered.length,
    generatedAt: Date.now(),
  };
}

class UsageStore {
  constructor({ getRoot, getProviderName, getModelPricing, getCurrentProviders, nativeParser, nativeMinBytes, agentRoots } = {}) {
    this.sources = new AgentUsageSources(agentRoots);
    this.getRoot = getRoot || (() => "");
    this.getProviderName = getProviderName || ((provider) => provider);
    this.getCurrentProviders = getCurrentProviders || (() => null);
    this.getModelPricing = getModelPricing || (() => null);
    this.nativeParser = nativeParser === undefined ? parseSessionFilesNative : nativeParser;
    this.nativeMinBytes = nativeMinBytes === undefined
      ? (nativeParser === undefined ? DEFAULT_NATIVE_MIN_BYTES : 0)
      : Math.max(0, Number(nativeMinBytes) || 0);
    this.nativeDisabled = false;
    this.cache = new Map();
    this.live = new Map();
    this.lastIdentity = new Map();
    this.pendingAssistant = new Map();
    this.timings = new Map();
    this.timingStat = null;
    this.timingWrite = Promise.resolve();
    this.timingLoadPromise = null;
    this.scanPromise = null;
  }

  invalidate(file) {
    if (file) this.cache.delete(file);
  }

  timingFile() {
    const root = this.getRoot();
    return root ? path.join(root, TIMING_FILE_NAME) : "";
  }

  rememberTiming(record) {
    const key = recordFingerprint(record);
    const timing = {
      version: TIMING_SCHEMA_VERSION,
      key,
      firstTokenMs: optionalDuration(record.firstTokenMs),
      totalDurationMs: optionalDuration(record.totalDurationMs),
      ...(record.provider === "antigravity-acp" ? { acpTiming: ACP_TIMING_VERSION } : {}),
      recordedAt: Date.now(),
    };
    if (timing.firstTokenMs == null && timing.totalDurationMs == null) return;
    this.timings.set(key, timing);
    const file = this.timingFile();
    if (!file) return;
    this.timingWrite = this.timingWrite
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.appendFile(file, `${JSON.stringify(timing)}\n`, "utf8");
        this.timingStat = null;
      })
      .catch(() => {});
  }

  async loadTimings() {
    if (this.timingLoadPromise) return this.timingLoadPromise;
    this.timingLoadPromise = (async () => {
      await this.timingWrite;
      const file = this.timingFile();
      if (!file) return;
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        return;
      }
      if (this.timingStat && this.timingStat.file === file && this.timingStat.mtimeMs === stat.mtimeMs && this.timingStat.size === stat.size) return;
      let text;
      try {
        text = await fsp.readFile(file, "utf8");
      } catch {
        return;
      }
      const loaded = new Map();
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const timing = JSON.parse(line);
          if (timing && timing.key) {
            const totalDurationMs = optionalDuration(timing.totalDurationMs);
            loaded.set(timing.key, {
              ...timing,
              firstTokenMs: timing.version === TIMING_SCHEMA_VERSION ? optionalDuration(timing.firstTokenMs) : null,
              totalDurationMs,
            });
          }
        } catch {
          // A partial final line can be left by an interrupted process; ignore it.
        }
      }
      for (const [key, timing] of this.timings) if (!loaded.has(key)) loaded.set(key, timing);
      this.timings = loaded;
      this.timingStat = { file, mtimeMs: stat.mtimeMs, size: stat.size };
    })().finally(() => {
      this.timingLoadPromise = null;
    });
    return this.timingLoadPromise;
  }

  withPersistedTiming(record) {
    const rawTiming = this.timings.get(recordFingerprint(record));
    if (!isUsablePersistedTiming(record.provider, rawTiming)) return record;
    const firstTokenMs = optionalDuration(record.firstTokenMs) ?? optionalDuration(rawTiming.firstTokenMs);
    const totalDurationMs = optionalDuration(record.totalDurationMs) ?? optionalDuration(rawTiming.totalDurationMs);
    return {
      ...record,
      firstTokenMs,
      totalDurationMs,
      tokensPerSecond: calculateTokensPerSecond(record.usage && record.usage.output, firstTokenMs, totalDurationMs),
      latencyMs: totalDurationMs == null ? 0 : totalDurationMs,
    };
  }

  observeEvent(file, event) {
    if (!file || !event) return;
    const observedAt = optionalDuration(event.observedAt) ?? Date.now();
    const message = event.message;
    const clearProvisional = (turnId) => {
      if (!turnId) return;
      const map = this.live.get(file);
      if (!map) return;
      map.delete(`${file}:acp-live:${turnId}`);
      if (!map.size) this.live.delete(file);
    };
    if (event.type === "acp_usage_clear") {
      clearProvisional(event.turnId);
      return;
    }
    if (event.replacesTurnId) {
      clearProvisional(event.replacesTurnId);
    }
    if (event.type === "message_start" && message && message.role === "assistant") {
      this.pendingAssistant.set(file, {
        startedAt: timestampMs(message.timestamp) || observedAt,
        // Pi emits message_start after the provider response headers arrive.
        firstResponseAt: observedAt,
      });
      return;
    }

    let record = null;
    const known = this.lastIdentity.get(file) || {};
    const thinkingLevel = normalizeThinkingLevel(event.thinkingLevel)
      || normalizeThinkingLevel(event.message && event.message.thinkingLevel)
      || normalizeThinkingLevel(event.entry && event.entry.thinkingLevel)
      || normalizeThinkingLevel(known.thinkingLevel);
    if (event.type === "acp_usage_progress" && event.turnId && event.usage) {
      const at = timestampMs(event.timestamp) || observedAt;
      const provider = event.provider || known.provider || "antigravity-acp";
      const model = event.model || known.model || "unknown";
      this.lastIdentity.set(file, { provider, model, thinkingLevel });
      const provisional = buildRecord({
        file,
        cwd: event.cwd,
        entryId: `acp-live:${event.turnId}`,
        timestamp: at,
        provider,
        model,
        usage: event.usage,
        sourceType: "assistant",
        success: true,
        stopReason: "streaming",
        firstTokenMs: optionalDuration(event.firstTokenMs),
        totalDurationMs: optionalDuration(event.totalDurationMs) ?? Math.max(0, observedAt - at),
        thinkingLevel,
      });
      if (!this.live.has(file)) this.live.set(file, new Map());
      this.live.get(file).set(provisional.id, provisional);
      return;
    }
    if (event.type === "entry_appended" && event.entry?.type === "usage" && event.entry.usage) {
      const entry = event.entry;
      const stopReason = typeof entry.stopReason === "string" && entry.stopReason.trim() ? entry.stopReason.trim() : "stop";
      const success = stopReason !== "error" && stopReason !== "aborted";
      record = buildRecord({ file, cwd: event.cwd, entryId: entry.id, timestamp: timestampMs(entry.timestamp) || observedAt,
        provider: entry.provider || known.provider, model: entry.model || known.model, usage: entry.usage, sourceType: "usage",
        summary: entry.kind || "usage", success, stopReason,
        firstTokenMs: optionalDuration(event.firstTokenMs ?? entry.firstTokenMs),
        totalDurationMs: optionalDuration(event.totalDurationMs ?? entry.totalDurationMs),
        thinkingLevel });
    } else if (event.type === "message_end" && message && message.usage) {
      const at = timestampMs(message.timestamp) || observedAt;
      const mixed = message.role === "toolResult" && message.toolName === "codemode" && message.nestedCalls;
      const provider = mixed ? "nested-models" : message.provider || (message.role === "toolResult" && message.details?.providerId) || known.provider;
      const model = mixed ? "mixed" : message.model || (message.role === "toolResult" && message.details?.modelId) || known.model;
      if (message.role === "assistant" && (provider || model)) this.lastIdentity.set(file, { provider: provider || "unknown", model: model || "unknown", thinkingLevel });
      const pending = message.role === "assistant" ? this.pendingAssistant.get(file) : null;
      const matchingPending = pending && pending.startedAt === at ? pending : null;
      const explicitFirstTokenMs = optionalDuration(event.firstTokenMs ?? (message.acpTiming && message.acpTiming.firstTokenMs));
      const explicitTotalDurationMs = optionalDuration(event.totalDurationMs ?? (message.acpTiming && message.acpTiming.totalDurationMs));
      const firstTokenMs = explicitFirstTokenMs ?? (matchingPending ? matchingPending.firstResponseAt - at : null);
      if (message.role === "assistant") this.pendingAssistant.delete(file);
      record = buildRecord({
        file,
        cwd: event.cwd,
        entryId: message.id,
        timestamp: at,
        provider,
        model,
        usage: message.usage,
        sourceType: message.role === "toolResult" ? "tool" : "assistant",
        success: message.role === "toolResult" ? !message.isError : message.stopReason !== "error" && message.stopReason !== "aborted",
        stopReason: message.stopReason,
        firstTokenMs,
        totalDurationMs: explicitTotalDurationMs ?? (message.role === "assistant" ? observedAt - at : event.durationMs),
        thinkingLevel,
      });
    } else if (event.type === "compaction_end" && event.result && event.result.usage) {
      const provider = event.result.provider || known.provider;
      const model = event.result.model || known.model;
      record = buildRecord({
        file,
        cwd: event.cwd,
        timestamp: observedAt,
        provider,
        model,
        usage: event.result.usage,
        sourceType: "compaction",
        summary: event.result.summary,
        tokensBefore: event.result.tokensBefore,
        success: !event.aborted,
        stopReason: event.aborted ? "aborted" : "stop",
        thinkingLevel,
      });
    } else if (event.type === "session_tree" && event.summaryEntry && event.summaryEntry.usage) {
      // 分支摘要：pi 通过 session_tree 事件带出 branch_summary 条目
      const entry = event.summaryEntry;
      const provider = entry.provider || known.provider;
      const model = entry.model || entry.modelId || known.model;
      record = buildRecord({
        file,
        cwd: event.cwd,
        entryId: entry.id,
        timestamp: timestampMs(entry.timestamp) || observedAt,
        provider,
        model,
        usage: entry.usage,
        sourceType: "branchSummary",
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        success: true,
        stopReason: "stop",
        thinkingLevel,
      });
    }
    if (!record) return;
    this.invalidate(file);
    if (!this.live.has(file)) this.live.set(file, new Map());
    this.live.get(file).set(record.id, record);
    if (record.sourceType === "assistant" || (record.sourceType === "usage" && (record.firstTokenMs != null || record.totalDurationMs != null))) {
      this.rememberTiming(record);
    }
  }

  async scan() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = (async () => {
      const files = await findSessionFiles(this.getRoot());
      const seen = new Set(files);
      for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
      for (const file of this.lastIdentity.keys()) if (!seen.has(file) && !this.live.has(file)) this.lastIdentity.delete(file);
      for (const file of this.pendingAssistant.keys()) if (!seen.has(file) && !this.live.has(file)) this.pendingAssistant.delete(file);
      const states = await mapConcurrent(files, async (file) => {
        let stat;
        try {
          stat = await fsp.stat(file);
        } catch {
          return null;
        }
        const hit = this.cache.get(file);
        return {
          file,
          stat,
          cached: hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size ? hit.data : null,
        };
      });
      const misses = states.filter((state) => state && !state.cached);
      let nativeSessions = new Map();
      const missBytes = misses.reduce((total, state) => total + state.stat.size, 0);
      // ponytail: one-shot JSON IPC has a fixed serialization cost; use it for 64 MiB+ batches until a persistent/compact worker exists.
      const nativeMisses = missBytes >= this.nativeMinBytes ? misses : [];
      if (nativeMisses.length && this.nativeParser && !this.nativeDisabled) {
        try {
          const result = await this.nativeParser(nativeMisses.map((state) => state.file));
          if (result instanceof Map) nativeSessions = result;
          else this.nativeDisabled = true;
        } catch {
          // A native worker is an optimization only. The JS parser remains authoritative.
          this.nativeDisabled = true;
        }
      }

      const entries = await mapConcurrent(states, async (state) => {
        if (!state) return null;
        if (state.cached) return state.cached;
        let data = nativeSessionToParsed(nativeSessions.get(state.file), state.file);
        if (!data) {
          try {
            data = await parseSessionFile(state.file);
          } catch {
            return null;
          }
        }
        const compact = compactSession(data);
        this.cache.set(state.file, { mtimeMs: state.stat.mtimeMs, size: state.stat.size, data: compact });
        return compact;
      });
      return entries.filter(Boolean);
    })().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  /**
   * 会话级最近缓存命中统计：compaction 前估算将丢失的缓存折扣。
   * 返回最近 5 条请求的 cacheRate 与成本；无数据返回 null。
   */
  async sessionCacheStats(file) {
    if (!file) return null;
    const [sessions] = await Promise.all([this.scan(), this.loadTimings()]);
    const session = sessions.find((s) => s.file === file);
    const rows = [];
    if (session) {
      for (const item of session.records) {
        rows.push({ timestamp: item[COMPACT.TIMESTAMP], usage: expandCachedRecord(item, session).usage });
      }
    }
    for (const record of this.live.get(file)?.values() ?? []) {
      rows.push({ timestamp: record.timestamp, usage: record.usage });
    }
    rows.sort((a, b) => b.timestamp - a.timestamp);
    const recent = rows.slice(0, 5).filter((r) => (r.usage.input || 0) + (r.usage.cacheRead || 0) > 0);
    if (!recent.length) return null;
    let cacheRead = 0;
    let input = 0;
    let costTotal = 0;
    for (const r of recent) {
      cacheRead += r.usage.cacheRead || 0;
      input += r.usage.input || 0;
      costTotal += (r.usage.cost && r.usage.cost.total) || 0;
    }
    const base = input + cacheRead;
    return {
      cacheRate: base > 0 ? cacheRead / base : 0,
      cacheRead,
      input,
      costTotal,
      requests: recent.length,
    };
  }

  async query(filters = {}) {
    const [sessions, external] = await Promise.all([this.scan(), this.sources.scan(), this.loadTimings()]);
    const from = filters.from == null ? 0 : timestampMs(filters.from);
    const to = filters.to == null ? Number.MAX_SAFE_INTEGER : timestampMs(filters.to) || Number.MAX_SAFE_INTEGER;
    const providerFilter = filters.provider && filters.provider !== "all" ? String(filters.provider) : null;
    const modelFilter = filters.model && filters.model !== "all" ? String(filters.model) : null;
    const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), MAX_REQUESTS);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    const includeRequests = filters.includeRequests !== false;

    const scannedKeys = new Set();
    const historicalFingerprints = new Set();
    const providers = new Set();
    const models = new Set();
    const total = emptyTotals();
    const providerTotals = new Map();
    const modelTotals = new Map();
    const requestRefs = [];
    const pricingByModel = new Map();
    // Dashboard-only rates are final per-tier prices, never applied to the provider or sent upstream.
    const overrides = new Map();
    if (Array.isArray(filters.rates)) {
      for (const row of filters.rates) {
        const rates = normalizePricing(row?.rates);
        if (rates && typeof row.provider === "string" && typeof row.model === "string") {
          overrides.set(JSON.stringify([row.provider, row.model, row.mode, !!row.longContext]), rates);
        }
      }
    }

    const pricingFor = (provider, model) => {
      const key = modelKey(provider, model);
      if (!pricingByModel.has(key)) {
        let pricing = null;
        try {
          pricing = normalizePricing(this.getModelPricing(provider, model));
        } catch {
          // A malformed or temporarily unavailable models.json must not break usage history.
        }
        pricingByModel.set(key, pricing);
      }
      return pricingByModel.get(key);
    };
    const agentFilter = filters.agent && filters.agent !== "all" ? filters.agent : null;
    const modeFilter = filters.mode && filters.mode !== "all" ? filters.mode : null;
    const agentTotals = new Map();
    const availableAgents = new Map();
    const modes = new Map();
    const prices = new Map();
    const trend = new Map();
    const sessionKeys = new Set();
    const activeDayIndices = new Set();
    const genTpsValues = [];
    const overallTpsValues = [];
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, requests: 0, cost: 0 }));
    const period = to - from < 26 * 3600000 ? "hour" : to - from < 62 * 86400000 ? "day" : "month";
    const group = (map, key, extra = {}) => {
      if (!map.has(key)) map.set(key, { ...extra, ...emptyTotals() });
      return map.get(key);
    };
    const track = (agent, provider, model, timestamp, usage, success, timing, ref) => {
      const inRange = timestamp >= from && timestamp <= to;
      if (!availableAgents.has(agent)) availableAgents.set(agent, 0);
      if (inRange) availableAgents.set(agent, availableAgents.get(agent) + 1);
      if (agentFilter && agent !== agentFilter) return;
      providers.add(provider);
      const key = modelKey(provider, model);
      models.add(key);
      if (!inRange || (providerFilter && provider !== providerFilter)
        || (modelFilter && modelFilter !== key && modelFilter !== model)
        || (modeFilter && modeFilter !== requestMode(provider, usage))) return;
      const quote = quoteUsage(usage, provider, model, pricingFor(provider, model), timestamp, overrides.size ? overrides : null);
      const priced = { ...usage, cost: quote.cost };
      const date = new Date(timestamp);
      const hour = date.getHours();
      const dayIndex = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
      activeDayIndices.add(dayIndex);
      const sessionKey = ref.session?.file || ref.record?.file;
      if (sessionKey) sessionKeys.add(sessionKey);
      hourly[hour].total += priced.totalTokens;
      hourly[hour].requests += 1;
      hourly[hour].cost += priced.cost.total;
      const genTps = calculateTokensPerSecond(priced.output, timing.firstTokenMs, timing.totalDurationMs);
      if (genTps != null) genTpsValues.push(genTps);
      const overallTps = calculateOverallTokensPerSecond(priced.output, timing.totalDurationMs);
      if (overallTps != null) overallTpsValues.push(overallTps);
      if (period === "hour") date.setMinutes(0, 0, 0);
      else {
        date.setHours(0, 0, 0, 0);
        if (period === "month") date.setDate(1);
      }
      const bucket = group(trend, date.getTime(), { timestamp: date.getTime() });
      const rateKey = JSON.stringify([provider, model, quote.mode, quote.source, quote.rates, quote.longContext]);
      const price = group(prices, rateKey, { provider, model, mode: quote.mode, source: quote.source,
        rates: quote.rates, multiplier: quote.multiplier, longContext: quote.longContext });
      for (const target of [total, group(agentTotals, agent), group(providerTotals, provider, { provider }),
        group(modelTotals, key, { provider, model }), group(modes, quote.mode), bucket, price]) {
        addUsage(target, priced, timing.firstTokenMs, timing.totalDurationMs, success, quote);
      }
      if (includeRequests) requestRefs.push({ timestamp, ...ref, agent, quote });
    };

    const mirroredAcpSessions = new Set();
    const rememberMirroredAcp = (sessionId, file) => {
      const normalized = normalizeAcpSessionId(sessionId);
      if (normalized) mirroredAcpSessions.add(normalized);
      const safe = safeAcpSessionId(normalized);
      if (safe) mirroredAcpSessions.add(safe);
      const fromFile = acpSessionIdFromPiFile(file);
      if (fromFile) mirroredAcpSessions.add(fromFile);
    };
    for (const session of sessions) {
      if ((this.live.has(session.file) && session.acpSessionId)
        || session.records.some((item) => item[COMPACT.PROVIDER] === GOOGLE)) {
        rememberMirroredAcp(session.acpSessionId, session.file);
      }
    }
    for (const [file, map] of this.live) {
      for (const rawRecord of map.values()) {
        if (rawRecord.provider === GOOGLE) {
          rememberMirroredAcp(rawRecord.acpSessionId, file);
          break;
        }
      }
    }

    const externalKeys = new Set();
    for (const session of [...sessions, ...external]) {
      const local = session.agent === "pi";
      if (!local && session.agent === "acp" && session.acpSessionId
        && (mirroredAcpSessions.has(session.acpSessionId)
          || mirroredAcpSessions.has(safeAcpSessionId(session.acpSessionId)))) {
        continue;
      }
      for (const item of session.records) {
        const provider = item[COMPACT.PROVIDER];
        // Codex writes its own rollout. Desktop mirrors preserve per-turn
        // metrics for chat, but the dashboard already imports native usage.
        if (local && provider === CODEX) continue;
        const model = item[COMPACT.MODEL];
        const timestamp = item[COMPACT.TIMESTAMP];
        if (local) {
          if (this.live.has(session.file)) {
            scannedKeys.add(compactRecordId(item, session.file));
            historicalFingerprints.add(compactRecordFingerprint(item, session.file));
          }
        } else {
          // Copied rollouts, archived sessions and Claude subagent files can
          // contain the same event. IDs are namespaced by agent.
          const id = session.agent + ":" + item[COMPACT.ENTRY_ID];
          if (externalKeys.has(id)) continue;
          externalKeys.add(id);
        }
        const agent = local && provider === "antigravity-acp" ? "acp" : session.agent;
        const timing = local ? compactTiming(item, session.file, this.timings)
          : { firstTokenMs: item[COMPACT.FIRST_TOKEN_MS], totalDurationMs: item[COMPACT.TOTAL_DURATION_MS] };
        track(agent, provider, model, timestamp, compactUsage(item), !!item[COMPACT.SUCCESS], timing, { item, session });
      }
    }

    for (const map of this.live.values()) {
      for (const rawRecord of map.values()) {
        if (rawRecord.provider === CODEX) continue;
        const record = this.withPersistedTiming(rawRecord);
        if (scannedKeys.has(record.id) || historicalFingerprints.has(recordFingerprint(record))) continue;
        track(record.provider === "antigravity-acp" ? "acp" : "pi", record.provider, record.model,
          record.timestamp, record.usage, record.success, record, { record });
      }
    }

    const providerNames = new Map();
    const providerName = (id) => {
      if (!providerNames.has(id)) providerNames.set(id, this.getProviderName(id) || id);
      return providerNames.get(id);
    };

    let requests = [];
    if (includeRequests) {
      requests = requestRefs
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(offset, offset + limit)
        .map((ref) => {
          const record = ref.record || this.withPersistedTiming(expandCachedRecord(ref.item, ref.session));
          const { cost, ...pricing } = ref.quote;
          return { ...record, agent: ref.agent, agentName: AGENTS[ref.agent], pricing,
            usage: { ...record.usage, cost }, providerName: providerName(record.provider) };
        });
      // 缓存骤降检测：同会话相邻请求中，命中率和缓存复用量都显著下降 → 标红。
      // （prefix cache 对前缀字节敏感：压缩、插入提醒、reasoning_content 回传都会触发。）
      markCacheDrops(requests);
    }

    const result = {
      range: { from, to },
      agents: [...agentTotals].map(([agent, item]) => ({ agent, name: AGENTS[agent], ...finalizeTotals(item) }))
        .sort((a, b) => b.total - a.total),
      modes: [...modes].map(([mode, item]) => ({ mode, ...finalizeTotals(item) })),
      prices: [...prices.values()].map((item) => ({
        provider: item.provider, providerName: providerName(item.provider), model: item.model, mode: item.mode,
        source: item.source, rates: item.rates, multiplier: item.multiplier, longContext: item.longContext,
        ...finalizeTotals(item),
      })).sort((a, b) => b.requests - a.requests),
      period,
      trend: [...trend.values()].map((item) => ({ timestamp: item.timestamp, ...finalizeTotals(item) }))
        .sort((a, b) => a.timestamp - b.timestamp),
      hourly,
      sourceErrors: this.sources.errors.map((id) => AGENTS[id]),
      summary: {
        ...finalizeTotals(total),
        sessions: sessionKeys.size,
        activeDays: activeDayIndices.size,
        longestStreakDays: longestConsecutiveDays(activeDayIndices),
        medianTokensPerSecond: medianNumber(genTpsValues),
        medianOverallTokensPerSecond: medianNumber(overallTpsValues),
      },
      providers: [...providerTotals.values()]
        .map((item) => ({ ...finalizeTotals(item), provider: item.provider, providerName: providerName(item.provider) }))
        .sort((a, b) => b.total - a.total),
      models: [...modelTotals.values()]
        .map((item) => ({
          ...finalizeTotals(item),
          provider: item.provider,
          model: item.model,
          providerName: providerName(item.provider),
        }))
        .sort((a, b) => b.total - a.total),
      requests,
      totalRequests: total.requests,
      generatedAt: Date.now(),
    };

    // A live event arrives before pi persists its JSONL entry. Once the scan
    // sees that entry, remove the in-memory copy so long-running windows do not
    // retain every historical request forever.
    for (const [file, map] of this.live) {
      for (const [id, record] of map) {
        if (scannedKeys.has(id) || historicalFingerprints.has(recordFingerprint(record))) map.delete(id);
      }
      if (!map.size) this.live.delete(file);
    }

    const currentProviders = this.getCurrentProviders();
    const providerIds = new Set([...providers, ...(!agentFilter || agentFilter === "pi" ? currentProviders || [] : [])]);
    result.filters = {
      agents: Object.entries(AGENTS).filter(([id]) => availableAgents.has(id) || id === "pi")
        .map(([id, name]) => ({ id, name, requests: availableAgents.get(id) || 0 })),
      providers: [...providerIds].filter(Boolean).sort().map((id) => ({ id, name: providerName(id) })),
      models: [...models].filter((key) => providerIds.has(key.split("/")[0])).sort().map((key) => {
        const [provider, ...rest] = key.split("/");
        return { id: key, provider, providerName: providerName(provider), model: rest.join("/") };
      }),
    };
    return result;
  }
}

module.exports = {
  UsageStore,
  DEFAULT_NATIVE_MIN_BYTES,
  aggregateRecords,
  parseSessionLines,
  parseSessionFile,
  buildRecord,
  nativeSessionToParsed,
  usageShape,
  repriceUsage,
  finalizeTotals,
  recordKey,
  recordFingerprint,
  calculateTokensPerSecond,
  calculateOverallTokensPerSecond,
  normalizeThinkingLevel,
  TIMING_FILE_NAME,
  TIMING_SCHEMA_VERSION,
};
