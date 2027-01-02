// 手机只读取桌面用量面板的汇总，查询参数、响应字段和数据源名称均按白名单处理。
"use strict";

const { AGENTS } = require("./usage-sources");
const SOURCE_NAMES = new Set(Object.values(AGENTS));
const MODE_NAMES = new Set(["fast", "standard", "unknown", "other"]);
const PERIOD_NAMES = new Set(["hour", "day", "month"]);
const RANGE_DAYS = new Map([["today", 1], ["7d", 7], ["30d", 30], ["all", null]]);
const HOUR_MS = 60 * 60 * 1000;
const MAX_GROUPS = 30;
const MAX_TREND_BUCKETS = 60;
const MAX_TREND_SCAN = 240;
const GROUP_FIELDS = ["total", "requests", "cost", "unpriced"];
const SUMMARY_FIELDS = [...GROUP_FIELDS, "input", "output", "cacheRead", "cacheWrite", "cacheRate", "successRate"];

/** 根据桌面当地日历计算含首尾日期的毫秒区间，拒绝任意客户端筛选参数。 */
function usageFilters(range, now) {
  if (!RANGE_DAYS.has(range)) throw new TypeError("用量时间范围无效");
  const date = new Date(now);
  const tomorrow = date.getDate() + 1;
  const midnight = day => new Date(date.getFullYear(), date.getMonth(), day).getTime();
  const from = range === "all" ? 0 : midnight(tomorrow - RANGE_DAYS.get(range));
  return { from, to: midnight(tomorrow) - 1, includeRequests: false };
}

/** 限定非负有限数值，避免将嵌套的请求明细或非法值传入任何汇总字段。 */
function metric(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new TypeError("用量数值无效");
  return value;
}

const optionalMetric = value => value == null ? null : metric(value);
const defaultedMetric = value => value == null ? 0 : metric(value);
const metrics = (row, fields) => Object.fromEntries(fields.map(field => [field, metric(row[field])]));
const percentShare = (part, whole) => whole > 0 ? (part / whole) * 100 : 0;

/**
 * 统一三种桌面统计口径下的全程 TPS 与生成 TPS：
 * 1) 已显式拆分 avgGenerationTokensPerSecond（测试或外部投影）
 * 2) 新版 usage.js 同时提供 avgTokensPerSecond（生成）与 avgOverallTokensPerSecond（全程）
 * 3) 旧版仅提供 avgTokensPerSecond（扣除首字等待后的生成速度）
 */
function resolveTpsPair(row) {
  if (Object.hasOwn(row, "avgGenerationTokensPerSecond")) {
    return {
      avgTokensPerSecond: optionalMetric(row.avgTokensPerSecond),
      avgGenerationTokensPerSecond: optionalMetric(row.avgGenerationTokensPerSecond),
    };
  }
  if (Object.hasOwn(row, "avgOverallTokensPerSecond")) {
    return {
      avgTokensPerSecond: optionalMetric(row.avgOverallTokensPerSecond),
      avgGenerationTokensPerSecond: optionalMetric(row.avgTokensPerSecond),
    };
  }
  return {
    avgTokensPerSecond: null,
    avgGenerationTokensPerSecond: optionalMetric(row.avgTokensPerSecond),
  };
}

function resolveMedianTpsPair(row) {
  if (Object.hasOwn(row, "medianGenerationTokensPerSecond")) {
    return {
      medianTokensPerSecond: optionalMetric(row.medianTokensPerSecond),
      medianGenerationTokensPerSecond: optionalMetric(row.medianGenerationTokensPerSecond),
    };
  }
  if (Object.hasOwn(row, "medianOverallTokensPerSecond")) {
    return {
      medianTokensPerSecond: optionalMetric(row.medianOverallTokensPerSecond),
      medianGenerationTokensPerSecond: optionalMetric(row.medianTokensPerSecond),
    };
  }
  return {
    medianTokensPerSecond: null,
    medianGenerationTokensPerSecond: optionalMetric(row.medianTokensPerSecond),
  };
}

