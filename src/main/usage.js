// Token usage aggregation for the desktop dashboard.
// This module deliberately has no Electron dependency so the parser and
// aggregation rules can be unit-tested in isolation.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");

const SCAN_CONCURRENCY = 8;
const MAX_REQUESTS = 10000;

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function usageShape(usage) {
  const u = usage || {};
  const input = finiteNumber(u.input);
  const output = finiteNumber(u.output);
  const cacheRead = finiteNumber(u.cacheRead);
  const cacheWrite = finiteNumber(u.cacheWrite);
  const totalTokens = finiteNumber(u.totalTokens) || input + output + cacheRead + cacheWrite;
  const cost = u.cost || {};
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: finiteNumber(cost.input),
      output: finiteNumber(cost.output),
      cacheRead: finiteNumber(cost.cacheRead),
      cacheWrite: finiteNumber(cost.cacheWrite),
      total: finiteNumber(cost.total),
    },
  };
}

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
    ? `${record.summary || ""}\u001f${record.tokensBefore || 0}`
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
    latencyMs: 0,
  };
}

function addUsage(target, usage, latencyMs, success) {
  const u = usageShape(usage);
  target.input += u.input;
  target.output += u.output;
  target.cacheRead += u.cacheRead;
  target.cacheWrite += u.cacheWrite;
  target.total += u.totalTokens;
  target.cost += u.cost.total;
  target.requests += 1;
  if (success) target.success += 1;
  target.latencyMs += finiteNumber(latencyMs);
}

function finalizeTotals(total) {
  const billableInput = total.input + total.cacheRead + total.cacheWrite;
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
    avgLatencyMs: total.requests ? total.latencyMs / total.requests : 0,
  };
}

function modelKey(provider, model) {
  return `${provider || "unknown"}/${model || "unknown"}`;
}

