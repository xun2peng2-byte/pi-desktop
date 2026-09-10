"use strict";

// 峰谷定价单元测试（src/renderer/provider-cost.js + usage-records 集成）：
// 高峰时段解析、时区/星期/边界/跨天判断、cost 标准化、按时间选价与重算成本。
// 时间线：2026-09-10 为周四；北京时间 = UTC+8。

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isPeakTime,
  normalizePricing,
  parsePeakHours,
  selectRates,
} = require("../src/renderer/provider-cost");
const { COMPACT, addCompactUsage } = require("../src/main/usage-records");
const { repriceUsage } = require("../src/main/usage");

const PEAK_HOURS = "Mon-Fri 9:00-12:00,14:00-18:00";
// 周四北京 10:00（高峰）、周四北京 22:00（低谷）、周六北京 10:00（周末低谷）
const THU_PEAK = Date.parse("2026-09-10T02:00:00Z");
const THU_OFFPEAK = Date.parse("2026-09-10T14:00:00Z");
const SAT_MORNING = Date.parse("2026-09-12T02:00:00Z");

const PEAK_PRICING = {
  input: 5,
  output: 30,
  cacheRead: 0.5,
  cacheWrite: 6.25,
  offPeak: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 },
  peakHours: PEAK_HOURS,
  tz: "Asia/Shanghai",
};

const USAGE1 = {
  input: 100,
  output: 50,
  cacheRead: 50,
  cacheWrite: 10,
  totalTokens: 210,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.2, total: 3.7 },
};