function resolvePeakTpsPair(row) {
  if (Object.hasOwn(row, "peakGenerationTokensPerSecond")) {
    return {
      peakTokensPerSecond: optionalMetric(row.peakTokensPerSecond),
      peakGenerationTokensPerSecond: optionalMetric(row.peakGenerationTokensPerSecond),
    };
  }
  if (Object.hasOwn(row, "peakOverallTokensPerSecond")) {
    return {
      peakTokensPerSecond: optionalMetric(row.peakOverallTokensPerSecond),
      peakGenerationTokensPerSecond: optionalMetric(row.peakTokensPerSecond),
    };
  }
  return {
    peakTokensPerSecond: null,
    peakGenerationTokensPerSecond: optionalMetric(row.peakTokensPerSecond),
  };
}

/** 保留供应商和模型的显示名，禁止返回本地路径、网址或多行日志。 */
function safeName(name) {
  if (typeof name !== "string" || !name.trim() || /[\r\n\\]|(?:^|\s)(?:[a-z]+:|~|\.\.?)?\//i.test(name)) {
    throw new TypeError("用量分组名称无效");
  }
  return name;
}

/** 仅传递已知的来源名，原始读取异常保留在桌面端。 */
function sourceName(name) {
  if (!SOURCE_NAMES.has(name)) throw new TypeError("用量来源无效");
  return name;
}

/** 构造单个分组行，兼容精简 mock 数据（缺省扩展字段回退为 0 / null）。 */
function group(row, name, summaryTotals) {
  const safe = safeName(name);
  const base = metrics(row, GROUP_FIELDS);
  const input = defaultedMetric(row.input);
  const output = defaultedMetric(row.output);
  const cacheRead = defaultedMetric(row.cacheRead);
  const cacheWrite = defaultedMetric(row.cacheWrite);
  const billableInput = input + cacheRead + cacheWrite;
  const cacheRate = row.cacheRate != null ? metric(row.cacheRate) : (billableInput > 0 ? (cacheRead / billableInput) * 100 : 0);
  const successRate = row.successRate != null ? metric(row.successRate) : 0;
  const fastRequests = defaultedMetric(row.fastRequests);
  const tps = resolveTpsPair(row);
  const peaks = resolvePeakTpsPair(row);
  return {
    name: safe,
    ...base,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheRate,
    successRate,
    fastRequests,
    share: percentShare(base.total, summaryTotals.total),
    costShare: percentShare(base.cost, summaryTotals.cost),
    avgFirstTokenMs: optionalMetric(row.avgFirstTokenMs),
    avgTotalDurationMs: optionalMetric(row.avgTotalDurationMs),
    ...tps,
    ...peaks,
    tpsSamples: defaultedMetric(row.tpsSamples),
    overallTpsSamples: defaultedMetric(row.overallTpsSamples),
  };
}

