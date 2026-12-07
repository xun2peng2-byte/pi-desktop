"use strict";

const { COST_KEYS, normalizePricing, selectRates } = require("../renderer/provider-cost");
const COMPACT = Object.freeze({
  ENTRY_ID: 0,
  FALLBACK_ID: 1,
  TIMESTAMP: 2,
  PROVIDER: 3,
  MODEL: 4,
  SOURCE_TYPE: 5,
  INPUT: 6,
  OUTPUT: 7,
  CACHE_READ: 8,
  CACHE_WRITE: 9,
  TOTAL: 10,
  COST_INPUT: 11,
  COST_OUTPUT: 12,
  COST_CACHE_READ: 13,
  COST_CACHE_WRITE: 14,
  COST_TOTAL: 15,
  STATUS: 16,
  SUCCESS: 17,
  STOP_REASON: 18,
  FIRST_TOKEN_MS: 19,
  TOTAL_DURATION_MS: 20,
  SUMMARY_FINGERPRINT: 21,
  TOKENS_BEFORE: 22,
  THINKING_LEVEL: 23,
  SERVICE_TIER: 24,
});

function normalizeServiceTier(value) {
  return ["priority", "fast", "default", "standard", "flex", "auto"].includes(value) ? value : null;
}

function resolveServiceTier(responseTier, requestTier) {
  const requested = normalizeServiceTier(requestTier);
  const returned = normalizeServiceTier(responseTier);
  // 与 Pi Codex provider 一致：backend 的 default 回显不能覆盖已请求的 priority。
  return returned === "default" && (requested === "priority" || requested === "fast")
    ? requested : returned || requested;
}