function sourceLabel(sourceType) {
  if (sourceType === "assistant") return "会话请求";
  if (sourceType === "tool") return "工具请求";
  if (sourceType === "compaction") return "压缩摘要";
  if (sourceType === "branchSummary") return "分支摘要";
  return "请求";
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

function buildRecord({ file, cwd, entryId, timestamp, provider, model, usage, sourceType, success, status, stopReason, latencyMs, sessionName, summary, tokensBefore }) {
  const u = usageShape(usage);
  return {
    id: recordKey({ file, entryId, timestamp, provider, model, usage: u, sourceType, summary, tokensBefore }),
    file,
    cwd: cwd || null,
    sessionName: sessionName || null,
    timestamp,
    provider: provider || "unknown",
    model: model || "unknown",
    sourceType,
    sourceLabel: sourceLabel(sourceType),
    summary: summary || null,
    tokensBefore: finiteNumber(tokensBefore),
    usage: u,
    status: status || (success ? 200 : 500),
    success: !!success,
    stopReason: stopReason || null,
    latencyMs: finiteNumber(latencyMs),
  };
}

function createSessionParser(file) {
  return {
    file,
    cwd: null,
    sessionName: null,
    lastPromptAt: 0,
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
    parser.lastEventAt = Math.max(parser.lastEventAt, at);
    if (message.role === "user") {
      parser.lastPromptAt = at;
      return;
    }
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
          latencyMs: parser.lastPromptAt && at >= parser.lastPromptAt ? at - parser.lastPromptAt : 0,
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
          latencyMs: previousEventAt && at >= previousEventAt ? at - previousEventAt : 0,
        })
      );
      parser.lastPromptAt = at;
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
        latencyMs: previousEventAt && at >= previousEventAt ? at - previousEventAt : 0,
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
    .filter((record) => !modelFilter || modelKey(record.provider, record.model) === modelFilter || record.model === modelFilter)
    .sort((a, b) => b.timestamp - a.timestamp);

  const total = emptyTotals();
  const providers = new Map();
  const models = new Map();
  for (const record of filtered) {
    addUsage(total, record.usage, record.latencyMs, record.success);
    if (!providers.has(record.provider)) providers.set(record.provider, { provider: record.provider, ...emptyTotals() });
    if (!models.has(modelKey(record.provider, record.model))) {
      models.set(modelKey(record.provider, record.model), {
        provider: record.provider,
        model: record.model,
        ...emptyTotals(),
      });
    }
    addUsage(providers.get(record.provider), record.usage, record.latencyMs, record.success);
    addUsage(models.get(modelKey(record.provider, record.model)), record.usage, record.latencyMs, record.success);
  }

  const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), MAX_REQUESTS);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  return {
    range: { from, to },
    summary: finalizeTotals(total),
    providers: [...providers.entries()]
      .map(([provider, item]) => ({ ...finalizeTotals(item), provider }))
      .sort((a, b) => b.total - a.total),
    models: [...models.values()]
      .map((item) => ({ ...finalizeTotals(item), provider: item.provider, model: item.model }))
      .sort((a, b) => b.total - a.total),
    requests: filtered.slice(offset, offset + limit),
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
  constructor({ getRoot, getProviderName } = {}) {
    this.getRoot = getRoot || (() => "");
    this.getProviderName = getProviderName || ((provider) => provider);
    this.cache = new Map();
    this.live = new Map();
    this.lastIdentity = new Map();
    this.scanPromise = null;
  }

  invalidate(file) {
    if (file) this.cache.delete(file);
  }

  observeEvent(file, event) {
    if (!file || !event) return;
    let record = null;
    const known = this.lastIdentity.get(file) || {};
    if (event.type === "message_end" && event.message && event.message.usage) {
      const message = event.message;
      const at = timestampMs(message.timestamp) || Date.now();
      const provider = message.provider || known.provider;
      const model = message.model || known.model;
      if (provider || model) this.lastIdentity.set(file, { provider: provider || "unknown", model: model || "unknown" });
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
        latencyMs: event.durationMs,
      });
    } else if (event.type === "compaction_end" && event.result && event.result.usage) {
      const provider = event.result.provider || known.provider;
      const model = event.result.model || known.model;
      record = buildRecord({
        file,
        cwd: event.cwd,
        timestamp: Date.now(),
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
        timestamp: timestampMs(entry.timestamp) || Date.now(),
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
        this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data });
        return data;
      });
      return entries.filter(Boolean);
    })().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async query(filters = {}) {
    const sessions = await this.scan();
    const records = [];
    const scannedKeys = new Set();
    for (const session of sessions) {
      for (const record of session.records) {
        records.push(record);
        scannedKeys.add(record.id);
      }
    }
    const historicalFingerprints = new Set(records.map(recordFingerprint));
    for (const map of this.live.values()) {
      for (const record of map.values()) {
        if (!scannedKeys.has(record.id) && !historicalFingerprints.has(recordFingerprint(record))) records.push(record);
      }
    }
    const result = aggregateRecords(records, filters);
    const providerNames = new Map();
    const providerName = (id) => {
      if (!providerNames.has(id)) providerNames.set(id, this.getProviderName(id) || id);
      return providerNames.get(id);
    };
    result.requests = result.requests.map((record) => ({ ...record, providerName: providerName(record.provider) }));
    result.providers = result.providers.map((item) => ({ ...item, providerName: providerName(item.provider) }));
    result.models = result.models.map((item) => ({ ...item, providerName: providerName(item.provider) }));

    // A live event arrives before pi persists its JSONL entry. Once the scan
    // sees that entry, remove the in-memory copy so long-running windows do not
    // retain every historical request forever.
    for (const [file, map] of this.live) {
      for (const [id, record] of map) {
        if (scannedKeys.has(id) || historicalFingerprints.has(recordFingerprint(record))) map.delete(id);
      }
      if (!map.size) this.live.delete(file);
    }

    const providers = new Set(records.map((record) => record.provider).filter(Boolean));
    const models = new Set(records.map((record) => modelKey(record.provider, record.model)));
    result.filters = {
      providers: [...providers].sort().map((id) => ({ id, name: providerName(id) })),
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
  finalizeTotals,
  recordKey,
  recordFingerprint,
};