function maxNullable(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

/** 旧版按供应商拆分同名模型，手机按模型名称汇总所有计数、加权均值和峰值 TPS。 */
function modelGroups(models, summaryTotals) {
  const accumulators = new Map();
  for (const row of models) {
    const name = safeName(row.model);
    const base = metrics(row, GROUP_FIELDS);
    const input = defaultedMetric(row.input);
    const output = defaultedMetric(row.output);
    const cacheRead = defaultedMetric(row.cacheRead);
    const cacheWrite = defaultedMetric(row.cacheWrite);
    const success = row.success != null
      ? metric(row.success)
      : (row.successRate != null ? Math.round((base.requests * metric(row.successRate)) / 100) : 0);
    const fastRequests = defaultedMetric(row.fastRequests);
    const firstTokenSamples = defaultedMetric(row.firstTokenSamples);
    const avgFirstTokenMs = optionalMetric(row.avgFirstTokenMs);
    const totalDurationSamples = defaultedMetric(row.totalDurationSamples);
    const avgTotalDurationMs = optionalMetric(row.avgTotalDurationMs);
    const tpsSamples = defaultedMetric(row.tpsSamples);
    const tpsOutputTokens = defaultedMetric(row.tpsOutputTokens);
    const tpsDurationMs = defaultedMetric(row.tpsDurationMs);
    const overallTpsSamples = defaultedMetric(row.overallTpsSamples);
    const overallTpsOutputTokens = defaultedMetric(row.overallTpsOutputTokens);
    const overallTpsDurationMs = defaultedMetric(row.overallTpsDurationMs);
    const tps = resolveTpsPair(row);
    const peaks = resolvePeakTpsPair(row);

    const acc = accumulators.get(name);
    if (!acc) {
      accumulators.set(name, {
        name,
        ...base,
        input,
        output,
        cacheRead,
        cacheWrite,
        success,
        fastRequests,
        firstTokenSamples,
        sumFirstTokenMs: avgFirstTokenMs != null && firstTokenSamples > 0 ? avgFirstTokenMs * firstTokenSamples : 0,
        fallbackAvgFirstTokenMs: avgFirstTokenMs,
        totalDurationSamples,
        sumTotalDurationMs: avgTotalDurationMs != null && totalDurationSamples > 0 ? avgTotalDurationMs * totalDurationSamples : 0,
        fallbackAvgTotalDurationMs: avgTotalDurationMs,
        tpsSamples,
        tpsOutputTokens,
        tpsDurationMs,
        fallbackGenTps: tps.avgGenerationTokensPerSecond,
        overallTpsSamples,
        overallTpsOutputTokens,
        overallTpsDurationMs,
        fallbackOverallTps: tps.avgTokensPerSecond,
        peakTokensPerSecond: peaks.peakTokensPerSecond,
        peakGenerationTokensPerSecond: peaks.peakGenerationTokensPerSecond,
        mergedCount: 1,
      });
      continue;
    }

    acc.total += base.total;
    acc.requests += base.requests;
    acc.cost += base.cost;
    acc.unpriced += base.unpriced;
    acc.input += input;
    acc.output += output;
    acc.cacheRead += cacheRead;
    acc.cacheWrite += cacheWrite;
    acc.success += success;
    acc.fastRequests += fastRequests;
    acc.firstTokenSamples += firstTokenSamples;
    acc.sumFirstTokenMs += avgFirstTokenMs != null && firstTokenSamples > 0 ? avgFirstTokenMs * firstTokenSamples : 0;
    acc.totalDurationSamples += totalDurationSamples;
    acc.sumTotalDurationMs += avgTotalDurationMs != null && totalDurationSamples > 0 ? avgTotalDurationMs * totalDurationSamples : 0;
    acc.tpsSamples += tpsSamples;
    acc.tpsOutputTokens += tpsOutputTokens;
    acc.tpsDurationMs += tpsDurationMs;
    acc.overallTpsSamples += overallTpsSamples;
    acc.overallTpsOutputTokens += overallTpsOutputTokens;
    acc.overallTpsDurationMs += overallTpsDurationMs;
    acc.peakTokensPerSecond = maxNullable(acc.peakTokensPerSecond, peaks.peakTokensPerSecond);
    acc.peakGenerationTokensPerSecond = maxNullable(acc.peakGenerationTokensPerSecond, peaks.peakGenerationTokensPerSecond);
    acc.mergedCount += 1;
  }

  return [...accumulators.values()]
    .map(acc => {
      const billableInput = acc.input + acc.cacheRead + acc.cacheWrite;
      const single = acc.mergedCount === 1;
      const avgFirstTokenMs = acc.firstTokenSamples > 0
        ? acc.sumFirstTokenMs / acc.firstTokenSamples
        : (single ? acc.fallbackAvgFirstTokenMs : null);
      const avgTotalDurationMs = acc.totalDurationSamples > 0
        ? acc.sumTotalDurationMs / acc.totalDurationSamples
        : (single ? acc.fallbackAvgTotalDurationMs : null);
      const avgGenerationTokensPerSecond = acc.tpsDurationMs > 0
        ? (acc.tpsOutputTokens * 1000) / acc.tpsDurationMs
        : (single ? acc.fallbackGenTps : null);
      const avgTokensPerSecond = acc.overallTpsDurationMs > 0
        ? (acc.overallTpsOutputTokens * 1000) / acc.overallTpsDurationMs
        : (single ? acc.fallbackOverallTps : null);
      return {
        name: acc.name,
        total: acc.total,
        requests: acc.requests,
        cost: acc.cost,
        unpriced: acc.unpriced,
        input: acc.input,
        output: acc.output,
        cacheRead: acc.cacheRead,
        cacheWrite: acc.cacheWrite,
        cacheRate: billableInput > 0 ? (acc.cacheRead / billableInput) * 100 : 0,
        successRate: acc.requests > 0 ? (acc.success / acc.requests) * 100 : 0,
        fastRequests: acc.fastRequests,
        share: percentShare(acc.total, summaryTotals.total),
        costShare: percentShare(acc.cost, summaryTotals.cost),
        avgFirstTokenMs,
        avgTotalDurationMs,
        avgTokensPerSecond,
        avgGenerationTokensPerSecond,
        peakTokensPerSecond: acc.peakTokensPerSecond,
        peakGenerationTokensPerSecond: acc.peakGenerationTokensPerSecond,
        tpsSamples: acc.tpsSamples,
        overallTpsSamples: acc.overallTpsSamples,
      };
    })
    .sort((a, b) => (b.total - a.total) || (b.requests - a.requests) || a.name.localeCompare(b.name))
    .slice(0, MAX_GROUPS);
}

/** 过滤并汇总速度档位（Fast / 普通 / 未知 / 其他）。 */
function modeGroups(modes, summaryTotals) {
  if (!Array.isArray(modes)) return [];
  return modes
    .map(row => {
      if (!MODE_NAMES.has(row.mode)) throw new TypeError("用量模式无效");
      const base = metrics(row, GROUP_FIELDS);
      return {
        mode: row.mode,
        ...base,
        share: percentShare(base.total, summaryTotals.total),
      };
    })
    .sort((a, b) => (b.requests - a.requests) || (b.total - a.total));
}

const pad = number => String(number).padStart(2, "0");

/** 按桌面当地时间标注每个桶，手机和电脑处于不同时区时仍保持一致。 */
function label(date, period) {
  if (period === "hour") return pad(date.getHours()) + ":00";
  if (period === "day") return (date.getMonth() + 1) + "/" + date.getDate();
  return String(date.getFullYear()).slice(-2) + "/" + pad(date.getMonth() + 1);
}

function defaultPeriodForRange(range) {
  if (range === "today") return "hour";
  if (range === "all") return "month";
  return "day";
}

function resolvePeriod(data, range) {
  if (data.period == null) return defaultPeriodForRange(range);
  if (!PERIOD_NAMES.has(data.period)) throw new TypeError("用量趋势周期无效");
  return data.period;
}

function trendBucket(bucketLabel, row) {
  if (!row) {
    return {
      label: bucketLabel,
      total: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      requests: 0,
      cost: 0,
      unpriced: 0,
      fastRequests: 0,
      avgTokensPerSecond: null,
      avgGenerationTokensPerSecond: null,
      tpsSamples: 0,
      overallTpsSamples: 0,
    };
  }
  const tps = resolveTpsPair(row);
  return {
    label: bucketLabel,
    total: metric(row.total),
    input: defaultedMetric(row.input),
    output: defaultedMetric(row.output),
    cacheRead: defaultedMetric(row.cacheRead),
    cacheWrite: defaultedMetric(row.cacheWrite),
    requests: defaultedMetric(row.requests),
    cost: defaultedMetric(row.cost),
    unpriced: defaultedMetric(row.unpriced),
    fastRequests: defaultedMetric(row.fastRequests),
    ...tps,
    tpsSamples: defaultedMetric(row.tpsSamples),
    overallTpsSamples: defaultedMetric(row.overallTpsSamples),
  };
}

/** 从区间首日或首个有记录的月份补齐至当前时段，跨夏令时时按当地日历推进天和月。 */
function chart(trend, period, { from, to }) {
  if (!trend.length) return { points: [], peakBucket: null };
  const byTime = new Map(trend.map(row => [metric(row.timestamp), row]));
  const date = new Date(from || metric(trend[0].timestamp));
  const allPoints = [];
  while (+date <= to && allPoints.length < MAX_TREND_SCAN) {
    allPoints.push(trendBucket(label(date, period), byTime.get(+date)));
    if (period === "hour") date.setTime(+date + HOUR_MS);
    else if (period === "day") date.setDate(date.getDate() + 1);
    else date.setMonth(date.getMonth() + 1);
  }
  let peak = null;
  for (const point of allPoints) {
    if (point.total <= 0 && point.requests <= 0) continue;
    if (!peak || point.total > peak.total || (point.total === peak.total && point.requests > peak.requests)) {
      peak = { label: point.label, total: point.total, requests: point.requests, cost: point.cost };
    }
  }
  const points = allPoints.length > MAX_TREND_BUCKETS ? allPoints.slice(-MAX_TREND_BUCKETS) : allPoints;
  return { points, peakBucket: peak };
}

/** 校验并投影按桌面当地时间统计的 24 小时分布。 */
function hourlyDistribution(rawHourly, totalRequests) {
  if (!totalRequests || !Array.isArray(rawHourly) || !rawHourly.length) {
    return { hourly: [], peakHour: null };
  }
  const slots = Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, requests: 0, cost: 0 }));
  for (const row of rawHourly) {
    const hour = metric(row.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new TypeError("用量小时桶无效");
    slots[hour] = {
      hour,
      total: metric(row.total),
      requests: metric(row.requests),
      cost: metric(row.cost),
    };
  }
  let peakHour = null;
  for (const slot of slots) {
    if (slot.total <= 0 && slot.requests <= 0) continue;
    if (!peakHour || slot.total > peakHour.total || (slot.total === peakHour.total && slot.requests > peakHour.requests)) {
      peakHour = { hour: slot.hour, label: pad(slot.hour) + ":00", total: slot.total, requests: slot.requests };
    }
  }
  return { hourly: slots, peakHour };
}

