// Token usage aggregation for the desktop dashboard.
// This module deliberately has no Electron dependency so the parser and
// aggregation rules can be unit-tested in isolation.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");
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

const SCAN_CONCURRENCY = 8;
const MAX_REQUESTS = 10000;
const TIMING_FILE_NAME = ".pi-desktop-usage-timings.ndjson";
const TIMING_SCHEMA_VERSION = 2;
const LEGACY_BROKEN_TTFT_TOLERANCE_MS = 5;
const FIRST_OUTPUT_EVENT_TYPES = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? ms : 0;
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

function buildRecord({ file, cwd, entryId, timestamp, provider, model, usage, sourceType, success, status, stopReason, firstTokenMs, totalDurationMs, latencyMs, sessionName, summary, tokensBefore }) {
  const u = usageShape(usage);
  const first = optionalDuration(firstTokenMs);
  const total = optionalDuration(totalDurationMs === undefined ? latencyMs : totalDurationMs);
  return {
    id: recordKey({ file, entryId, timestamp, provider, model, usage: u, sourceType, summary, tokensBefore }),
    entryId: entryId || null,
    file,
    cwd: cwd || null,
    sessionName: sessionName || null,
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

function createSessionParser(file) {
  return {
    file,
    cwd: null,
    sessionName: null,
    lastEventAt: 0,
    timeline: [],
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
        })
      );
      return;
    }
    if (message.role === "toolResult" && message.usage) {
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
          sourceType: "tool",
          success: !message.isError,
          stopReason: message.isError ? "error" : "stop",
          totalDurationMs: previousEventAt && completedAt >= previousEventAt ? completedAt - previousEventAt : null,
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

async function walkJsonlFiles(root) {
  const files = [];
  async function walk(dir, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
      })
    );
  }
  await walk(root, 0);
  return files;
}

async function mapConcurrent(items, mapper) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, items.length) }, worker));
  return results;
}

class UsageStore {
  constructor({ getRoot, getProviderName, getModelPricing } = {}) {
    this.getRoot = getRoot || (() => "");
    this.getProviderName = getProviderName || ((provider) => provider);
    this.getModelPricing = getModelPricing || (() => null);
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
            const firstTokenMs = optionalDuration(timing.firstTokenMs);
            const totalDurationMs = optionalDuration(timing.totalDurationMs);
            const legacyFallback = timing.version == null
              && firstTokenMs != null
              && totalDurationMs != null
              && Math.abs(firstTokenMs - totalDurationMs) <= LEGACY_BROKEN_TTFT_TOLERANCE_MS;
            loaded.set(timing.key, {
              ...timing,
              firstTokenMs: legacyFallback ? null : firstTokenMs,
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
        firstOutputAt: null,
      });
      return;
    }
    if (event.type === "message_update") {
      const pending = this.pendingAssistant.get(file);
      if (!pending) return;
      const deltaEvent = event.assistantMessageEvent || {};
      if (pending.firstOutputAt == null && FIRST_OUTPUT_EVENT_TYPES.has(deltaEvent.type) && String(deltaEvent.delta || "").length) {
        pending.firstOutputAt = observedAt;
      }
      return;
    }

    let record = null;
    const known = this.lastIdentity.get(file) || {};
    if (event.type === "message_end" && message && message.usage) {
      const at = timestampMs(message.timestamp) || observedAt;
      const provider = message.provider || known.provider;
      const model = message.model || known.model;
      if (provider || model) this.lastIdentity.set(file, { provider: provider || "unknown", model: model || "unknown" });
      const pending = message.role === "assistant" ? this.pendingAssistant.get(file) : null;
      const matchingPending = pending && pending.startedAt === at ? pending : null;
      const firstTokenMs = matchingPending && matchingPending.firstOutputAt != null ? matchingPending.firstOutputAt - at : null;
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
      const files = await walkJsonlFiles(root);
      const seen = new Set(files);
      for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
      const entries = await mapConcurrent(files, async (file) => {
        let stat;
        try {
          stat = await fsp.stat(file);
        } catch {
          return null;
        }
        const hit = this.cache.get(file);
        if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.data;
        let data;
        try {
          data = await parseSessionFile(file);
        } catch {
          return null;
        }
        const compact = compactSession(data);
        this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data: compact });
        return compact;
      });
      return entries.filter(Boolean);
    })().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async query(filters = {}) {
    const [sessions] = await Promise.all([this.scan(), this.loadTimings()]);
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
    const matches = (timestamp, provider, model) => timestamp >= from && timestamp <= to
      && (!providerFilter || provider === providerFilter)
      && (!modelFilter || modelKey(provider, model) === modelFilter || model === modelFilter);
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
        providers.add(provider);
        models.add(modelKey(provider, model));
        scannedKeys.add(compactRecordId(item, session.file));
        historicalFingerprints.add(compactRecordFingerprint(item, session.file));
        if (!matches(timestamp, provider, model)) continue;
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
        if (!matches(record.timestamp, record.provider, record.model)) continue;
        const priced = { ...record, usage: repriceUsage(record.usage, pricingFor(record.provider, record.model)) };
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
            record = { ...record, usage: repriceUsage(record.usage, pricingFor(record.provider, record.model)) };
          }
          return { ...record, providerName: providerName(record.provider) };
        });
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

    result.filters = {
      providers: [...providers].filter(Boolean).sort().map((id) => ({ id, name: providerName(id) })),
      models: [...models].sort().map((key) => {
        const [provider, ...rest] = key.split("/");
        return { id: key, provider, providerName: providerName(provider), model: rest.join("/") };
      }),
    };
    return result;
  }
}

module.exports = {
  UsageStore,
  aggregateRecords,
  parseSessionLines,
  parseSessionFile,
  usageShape,
  repriceUsage,
  finalizeTotals,
  recordKey,
  recordFingerprint,
  calculateTokensPerSecond,
  TIMING_FILE_NAME,
  TIMING_SCHEMA_VERSION,
};