// https://learn.chatgpt.com/docs/pricing : 按订阅包含额度 ×2.5 折算，非购买积分/美元扣费（×2）。
function costMultiplier(provider, serviceTier) {
  return provider === "openai-codex" && (serviceTier === "priority" || serviceTier === "fast") ? 2.5 : 1;
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optionalDuration(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function calculateTokensPerSecond(outputTokens, firstTokenMs, totalDurationMs) {
  const output = finiteNumber(outputTokens);
  const first = optionalDuration(firstTokenMs);
  const total = optionalDuration(totalDurationMs);
  if (output <= 0 || first == null || total == null || total <= first) return null;
  return (output * 1000) / (total - first);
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
    ...(normalizeServiceTier(u.serviceTier) ? { serviceTier: normalizeServiceTier(u.serviceTier) } : {}),
    cost: {
      input: finiteNumber(cost.input),
      output: finiteNumber(cost.output),
      cacheRead: finiteNumber(cost.cacheRead),
      cacheWrite: finiteNumber(cost.cacheWrite),
      total: finiteNumber(cost.total),
    },
  };
}

/**
 * 用当前模型价格重算记录成本；配置了峰谷定价时按记录时间戳选择高峰/低谷价格。
 * timestamp 缺省（如手动调用）时按主价格计算。
 */
function repriceUsage(usage, pricing, timestamp, provider) {
  const shaped = usageShape(usage);
  const rates = selectRates(normalizePricing(pricing), timestamp);
  if (!rates) return shaped;
  const cost = {};
  const multiplier = costMultiplier(provider, shaped.serviceTier);
  for (const key of COST_KEYS) cost[key] = (shaped[key] * rates[key] * multiplier) / 1_000_000;
  cost.total = COST_KEYS.reduce((total, key) => total + cost[key], 0);
  return { ...shaped, cost };
}

function textFingerprint(value) {
  const text = String(value || "");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

function sourceLabel(sourceType) {
  if (sourceType === "assistant") return "会话请求";
  if (sourceType === "tool") return "工具请求";
  if (sourceType === "compaction") return "压缩摘要";
  if (sourceType === "branchSummary") return "分支摘要";
  if (sourceType === "usage") return "附加用量 / 缓存预热";
  return "请求";
}

function compactRecord(record) {
  const usage = usageShape(record.usage);
  return [
    record.entryId || null,
    record.entryId ? null : record.id,
    record.timestamp,
    record.provider,
    record.model,
    record.sourceType,
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
    usage.totalTokens,
    usage.cost.input,
    usage.cost.output,
    usage.cost.cacheRead,
    usage.cost.cacheWrite,
    usage.cost.total,
    record.status,
    record.success ? 1 : 0,
    record.stopReason || null,
    optionalDuration(record.firstTokenMs),
    optionalDuration(record.totalDurationMs),
    record.summaryFingerprint || (record.summary ? textFingerprint(record.summary) : null),
    finiteNumber(record.tokensBefore),
    record.thinkingLevel || null,
    usage.serviceTier || null,
  ];
}

function compactSession(session) {
  return {
    file: session.file,
    cwd: session.cwd,
    sessionName: session.sessionName,
    records: session.records.map(compactRecord),
  };
}

function expandCachedRecord(item, session) {
  const usage = {
    input: item[COMPACT.INPUT],
    output: item[COMPACT.OUTPUT],
    cacheRead: item[COMPACT.CACHE_READ],
    cacheWrite: item[COMPACT.CACHE_WRITE],
    totalTokens: item[COMPACT.TOTAL],
    ...(normalizeServiceTier(item[COMPACT.SERVICE_TIER]) ? { serviceTier: item[COMPACT.SERVICE_TIER] } : {}),
    cost: {
      input: item[COMPACT.COST_INPUT],
      output: item[COMPACT.COST_OUTPUT],
      cacheRead: item[COMPACT.COST_CACHE_READ],
      cacheWrite: item[COMPACT.COST_CACHE_WRITE],
      total: item[COMPACT.COST_TOTAL],
    },
  };
  const firstTokenMs = item[COMPACT.FIRST_TOKEN_MS];
  const totalDurationMs = item[COMPACT.TOTAL_DURATION_MS];
  const entryId = item[COMPACT.ENTRY_ID];
  return {
    id: entryId ? `${session.file}:${entryId}` : item[COMPACT.FALLBACK_ID],
    entryId,
    file: session.file,
    cwd: session.cwd || null,
    sessionName: session.sessionName || null,
    thinkingLevel: item[COMPACT.THINKING_LEVEL] || null,
    timestamp: item[COMPACT.TIMESTAMP],
    provider: item[COMPACT.PROVIDER],
    model: item[COMPACT.MODEL],
    sourceType: item[COMPACT.SOURCE_TYPE],
    sourceLabel: sourceLabel(item[COMPACT.SOURCE_TYPE]),
    summary: null,
    summaryFingerprint: item[COMPACT.SUMMARY_FINGERPRINT],
    tokensBefore: item[COMPACT.TOKENS_BEFORE],
    usage,
    status: item[COMPACT.STATUS],
    success: !!item[COMPACT.SUCCESS],
    stopReason: item[COMPACT.STOP_REASON],
    firstTokenMs,
    totalDurationMs,
    tokensPerSecond: calculateTokensPerSecond(usage.output, firstTokenMs, totalDurationMs),
    latencyMs: totalDurationMs == null ? 0 : totalDurationMs,
  };
}

function compactRecordId(item, file) {
  return item[COMPACT.ENTRY_ID] ? `${file}:${item[COMPACT.ENTRY_ID]}` : item[COMPACT.FALLBACK_ID];
}

function compactRecordFingerprint(item, file) {
  const sourceType = item[COMPACT.SOURCE_TYPE];
  const sourceIdentity = sourceType === "compaction" || sourceType === "branchSummary"
    ? `${item[COMPACT.SUMMARY_FINGERPRINT] || textFingerprint("")}\u001f${item[COMPACT.TOKENS_BEFORE] || 0}`
    : item[COMPACT.TIMESTAMP] || 0;
  return [
    file,
    sourceIdentity,
    sourceType || "",
    item[COMPACT.INPUT] || 0,
    item[COMPACT.OUTPUT] || 0,
    item[COMPACT.CACHE_READ] || 0,
    item[COMPACT.CACHE_WRITE] || 0,
    item[COMPACT.TOTAL] || 0,
    item[COMPACT.COST_TOTAL] || 0,
  ].join("|");
}

const ACP_TIMING_VERSION = 2;

function isUsablePersistedTiming(provider, timing) {
  if (!timing) return false;
  if (provider === "antigravity-acp" && timing.acpTiming !== ACP_TIMING_VERSION) return false;
  return true;
}

function compactTiming(item, file, timings) {
  const rawTiming = timings.get(compactRecordFingerprint(item, file));
  const timing = isUsablePersistedTiming(item[COMPACT.PROVIDER], rawTiming) ? rawTiming : null;
  return {
    firstTokenMs: item[COMPACT.FIRST_TOKEN_MS] ?? optionalDuration(timing && timing.firstTokenMs),
    totalDurationMs: item[COMPACT.TOTAL_DURATION_MS] ?? optionalDuration(timing && timing.totalDurationMs),
  };
}

function addCompactUsage(target, item, pricing, firstTokenMs, totalDurationMs) {
  const input = item[COMPACT.INPUT];
  const output = item[COMPACT.OUTPUT];
  const cacheRead = item[COMPACT.CACHE_READ];
  const cacheWrite = item[COMPACT.CACHE_WRITE];
  target.input += input;
  target.output += output;
  target.cacheRead += cacheRead;
  target.cacheWrite += cacheWrite;
  target.total += item[COMPACT.TOTAL];
  const rates = pricing ? selectRates(pricing, item[COMPACT.TIMESTAMP]) : null;
  target.cost += rates
    ? (input * rates.input + output * rates.output + cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite)
      * costMultiplier(item[COMPACT.PROVIDER], item[COMPACT.SERVICE_TIER]) / 1_000_000
    : item[COMPACT.COST_TOTAL];
  target.requests += 1;
  if (item[COMPACT.SUCCESS]) target.success += 1;
  if (firstTokenMs != null) {
    target.firstTokenMs += firstTokenMs;
    target.firstTokenSamples += 1;
  }
  if (totalDurationMs != null) {
    target.totalDurationMs += totalDurationMs;
    target.totalDurationSamples += 1;
  }
  if (calculateTokensPerSecond(output, firstTokenMs, totalDurationMs) != null) {
    target.tpsOutputTokens += output;
    target.tpsDurationMs += totalDurationMs - firstTokenMs;
    target.tpsSamples += 1;
  }
}

// 缓存骤降判定：命中率与缓存复用量都跌至前一条的一半以下。
// （prefix cache 对前缀字节敏感：压缩、插入提醒、reasoning_content 回传都会触发。）
const CACHE_DROP_PREV_FLOOR = 0.4;
const CACHE_DROP_RATIO = 0.5;

/**
 * 同会话相邻请求间做缓存骤降检测，命中者打上 cacheDrop 标记。
 * 原地修改 requests（每个元素需有 file 或 id 与 usage.input/cacheRead）；
 * 顺序无关，内部按会话分组并按时间升序比较。
 */
function markCacheDrops(requests) {
  const bySession = new Map();
  for (const req of requests) {
    const key = req.file || req.id;
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(req);
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    let prevRate = null;
    let prevCacheRead = null;
    for (const req of list) {
      const u = req.usage || {};
      const base = (u.input || 0) + (u.cacheRead || 0);
      const rate = base > 0 ? u.cacheRead / base : null;
      if (prevRate != null && rate != null && prevRate >= CACHE_DROP_PREV_FLOOR
        && rate < prevRate * CACHE_DROP_RATIO && u.cacheRead < prevCacheRead * CACHE_DROP_RATIO) {
        req.cacheDrop = true;
      }
      if (rate != null) {
        prevRate = rate;
        prevCacheRead = u.cacheRead || 0;
      }
    }
  }
  return requests;
}

module.exports = {
  ACP_TIMING_VERSION,
  COMPACT,
  CACHE_DROP_PREV_FLOOR,
  CACHE_DROP_RATIO,
  addCompactUsage,
  calculateTokensPerSecond,
  compactRecordFingerprint,
  compactRecordId,
  compactSession,
  compactTiming,
  costMultiplier,
  expandCachedRecord,
  finiteNumber,
  isUsablePersistedTiming,
  markCacheDrops,
  normalizePricing,
  normalizeServiceTier,
  optionalDuration,
  repriceUsage,
  resolveServiceTier,
  sourceLabel,
  textFingerprint,
  usageShape,
};