test("parsePeakHours 解析星期范围、列表与多个时段", () => {
  const windows = parsePeakHours(PEAK_HOURS);
  assert.equal(windows.length, 2);
  assert.deepEqual([...windows[0].days].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.deepEqual([windows[0].from, windows[0].to], [540, 720]);
  assert.deepEqual([windows[1].from, windows[1].to], [840, 1080]);
  assert.deepEqual([...parsePeakHours("Sat-Sun 0:00-24:00")[0].days].sort((a, b) => a - b), [0, 6]);
  assert.deepEqual([...parsePeakHours("Mon,Wed,Fri 9:00-18:00")[0].days].sort((a, b) => a - b), [1, 3, 5]);
});

test("parsePeakHours 拒绝非法格式", () => {
  const invalid = ["", "Mon-Fri", "Xxx 9:00-12:00", "Mon 9:00-9:00", "Mon 24:30-25:00", "Mon 9:00", "Mon 9:00-12:00-"];
  for (const text of invalid) {
    assert.equal(parsePeakHours(text), null, JSON.stringify(text));
  }
});

test("isPeakTime 按时区与星期判断高峰", () => {
  const windows = parsePeakHours(PEAK_HOURS);
  assert.equal(isPeakTime(THU_PEAK, windows, "Asia/Shanghai"), true);
  assert.equal(isPeakTime(THU_OFFPEAK, windows, "Asia/Shanghai"), false);
  assert.equal(isPeakTime(SAT_MORNING, windows, "Asia/Shanghai"), false);
  // 同一时刻在 UTC 为 02:00，不落在 Mon-Fri 9:00-12:00 内
  assert.equal(isPeakTime(THU_PEAK, windows, "UTC"), false);
});

test("isPeakTime 含起始不含结束，支持跨天窗口", () => {
  const windows = parsePeakHours(PEAK_HOURS);
  assert.equal(isPeakTime(Date.parse("2026-09-10T01:00:00Z"), windows, "Asia/Shanghai"), true); // 北京 9:00
  assert.equal(isPeakTime(Date.parse("2026-09-10T03:59:00Z"), windows, "Asia/Shanghai"), true); // 北京 11:59
  assert.equal(isPeakTime(Date.parse("2026-09-10T04:00:00Z"), windows, "Asia/Shanghai"), false); // 北京 12:00
  assert.equal(isPeakTime(Date.parse("2026-09-10T06:00:00Z"), windows, "Asia/Shanghai"), true); // 北京 14:00
  assert.equal(isPeakTime(Date.parse("2026-09-10T10:00:00Z"), windows, "Asia/Shanghai"), false); // 北京 18:00

  const overnight = parsePeakHours("Mon 22:00-06:00");
  assert.equal(isPeakTime(Date.parse("2026-09-14T15:00:00Z"), overnight, "Asia/Shanghai"), true); // 周一北京 23:00
  assert.equal(isPeakTime(Date.parse("2026-09-14T21:00:00Z"), overnight, "Asia/Shanghai"), true); // 周二北京 5:00
  assert.equal(isPeakTime(Date.parse("2026-09-14T23:00:00Z"), overnight, "Asia/Shanghai"), false); // 周二北京 7:00
});

test("normalizePricing 保留峰谷配置，非法峰谷被忽略", () => {
  const base = { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 0 };
  assert.equal(normalizePricing(base).offPeak, null);
  const priced = normalizePricing(PEAK_PRICING);
  assert.equal(priced.offPeak.input, 2.5);
  assert.equal(priced.peakWindows.length, 2);
  assert.equal(priced.timeZone, "Asia/Shanghai");
  // offPeak 缺键 / peakHours 非法：峰谷被忽略，主价格保留
  const incomplete = normalizePricing({ ...base, offPeak: { input: 1 }, peakHours: PEAK_HOURS });
  assert.equal(incomplete.offPeak, null);
  assert.equal(incomplete.input, 2);
  assert.equal(normalizePricing({ ...base, offPeak: PEAK_PRICING.offPeak, peakHours: "bad" }).offPeak, null);
  assert.deepEqual(normalizePricing(base), { ...base, offPeak: null, peakWindows: null, timeZone: null });
  assert.equal(normalizePricing({ input: 2 }), null);
});

test("selectRates 无峰谷配置或时间未知时用高峰价", () => {
  const priced = normalizePricing(PEAK_PRICING);
  assert.equal(selectRates(priced, THU_PEAK).input, 5);
  assert.equal(selectRates(priced, THU_OFFPEAK).input, 2.5);
  assert.equal(selectRates(priced, undefined).input, 5);
  const plain = normalizePricing({ input: 2, output: 8, cacheRead: 0.04, cacheWrite: 0 });
  assert.equal(selectRates(plain, THU_OFFPEAK).input, 2);
});

test("repriceUsage 按记录时间选择峰谷价格", () => {
  assert.deepEqual(repriceUsage(USAGE1, PEAK_PRICING, THU_PEAK).cost, {
    input: 0.0005,
    output: 0.0015,
    cacheRead: 0.000025,
    cacheWrite: 0.0000625,
    total: 0.0020875,
  });
  assert.equal(repriceUsage(USAGE1, PEAK_PRICING, THU_OFFPEAK).cost.total, 0.00104375);
  // 无时间戳（手动调用）退回高峰价
  assert.equal(repriceUsage(USAGE1, PEAK_PRICING).cost.total, 0.0020875);
});

test("addCompactUsage 按 compact 记录时间选择峰谷价格", () => {
  const item = [];
  item[COMPACT.TIMESTAMP] = THU_OFFPEAK;
  item[COMPACT.INPUT] = 1000;
  item[COMPACT.OUTPUT] = 1000;
  item[COMPACT.CACHE_READ] = 0;
  item[COMPACT.CACHE_WRITE] = 0;
  item[COMPACT.TOTAL] = 2000;
  item[COMPACT.COST_TOTAL] = 99;
  item[COMPACT.SUCCESS] = 1;
  const target = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, requests: 0, success: 0,
    firstTokenMs: 0, firstTokenSamples: 0, totalDurationMs: 0, totalDurationSamples: 0,
    tpsOutputTokens: 0, tpsDurationMs: 0, tpsSamples: 0,
  };
  addCompactUsage(target, item, normalizePricing(PEAK_PRICING), null, null);
  assert.equal(target.cost, (1000 * 2.5 + 1000 * 15) / 1e6);
});
