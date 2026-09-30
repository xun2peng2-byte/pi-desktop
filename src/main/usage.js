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
const { findCodexSessionFiles, parseCodexSessionFile } = require("./codex-usage");
const {
  COMPACT,
  addCompactUsage,
  calculateTokensPerSecond,
  compactRecordFingerprint,
  compactRecordId,
  compactSession,
  compactTiming,
  expandCachedRecord,
  finiteNumber,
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
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeKernelId(value) {
  return value === "pi" || value === "codex" || value === "dsh" ? value : null;
}

function normalizeThinkingLevel(value) {
  return typeof value === "string" && value.trim() ? value : null;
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
    requests: 0,
    success: 0,
    firstTokenMs: 0,
    firstTokenSamples: 0,
    totalDurationMs: 0,
    totalDurationSamples: 0,
    tpsOutputTokens: 0,
    tpsDurationMs: 0,
    tpsSamples: 0,
  };
}

function addUsage(target, usage, firstTokenMs, totalDurationMs, success) {
  const u = usageShape(usage);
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
  if (calculateTokensPerSecond(u.output, first, total) != null) {
    target.tpsOutputTokens += u.output;
    target.tpsDurationMs += total - first;
    target.tpsSamples += 1;
  }
}

function finalizeTotals(total) {
  const billableInput = total.input + total.cacheRead + total.cacheWrite;
  const avgFirstTokenMs = total.firstTokenSamples ? total.firstTokenMs / total.firstTokenSamples : null;
  const avgTotalDurationMs = total.totalDurationSamples ? total.totalDurationMs / total.totalDurationSamples : null;
  const avgTokensPerSecond = total.tpsDurationMs > 0
    ? (total.tpsOutputTokens * 1000) / total.tpsDurationMs
    : null;
  return {
    input: total.input,
    output: total.output,
    cacheRead: total.cacheRead,
    cacheWrite: total.cacheWrite,
    total: total.total,
    cost: total.cost,
    requests: total.requests,
    success: total.success,
    successRate: total.requests ? (total.success / total.requests) * 100 : 0,
    cacheRate: billableInput ? (total.cacheRead / billableInput) * 100 : 0,
    firstTokenSamples: total.firstTokenSamples,
    totalDurationSamples: total.totalDurationSamples,
    avgFirstTokenMs,
    avgTotalDurationMs,
    tpsSamples: total.tpsSamples,
    avgTokensPerSecond,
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

function buildRecord({ file, cwd, entryId, timestamp, provider, model, usage, sourceType, success, status, stopReason, firstTokenMs, totalDurationMs, latencyMs, sessionName, summary, tokensBefore, kernel, thinkingLevel }) {
  const u = usageShape(usage);
  const first = optionalDuration(firstTokenMs);
  const total = optionalDuration(totalDurationMs === undefined ? latencyMs : totalDurationMs);
  return {
    id: recordKey({ file, entryId, timestamp, provider, model, usage: u, sourceType, summary, tokensBefore }),
    entryId: entryId || null,
    file,
    cwd: cwd || null,
    sessionName: sessionName || null,
    kernel: normalizeKernelId(kernel),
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
      kernel: session.kernel,
      // Native 解析器可能尚无 thinkingLevel（旧二进制兼容）：缺失即 null。
      thinkingLevel: raw.thinkingLevel,
    }));
  }
  return { file, cwd, sessionName, kernel: normalizeKernelId(session.kernel), records };
}

// Codex channels use a virtual session key while the Codex CLI persists the
// same request in ~/.codex/sessions. This identity lets the live event fall
// away once its persisted token_count record is visible, even though the file
// names differ.
function codexUsageFingerprint(record) {
  const u = usageShape(record.usage);
  return [
    record.timestamp || 0,
    record.sourceType || "",
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    u.totalTokens,
  ].join("|");
}

