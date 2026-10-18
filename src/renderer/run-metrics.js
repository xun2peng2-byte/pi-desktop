"use strict";

// ---------------------------------------------------------------------------
// 运行指标 dock：输入框下方居中的一排读数（对齐 dsh 的 composer dock）
//
//   ▁▂ 2 轮 28 步 · 295 tok/s      ▤ 1.5M tok · 缓存命中 98%      ◔ 7%
//
// 每组读数都是按钮：点开是 dsh 那样的明细面板（会话统计 / Token 用量 /
// 上下文构成）。轮/步与 tokens 取 get_session_stats，内核不上报时退回块汇总；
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
  const SEP = '<span class="cm-sep" aria-hidden="true">·</span>';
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

  /**
   * 汇总指标 dock 需要的全部数字。
   * @param {{stats?: object|null, blocks?: object[], timing?: object|null}} input
   *   stats：get_session_stats 的返回；blocks：当前会话的块；
   *   timing：addStep 累加出的整段会话计时与输出 token。
   */
  function summarize({ stats, blocks, timing } = {}) {
    const list = Array.isArray(blocks) ? blocks : [];
    let userMessages = 0;
    let assistantMessages = 0;
    const blockUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const block of list) {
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

    // pi 内核对整个会话（含已压缩历史）记账；dsh / codex 不上报时退回块汇总。
    const reported = stats && stats.tokens && typeof stats.tokens === "object" ? usageTotals(stats.tokens) : null;
    const tokens = reported && reported.total > 0 ? reported : blockUsage;

    const t = timing && typeof timing === "object" ? { ...EMPTY_TIMING, ...timing } : EMPTY_TIMING;
    const seconds = t.decodeMs > 0 ? t.decodeMs / 1000 : 0;
    const tps = seconds > 0 && t.decodeTokens > 0 ? t.decodeTokens / seconds : null;

    const contextUsage = (stats && stats.contextUsage) || {};
    const rawPercent = finite(contextUsage.percent);
    const cacheBase = tokens.input + tokens.cacheRead + tokens.cacheWrite;

    return {
      turns: Math.max(finite(stats && stats.userMessages) || 0, userMessages),
      steps: Math.max(finite(stats && stats.assistantMessages) || 0, assistantMessages),
      tokens,
      speed: tps != null && tps > 0 ? { tps, outputTokens: t.decodeTokens, seconds } : null,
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

  /**
   * 一组读数：有明细时是开面板的按钮，没有明细时退化为纯文字（dsh 同样处理）。
   */
  function statHtml({ stat, icon, label, tip, title, value = "", body = "", tone = "" }) {
    const pill = `${icon}<span class="cm-label">${label}</span>`;
    if (!body) {
      return `<span class="cm-anchor${tone}" data-stat="${stat}"><span class="cm-pill">${pill}</span></span>`;
    }
    const tipAttr = esc(tip);
    return `<span class="cm-anchor${tone}" data-stat="${stat}">` +
      `<button type="button" class="cm-pill" data-cm-toggle aria-haspopup="dialog" aria-expanded="false" ` +
      `aria-label="${tipAttr}" data-tip="${tipAttr}">${pill}</button>` +
      `<div class="cm-panel hidden" role="dialog" aria-label="${esc(title)}">` +
      `<span class="cm-panel-head"><span class="cm-panel-title">${icon}${esc(title)}</span>` +
      (value ? `<span class="cm-panel-value">${esc(value)}</span>` : "") + "</span>" +
      '<div class="cm-panel-rule" aria-hidden="true"></div>' + body + "</div></span>";
  }

  function activityHtml(summary) {
    const steps = Math.max(0, Math.round(finite(summary.steps) || 0));
    if (!steps) return "";
    const turns = Math.max(0, Math.round(finite(summary.turns) || 0));
    const speedText = summary.speed ? `${formatSpeed(summary.speed.tps)} tok/s` : "";
    const label = esc(`${turns} 轮 ${steps} 步`) + (speedText ? `${SEP}${esc(speedText)}` : "");
    const t = summary.timing || EMPTY_TIMING;
    const rows = [];
    if (t.llmMs > 0) rows.push(["模型用时", fmtDuration(t.llmMs / 1000)]);
    if (t.ttftSteps > 0) rows.push(["首 token 平均（TTFT）", fmtDuration(t.ttftMs / t.ttftSteps / 1000)]);
    if (summary.speed) rows.push(["输出速度（TPS）", `${formatSpeed(summary.speed.tps)} tok/s`]);
    return statHtml({
      stat: "activity",
      icon: ICON_ACTIVITY,
      label,
      tip: `本会话 ${turns} 轮 ${steps} 步${speedText ? `，输出速度 ${speedText}` : ""} · 点击查看会话耗时明细`,
      title: "会话统计",
      body: rows.length ? detailsHtml(rows) : "",
    });
  }

  function usageHtml(summary) {
    const tokens = summary.tokens || {};
    const total = Math.max(0, Math.round(finite(tokens.total) || 0));
    if (!total) return "";
    const hit = summary.cacheHit;
    const label = `${esc(`${formatTokens(total)} tok`)}${hit ? `${SEP}${esc(`缓存命中 ${hit}%`)}` : ""}`;
    const rows = [];
    if (hit) rows.push(["缓存命中", `${hit}%`]);
    rows.push(["未缓存输入", `${formatExactTokens(tokens.input)} tok`]);
    rows.push(["缓存读取", `${formatExactTokens(tokens.cacheRead)} tok`]);
    if (tokens.cacheWrite > 0) rows.push(["缓存写入", `${formatExactTokens(tokens.cacheWrite)} tok`]);
    rows.push(["输出", `${formatExactTokens(tokens.output)} tok`]);
    return statHtml({
      stat: "usage",
      icon: ICON_TOKENS,
      label,
      tip: `会话累计 ${formatExactTokens(total)} tokens${hit ? `，缓存命中 ${hit}%` : ""} · 点击查看用量明细`,
      title: "Token 用量",
      value: `${formatExactTokens(total)} tok`,
      body: detailsHtml(rows),
    });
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

  function contextHtml(summary, breakdown) {
    const percent = summary.contextPercent;
    // 新会话的 0 / 0 占用（内核还没量过）不占位，避免出现无意义的 0%。
    if (percent == null || (percent <= 0 && !(summary.contextTokens > 0))) return "";
    const tone = percent >= CONTEXT_DANGER_PERCENT ? " danger"
      : percent >= CONTEXT_WARN_PERCENT ? " warn" : "";
    const figures = summary.contextTokens != null && summary.contextWindow
      ? `~${formatTokens(summary.contextTokens)} / ${formatTokens(summary.contextWindow)}`
      : "";
    return statHtml({
      stat: "context",
      icon: contextRingSvg(percent),
      label: `${Math.round(percent)}%`,
      tone: ` cm-context${tone}`,
      tip: `上下文已用 ${Math.round(percent)}%${figures ? `（${figures} tokens）` : ""} · 点击查看构成`,
      title: "上下文已用",
      value: figures,
      body: contextBody(summary, breakdown),
    });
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

  /**
   * 把汇总渲染进 dock。没有可展示的数字时隐藏整行。
   * @returns {boolean} 是否显示了内容
   */
  function renderInto(el, summary, { breakdown = null } = {}) {
    if (!el) return false;
    bindDock(el);
    const s = summary || {};
    const html = [activityHtml(s), usageHtml(s), contextHtml(s, breakdown)].filter(Boolean).join("");
    if (el.innerHTML !== html) el.innerHTML = html;
    el.hidden = !html;
    applyOpenState(el);
    return !!html;
  }

  return {
    summarize,
    addStep,
    renderInto,
    formatTokens,
    formatExactTokens,
    formatSpeed,
    formatCacheHit,
  };
});
