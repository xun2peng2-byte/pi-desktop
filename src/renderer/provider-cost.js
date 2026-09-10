"use strict";

// 模型价格（models.json 中 model.cost）的标准化、峰谷时段解析与按时间选价。
// 基础结构：{ input, output, cacheRead, cacheWrite }，单位 USD / 百万 tokens。
// 峰谷扩展（可选）：
//   cost.offPeak   与基础结构相同的低谷时段价格
//   cost.peakHours 高峰时段串，如 "Mon-Fri 9:00-12:00,14:00-18:00"；其余时段视为低谷
//   cost.tz        时段时区（IANA 名，如 "Asia/Shanghai"）；缺省用本机时区
// main 进程与 renderer 共用（UMD 模式同 chat-reference.js）。

(function initProviderCost(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PiProviderCost = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"];
  const DAY_CODES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const WEEKDAY_CODES = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const MINUTES_PER_DAY = 24 * 60;
  const formatterCache = new Map();

  function parseClock(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (minute > 59 || hour > 24 || hour * 60 + minute > MINUTES_PER_DAY) return null;
    return hour * 60 + minute;
  }

  function parseDayName(text) {
    const day = DAY_CODES[String(text).trim().toLowerCase()];
    return day === undefined ? null : day;
  }

  /** "Mon-Fri"（范围）与 "Mon,Wed,Fri"（列表）→ 星期集合；非法返回 null */
  function parseDaySet(text) {
    const days = new Set();
    for (const part of String(text).split(",")) {
      const bounds = part.trim().split("-");
      if (bounds.length === 1) {
        const day = parseDayName(bounds[0]);
        if (day == null) return null;
        days.add(day);
      } else if (bounds.length === 2) {
        const from = parseDayName(bounds[0]);
        const to = parseDayName(bounds[1]);
        if (from == null || to == null) return null;
        for (let offset = 0; offset < 7; offset++) {
          const day = (from + offset) % 7;
          days.add(day);
          if (day === to) break;
        }
      } else {
        return null;
      }
    }
    return days.size ? days : null;
  }

  /** 解析 "Mon-Fri 9:00-12:00,14:00-18:00" → [{ days, from, to }]（分钟制）；非法返回 null */
  function parsePeakHours(text) {
    const raw = String(text == null ? "" : text).trim();
    if (!raw) return null;
    const spaceIndex = raw.search(/\s/);
    if (spaceIndex <= 0) return null;
    const days = parseDaySet(raw.slice(0, spaceIndex));
    if (!days) return null;
    const windows = [];
    for (const part of raw.slice(spaceIndex + 1).split(",")) {
      const bounds = part.split("-");
      if (bounds.length !== 2) return null;
      const from = parseClock(bounds[0]);
      const to = parseClock(bounds[1]);
      if (from == null || to == null || from === to) return null;
      windows.push({ days, from, to });
    }
    return windows.length ? windows : null;
  }

  let cachedLocalTimeZone = null;
  function localTimeZone() {
    if (!cachedLocalTimeZone) {
      cachedLocalTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    }
    return cachedLocalTimeZone;
  }

  function normalizeTimeZone(value) {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name) return localTimeZone();
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
    } catch {
      return localTimeZone();
    }
  }

  function clockFormatter(timeZone) {
    let formatter = formatterCache.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      formatterCache.set(timeZone, formatter);
    }
    return formatter;
  }

  function localClock(timestamp, timeZone) {
    const parts = clockFormatter(timeZone).formatToParts(new Date(timestamp));
    const value = (type) => {
      const part = parts.find((item) => item.type === type);
      return part ? part.value : "";
    };
    return {
      day: WEEKDAY_CODES[value("weekday")],
      minutes: Number(value("hour")) * 60 + Number(value("minute")),
    };
  }

  function inWindow(clock, window) {
    if (window.to > window.from) {
      return window.days.has(clock.day) && clock.minutes >= window.from && clock.minutes < window.to;
    }
    // 跨天窗口（如 Mon 22:00-06:00）：当天 from 之后，或次日 to 之前
    if (window.days.has(clock.day) && clock.minutes >= window.from) return true;
    return window.days.has((clock.day + 6) % 7) && clock.minutes < window.to;
  }

  function isPeakTime(timestamp, windows, timeZone) {
    if (!windows || !Number.isFinite(timestamp)) return false;
    const clock = localClock(timestamp, normalizeTimeZone(timeZone));
    return windows.some((window) => inWindow(clock, window));
  }

  function normalizeRates(source) {
    if (!source || typeof source !== "object") return null;
    const rates = {};
    for (const key of COST_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) return null;
      const rate = Number(source[key]);
      if (!Number.isFinite(rate) || rate < 0) return null;
      rates[key] = rate;
    }
    return rates;
  }

  /**
   * 标准化 model.cost：主价格四键齐全且合法才有效（否则 null，沿用原契约）。
   * offPeak 或 peakHours 缺失/非法时忽略峰谷，仅保留主价格。
   */
  function normalizePricing(pricing) {
    const base = normalizeRates(pricing);
    if (!base) return null;
    const offPeak = normalizeRates(pricing.offPeak);
    const peakWindows = offPeak ? parsePeakHours(pricing.peakHours) : null;
    if (!offPeak || !peakWindows) return { ...base, offPeak: null, peakWindows: null, timeZone: null };
    return { ...base, offPeak, peakWindows, timeZone: normalizeTimeZone(pricing.tz) };
  }

  /** 按请求时间选价：命中高峰窗口用主价，否则用低谷价；无峰谷配置或时间未知时用主价 */
  function selectRates(pricing, timestamp) {
    if (!pricing || !pricing.offPeak || !pricing.peakWindows || !Number.isFinite(timestamp)) return pricing;
    return isPeakTime(timestamp, pricing.peakWindows, pricing.timeZone) ? pricing : pricing.offPeak;
  }

  return { COST_KEYS, isPeakTime, normalizePricing, normalizeTimeZone, parsePeakHours, selectRates };
});