function codexSessionToParsed(session, file) {
  if (!session || session.file !== file || session.kernel !== "codex" || !Array.isArray(session.records)) return null;
  const records = [];
  for (const raw of session.records) {
    if (!raw || typeof raw !== "object" ||
      typeof raw.entryId !== "string" || typeof raw.timestamp !== "number" || !Number.isFinite(raw.timestamp) ||
      typeof raw.provider !== "string" || typeof raw.model !== "string" || raw.sourceType !== "assistant" ||
      !raw.usage || typeof raw.usage !== "object" || Array.isArray(raw.usage)) return null;
    records.push(buildRecord({
      file,
      cwd: session.cwd,
      sessionName: session.sessionName,
      entryId: raw.entryId,
      timestamp: raw.timestamp,
      provider: raw.provider,
      model: raw.model,
      usage: raw.usage,
      sourceType: raw.sourceType,
      success: raw.success !== false,
      status: Number.isFinite(raw.status) ? raw.status : 200,
      stopReason: raw.stopReason || "stop",
      firstTokenMs: raw.firstTokenMs,
      totalDurationMs: raw.totalDurationMs,
      summary: raw.summary,
      tokensBefore: raw.tokensBefore,
      kernel: "codex",
      thinkingLevel: raw.thinkingLevel,
    }));
  }
  return { file, cwd: session.cwd || null, sessionName: session.sessionName || null, kernel: "codex", records };
}

function createSessionParser(file) {
  return {
    file,
    cwd: null,
    sessionName: null,
    kernel: null,
    lastEventAt: 0,
    timeline: [],
    thinkingTimeline: [],
    records: [],
  };
}

