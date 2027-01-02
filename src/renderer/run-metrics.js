"use strict";

// ---------------------------------------------------------------------------
// 运行指标 chip：输入框工具栏里的一个读数（上下文占用优先，其次速度 / tokens / 轮数）
//
//   ◔ 7%      悬停或点击 → 一个面板：输出速率 / 上下文已用 / Token 用量 / 会话
//
// 模型身份统一由旁边的模型选择器展示，这里不重复模型名；没有指标数据时整颗隐藏。
// 轮/步与 tokens 取 get_session_stats，内核不上报时退回块汇总；
// 输出速度按本进程实测的每步「首个增量 → 消息落地」窗口累加整段会话，
// 与 dsh 的整段速度同口径。
// ---------------------------------------------------------------------------

(function initRunMetrics(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiRunMetrics = api;
})(typeof window !== "undefined" ? window : globalThis, function createRunMetricsApi() {
  // 14px 图标：仪表（轮/步 · 速度）、库（tokens）、占用环（弧长随占用变化）
  const ICON_ACTIVITY = '<svg class="cm-icon" viewBox="0 0 16 16" aria-hidden="true">' +
    '<path d="M2.6 11.4a5.6 5.6 0 1 1 10.8 0"/>' +
    '<path d="M8 11.4l2.4-3.1" stroke-linecap="round"/></svg>';
  const ICON_TOKENS = '<svg class="cm-icon" viewBox="0 0 16 16" aria-hidden="true">' +
    '<ellipse cx="8" cy="4.4" rx="5" ry="2"/>' +
    '<path d="M3 4.4v7c0 1.1 2.2 2 5 2s5-.9 5-2v-7"/>' +
    '<path d="M3 7.9c0 1.1 2.2 2 5 2s5-.9 5-2"/></svg>';
  /** 环几何：14px viewBox、2px 描边（与 dsh 的占用环一致） */
  const RING_RADIUS = 5.5;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
  const CONTEXT_WARN_PERCENT = 70;
  const CONTEXT_DANGER_PERCENT = 90;
  const RATE_HISTORY_LIMIT = 12;
  /** 上下文构成行：数组顺序即分段条颜色顺序 */
  const CONTEXT_ROWS = Object.freeze([
    { key: "systemTokens", label: "系统提示词", cls: "cm-system" },
    { key: "toolsTokens", label: "工具定义", cls: "cm-tools" },
    { key: "messageTokens", label: "对话消息", cls: "cm-messages" },
  ]);
  const EMPTY_TIMING = Object.freeze({ llmMs: 0, decodeMs: 0, decodeTokens: 0, ttftMs: 0, ttftSteps: 0 });

  function finite(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** 紧凑计数：517 / 12.3K / 100K / 1.5M（百位以上不再保留小数） */
  function formatTokens(value) {
    const n = Math.max(0, Math.round(finite(value) || 0));
    if (n < 1000) return String(n);
    const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
    return n < 1e6 ? `${scaled(n / 1e3)}K` : `${scaled(n / 1e6)}M`;
  }

  /** 精确计数：12345 → 12,345（面板与 tooltip 用） */
  function formatExactTokens(value) {
    const n = Math.max(0, Math.round(finite(value) || 0));
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  /** 输出速度：295 / 9.4（单位由调用方补） */
  function formatSpeed(value) {
    const n = Math.max(0, finite(value) || 0);
    return n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10);
  }

  function safeFmtDuration(seconds) {
    if (typeof fmtDuration === "function") return fmtDuration(seconds);
    const s = Math.max(0, finite(seconds) || 0);
    if (s < 1) return `${Math.round(s * 1000)}ms`;
    return `${s >= 10 ? s.toFixed(1) : s.toFixed(2)}s`;
  }

  /**
   * 记录单步实测速度快照（最近一步 TPS + 最近 12 步历史），供工具栏实时读数和迷你趋势线使用。
   * 当 decodeMs 过短（<250ms，如单 chunk 批量返回）时退回整步耗时，避免出现虚假超高尖峰。
   */
  function recordStepRate(prev, { outputTokens, startedAt, firstDeltaAt, endedAt, firstTokenMs, totalDurationMs, modelId } = {}) {
    const output = Math.max(0, finite(outputTokens) || 0);
    let totalMs = finite(totalDurationMs);
    let ttftMs = finite(firstTokenMs);
    if (totalMs == null) {
      const start = finite(startedAt);
      const end = finite(endedAt);
      if (start != null && end != null && end > start) totalMs = end - start;
    }
    if (ttftMs == null) {
      const start = finite(startedAt);
      const first = finite(firstDeltaAt);
      const end = finite(endedAt);
      if (start != null && first != null && end != null && first >= start && first <= end) ttftMs = first - start;
    }
    let decodeMs = null;
    if (totalMs != null && ttftMs != null && totalMs > ttftMs) decodeMs = totalMs - ttftMs;
    const effectiveMs = decodeMs != null && decodeMs >= 250
      ? decodeMs
      : totalMs != null && totalMs >= 250
        ? totalMs
        : decodeMs;
    const tps = output > 0 && effectiveMs != null && effectiveMs > 0
      ? (output * 1000) / effectiveMs
      : null;
    const cleanModel = typeof modelId === "string" && modelId.trim() && modelId.trim().toLowerCase() !== "unknown"
      ? modelId.trim()
      : (prev && prev.modelId) || "";
    const prevHistory = prev && Array.isArray(prev.history) ? prev.history : [];
    const history = tps != null && tps > 0
      ? [...prevHistory, tps].slice(-RATE_HISTORY_LIMIT)
      : prevHistory;
    if (tps == null && !cleanModel && !history.length) return prev || null;
    return {
      tps: tps != null ? tps : (prev ? prev.tps : null),
      outputTokens: tps != null ? output : (prev ? prev.outputTokens : 0),
      decodeMs: tps != null ? effectiveMs : (prev ? prev.decodeMs : 0),
      ttftMs: ttftMs != null ? ttftMs : (prev ? prev.ttftMs : null),
      modelId: cleanModel,
      history,
      updatedAt: Date.now(),
    };
  }

  /**
   * 缓存命中率文本：默认取整；未完全命中但会四舍五入成 100 时向下取一位小数，
   * 避免把没完全命中的比例说成 100%。
   */
  function formatCacheHit(cacheRead, base) {
    if (!(base > 0)) return null;
    if (cacheRead >= base) return "100";
    const ratio = (cacheRead / base) * 100;
    if (Math.round(ratio) < 100) return String(Math.round(ratio));
    return (Math.floor(ratio * 10) / 10).toFixed(1);
  }

  /** 一组 tokens 计数：total 缺失时用四项之和（缓存读写也算进总量） */
  function usageTotals(usage) {
    const u = usage && typeof usage === "object" ? usage : {};
    const input = Math.max(0, finite(u.input) || 0);
    const output = Math.max(0, finite(u.output) || 0);
    const cacheRead = Math.max(0, finite(u.cacheRead) || 0);
    const cacheWrite = Math.max(0, finite(u.cacheWrite) || 0);
    const reported = finite(u.total);
    const sum = input + output + cacheRead + cacheWrite;
    return { input, output, cacheRead, cacheWrite, total: reported != null && reported > 0 ? reported : sum };
  }

  /**
   * 把一步的用时与输出 token 累加进会话总计（不改入参，返回新对象）。
   * 速度窗口与 dsh 一致：只算「首个增量 → 消息落地」，纯工具调用的步不计入
   * 分母，也不给速度贡献 token。
   */
  function addStep(prev, { outputTokens, startedAt, firstDeltaAt, endedAt } = {}) {
    const base = prev && typeof prev === "object" ? { ...EMPTY_TIMING, ...prev } : EMPTY_TIMING;
    const start = finite(startedAt);
    const end = finite(endedAt);
    if (start == null || end == null || end <= start) return prev || null;
    const first = finite(firstDeltaAt);
    const next = { ...base, llmMs: base.llmMs + (end - start) };
    if (first == null || first < start || first > end) return next;
    next.ttftMs = base.ttftMs + (first - start);
    next.ttftSteps = base.ttftSteps + 1;
    if (end > first) {
      next.decodeMs = base.decodeMs + (end - first);
      next.decodeTokens = base.decodeTokens + Math.max(0, finite(outputTokens) || 0);
    }
    return next;
  }

  // O(1) 缓存最近一次 blocks 汇总：流式期间每 350ms 刷新实时速率时避免反复遍历整段 state.blocks。
  let cachedBlockStats = null;

  function aggregateBlockStats(list) {
    const len = list.length;
    const first = len > 0 ? list[0] : null;
    const last = len > 0 ? list[len - 1] : null;
    const lastUsage = last && typeof last === "object" ? last.usage || null : null;
    if (
      cachedBlockStats &&
      cachedBlockStats.list === list &&
      cachedBlockStats.len === len &&
      cachedBlockStats.first === first &&
      cachedBlockStats.last === last &&
      cachedBlockStats.lastUsage === lastUsage
    ) {
      return cachedBlockStats;
    }
    let userMessages = 0;
    let assistantMessages = 0;
    const blockUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (let i = 0; i < len; i++) {
      const block = list[i];
      if (!block) continue;
      if (block.kind === "user") userMessages += 1;
      else if (block.kind === "assistant") assistantMessages += 1;
      if (!block.usage || typeof block.usage !== "object") continue;
      const part = usageTotals(block.usage);
      blockUsage.input += part.input;
      blockUsage.output += part.output;
      blockUsage.cacheRead += part.cacheRead;
      blockUsage.cacheWrite += part.cacheWrite;
      blockUsage.total += part.total;
    }
    cachedBlockStats = { list, len, first, last, lastUsage, userMessages, assistantMessages, blockUsage };
    return cachedBlockStats;
  }

  /**
   * 汇总指标 dock 需要的全部数字。
   * @param {{stats?: object|null, blocks?: object[], timing?: object|null, model?: {id?: string, routedId?: string, actualId?: string}|null, lastStep?: object|null, liveRate?: object|null}} input
   *   stats：get_session_stats 的返回；blocks：当前会话的块；
   *   timing：addStep 累加出的整段会话计时与输出 token；
   *   model：当前模型、选择器已显示的路由目标及实际响应模型；
   *   lastStep：recordStepRate 产出的最近一步 TPS 与历史；
   *   liveRate：流式输出中的实时速率估计（{ tps, streaming }）。
   */
  function summarize({ stats, blocks, timing, model, lastStep, liveRate } = {}) {
    const list = Array.isArray(blocks) ? blocks : [];
    const { userMessages, assistantMessages, blockUsage } = aggregateBlockStats(list);

    // pi 内核对整个会话（含已压缩历史）记账；dsh / codex 不上报时退回块汇总。
    const reported = stats && stats.tokens && typeof stats.tokens === "object" ? usageTotals(stats.tokens) : null;
    const tokens = reported && reported.total > 0 ? reported : blockUsage;

    const t = timing && typeof timing === "object" ? { ...EMPTY_TIMING, ...timing } : EMPTY_TIMING;
    const seconds = t.decodeMs > 0 ? t.decodeMs / 1000 : 0;
    const tps = seconds > 0 && t.decodeTokens > 0 ? t.decodeTokens / seconds : null;

    const contextUsage = (stats && stats.contextUsage) || {};
    const rawPercent = finite(contextUsage.percent);
    const cacheBase = tokens.input + tokens.cacheRead + tokens.cacheWrite;

    const stepTps = finite(lastStep && lastStep.tps);
    const liveTps = finite(liveRate && liveRate.tps);
    const isStreaming = !!(liveRate && liveRate.streaming);
    const rateHistory = lastStep && Array.isArray(lastStep.history)
      ? lastStep.history.filter((v) => finite(v) != null && v > 0).slice(-RATE_HISTORY_LIMIT)
      : [];
    const displayTps = isStreaming && liveTps != null && liveTps > 0
      ? { tps: liveTps, live: true, estimated: true }
      : stepTps != null && stepTps > 0
        ? { tps: stepTps, live: isStreaming, estimated: false }
        : tps != null && tps > 0
          ? { tps, live: isStreaming, estimated: false }
          : null;

    const cleanId = (v) => {
      const s = typeof v === "string" ? v.trim() : "";
      return s.toLowerCase() === "unknown" ? "" : s;
    };
    // 虚拟模型的路由目标已在选择器显示，不用上一次的速率快照推断本次路由。
    const actualId = cleanId(model?.routedId) ? "" : cleanId(model?.actualId ?? lastStep?.modelId);
    const actualModelId = actualId === cleanId(model?.id) ? "" : actualId;

    return {
      turns: Math.max(finite(stats && stats.userMessages) || 0, userMessages),
      steps: Math.max(finite(stats && stats.assistantMessages) || 0, assistantMessages),
      tokens,
      speed: tps != null && tps > 0 ? { tps, outputTokens: t.decodeTokens, seconds } : null,
      lastSpeed: stepTps != null && stepTps > 0
        ? { tps: stepTps, outputTokens: finite(lastStep.outputTokens) || 0, ttftMs: finite(lastStep.ttftMs) }
        : null,
      displaySpeed: displayTps,
      rateHistory,
      actualModelId,
      cacheHit: formatCacheHit(tokens.cacheRead, cacheBase),
      timing: t,
      contextPercent: rawPercent == null ? null : Math.max(0, Math.min(100, Math.round(rawPercent))),
      contextTokens: finite(contextUsage.tokens),
      contextWindow: finite(contextUsage.contextWindow),
    };
  }

  function contextRingSvg(percent) {
    const clamped = Math.max(0, Math.min(100, finite(percent) || 0));
    const dash = `${(RING_CIRCUMFERENCE * clamped) / 100} ${RING_CIRCUMFERENCE}`;
    return '<svg class="cm-icon cm-ring" viewBox="0 0 14 14" aria-hidden="true">' +
      `<circle class="cm-ring-track" cx="7" cy="7" r="${RING_RADIUS}"/>` +
      `<circle class="cm-ring-fill" cx="7" cy="7" r="${RING_RADIUS}" transform="rotate(-90 7 7)" stroke-dasharray="${dash}"/>` +
      "</svg>";
  }

  function detailsHtml(rows) {
    return '<dl class="cm-details">' +
      rows.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join("") + "</dl>";
  }

  function sectionHtml(title, value, body) {
    return '<section class="cm-section">' +
      `<div class="cm-panel-head"><span class="cm-panel-title">${esc(title)}</span>` +
      (value ? `<span class="cm-panel-value">${esc(value)}</span>` : "") + "</div>" + body + "</section>";
  }

  function rateSparklineSvg(values) {
    if (!Array.isArray(values) || values.length < 2) return "";
    const width = 92;
    const height = 22;
    const padX = 2;
    const padY = 3;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max > min ? max - min : 1;
    const stepX = (width - padX * 2) / (values.length - 1);
    const coords = values.map((v, idx) => {
      const x = padX + idx * stepX;
      const y = max > min
        ? height - padY - ((v - min) / span) * (height - padY * 2)
        : height / 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const last = coords[coords.length - 1].split(",");
    return `<svg class="cm-sparkline" viewBox="0 0 ${width} ${height}" aria-hidden="true">` +
      `<polyline class="cm-sparkline-line" points="${coords.join(" ")}"/>` +
      `<circle class="cm-sparkline-dot" cx="${last[0]}" cy="${last[1]}" r="2.2"/></svg>`;
  }

  function speedSection(summary) {
    const disp = summary.displaySpeed;
    if (!disp) return "";
    const history = Array.isArray(summary.rateHistory) ? summary.rateHistory : [];
    const prefix = disp.estimated ? "~" : "";
    const liveDot = disp.live ? '<span class="cm-live-dot" aria-hidden="true"></span>' : "";
    const speedText = `${prefix}${formatSpeed(disp.tps)} tok/s`;
    const body =
      `<div class="cm-rate-hero${disp.live ? " is-live" : ""}">` +
      `<div class="cm-rate-main">${liveDot}<strong class="cm-rate-value">${esc(speedText)}</strong>` +
      `<span class="cm-rate-tag">${disp.live ? (disp.estimated ? "实时估算" : "生成中") : "最近速率"}</span></div>` +
      rateSparklineSvg(history) +
      "</div>";
    return sectionHtml("输出速率", "", body);
  }

  function activitySection(summary) {
    const steps = Math.max(0, Math.round(finite(summary.steps) || 0));
    if (!steps) return "";
    const turns = Math.max(0, Math.round(finite(summary.turns) || 0));
    const t = summary.timing || EMPTY_TIMING;
    const rows = [];
    if (t.llmMs > 0) rows.push(["模型用时", safeFmtDuration(t.llmMs / 1000)]);
    if (t.ttftSteps > 0) rows.push(["首 token 平均（TTFT）", safeFmtDuration(t.ttftMs / t.ttftSteps / 1000)]);
    if (summary.lastSpeed) rows.push(["最近一步（TPS）", `${formatSpeed(summary.lastSpeed.tps)} tok/s`]);
    if (summary.speed) rows.push(["会话平均（TPS）", `${formatSpeed(summary.speed.tps)} tok/s`]);
    return sectionHtml("会话", `${turns} 轮 ${steps} 步`, rows.length ? detailsHtml(rows) : "");
  }

  function usageSection(summary) {
    const tokens = summary.tokens || {};
    const total = Math.max(0, Math.round(finite(tokens.total) || 0));
    if (!total) return "";
    const rows = [];
    if (summary.cacheHit) rows.push(["缓存命中", `${summary.cacheHit}%`]);
    rows.push(["未缓存输入", `${formatExactTokens(tokens.input)} tok`]);
    rows.push(["缓存读取", `${formatExactTokens(tokens.cacheRead)} tok`]);
    if (tokens.cacheWrite > 0) rows.push(["缓存写入", `${formatExactTokens(tokens.cacheWrite)} tok`]);
    rows.push(["输出", `${formatExactTokens(tokens.output)} tok`]);
    return sectionHtml("Token 用量", `${formatExactTokens(total)} tok`, detailsHtml(rows));
  }

  /** 上下文构成行；扩展未上报（如 Codex 通道）时为空数组 */
  function contextParts(breakdown) {
    if (!breakdown || typeof breakdown !== "object") return [];
    return CONTEXT_ROWS.map((row) => ({
      cls: row.cls,
      label: row.label,
      value: Math.max(0, finite(breakdown[row.key]) || 0),
    }));
  }

  function contextBody(summary, breakdown) {
    const percent = summary.contextPercent;
    const rows = contextParts(breakdown);
    const total = rows.reduce((sum, row) => sum + row.value, 0);
    const segments = total > 0
      ? rows.map((row) => ({ cls: row.cls, width: (percent * row.value) / total })).filter((segment) => segment.width > 0)
      : [{ cls: "", width: percent }];
    const bar = '<div class="cm-bar">' + segments.map((segment) =>
      `<span class="cm-segment${segment.cls ? ` ${segment.cls}` : ""}" style="width:${segment.width}%"></span>`).join("") + "</div>";
    if (!total) return bar;
    const legend = '<dl class="cm-legend">' + rows.map((row) =>
      `<div class="cm-legend-row"><dt><span class="cm-swatch ${row.cls}" aria-hidden="true"></span>${esc(row.label)}</dt>` +
      `<dd>~${esc(formatTokens(row.value))}</dd></div>`).join("") + "</dl>";
    return bar + legend;
  }

  /** 新会话的 0 / 0 占用（内核还没量过）不显示，避免出现无意义的 0% */
  function visibleContextPercent(summary) {
    const percent = summary.contextPercent;
    if (percent == null || (percent <= 0 && !(summary.contextTokens > 0))) return null;
    return percent;
  }

  function contextFigures(summary) {
    return summary.contextTokens != null && summary.contextWindow
      ? `~${formatTokens(summary.contextTokens)} / ${formatTokens(summary.contextWindow)}`
      : "";
  }

  function contextSection(summary, breakdown) {
    const percent = visibleContextPercent(summary);
    if (percent == null) return "";
    const figures = contextFigures(summary);
    return sectionHtml("上下文已用", `${Math.round(percent)}%${figures ? ` · ${figures}` : ""}`, contextBody(summary, breakdown));
  }

  /**
   * 输入框工具栏里的读数 chip：展示上下文占用 / 输出速度 / Token / 轮数，不显示模型名；
   * 悬停或点击展开明细面板（输出速率 / 上下文 / Token 用量 / 会话）。
   */
  function chipHtml(summary, breakdown) {
    const sections = [
      speedSection(summary),
      contextSection(summary, breakdown),
      usageSection(summary),
      activitySection(summary),
    ].filter(Boolean);
    if (!sections.length) return "";
    if (summary.actualModelId) {
      sections.push(`<div class="cm-panel-foot">实际响应模型 <code>${esc(summary.actualModelId)}</code></div>`);
    }
    const percent = visibleContextPercent(summary);
    const total = Math.max(0, Math.round(finite((summary.tokens || {}).total) || 0));
    const disp = summary.displaySpeed || null;
    const speedPrefix = disp && disp.estimated ? "~" : "";
    const speedStr = disp ? `${speedPrefix}${formatSpeed(disp.tps)} tok/s` : "";
    const speedInline = disp
      ? `<span class="cm-speed-sep" aria-hidden="true">·</span>` +
        `<span class="cm-speed${disp.live ? " is-live" : ""}">` +
        (disp.live ? '<span class="cm-live-dot" aria-hidden="true"></span>' : "") +
        `${esc(speedStr)}</span>`
      : "";
    let icon;
    let label;
    let tone = "";
    let aria;
    if (percent != null) {
      icon = contextRingSvg(percent);
      label = `${Math.round(percent)}%`;
      tone = percent >= CONTEXT_DANGER_PERCENT ? " danger" : percent >= CONTEXT_WARN_PERCENT ? " warn" : "";
      const figures = contextFigures(summary);
      aria = `上下文已用 ${Math.round(percent)}%${figures ? `（${figures} tokens）` : ""}${speedStr ? `，输出速度 ${speedStr}` : ""}，查看运行指标`;
    } else if (disp) {
      icon = ICON_ACTIVITY;
      label = speedStr;
      aria = `输出速度 ${speedStr}，查看运行指标`;
    } else if (total) {
      icon = ICON_TOKENS;
      label = `${formatTokens(total)} tok`;
      aria = `会话累计 ${formatExactTokens(total)} tokens，查看运行指标`;
    } else if (summary.turns > 0 || summary.steps > 0) {
      icon = ICON_ACTIVITY;
      label = `${Math.max(0, Math.round(finite(summary.turns) || 0))} 轮`;
      aria = "查看运行指标";
    } else {
      return "";
    }
    const labelIsSpeed = percent == null && !!disp;
    const pillBody = labelIsSpeed
      ? `${disp.live ? '<span class="cm-live-dot" aria-hidden="true"></span>' : icon}<span class="cm-label cm-speed${disp.live ? " is-live" : ""}">${esc(label)}</span>`
      : `${icon}<span class="cm-label">${esc(label)}</span>${speedInline}`;
    return `<span class="cm-anchor cm-context${tone}" data-stat="summary">` +
      `<button type="button" class="cm-pill" data-cm-toggle aria-haspopup="dialog" aria-expanded="false" aria-label="${esc(aria)}">` +
      `${pillBody}</button>` +
      `<div class="cm-panel hidden" role="dialog" aria-label="运行指标">${sections.join('<div class="cm-panel-rule" aria-hidden="true"></div>')}</div></span>`;
  }

  // --- dock 交互：同一时刻只开一个面板，点外面收起 -------------------------------

  let openStat = null;

  function applyAnchorState(anchor) {
    const panel = anchor.querySelector(".cm-panel");
    if (!panel) return;
    const open = anchor.getAttribute("data-stat") === openStat;
    panel.classList.toggle("hidden", !open);
    const button = anchor.querySelector("[data-cm-toggle]");
    if (button) button.setAttribute("aria-expanded", String(open));
  }

  function applyOpenState(el) {
    for (const anchor of el.querySelectorAll(".cm-anchor")) applyAnchorState(anchor);
  }

  function closePanels(el) {
    openStat = null;
    applyOpenState(el);
  }

  function bindDock(el) {
    if (el.dataset.cmBound === "1") return;
    el.dataset.cmBound = "1";
    el.addEventListener("click", (event) => {
      const button = event.target.closest("[data-cm-toggle]");
      const anchor = button && button.closest(".cm-anchor");
      if (!anchor) return;
      const stat = anchor.getAttribute("data-stat");
      openStat = stat === openStat ? null : stat;
      applyOpenState(el);
    });
    document.addEventListener("pointerdown", (event) => {
      if (openStat == null || !event.target.closest) return;
      if (event.target.closest("#composer-metrics")) return;
      closePanels(el);
    });
  }

  function structuralSig(summary, breakdown) {
    const s = summary || {};
    const t = s.tokens || {};
    const disp = s.displaySpeed || null;
    const timing = s.timing || EMPTY_TIMING;
    const history = Array.isArray(s.rateHistory) ? s.rateHistory.join(",") : "";
    const bd = breakdown && typeof breakdown === "object"
      ? `${breakdown.systemTokens || 0},${breakdown.toolsTokens || 0},${breakdown.messageTokens || 0}`
      : "";
    return [
      visibleContextPercent(s) ?? "",
      s.contextTokens ?? "",
      s.contextWindow ?? "",
      t.total || 0, t.input || 0, t.output || 0, t.cacheRead || 0, t.cacheWrite || 0,
      s.turns || 0, s.steps || 0,
      s.actualModelId || "",
      disp ? (disp.live ? "L" : "S") : "",
      disp ? (disp.estimated ? "E" : "A") : "",
      s.lastSpeed ? s.lastSpeed.tps : "",
      s.speed ? s.speed.tps : "",
      timing.llmMs, timing.ttftMs, timing.ttftSteps,
      history, bd,
    ].join("|");
  }

  function patchLiveSpeedInPlace(el, summary) {
    const disp = summary && summary.displaySpeed;
    if (!disp) return false;
    const speedStr = `${disp.estimated ? "~" : ""}${formatSpeed(disp.tps)} tok/s`;
    const pillSpeed = el.querySelector(".cm-pill .cm-speed");
    const rateVal = el.querySelector(".cm-rate-value");
    if (!pillSpeed && !rateVal) return false;
    if (pillSpeed) {
      let textNode = null;
      for (let node = pillSpeed.lastChild; node; node = node.previousSibling) {
        if (node.nodeType === 3) { textNode = node; break; }
      }
      if (textNode) {
        if (textNode.data !== speedStr) textNode.data = speedStr;
      } else {
        pillSpeed.appendChild(document.createTextNode(speedStr));
      }
    }
    if (rateVal && rateVal.textContent !== speedStr) rateVal.textContent = speedStr;
    return true;
  }

  /**
   * 把汇总渲染成输入框工具栏里的一个读数 chip。没有可展示的数字时隐藏。
   * @returns {boolean} 是否显示了内容
   */
  function renderInto(el, summary, { breakdown = null } = {}) {
    if (!el) return false;
    bindDock(el);
    const s = summary || {};
    const sig = structuralSig(s, breakdown);
    if (el.dataset.cmStructSig === sig && el.firstElementChild && patchLiveSpeedInPlace(el, s)) {
      el.hidden = false;
      return true;
    }
    const html = chipHtml(s, breakdown);
    if (el.innerHTML !== html) el.innerHTML = html;
    el.dataset.cmStructSig = html ? sig : "";
    el.hidden = !html;
    applyOpenState(el);
    return !!html;
  }

  /**
   * 提取单轮/单条助手回复的遥测摘要（供回答操作栏页脚展示 TTFT、耗时、吞吐与 Token）。
   * 兼容传入 assistant 块、turnActions 块或 runStats 块。
   */
  function getTurnTelemetry(block) {
    const empty = {
      durationMs: null,
      firstTokenMs: null,
      tokPerSec: null,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
    };
    if (!block || typeof block !== "object") return empty;
    const rs = block.runStats && typeof block.runStats === "object" ? block.runStats : null;
    const sb = block.statsBlock && typeof block.statsBlock === "object"
      ? block.statsBlock
      : (block.kind === "runStats" ? block : null);
    const ab = block.assistantBlock && typeof block.assistantBlock === "object"
      ? block.assistantBlock
      : (block.kind === "assistant" ? block : null);
    const msg = (ab && ab.message) || block.message || null;
    const acpTiming = msg && msg.acpTiming && typeof msg.acpTiming === "object" ? msg.acpTiming : null;

    let durationMs = finite(rs?.durationMs)
      ?? finite(block.durationMs)
      ?? finite(sb?.durationMs)
      ?? finite(ab?.durationMs)
      ?? finite(acpTiming?.totalDurationMs);
    if (durationMs == null && sb && finite(sb.startedAt) != null && finite(sb.endedAt) != null && sb.endedAt >= sb.startedAt) {
      durationMs = sb.endedAt - sb.startedAt;
    }

    const firstTokenMs = finite(rs?.firstTokenMs)
      ?? finite(block.firstTokenMs)
      ?? finite(sb?.firstTokenMs)
      ?? finite(ab?.firstTokenMs)
      ?? finite(acpTiming?.firstTokenMs);

    const rawUsage = rs?.usage || sb?.usage || ab?.usage || msg?.usage || block.usage || null;
    const parsedUsage = rawUsage && typeof rawUsage === "object" ? usageTotals(rawUsage) : null;
    const hasUsage = !!(parsedUsage && (parsedUsage.total > 0 || parsedUsage.output > 0 || parsedUsage.input > 0));

    const inputTokens = finite(rs?.inputTokens)
      ?? finite(sb?.inputTokens)
      ?? finite(ab?.inputTokens)
      ?? (hasUsage ? parsedUsage.input : null);
    const outputTokens = finite(rs?.outputTokens)
      ?? finite(sb?.outputTokens)
      ?? finite(ab?.outputTokens)
      ?? (hasUsage ? parsedUsage.output : null);
    const totalTokens = finite(rs?.totalTokens)
      ?? finite(sb?.totalTokens)
      ?? finite(ab?.totalTokens)
      ?? (hasUsage ? parsedUsage.total : null);

    let tokPerSec = finite(rs?.tokPerSec)
      ?? finite(block.tokPerSec)
      ?? finite(sb?.tokPerSec)
      ?? finite(ab?.tokPerSec)
      ?? finite(ab?.runStats?.tokPerSec);
    // Avoid dividing output tokens by a wall-clock turn span that includes tool execution runs.
    const tpsDurationMs = sb?.hasTools
      ? (finite(rs?.llmDurationMs) ?? finite(sb?.llmDurationMs) ?? finite(ab?.durationMs) ?? finite(acpTiming?.totalDurationMs))
      : durationMs;
    if (tokPerSec == null && outputTokens != null && outputTokens > 0 && tpsDurationMs != null && tpsDurationMs > 0) {
      const decodeMs = firstTokenMs != null && tpsDurationMs > firstTokenMs ? tpsDurationMs - firstTokenMs : tpsDurationMs;
      const effectiveMs = decodeMs >= 250 ? decodeMs : tpsDurationMs >= 250 ? tpsDurationMs : decodeMs;
      if (effectiveMs > 0) tokPerSec = (outputTokens * 1000) / effectiveMs;
    }

    return {
      durationMs: durationMs != null && durationMs >= 0 ? Math.round(durationMs) : null,
      firstTokenMs: firstTokenMs != null && firstTokenMs >= 0 ? Math.round(firstTokenMs) : null,
      tokPerSec: tokPerSec != null && tokPerSec > 0 ? tokPerSec : null,
      totalTokens: totalTokens != null && totalTokens >= 0 ? Math.round(totalTokens) : null,
      inputTokens: inputTokens != null && inputTokens >= 0 ? Math.round(inputTokens) : null,
      outputTokens: outputTokens != null && outputTokens >= 0 ? Math.round(outputTokens) : null,
    };
  }

  return {
    summarize,
    addStep,
    recordStepRate,
    getTurnTelemetry,
    renderInto,
    chipHtml,
    formatTokens,
    formatExactTokens,
    formatSpeed,
    formatCacheHit,
  };
});
