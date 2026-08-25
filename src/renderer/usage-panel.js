// Token 使用看板：请求日志、Provider 统计、模型统计。
"use strict";

/* global escapeHtml, fmtTokens */

window.UsagePanel = (() => {
  "use strict";

  const REQUEST_PAGE_SIZE = 50;
  let ctx = null;
  const up = {
    open: false,
    tab: "requests",
    from: "today",
    customFrom: "",
    customTo: "",
    provider: "all",
    model: "all",
    kernel: "all",
    data: null,
    loading: false,
    timer: null,
    pollTimer: null,
    refreshQueued: false,
    requestId: 0,
    offset: 0,
  };
  const renderedRegions = new Map();
  const panel = () => document.getElementById("usage-panel");
  const now = () => new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const isoDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const dateStart = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dateEnd = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() - 1;

  function range() {
    const end = now();
    if (up.from === "custom") {
      let start = up.customFrom ? new Date(`${up.customFrom}T00:00:00`) : end;
      let finish = up.customTo ? new Date(`${up.customTo}T23:59:59.999`) : end;
      if (start > finish) [start, finish] = [finish, start];
      return { from: dateStart(start), to: dateEnd(finish) };
    }
    const days = up.from === "7d" ? 7 : up.from === "30d" ? 30 : 1;
    const start = new Date(end);
    start.setDate(start.getDate() - days + 1);
    return { from: dateStart(start), to: dateEnd(end) };
  }

  function fmtExactTokens(n) {
    return Math.round(Number(n) || 0).toLocaleString("en-US");
  }

  function fmtMoney(n) {
    return `$${(Number(n) || 0).toFixed(4)}`;
  }

  function fmtRate(n) {
    return `${(Number(n) || 0).toFixed(1)}%`;
  }

  function fmtDuration(n) {
    if (n == null || n === "") return "-";
    const value = Number(n);
    if (!Number.isFinite(value) || value < 0) return "-";
    if (value < 1000) return `${Math.round(value)}ms`;
    return `${(value / 1000).toFixed(2)}s`;
  }

  function fmtTps(n) {
    if (n == null || n === "") return "-";
    const value = Number(n);
    if (!Number.isFinite(value) || value < 0) return "-";
    if (value >= 100) return value.toFixed(0);
    if (value >= 10) return value.toFixed(1);
    return value.toFixed(2);
  }

  function fmtDateTime(ms) {
    if (!ms) return "未知时间";
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function icon(kind) {
    const icons = {
      requests: '<svg viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 8h7M2.5 11.5h11" stroke-linecap="round"/><circle cx="12" cy="8" r="1.5"/></svg>',
      provider: '<svg viewBox="0 0 16 16"><path d="M2.5 10.5V6M5.25 12.5v-7M8 10V3.5M10.75 12.5V6M13.5 9V4" stroke-linecap="round"/></svg>',
      model: '<svg viewBox="0 0 16 16"><path d="M2.5 12.5V8.7M6.2 12.5V5.5M9.8 12.5V3.5M13.5 12.5V6.8" stroke-linecap="round"/><path d="M2 13.5h12" stroke-linecap="round"/></svg>',
      refresh: '<svg viewBox="0 0 16 16"><path d="M13 6a5.2 5.2 0 10.3 4.8" stroke-linecap="round"/><path d="M13 2.8v3.7H9.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      calendar: '<svg viewBox="0 0 16 16"><rect x="2.5" y="3.5" width="11" height="10" rx="1.8"/><path d="M5 2.5v2M11 2.5v2M2.5 6.5h11" stroke-linecap="round"/></svg>',
      chevron: '<svg viewBox="0 0 16 16"><path d="M4.5 6.25 8 9.75l3.5-3.5"/></svg>',
      check: '<svg viewBox="0 0 16 16"><path d="m3.5 8.25 2.8 2.8 6.2-6.2"/></svg>',
      left: '<svg viewBox="0 0 16 16"><path d="m9.75 3.5-4.5 4.5 4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      right: '<svg viewBox="0 0 16 16"><path d="m6.25 3.5 4.5 4.5-4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    };
    return icons[kind] || "";
  }

  function emptyState(text) {
    return `<div class="usage-empty"><div class="usage-empty-icon">${icon("provider")}</div><div>${escapeHtml(text)}</div></div>`;
  }

  function metricCard(label, value, hint, tone) {
    return `<div class="usage-metric-card ${tone || ""}">
      <div class="usage-metric-label">${escapeHtml(label)}</div>
      <div class="usage-metric-value">${escapeHtml(value)}</div>
      <div class="usage-metric-hint">${escapeHtml(hint || "")}</div>
    </div>`;
  }

  function latencyPair(firstTokenMs, totalDurationMs, tokensPerSecond) {
    const firstToken = Number(firstTokenMs);
    const firstTokenTone = Number.isFinite(firstToken) && firstToken > 10000 ? " danger"
      : Number.isFinite(firstToken) && firstToken > 5000 ? " warn" : "";
    return `<div class="usage-latency-pair">
      <span>首字</span><strong class="usage-first-token${firstTokenTone}">${escapeHtml(fmtDuration(firstTokenMs))}</strong>
      <span>总耗时</span><strong>${escapeHtml(fmtDuration(totalDurationMs))}</strong>
      <span data-tip="输出 Token ÷（总耗时 - 首字）">TPS</span><strong>${escapeHtml(fmtTps(tokensPerSecond))}</strong>
    </div>`;
  }

  function latencyCard(firstTokenMs, totalDurationMs, tokensPerSecond) {
    return `<div class="usage-metric-card latency">
      <div class="usage-metric-label">平均性能</div>
      ${latencyPair(firstTokenMs, totalDurationMs, tokensPerSecond)}
    </div>`;
  }

  function totals() {
    return (up.data && up.data.summary) || {
      total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      requests: 0, cost: 0, cacheRate: 0, successRate: 0,
      avgFirstTokenMs: null, avgTotalDurationMs: null, avgTokensPerSecond: null,
    };
  }

  function renderSummary() {
    const d = totals();
    const cacheBase = d.input + d.cacheRead + d.cacheWrite;
    const cacheReadPct = d.cacheRate || 0;
    return `<div class="usage-summary">
      <div class="usage-summary-head">
        <div>
          <div class="usage-kicker">Token 使用总览</div>
          <div class="usage-total">${fmtExactTokens(d.total)} <span>tokens</span></div>
          <div class="usage-range">${escapeHtml(rangeLabel())}</div>
        </div>
        <div class="usage-summary-side">
          <div><span>请求数</span><strong>${fmtExactTokens(d.requests)}</strong></div>
          <div><span>总成本</span><strong class="money">${fmtMoney(d.cost)}</strong></div>
        </div>
      </div>
      <div class="usage-metric-grid">
        ${metricCard("新增输入", fmtExactTokens(d.input), `${fmtRate(cacheBase ? d.input / cacheBase * 100 : 0)} 计费输入`, "input")}
        ${metricCard("Output", fmtExactTokens(d.output), "生成与推理输出", "output")}
        ${metricCard("缓存读取", fmtExactTokens(d.cacheRead), `命中率 ${fmtRate(cacheReadPct)}`, "cache")}
        ${metricCard("缓存写入", fmtExactTokens(d.cacheWrite), "写入缓存 tokens", "write")}
      </div>
      <div class="usage-cache-row">
        <div class="usage-cache-label"><span>缓存命中率</span><strong>${fmtRate(cacheReadPct)}</strong></div>
        <div class="usage-cache-track"><span style="width:${Math.min(100, Math.max(0, cacheReadPct))}%"></span></div>
        <div class="usage-cache-foot"><span>${fmtExactTokens(d.cacheRead)} cache read</span><span>${fmtExactTokens(cacheBase)} 输入缓存基数</span></div>
      </div>
      <div class="usage-secondary-grid">
        ${metricCard("成功率", fmtRate(d.successRate), `${fmtExactTokens(d.success)} / ${fmtExactTokens(d.requests)} 成功`, "success")}
        ${latencyCard(d.avgFirstTokenMs, d.avgTotalDurationMs, d.avgTokensPerSecond)}
      </div>
    </div>`;
  }

  function rangeLabel() {
    if (up.from === "today") return `今天 · ${isoDate(now())}`;
    if (up.from === "7d") return "最近 7 天";
    if (up.from === "30d") return "最近 30 天";
    return `${up.customFrom || "开始"} 至 ${up.customTo || "今天"}`;
  }

  function renderDropdown(field, label, value, options) {
    const selected = options.find((option) => option.value === value) || options[0];
    const menuId = `usage-select-menu-${field}`;
    return `<div class="usage-select" data-usage-select-root>
      <button type="button" class="usage-select-trigger" data-usage-select="${field}" aria-label="${escapeHtml(label)}" aria-haspopup="listbox" aria-expanded="false" aria-controls="${menuId}">
        <span class="usage-select-value" data-tip="${escapeHtml(selected.label)}">${escapeHtml(selected.label)}</span>
        <span class="usage-select-caret">${icon("chevron")}</span>
      </button>
      <div id="${menuId}" class="usage-select-menu hidden" role="listbox" aria-label="${escapeHtml(label)}">
        ${options.map((option) => `<button type="button" tabindex="-1" class="usage-select-option ${option.value === selected.value ? "active" : ""}" data-usage-option="${field}" data-usage-value="${escapeHtml(option.value)}" role="option" aria-selected="${option.value === selected.value}">
          <span data-tip="${escapeHtml(option.label)}">${escapeHtml(option.label)}</span>
          <span class="usage-select-check">${icon("check")}</span>
        </button>`).join("")}
      </div>
    </div>`;
  }

  function renderFilters() {
    const d = up.data || {};
    const providers = (d.filters && d.filters.providers) || [];
    const models = (d.filters && d.filters.models) || [];
    const kernels = (d.filters && d.filters.kernels) || [];
    const rangeOptions = [
      { value: "today", label: "今天" },
      { value: "7d", label: "最近 7 天" },
      { value: "30d", label: "最近 30 天" },
      { value: "custom", label: "自定义" },
    ];
    const providerOptions = [
      { value: "all", label: "全部 Provider" },
      ...providers.map((provider) => ({ value: provider.id, label: provider.name || provider.id })),
    ];
    const modelOptions = [
      { value: "all", label: "全部模型" },
      ...models
        .filter((model) => up.provider === "all" || model.provider === up.provider)
        .map((model) => ({
          value: model.id,
          label: `${model.providerName || model.provider} / ${model.model}`,
        })),
    ];
    const kernelOptions = [
      { value: "all", label: "全部内核" },
      ...kernels.map((kernel) => ({ value: kernel.id, label: kernel.name || kernel.id })),
    ];
    return `<div class="usage-filterbar">
      <div class="usage-filter-group usage-range-filter">
        <label class="usage-filter-label">时间</label>
        ${renderDropdown("range", "时间范围", up.from, rangeOptions)}
      </div>
      ${up.from === "custom" ? `<div class="usage-date-fields">
        <input type="date" data-usage-field="custom-from" value="${escapeHtml(up.customFrom)}" aria-label="开始日期">
        <span>至</span>
        <input type="date" data-usage-field="custom-to" value="${escapeHtml(up.customTo)}" aria-label="结束日期">
      </div>` : ""}
      <div class="usage-filter-group usage-provider-filter">
        <label class="usage-filter-label">Provider</label>
        ${renderDropdown("provider", "Provider", up.provider, providerOptions)}
      </div>
      <div class="usage-filter-group usage-model-filter">
        <label class="usage-filter-label">模型</label>
        ${renderDropdown("model", "模型", up.model, modelOptions)}
      </div>
      <div class="usage-filter-group usage-kernel-filter">
        <label class="usage-filter-label">内核</label>
        ${renderDropdown("kernel", "Agent 内核", up.kernel, kernelOptions)}
      </div>
      <button class="icon-btn usage-refresh" data-usage-action="refresh" data-tip="刷新用量数据">${icon("refresh")}</button>
    </div>`;
  }

  function renderTabs() {
    const tabs = [
      ["requests", "请求日志", "requests"],
      ["providers", "Provider 统计", "provider"],
      ["models", "模型统计", "model"],
    ];
    return `<div class="usage-view-tabs">${tabs.map(([id, label, ico]) =>
      `<button class="usage-view-tab ${up.tab === id ? "active" : ""}" data-usage-tab="${id}">${icon(ico)}<span>${label}</span></button>`).join("")}</div>`;
  }

  function renderRequests() {
    const rows = (up.data && up.data.requests) || [];
    if (!rows.length) return emptyState("当前时间范围暂无请求记录");
    const total = Number(up.data.totalRequests) || rows.length;
    const start = Math.min(total, up.offset + 1);
    const end = Math.min(total, up.offset + rows.length);
    return `<div class="usage-table-wrap"><table class="usage-table usage-request-table">
      <thead><tr><th>时间</th><th>内核</th><th>Provider</th><th>计费模型</th><th class="num">输入</th><th class="num">输出</th><th class="num">缓存</th><th class="num">总成本</th><th class="num">延迟 / TPS</th><th>状态</th><th>来源</th></tr></thead>
      <tbody>${rows.map((r) => {
        const u = r.usage || {};
        const status = r.success ? "成功" : "失败";
        return `<tr${r.cacheDrop ? ' class="usage-cache-drop"' : ""}>
          <td class="mono">${fmtDateTime(r.timestamp)}</td>
          <td><span class="usage-kernel-badge ${r.kernel || "unknown"}">${escapeHtml(r.kernel === "pi" ? "内置 Pi" : r.kernel === "codex" ? "本机 Codex" : "未知内核")}</span></td>
          <td>${escapeHtml(r.providerName || r.provider)}</td>
          <td class="mono">${escapeHtml(r.model)}</td>
          <td class="num"><strong>${fmtExactTokens(u.input)}</strong><small>R${fmtExactTokens(u.cacheRead)}</small></td>
          <td class="num">${fmtExactTokens(u.output)}</td>
          <td class="num cache-num"${r.cacheDrop ? ' data-tip="缓存命中率骤降：前缀缓存可能已被破坏（压缩/插入提醒/字段变化）"' : ""}>${fmtExactTokens(u.cacheRead)}${r.cacheDrop ? '<span class="usage-drop-badge">骤降</span>' : ""}</td>
          <td class="num money">${fmtMoney(u.cost && u.cost.total)}</td>
          <td class="num usage-latency-cell">${latencyPair(r.firstTokenMs, r.totalDurationMs, r.tokensPerSecond)}</td>
          <td><span class="usage-status ${r.success ? "ok" : "error"}">${status}</span></td>
          <td><span class="usage-source">${escapeHtml(r.sourceLabel || r.sourceType || "请求")}</span></td>
        </tr>`;
      }).join("")}</tbody>
    </table></div><div class="usage-table-foot">
      <span>第 ${fmtExactTokens(start)}-${fmtExactTokens(end)} 条，共 ${fmtExactTokens(total)} 条</span>
      <span class="usage-page-controls">
        <button type="button" class="icon-btn" data-usage-page="previous" data-tip="上一页" ${up.offset <= 0 ? "disabled" : ""}>${icon("left")}</button>
        <button type="button" class="icon-btn" data-usage-page="next" data-tip="下一页" ${end >= total ? "disabled" : ""}>${icon("right")}</button>
      </span>
    </div>`;
  }

  function renderProviders() {
    const rows = (up.data && up.data.providers) || [];
    if (!rows.length) return emptyState("当前时间范围暂无 Provider 数据");
    return `<div class="usage-table-wrap"><table class="usage-table">
      <thead><tr><th>Provider</th><th class="num">请求数</th><th class="num">Tokens</th><th class="num">输入 / 输出</th><th class="num">缓存命中率</th><th class="num">成本</th><th class="num">成功率</th><th class="num">平均性能</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td class="usage-primary">${escapeHtml(r.providerName || r.provider)}</td>
        <td class="num">${fmtExactTokens(r.requests)}</td>
        <td class="num strong-num">${fmtExactTokens(r.total)}</td>
        <td class="num">${fmtExactTokens(r.input)} / ${fmtExactTokens(r.output)}</td>
        <td class="num cache-num">${fmtRate(r.cacheRate)}</td>
        <td class="num money">${fmtMoney(r.cost)}</td>
        <td class="num">${fmtRate(r.successRate)}</td>
        <td class="num usage-latency-cell">${latencyPair(r.avgFirstTokenMs, r.avgTotalDurationMs, r.avgTokensPerSecond)}</td>
      </tr>`).join("")}</tbody>
    </table></div>`;
  }

  function renderModels() {
    const rows = (up.data && up.data.models) || [];
    if (!rows.length) return emptyState("当前时间范围暂无模型数据");
    return `<div class="usage-table-wrap"><table class="usage-table">
      <thead><tr><th>模型</th><th>Provider</th><th class="num">请求数</th><th class="num">Tokens</th><th class="num">输入</th><th class="num">Output</th><th class="num">缓存命中率</th><th class="num">总成本</th><th class="num">平均成本</th><th class="num">平均性能</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td class="usage-primary mono">${escapeHtml(r.model)}</td>
        <td>${escapeHtml(r.providerName || r.provider)}</td>
        <td class="num">${fmtExactTokens(r.requests)}</td>
        <td class="num strong-num">${fmtExactTokens(r.total)}</td>
        <td class="num">${fmtExactTokens(r.input)}</td>
        <td class="num">${fmtExactTokens(r.output)}</td>
        <td class="num cache-num">${fmtRate(r.cacheRate)}</td>
        <td class="num money">${fmtMoney(r.cost)}</td>
        <td class="num money">${fmtMoney(r.requests ? r.cost / r.requests : 0)}</td>
        <td class="num usage-latency-cell">${latencyPair(r.avgFirstTokenMs, r.avgTotalDurationMs, r.avgTokensPerSecond)}</td>
      </tr>`).join("")}</tbody>
    </table></div>`;
  }

  function loadingContent() {
    return '<div class="usage-loading"><span class="spinner"></span><span>正在读取用量数据…</span></div>';
  }

  function ensureShell() {
    const el = panel();
    if (!el) return null;
    const shell = el.querySelector(".usage-panel-inner[data-usage-shell]");
    if (shell && shell.querySelectorAll("[data-usage-region]").length === 4) return shell;
    renderedRegions.clear();
    el.innerHTML = `<div class="usage-panel-inner" data-usage-shell>
      <div class="usage-panel-head"><div><div class="usage-eyebrow">ANALYTICS</div><h1>Token 使用看板</h1><p>统一查看所有会话的请求、缓存与成本。</p></div><div class="usage-live"><span></span>实时同步</div></div>
      <div class="usage-region" data-usage-region="filters"></div>
      <div class="usage-region" data-usage-region="summary"></div>
      <div class="usage-region" data-usage-region="tabs"></div>
      <div class="usage-content" data-usage-region="content"></div>
    </div>`;
    return el.querySelector(".usage-panel-inner[data-usage-shell]");
  }

  function captureFilterUi(target) {
    const active = document.activeElement;
    const openTrigger = target.querySelector('.usage-select-trigger[aria-expanded="true"]');
    const focusedTrigger = active && active.closest && active.closest("[data-usage-select]");
    const focusedOption = active && active.closest && active.closest("[data-usage-option]");
    return {
      openField: openTrigger && openTrigger.dataset.usageSelect,
      focusedTrigger: focusedTrigger && focusedTrigger.dataset.usageSelect,
      focusedValue: focusedOption && focusedOption.dataset.usageValue,
      focusedDate: active && active.dataset && active.dataset.usageField,
    };
  }

  function restoreFilterUi(target, state) {
    if (state.openField) {
      const trigger = target.querySelector(`[data-usage-select="${state.openField}"]`);
      if (trigger) {
        openDropdown(trigger);
        const option = state.focusedValue && [...trigger.closest(".usage-select").querySelectorAll("[data-usage-option]")]
          .find((item) => item.dataset.usageValue === state.focusedValue);
        if (option) option.focus();
        else if (state.focusedTrigger === state.openField) trigger.focus();
      }
      return;
    }
    if (state.focusedTrigger) {
      const trigger = target.querySelector(`[data-usage-select="${state.focusedTrigger}"]`);
      if (trigger) trigger.focus();
    } else if (state.focusedDate) {
      const input = target.querySelector(`[data-usage-field="${state.focusedDate}"]`);
      if (input) input.focus();
    }
  }

  function patchRegion(name, markup) {
    const el = panel();
    const target = el && el.querySelector(`[data-usage-region="${name}"]`);
    if (!target || renderedRegions.get(name) === markup) return false;
    const filterUi = name === "filters" ? captureFilterUi(target) : null;
    const tableWrap = name === "content" && target.querySelector(".usage-table-wrap");
    const tableScroll = tableWrap ? { left: tableWrap.scrollLeft, top: tableWrap.scrollTop } : null;
    target.innerHTML = markup;
    renderedRegions.set(name, markup);
    if (filterUi) restoreFilterUi(target, filterUi);
    if (tableScroll) {
      const nextWrap = target.querySelector(".usage-table-wrap");
      if (nextWrap) {
        nextWrap.scrollLeft = tableScroll.left;
        nextWrap.scrollTop = tableScroll.top;
      }
    }
    return true;
  }

  function contentMarkup() {
    if (up.loading && !up.data) return loadingContent();
    return up.tab === "requests" ? renderRequests() : up.tab === "providers" ? renderProviders() : renderModels();
  }

  function setRefreshing(refreshing) {
    const el = panel();
    if (!el) return;
    el.classList.toggle("is-refreshing", refreshing);
    el.setAttribute("aria-busy", refreshing ? "true" : "false");
  }

  function render({ filters = true, summary = true, tabs = true, content = true } = {}) {
    const el = panel();
    if (!el || !up.open || !ensureShell()) return;
    if (filters) patchRegion("filters", renderFilters());
    if (summary) patchRegion("summary", renderSummary());
    if (tabs) patchRegion("tabs", renderTabs());
    if (content) patchRegion("content", contentMarkup());
    setRefreshing(up.loading);
  }

  function queryParams() {
    const current = range();
    return {
      from: current.from,
      to: current.to,
      provider: up.provider,
      model: up.model,
      kernel: up.kernel,
      limit: REQUEST_PAGE_SIZE,
      offset: up.tab === "requests" ? up.offset : 0,
      includeRequests: up.tab === "requests",
    };
  }

  function queryKey(params) {
    return JSON.stringify([params.from, params.to, params.provider, params.model, params.kernel, params.limit, params.offset, params.includeRequests]);
  }

  async function refresh() {
    if (!up.open) return;
    if (up.loading) {
      up.refreshQueued = true;
      return;
    }
    const hadData = !!up.data;
    up.loading = true;
    up.refreshQueued = false;
    const requestId = ++up.requestId;
    render({ filters: false, summary: false, tabs: false, content: !hadData });
    const params = queryParams();
    let dataApplied = false;
    try {
      const res = await ctx.api.usageQuery(params);
      if (!up.open || requestId !== up.requestId) return;
      if (res && res.ok) {
        // A filter or view can change while the IPC query is in flight. Do not
        // briefly paint a result that belongs to the previous selection.
        if (queryKey(params) !== queryKey(queryParams())) {
          up.refreshQueued = true;
        } else {
          up.data = res.data;
          dataApplied = true;
          if (up.offset > 0 && !(res.data.requests || []).length && Number(res.data.totalRequests) > 0) {
            up.offset = Math.floor((Number(res.data.totalRequests) - 1) / REQUEST_PAGE_SIZE) * REQUEST_PAGE_SIZE;
            up.refreshQueued = true;
          }
          const available = (res.data && res.data.filters) || { providers: [], models: [] };
          // If a live record introduced a new dimension, preserve current filters;
          // otherwise selections remain stable while the option list is refreshed.
          if (up.provider !== "all" && !(available.providers || []).some((p) => p.id === up.provider)) {
            up.provider = "all";
            up.refreshQueued = true;
          }
          if (up.model !== "all" && !(available.models || []).some((m) => m.id === up.model)) {
            up.model = "all";
            up.refreshQueued = true;
          }
          if (up.kernel !== "all" && !(available.kernels || []).some((k) => k.id === up.kernel)) {
            up.kernel = "all";
            up.refreshQueued = true;
          }
        }
      } else if (ctx && ctx.toast) {
        ctx.toast((res && res.error) || "读取用量数据失败", "error");
      }
    } catch (err) {
      if (!up.open || requestId !== up.requestId) return;
      if (ctx && ctx.toast) ctx.toast(String(err && err.message ? err.message : err), "error");
    } finally {
      if (requestId === up.requestId) {
        up.loading = false;
        if (up.open) {
          render({
            filters: dataApplied,
            summary: dataApplied,
            tabs: false,
            content: dataApplied || !up.data,
          });
        } else {
          setRefreshing(false);
        }
        if (up.open && up.refreshQueued) {
          up.refreshQueued = false;
          queueMicrotask(refresh);
        }
      }
    }
  }

  function scheduleRefresh() {
    clearTimeout(up.timer);
    up.timer = setTimeout(refresh, 180);
  }

  function closeDropdown({ restoreFocus = false } = {}) {
    const el = panel();
    const trigger = el && el.querySelector('.usage-select-trigger[aria-expanded="true"]');
    if (!trigger) return;
    trigger.setAttribute("aria-expanded", "false");
    const menu = trigger.closest(".usage-select").querySelector(".usage-select-menu");
    menu.classList.add("hidden");
    if (restoreFocus) trigger.focus();
  }

  function openDropdown(trigger, focusTarget) {
    closeDropdown();
    const menu = trigger.closest(".usage-select").querySelector(".usage-select-menu");
    trigger.setAttribute("aria-expanded", "true");
    menu.classList.remove("hidden");
    if (focusTarget) {
      const options = [...menu.querySelectorAll(".usage-select-option")];
      const target = focusTarget === "last" ? options.at(-1) : menu.querySelector(".usage-select-option.active") || options[0];
      if (target) target.focus();
    }
  }

  function applyFilter(field, value) {
    if (field === "range") {
      up.from = value;
      if (up.from === "custom" && !up.customFrom) {
        up.customFrom = isoDate(now());
        up.customTo = isoDate(now());
      }
    } else if (field === "provider") {
      up.provider = value;
      up.model = "all";
    } else if (field === "model") {
      up.model = value;
    } else if (field === "kernel") {
      up.kernel = value;
    }
    up.offset = 0;
    closeDropdown();
    render({ summary: false, tabs: false, content: false });
    scheduleRefresh();
  }

  function onClick(e) {
    const option = e.target.closest("[data-usage-option]");
    if (option) {
      applyFilter(option.dataset.usageOption, option.dataset.usageValue);
      return;
    }
    const trigger = e.target.closest("[data-usage-select]");
    if (trigger) {
      if (trigger.getAttribute("aria-expanded") === "true") closeDropdown();
      else openDropdown(trigger);
      return;
    }
    closeDropdown();
    const tab = e.target.closest("[data-usage-tab]");
    if (tab) {
      up.tab = tab.dataset.usageTab;
      up.offset = 0;
      render({ filters: false, summary: false });
      refresh();
      return;
    }
    const action = e.target.closest("[data-usage-action]");
    if (action && action.dataset.usageAction === "refresh") refresh();
    const page = e.target.closest("[data-usage-page]");
    if (page && !page.disabled) {
      up.offset = page.dataset.usagePage === "previous"
        ? Math.max(0, up.offset - REQUEST_PAGE_SIZE)
        : up.offset + REQUEST_PAGE_SIZE;
      refresh();
    }
  }

  function onKeydown(e) {
    const trigger = e.target.closest("[data-usage-select]");
    if (trigger) {
      if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        if (trigger.getAttribute("aria-expanded") === "true") closeDropdown();
        else openDropdown(trigger, e.key === "ArrowUp" ? "last" : "selected");
      } else if (e.key === "Escape") {
        closeDropdown({ restoreFocus: true });
      }
      return;
    }

    const option = e.target.closest("[data-usage-option]");
    if (!option) return;
    const options = [...option.closest(".usage-select-menu").querySelectorAll(".usage-select-option")];
    const index = options.indexOf(option);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      options[(index + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      options[e.key === "Home" ? 0 : options.length - 1].focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      applyFilter(option.dataset.usageOption, option.dataset.usageValue);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeDropdown({ restoreFocus: true });
    } else if (e.key === "Tab") {
      closeDropdown();
    }
  }

  function onDocumentClick(e) {
    if (up.open && !e.target.closest(".usage-select")) closeDropdown();
  }

  function onChange(e) {
    const field = e.target.dataset.usageField;
    if (!field) return;
    if (field === "custom-from") up.customFrom = e.target.value;
    else if (field === "custom-to") up.customTo = e.target.value;
    up.offset = 0;
    scheduleRefresh();
  }

  function init(context) {
    ctx = context;
    const el = panel();
    if (!el) return;
    el.addEventListener("click", onClick);
    el.addEventListener("keydown", onKeydown);
    el.addEventListener("change", onChange);
    document.addEventListener("click", onDocumentClick);
  }

  function openContext() {
    up.open = true;
    clearTimeout(up.timer);
    clearInterval(up.pollTimer);
    panel().classList.remove("hidden");
    render();
    refresh();
    // Other pi processes can write session files without emitting renderer events.
    up.pollTimer = setInterval(() => {
      if (up.open) refresh();
    }, 10000);
  }

  function closeContext() {
    up.open = false;
    up.requestId += 1;
    up.refreshQueued = false;
    up.loading = false;
    up.data = null;
    up.offset = 0;
    up.kernel = "all";
    clearTimeout(up.timer);
    clearInterval(up.pollTimer);
    up.pollTimer = null;
    const el = panel();
    el.classList.add("hidden");
    el.removeAttribute("aria-busy");
    el.replaceChildren();
    renderedRegions.clear();
  }

  function onUsageUpdated() {
    if (up.open) scheduleRefresh();
  }

  function contextActiveTab() {
    return null;
  }

  return { init, openContext, closeContext, onUsageUpdated, contextActiveTab, refresh };
})();