function parseSessionLine(parser, raw) {
  if (!raw || !raw.trim()) return;
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return;
  }
  if (!entry || typeof entry !== "object") return;
  if (entry.type === "session") {
    parser.cwd = entry.cwd || parser.cwd;
    parser.kernel = normalizeKernelId(entry.kernel || entry.agentKernel) || parser.kernel;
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
    parser.records.push(buildRecord({ file: parser.file, cwd: parser.cwd, sessionName: parser.sessionName,
      entryId: entry.id, timestamp: at, ...identity, usage: entry.usage, sourceType: "usage",
      summary: entry.kind || "usage", success: true, stopReason: "stop", kernel: parser.kernel }));
    return;
  }
  if (entry.type === "message") {
    const message = entry.message || {};
    const at = timestampMs(message.timestamp) || entryAt || parser.lastEventAt;
    const completedAt = entryAt || at;
    parser.lastEventAt = Math.max(parser.lastEventAt, at, completedAt);
    if (message.role === "user") return;
    if (message.role === "assistant" && message.usage) {
      const identity = inferProviderModel(parser.timeline, at, message.provider, message.model);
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
          totalDurationMs: entryAt && entryAt >= at ? entryAt - at : null,
          kernel: parser.kernel,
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
          kernel: parser.kernel,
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
        kernel: parser.kernel,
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
    kernel: parser.kernel,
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
  const kernelFilter = filters.kernel && filters.kernel !== "all"
    ? normalizeKernelId(filters.kernel) || "unknown"
    : null;
  const filtered = records
    .filter((record) => record.timestamp >= from && record.timestamp <= to)
    .filter((record) => !providerFilter || record.provider === providerFilter)
    .filter((record) => !modelFilter || modelKey(record.provider, record.model) === modelFilter || record.model === modelFilter)
    .filter((record) => !kernelFilter || (record.kernel || "unknown") === kernelFilter);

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
  constructor({ getRoot, getCodexRoot, getProviderName, getModelPricing, getSessionKernel, getCurrentProviders, nativeParser, nativeMinBytes } = {}) {
    this.getRoot = getRoot || (() => "");
    this.getCodexRoot = getCodexRoot || (() => "");
    this.getProviderName = getProviderName || ((provider) => provider);
    this.getCurrentProviders = getCurrentProviders || (() => null);
    this.getModelPricing = getModelPricing || (() => null);
    this.getSessionKernel = getSessionKernel || (() => null);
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
    const timing = this.timings.get(recordFingerprint(record));
    if (!timing) return record;
    const firstTokenMs = optionalDuration(record.firstTokenMs) ?? optionalDuration(timing.firstTokenMs);
    const totalDurationMs = optionalDuration(record.totalDurationMs) ?? optionalDuration(timing.totalDurationMs);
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
    const kernel = normalizeKernelId(event.kernel) || normalizeKernelId(known.kernel) || normalizeKernelId(this.getSessionKernel(file));
    const thinkingLevel = normalizeThinkingLevel(event.thinkingLevel)
      || normalizeThinkingLevel(event.message && event.message.thinkingLevel)
      || normalizeThinkingLevel(known.thinkingLevel);
    if (event.type === "entry_appended" && event.entry?.type === "usage" && event.entry.usage) {
      const entry = event.entry;
      record = buildRecord({ file, cwd: event.cwd, entryId: entry.id, timestamp: timestampMs(entry.timestamp),
        provider: entry.provider, model: entry.model, usage: entry.usage, sourceType: "usage",
        summary: entry.kind || "usage", success: true, stopReason: "stop", kernel });
    } else if (event.type === "message_end" && message && message.usage) {
      const at = timestampMs(message.timestamp) || observedAt;
      const mixed = message.role === "toolResult" && message.toolName === "codemode" && message.nestedCalls;
      const provider = mixed ? "nested-models" : message.provider || (message.role === "toolResult" && message.details?.providerId) || known.provider;
      const model = mixed ? "mixed" : message.model || (message.role === "toolResult" && message.details?.modelId) || known.model;
      if (message.role === "assistant" && (provider || model || kernel)) this.lastIdentity.set(file, { provider: provider || "unknown", model: model || "unknown", kernel, thinkingLevel });
      const pending = message.role === "assistant" ? this.pendingAssistant.get(file) : null;
      const matchingPending = pending && pending.startedAt === at ? pending : null;
      const firstTokenMs = matchingPending ? matchingPending.firstResponseAt - at : null;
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
        totalDurationMs: message.role === "assistant" ? observedAt - at : event.durationMs,
        kernel,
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
        kernel,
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
        kernel,
        thinkingLevel,
      });
    }
    if (!record) return;
    this.invalidate(file);
    if (!this.live.has(file)) this.live.set(file, new Map());
    this.live.get(file).set(record.id, record);
    if (record.sourceType === "assistant") this.rememberTiming(record);
  }

  async scan() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = (async () => {
      const root = this.getRoot();
      const codexRoot = this.getCodexRoot();
      const [piFiles, codexFiles] = await Promise.all([
        findSessionFiles(root),
        codexRoot ? findCodexSessionFiles(codexRoot) : [],
      ]);
      const statesByFile = new Map();
      for (const file of piFiles) statesByFile.set(file, { file, source: "pi" });
      for (const file of codexFiles) statesByFile.set(file, { file, source: "codex" });
      const files = [...statesByFile.keys()];
      const seen = new Set(files);
      for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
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
          source: statesByFile.get(file).source,
          stat,
          cached: hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size ? hit.data : null,
        };
      });
      const misses = states.filter((state) => state && !state.cached);
      let nativeSessions = new Map();
      const missBytes = misses.reduce((total, state) => total + state.stat.size, 0);
      // ponytail: one-shot JSON IPC has a fixed serialization cost; use it for 64 MiB+ batches until a persistent/compact worker exists.
      const nativeMisses = missBytes >= this.nativeMinBytes
        ? misses.filter((state) => state.source === "pi")
        : [];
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
        if (state.cached) {
          const kernel = normalizeKernelId(state.cached.kernel) || normalizeKernelId(this.getSessionKernel(state.file));
          return kernel && state.cached.kernel !== kernel ? { ...state.cached, kernel } : state.cached;
        }
        let data = null;
        if (state.source === "codex") {
          try {
            data = codexSessionToParsed(await parseCodexSessionFile(state.file), state.file);
          } catch {
            return null;
          }
        } else {
          data = nativeSessionToParsed(nativeSessions.get(state.file), state.file);
        }
        if (!data) {
          try {
            data = await parseSessionFile(state.file);
          } catch {
            return null;
          }
        }
        const kernel = normalizeKernelId(data.kernel) || normalizeKernelId(this.getSessionKernel(state.file));
        const compact = compactSession({ ...data, kernel });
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
    const [sessions] = await Promise.all([this.scan(), this.loadTimings()]);
    const from = filters.from == null ? 0 : timestampMs(filters.from);
    const to = filters.to == null ? Number.MAX_SAFE_INTEGER : timestampMs(filters.to) || Number.MAX_SAFE_INTEGER;
    const providerFilter = filters.provider && filters.provider !== "all" ? String(filters.provider) : null;
    const modelFilter = filters.model && filters.model !== "all" ? String(filters.model) : null;
    const kernelFilter = filters.kernel && filters.kernel !== "all"
      ? normalizeKernelId(filters.kernel) || "unknown"
      : null;
    const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), MAX_REQUESTS);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    const includeRequests = filters.includeRequests !== false;

    const scannedKeys = new Set();
    const historicalFingerprints = new Set();
    const historicalCodexFingerprints = new Set();
    const providers = new Set();
    const models = new Set();
    const kernels = new Set();
    const total = emptyTotals();
    const providerTotals = new Map();
    const modelTotals = new Map();
    const requestRefs = [];
    const pricingByModel = new Map();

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
    const matches = (timestamp, provider, model, kernel) => timestamp >= from && timestamp <= to
      && (!providerFilter || provider === providerFilter)
      && (!modelFilter || modelKey(provider, model) === modelFilter || model === modelFilter)
      && (!kernelFilter || (kernel || "unknown") === kernelFilter);
    const totalsFor = (provider, model) => {
      if (!providerTotals.has(provider)) providerTotals.set(provider, { provider, ...emptyTotals() });
      const key = modelKey(provider, model);
      if (!modelTotals.has(key)) modelTotals.set(key, { provider, model, ...emptyTotals() });
      return { provider: providerTotals.get(provider), model: modelTotals.get(key) };
    };

    for (const session of sessions) {
      for (const item of session.records) {
        const provider = item[COMPACT.PROVIDER];
        const model = item[COMPACT.MODEL];
        const timestamp = item[COMPACT.TIMESTAMP];
        const kernel = normalizeKernelId(session.kernel) || "unknown";
        providers.add(provider);
        models.add(modelKey(provider, model));
        kernels.add(kernel);
        scannedKeys.add(compactRecordId(item, session.file));
        historicalFingerprints.add(compactRecordFingerprint(item, session.file));
        if (kernel === "codex") historicalCodexFingerprints.add(codexUsageFingerprint(expandCachedRecord(item, session)));
        if (!matches(timestamp, provider, model, kernel)) continue;
        const timing = compactTiming(item, session.file, this.timings);
        const pricing = pricingFor(provider, model);
        const groups = totalsFor(provider, model);
        addCompactUsage(total, item, pricing, timing.firstTokenMs, timing.totalDurationMs);
        addCompactUsage(groups.provider, item, pricing, timing.firstTokenMs, timing.totalDurationMs);
        addCompactUsage(groups.model, item, pricing, timing.firstTokenMs, timing.totalDurationMs);
        if (includeRequests) requestRefs.push({ timestamp, item, session });
      }
    }

    for (const map of this.live.values()) {
      for (const rawRecord of map.values()) {
        const record = this.withPersistedTiming(rawRecord);
        if (scannedKeys.has(record.id) || historicalFingerprints.has(recordFingerprint(record))) continue;
        providers.add(record.provider);
        models.add(modelKey(record.provider, record.model));
        const kernel = normalizeKernelId(record.kernel) || normalizeKernelId(this.getSessionKernel(record.file)) || "unknown";
        kernels.add(kernel);
        if (kernel === "codex" && historicalCodexFingerprints.has(codexUsageFingerprint(record))) continue;
        if (!matches(record.timestamp, record.provider, record.model, kernel)) continue;
        const priced = { ...record, usage: repriceUsage(record.usage, pricingFor(record.provider, record.model), record.timestamp, record.provider) };
        const groups = totalsFor(priced.provider, priced.model);
        addUsage(total, priced.usage, priced.firstTokenMs, priced.totalDurationMs, priced.success);
        addUsage(groups.provider, priced.usage, priced.firstTokenMs, priced.totalDurationMs, priced.success);
        addUsage(groups.model, priced.usage, priced.firstTokenMs, priced.totalDurationMs, priced.success);
        if (includeRequests) requestRefs.push({ timestamp: priced.timestamp, record: priced });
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
          let record = ref.record;
          if (!record) {
            record = this.withPersistedTiming(expandCachedRecord(ref.item, ref.session));
            record = { ...record, usage: repriceUsage(record.usage, pricingFor(record.provider, record.model), record.timestamp, record.provider) };
          }
          return { ...record, providerName: providerName(record.provider) };
        });
      // 缓存骤降检测：同会话相邻请求中，命中率和缓存复用量都显著下降 → 标红。
      // （prefix cache 对前缀字节敏感：压缩、插入提醒、reasoning_content 回传都会触发。）
      markCacheDrops(requests);
    }

    const result = {
      range: { from, to },
      summary: finalizeTotals(total),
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
    const providerIds = currentProviders == null ? providers : new Set(currentProviders);
    result.filters = {
      providers: [...providerIds].filter(Boolean).sort().map((id) => ({ id, name: providerName(id) })),
      kernels: [...kernels].sort().map((id) => ({
        id,
        name: id === "pi" ? "内置 Pi" : id === "codex" ? "本机 Codex" : "未知内核",
      })),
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
  normalizeKernelId,
  normalizeThinkingLevel,
  TIMING_FILE_NAME,
  TIMING_SCHEMA_VERSION,
};