/** 将桌面汇总转换为手机统一口径，保留所有既有字段并补充 TPS 与效率指标。 */
function summary(row, peakBucket, peakHour) {
  const base = metrics(row, SUMMARY_FIELDS);
  const success = row.success != null
    ? metric(row.success)
    : Math.round((base.requests * base.successRate) / 100);
  const failed = Math.max(0, base.requests - success);
  const pricedRequests = Math.max(0, base.requests - base.unpriced);
  const totalInput = base.input + base.cacheRead + base.cacheWrite;
  return {
    ...base,
    success,
    failed,
    fastRequests: defaultedMetric(row.fastRequests),
    fastTokens: defaultedMetric(row.fastTokens),
    fastCost: defaultedMetric(row.fastCost),
    sessions: defaultedMetric(row.sessions),
    activeDays: defaultedMetric(row.activeDays),
    longestStreakDays: defaultedMetric(row.longestStreakDays),
    avgTokensPerRequest: base.requests > 0 ? base.total / base.requests : 0,
    avgOutputPerRequest: base.requests > 0 ? base.output / base.requests : 0,
    avgCostPerRequest: pricedRequests > 0 ? base.cost / pricedRequests : null,
    outputInputRatio: totalInput > 0 ? base.output / totalInput : null,
    firstTokenSamples: defaultedMetric(row.firstTokenSamples),
    totalDurationSamples: defaultedMetric(row.totalDurationSamples),
    avgFirstTokenMs: optionalMetric(row.avgFirstTokenMs),
    avgTotalDurationMs: optionalMetric(row.avgTotalDurationMs),
    ...resolveTpsPair(row),
    ...resolveMedianTpsPair(row),
    ...resolvePeakTpsPair(row),
    tpsSamples: defaultedMetric(row.tpsSamples),
    tpsOutputTokens: defaultedMetric(row.tpsOutputTokens),
    tpsDurationMs: defaultedMetric(row.tpsDurationMs),
    overallTpsSamples: defaultedMetric(row.overallTpsSamples),
    overallTpsOutputTokens: defaultedMetric(row.overallTpsOutputTokens),
    overallTpsDurationMs: defaultedMetric(row.overallTpsDurationMs),
    peakBucket,
    peakHour,
  };
}

/** 执行注入的只读查询，返回手机汇总。无效范围或不符合约定的统计值会抛错。 */
async function readUsage(query, range, now) {
  const filters = usageFilters(range, now);
  const data = await query(filters);
  const period = resolvePeriod(data, range);
  const { points: trend, peakBucket } = chart(data.trend, period, { from: filters.from, to: now });
  const totalRequests = metric(data.summary.requests);
  const { hourly, peakHour } = hourlyDistribution(data.hourly, totalRequests);
  const summaryData = summary(data.summary, peakBucket, peakHour);
  return {
    range,
    period,
    generatedAt: metric(data.generatedAt),
    summary: summaryData,
    agents: data.agents.map(row => group(row, sourceName(row.name), summaryData)),
    providers: data.providers
      .map(row => group(row, row.providerName, summaryData))
      .sort((a, b) => (b.total - a.total) || (b.requests - a.requests) || a.name.localeCompare(b.name))
      .slice(0, MAX_GROUPS),
    models: modelGroups(data.models, summaryData),
    modes: modeGroups(data.modes, summaryData),
    trend,
    hourly,
    sourceErrors: data.sourceErrors.map(sourceName),
  };
}

module.exports = { readUsage };
