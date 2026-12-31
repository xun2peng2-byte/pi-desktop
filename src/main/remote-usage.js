// 手机只读取桌面用量面板的汇总，查询参数、响应字段和数据源名称均按白名单处理。
"use strict";

const { AGENTS } = require("./usage-sources");
const SOURCE_NAMES = new Set(Object.values(AGENTS));
const RANGE_DAYS = new Map([["today", 1], ["7d", 7], ["30d", 30], ["all", null]]);
const HOUR_MS = 60 * 60 * 1000;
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

/** 限定数值类型，避免将嵌套的请求明细传入任何汇总字段。 */
function metric(value) {
  if (!Number.isFinite(value)) throw new TypeError("用量数值无效");
  return value;
}

const optionalMetric = value => value == null ? null : metric(value);
const metrics = (row, fields) => Object.fromEntries(fields.map(field => [field, metric(row[field])]));

/** 将两版桌面统计转换为同一口径，旧版只记录扣除首字等待后的生成速度。 */
function summary(row) {
  const separate = Object.hasOwn(row, "avgGenerationTokensPerSecond");
  return {
    ...metrics(row, SUMMARY_FIELDS),
    avgFirstTokenMs: optionalMetric(row.avgFirstTokenMs),
    avgTotalDurationMs: optionalMetric(row.avgTotalDurationMs),
    avgTokensPerSecond: separate ? optionalMetric(row.avgTokensPerSecond) : null,
    avgGenerationTokensPerSecond: optionalMetric(separate ? row.avgGenerationTokensPerSecond : row.avgTokensPerSecond),
  };
}

/** 保留供应商和模型的显示名，禁止返回本地路径、网址或多行日志。 */
function group(row, name) {
  if (typeof name !== "string" || /[\r\n\\]|(?:^|\s)(?:[a-z]+:|~|\.\.?)?\//i.test(name)) {
    throw new TypeError("用量分组名称无效");
  }
  return { name, ...metrics(row, GROUP_FIELDS) };
}

/** 旧版按供应商拆分同名模型，手机按模型名称汇总已定价的结果。 */
function modelGroups(models) {
  const totals = new Map();
  for (const row of models) {
    const item = group(row, row.model);
    const previous = totals.get(item.name);
    if (!previous) {
      totals.set(item.name, item);
      continue;
    }
    const sums = GROUP_FIELDS.map(key => [key, previous[key] + item[key]]);
    totals.set(item.name, { name: item.name, ...Object.fromEntries(sums) });
  }
  return [...totals.values()].sort((a, b) => b.total - a.total);
}

/** 仅传递已知的来源名，原始读取异常保留在桌面端。 */
function sourceName(name) {
  if (!SOURCE_NAMES.has(name)) throw new TypeError("用量来源无效");
  return name;
}

const pad = number => String(number).padStart(2, "0");

/** 按桌面当地时间标注每个桶，手机和电脑处于不同时区时仍保持一致。 */
function label(date, period) {
  if (period === "hour") return pad(date.getHours()) + ":00";
  if (period === "day") return (date.getMonth() + 1) + "/" + date.getDate();
  return String(date.getFullYear()).slice(-2) + "/" + pad(date.getMonth() + 1);
}

/** 从区间首日或首个有记录的月份补齐至当前时段，跨夏令时时按当地日历推进天和月。 */
function chart({ trend, period }, { from, to }) {
  if (!trend.length) return [];
  if (!["hour", "day", "month"].includes(period)) throw new TypeError("用量趋势周期无效");
  const totals = new Map(trend.map(row => [metric(row.timestamp), metric(row.total)]));
  const date = new Date(from || trend[0].timestamp);
  const points = [];
  while (+date <= to) {
    points.push({ label: label(date, period), total: totals.get(+date) ?? 0 });
    if (period === "hour") date.setTime(+date + HOUR_MS);
    else if (period === "day") date.setDate(date.getDate() + 1);
    else date.setMonth(date.getMonth() + 1);
  }
  return points;
}

/** 执行注入的只读查询，返回手机汇总。无效范围或不符合约定的统计值会抛错。 */
async function readUsage(query, range, now) {
  const filters = usageFilters(range, now);
  const data = await query(filters);
  return {
    range, generatedAt: metric(data.generatedAt), summary: summary(data.summary),
    agents: data.agents.map(row => group(row, sourceName(row.name))),
    providers: data.providers.map(row => group(row, row.providerName)),
    models: modelGroups(data.models),
    trend: chart(data, { from: filters.from, to: now }),
    sourceErrors: data.sourceErrors.map(sourceName),
  };
}

module.exports = { readUsage };
