// 本地 Agent 用量、速度档位、趋势与逐笔计价。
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
    data: null,
    agent: "all",
    mode: "all",
    metric: "total",
    expanded: null,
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
    if (up.from === "all") return { from: 0, to: dateEnd(end) };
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

  const compactTokenFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

  function fmtCompactTokens(n) {
    return compactTokenFormat.format(Number(n) || 0);
  }

  function fmtMoney(n, digits = 4) {
    return moneyFor({ cost: Number(n) || 0 }, digits);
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
    const day = up.from === "today" ? "" : `${d.getMonth() + 1}/${pad(d.getDate())} `;
    return `${day}${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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

  function totals() {
    return up.data?.summary || { input: 0, output: 0, total: 0, requests: 0, cacheRead: 0, cacheWrite: 0 };
  }

  const modeNames = { fast: "Fast", standard: "普通", unknown: "未知", other: "其他" };
  const sourceNames = { manual: "本机自定义", catalog: "公开单价", configured: "模型配置", recorded: "日志金额", missing: "未定价" };
  const origins = { settings: "按会话设置推断，实际处理档位可能不同", response: "来自本次响应", log: "来自请求日志" };

  function moneyFor(item, digits = 4) {
    if (item.requests && item.unpriced === item.requests) return "未定价";
    const value = item.cost || 0;
    const amount = value > 0 && value < 10 ** -digits ? "<$" + (10 ** -digits).toFixed(digits) : "$" + value.toFixed(digits);
    return amount + (item.unpriced ? " *" : "");
  }

  function modeBadge(mode, origin) {
    const hint = origins[origin] || (mode === "unknown" ? "日志没有明确档位，不推断为 Fast" : modeNames[mode]);
    return `<span class="usage-mode is-${mode}" data-tip="${hint}">${mode === "fast" ? '<svg viewBox="0 0 12 14" aria-hidden="true"><path d="M7 1 2 8h4l-1 5 5-7H6z"/></svg>' : ""}${modeNames[mode] || "未知"}${origin === "settings" ? '<i>估</i>' : ""}</span>`;
  }

  function chartBuckets(data) {
    if (!data?.trend?.length) return [];
    const period = data.period;
    const byTime = new Map(data.trend.map((r) => [r.timestamp, r]));
    const d = new Date(data.range.from || data.trend[0].timestamp);
    d.setHours(0, 0, 0, 0);
    if (period === "month") d.setDate(1);
    const buckets = [];
    while (+d <= data.range.to && buckets.length < 240) {
      const label = period === "hour" ? pad(d.getHours()) + ":00" : period === "day"
        ? (d.getMonth() + 1) + "/" + d.getDate() : d.getFullYear() + "/" + pad(d.getMonth() + 1);
      buckets.push({ label, ...byTime.get(+d) });
      if (period === "hour") d.setTime(+d + 3600000);
      else if (period === "day") d.setDate(d.getDate() + 1);
      else d.setMonth(d.getMonth() + 1);
    }
    return buckets;
  }

  function renderTrend(d) {
    const metrics = { total: "Tokens", requests: "请求", cost: "费用" };
    const fastKey = { total: "fastTokens", requests: "fastRequests", cost: "fastCost" }[up.metric];
    const buckets = chartBuckets(up.data);
    const max = Math.max(0, ...buckets.map((r) => r[up.metric] || 0));
    const magnitude = 10 ** Math.floor(Math.log10(max || 1));
    const ceiling = Math.ceil((max || 1) / magnitude) * magnitude;
    const fmt = (n) => {
      if (up.metric === "cost") return "$" + n.toFixed(n && n < 0.1 ? 4 : 2);
      return up.metric === "total" ? fmtCompactTokens(n) : fmtTokens(n);
    };
    const stride = Math.max(1, Math.ceil(buckets.length / 8));
    const graph = buckets.map((r, i) => {
      const value = r[up.metric] || 0;
      const fast = r[fastKey] || 0;
      const tip = `${r.label} · ${fmtExactTokens(r.total)} Tokens · ${fmtExactTokens(r.requests)} 次（Fast ${r.fastRequests || 0}） · ${moneyFor(r)}`;
      return `<div class="usage-bin" data-tip="${escapeHtml(tip)}">
        <div class="usage-bar" style="height:${value / ceiling * 100}%"><div style="height:${value ? fast / value * 100 : 0}%"></div></div>
        ${i % stride ? "" : `<span>${r.label}</span>`}
      </div>`;
    }).join("");
    return `<div class="usage-trend">
      <div class="usage-trend-head"><strong>使用趋势</strong><span class="usage-axis-title">${escapeHtml(rangeLabel())}</span>
        <div class="usage-legend"><span>非 Fast / 未知</span><span>Fast</span></div>
        <div class="usage-switch">${Object.entries(metrics).map(([id, title]) => `<button data-usage-metric="${id}" aria-pressed="${up.metric === id}">${title}</button>`).join("")}</div>
      </div>
      ${buckets.length && !(up.metric === "cost" && d.unpriced === d.requests) ? `<div class="usage-y-axis">${[1, 0.5, 0].map((scale) => `<div style="top:${(1 - scale) * 100}%"><span>${fmt(ceiling * scale)}</span></div>`).join("")}
        <div class="usage-plot">${graph}</div></div>` : '<div class="usage-plot-empty">暂无可显示的数据</div>'}
    </div>`;
  }

  function renderSummary() {
    const d = totals();
    const errors = up.data?.sourceErrors || [];
    const notes = [];
    if (errors.length) notes.push(errors.join("、") + " 部分日志读取失败");
    if (d.unpriced) notes.push(`* ${fmtExactTokens(d.unpriced)} 次未定价，未计入费用`);
    return `<div class="usage-summary">
      <div class="usage-metric-grid">
        ${metricCard("预估费用 · USD", moneyFor(d, 2), d.unpriced ? `${d.requests - d.unpriced} / ${d.requests} 次已计价` : "按 Token 估算，非订阅账单", "cost")}
        ${metricCard("请求次数", fmtExactTokens(d.requests), (up.data?.modes || []).map((item) => modeNames[item.mode] + " " + fmtExactTokens(item.requests) + " 次").join(" · ") || "暂无请求", "requests")}
        ${metricCard("总 Tokens", fmtCompactTokens(d.total), `新增输入 ${fmtCompactTokens(d.input)} · 输出 ${fmtCompactTokens(d.output)}`, "input")}
        ${metricCard("缓存命中率", fmtRate(d.cacheRate), `读取 ${fmtCompactTokens(d.cacheRead)} · 写入 ${fmtCompactTokens(d.cacheWrite)}`, "cache")}
      </div>
      ${notes.length ? `<div class="usage-warnings">${escapeHtml(notes.join(" · "))}</div>` : ""}
      ${renderTrend(d)}
    </div>`;
  }

  function rangeLabel() {
    if (up.from === "today") return "今天";
    if (up.from === "all") return "全部时间";
    if (up.from === "7d") return "最近 7 天";
    if (up.from === "30d") return "最近 30 天";
    return `${up.customFrom || "开始"} 至 ${up.customTo || "今天"}`;
  }

  function renderDropdown(field, label, value, options) {
    return UiSelect.markup({
      className: "usage-filter-select",
      name: field,
      value,
      ariaLabel: label,
      valueTip: true,
      searchPlaceholder: field === "provider" ? "搜索供应商" : field === "model" ? "搜索模型" : undefined,
      triggerAttrs: { "data-usage-select": field },
      options: options.map((option) => ({
        value: option.value,
        label: option.label,
        attrs: { "data-usage-option": field, "data-usage-value": option.value },
      })),
    });
  }

  function renderFilters() {
    const { agents = [], providers = [], models = [] } = up.data?.filters || {};
    const choices = [{ id: "all", name: "全部" }, ...agents];
    const filter = (field, name, value, options) => `<div class="usage-filter-group usage-${field}-filter">${renderDropdown(field, name, value, options)}</div>`;
    return `<div class="usage-filterbar">
      <div class="usage-switch usage-agent-switch" aria-label="Agent">
        ${choices.map((a) => `<button data-usage-agent="${a.id}" aria-pressed="${up.agent === a.id}" data-tip="${escapeHtml(a.name)}${a.id === "all" ? " Agent" : " · 时段内 " + a.requests + " 次"}">${a.id === "all" ? "" : `<i class="usage-dot agent-${a.id}"></i>`}${escapeHtml(a.name)}</button>`).join("")}
      </div>
      <div class="usage-controls">
        ${filter("mode", "速度模式", up.mode, [{ value: "all", label: "全部模式" },
          ...Object.entries(modeNames).map(([value, label]) => ({ value, label }))])}
        ${filter("provider", "供应商", up.provider, [{ value: "all", label: "全部供应商" },
          ...providers.map((p) => ({ value: p.id, label: p.name || p.id }))])}
        ${filter("model", "模型", up.model, [{ value: "all", label: "全部模型" },
          ...models.filter((m) => up.provider === "all" || m.provider === up.provider)
            .map((m) => ({ value: m.id, label: (m.providerName || m.provider) + " / " + m.model }))])}
        ${filter("range", "时间范围", up.from, [
          { value: "today", label: "今天" }, { value: "7d", label: "近 7 天" },
          { value: "30d", label: "近 30 天" }, { value: "all", label: "全部时间" }, { value: "custom", label: "自定义" }])}
        ${up.from === "custom" ? `<div class="usage-date-fields">
          <input type="date" data-usage-field="custom-from" value="${escapeHtml(up.customFrom)}" aria-label="开始日期">
          <span>至</span><input type="date" data-usage-field="custom-to" value="${escapeHtml(up.customTo)}" aria-label="结束日期">
        </div>` : ""}
      </div>
    </div>`;
  }

  function renderTabs() {
    const tabs = { requests: "请求日志", agents: "Agent", providers: "供应商", models: "模型", prices: "计价明细" };
    return `<div class="usage-view-tabs">${Object.entries(tabs).map(([id, label]) =>
      `<button class="usage-view-tab ${up.tab === id ? "active" : ""}" data-usage-tab="${id}" aria-pressed="${up.tab === id}">${label}</button>`).join("")}</div>`;
  }

  function priceCell(rate) {
    return rate == null ? "—" : "$" + Number(rate.toFixed(6));
  }

  function tierDescription(usage, source, provider) {
    if (provider === "openai-codex" && usage.requestedServiceTier === "priority" && usage.serviceTier === "default") {
      return "旧版 Codex 请求 Fast（priority） · 回传 default，无法确认实际档位，金额仅供参考";
    }
    if (!usage.requestedServiceTier) {
      return origins[usage.tierSource] || (source === "recorded" ? "档位未知" : "档位未知，未加收 Fast 费用");
    }
    const tierName = (tier) => ({ priority: "Fast（priority）", default: "普通（default）" }[tier] || tier);
    const request = "请求 " + tierName(usage.requestedServiceTier);
    return usage.tierSource === "response"
      ? request + " · 返回 " + tierName(usage.serviceTier)
      : request + " · 未收到最终档位，按请求估算";
  }

  function requestDetail(r) {
    const u = r.usage;
    const p = r.pricing;
    const components = Object.entries(rateLabels).map(([k, name]) => {
      const formula = p.rates ? ` × ${priceCell(p.rates[k])} / 百万` : "";
      return `<div><span>${name}</span> ${fmtExactTokens(u[k])}${formula}${p.rates ? `<strong>${fmtMoney(u.cost[k], 7)}</strong>` : ""}</div>`;
    }).join("");
    const description = [
      sourceNames[p.source], p.longContext ? "长上下文" : "", p.multiplier > 1 ? `Fast ×${p.multiplier}（已计入单价）` : "",
      tierDescription(u, p.source, r.provider),
      u.cacheWrite1h ? `其中 ${fmtExactTokens(u.cacheWrite1h)} 个 1 小时缓存写入按 1.6 倍写入价计算` : "",
      r.thinkingLevel ? "思考强度 " + r.thinkingLevel : "", r.sourceLabel, (r.agent === "codex" ? "估算首字 " : "首字 ") + fmtDuration(r.firstTokenMs),
      "总耗时 " + fmtDuration(r.totalDurationMs),
    ].filter(Boolean).join(" · ");
    return `<tr class="usage-detail"><td colspan="10"><div class="usage-detail-info">${escapeHtml(description)}</div>
      <div class="usage-formula">${components}</div></td></tr>`;
  }

  function renderRequests() {
    const rows = up.data?.requests || [];
    if (!rows.length) return emptyState("当前筛选条件下暂无请求记录");
    const total = up.data.totalRequests;
    const end = up.offset + rows.length;
    return `<div class="usage-table-wrap"><table class="usage-table usage-request-table">
      <thead><tr><th>时间</th><th>Agent / 供应商</th><th>模型</th><th>模式</th><th class="num">新增输入</th><th class="num">输出</th><th class="num">缓存读取</th><th class="num">费用</th><th class="num">速度</th><th>状态</th></tr></thead>
      <tbody>${rows.map((r, index) => {
        const u = r.usage;
        const expanded = up.expanded === r.id;
        const amount = r.pricing.source === "missing" ? "未定价" : fmtMoney(u.cost.total);
        return `<tr class="usage-log${r.cacheDrop ? " usage-cache-drop" : ""}" data-usage-log="${index}">
          <td class="usage-time"><button aria-label="展开计价详情" aria-expanded="${expanded}">${icon("right")}${fmtDateTime(r.timestamp)}</button></td>
          <td><i class="usage-dot agent-${r.agent}"></i>${escapeHtml(r.agentName)}<small>${escapeHtml(r.providerName || r.provider)}</small></td>
          <td class="mono" data-tip="${escapeHtml(r.model)}">${escapeHtml(r.model)}</td>
          <td>${modeBadge(r.pricing.mode, u.tierSource)}${["priority", "fast"].includes(u.requestedServiceTier) && r.pricing.mode !== "fast" ? "<small>请求 Fast</small>" : ""}</td>
          <td class="num">${fmtExactTokens(u.input)}</td><td class="num">${fmtExactTokens(u.output)}</td>
          <td class="num cache-num">${fmtExactTokens(u.cacheRead)}${r.cacheDrop ? '<span class="usage-drop-badge" data-tip="缓存命中率骤降">骤降</span>' : ""}</td>
          <td class="num money" data-tip="点击查看计价详情">${escapeHtml(amount)}</td>
          <td class="num" data-tip="首字 ${fmtDuration(r.firstTokenMs)} · 总耗时 ${fmtDuration(r.totalDurationMs)}">${r.tokensPerSecond == null ? "—" : (r.agent === "codex" ? "≈" : "") + fmtTps(r.tokensPerSecond) + " t/s"}</td>
          <td><span class="usage-status ${r.success ? "ok" : "error"}">${r.success ? "成功" : "失败"}</span></td>
        </tr>${expanded ? requestDetail(r) : ""}`;
      }).join("")}</tbody>
    </table></div><div class="usage-table-foot">
      <span>第 ${fmtExactTokens(up.offset + 1)}–${fmtExactTokens(end)} 条，共 ${fmtExactTokens(total)} 条</span>
      <span class="usage-page-controls">
        <button type="button" class="icon-btn" data-usage-page="previous" aria-label="上一页" ${up.offset <= 0 ? "disabled" : ""}>${icon("left")}</button>
        <button type="button" class="icon-btn" data-usage-page="next" aria-label="下一页" ${end >= total ? "disabled" : ""}>${icon("right")}</button>
      </span>
    </div>`;
  }

  function renderGroups() {
    const rows = up.data?.[up.tab] || [];
    if (!rows.length) return emptyState("当前筛选条件下暂无数据");
    const title = { agents: "Agent", providers: "供应商", models: "模型" }[up.tab];
    return `<div class="usage-table-wrap"><table class="usage-table">
      <thead><tr><th>${title}</th><th class="num">请求</th><th class="num">Fast</th><th class="num">Tokens</th><th class="num">新增输入 / 输出</th><th class="num">命中率</th><th class="num">费用</th><th class="num">成功率</th><th class="num">平均性能</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td class="usage-primary">${r.agent ? `<i class="usage-dot agent-${r.agent}"></i>` : ""}${escapeHtml(r.name || r.model || r.providerName)}
          ${r.model ? `<small>${escapeHtml(r.providerName)}</small>` : ""}</td>
        <td class="num">${fmtExactTokens(r.requests)}</td>
        <td class="num">${fmtExactTokens(r.fastRequests)}</td>
        <td class="num strong-num" data-tip="${fmtExactTokens(r.total)} Tokens">${fmtCompactTokens(r.total)}</td>
        <td class="num" data-tip="新增输入 ${fmtExactTokens(r.input)} · 输出 ${fmtExactTokens(r.output)}">${fmtCompactTokens(r.input)} / ${fmtCompactTokens(r.output)}</td>
        <td class="num cache-num">${fmtRate(r.cacheRate)}</td>
        <td class="num money">${escapeHtml(moneyFor(r))}<small>均 ${escapeHtml(moneyFor({ ...r, cost: r.cost / Math.max(1, r.requests - r.unpriced) }))}</small></td>
        <td class="num">${fmtRate(r.successRate)}</td>
        <td class="num usage-latency-cell">${latencyPair(r.avgFirstTokenMs, r.avgTotalDurationMs, r.avgTokensPerSecond)}</td>
      </tr>`).join("")}</tbody>
    </table></div>`;
  }

  const RATE_STORAGE = "pi.usage.rates.v1";
  const rateLabels = { input: "新增输入", output: "输出", cacheRead: "缓存读取", cacheWrite: "缓存写入" };

  function readRates() {
    try {
      const rates = JSON.parse(localStorage.getItem(RATE_STORAGE) || "[]");
      return Array.isArray(rates) ? rates.filter((row) => row && typeof row.model === "string") : [];
    } catch {
      return [];
    }
  }

  function editRate(row) {
    if (!row) return;
    const dialog = document.createElement("dialog");
    dialog.className = "usage-price-editor";
    dialog.setAttribute("aria-label", "自定义计价");
    const { provider, model, mode, longContext } = row;
    dialog.innerHTML = `<form>
      <h3>自定义计价</h3>
      <strong>${escapeHtml(row.providerName)} / ${escapeHtml(model)} · ${modeNames[mode]}${longContext ? " · 长上下文" : ""}</strong>
      <p>填写这一档的最终单价，单位为美元 / 百万 Token。仅在本机用量统计中重算历史和新请求，不再叠加 Fast 或长上下文倍率。</p>
      <div>${Object.entries(rateLabels).map(([key, label]) => `<label>${label}<input type="number" name="${key}" required min="0" max="1000000" step="any" value="${row.rates?.[key] ?? ""}"></label>`).join("")}</div>
      <footer>${row.source === "manual" ? '<button type="button" data-reset>恢复默认</button>' : ""}
        <button type="button" data-cancel>取消</button><button type="submit">保存并重算</button></footer>
      </form>`;
    const form = dialog.querySelector("form");
    const save = (rates) => {
      const next = readRates().filter((entry) => entry.provider !== provider || entry.model !== model
        || entry.mode !== mode || entry.longContext !== longContext);
      if (rates) next.push({ provider, model, mode, longContext, rates });
      try { localStorage.setItem(RATE_STORAGE, JSON.stringify(next)); }
      catch { ctx.toast("无法保存本地单价", "error"); return; }
      dialog.close();
      refresh();
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      save(Object.fromEntries(Object.keys(rateLabels).map((key) => [key, form.elements.namedItem(key).valueAsNumber])));
    });
    dialog.querySelector("[data-reset]")?.addEventListener("click", () => save(null));
    dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    panel().append(dialog);
    dialog.showModal();
  }

  function renderPrices() {
    const prices = up.data?.prices || [];
    if (!prices.length) return emptyState("当前筛选条件下暂无计价记录");
    return `<p class="usage-rules">单价为每百万 Token 的美元估值，已计入速度档位和上下文长度。以响应档位为先，仅有会话设置时标“估”。档位未知时不加收 Fast 费用。未定价的请求不计入总费用。</p>
      <div class="usage-table-wrap"><table class="usage-table">
      <thead><tr><th>模型 / 供应商</th><th>模式</th><th>依据</th><th class="num">新增输入</th><th class="num">输出</th><th class="num">缓存读取</th><th class="num">缓存写入</th><th class="num">请求</th><th class="num">费用</th><th></th></tr></thead>
      <tbody>${prices.map((r, i) => `<tr>
        <td>${escapeHtml(r.model)}<small>${escapeHtml(r.providerName)}</small></td>
        <td>${modeBadge(r.mode)}${r.longContext ? "<small>长上下文</small>" : ""}</td>
        <td>${sourceNames[r.source]}</td>
        ${["input", "output", "cacheRead", "cacheWrite"].map((key) => `<td class="num">${priceCell(r.rates?.[key])}</td>`).join("")}
        <td class="num">${fmtExactTokens(r.requests)}</td><td class="num">${escapeHtml(moneyFor(r))}</td>
        <td>${r.source === "recorded" ? "" : `<button class="usage-edit-rate" data-usage-rate="${i}">${r.source === "missing" ? "补单价" : "调价"}</button>`}</td></tr>`).join("")}</tbody></table></div>`;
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
    el.innerHTML = `<header class="ui-panel-head usage-head">
        <span class="ui-panel-title"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 12.5V8.8M6.3 12.5V5.6M9.7 12.5V3.5M13 12.5v-6"/><path d="M2 13.5h12"/></svg>用量统计</span>
        <div class="ui-panel-actions"><span class="ui-live" data-tip="仅在面板打开时读取本地用量记录">本地日志 · 每 10 秒更新</span>
        <button class="ui-icon-btn usage-refresh" data-usage-action="refresh" data-tip="立即刷新" aria-label="立即刷新">${icon("refresh")}</button>
        <span class="ui-panel-sep" aria-hidden="true"></span>
        <button class="ui-icon-btn" type="button" data-usage-close data-tip="回到会话" aria-label="回到会话"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button></div>
      </header>
      <div class="usage-panel-inner" data-usage-shell>
      <div class="usage-region" data-usage-region="filters"></div>
      <div class="usage-region" data-usage-region="summary"></div>
      <div class="usage-region" data-usage-region="tabs"></div>
      <div class="usage-content" data-usage-region="content"></div>
    </div>`;
    return el.querySelector(".usage-panel-inner[data-usage-shell]");
  }

  function captureFilterUi(target) {
    const active = document.activeElement;
    const openTrigger = target.querySelector('.pv-select-trigger[aria-expanded="true"]');
    const focusedTrigger = active && active.closest && active.closest("[data-usage-select]");
    const focusedOption = active && active.closest && active.closest("[data-usage-option]");
    const search = openTrigger && openTrigger.closest(".pv-select").querySelector(".pv-select-search");
    return {
      openField: openTrigger && openTrigger.dataset.usageSelect,
      focusedTrigger: focusedTrigger && focusedTrigger.dataset.usageSelect,
      focusedValue: focusedOption && focusedOption.dataset.usageValue,
      search: search && search.value,
      searchFocused: search === active,
      focusedDate: active && active.dataset && active.dataset.usageField,
    };
  }

  function restoreFilterUi(target, state) {
    if (state.openField) {
      const trigger = target.querySelector(`[data-usage-select="${state.openField}"]`);
      if (trigger) {
        if (typeof window !== "undefined" && window.UiSelect) window.UiSelect.open(trigger);
        const search = trigger.closest(".pv-select").querySelector(".pv-select-search");
        if (search && state.search) {
          search.value = state.search;
          search.dispatchEvent(new Event("input", { bubbles: true }));
        }
        const option = state.focusedValue && [...trigger.closest(".pv-select").querySelectorAll("[data-usage-option]")]
          .find((item) => item.dataset.usageValue === state.focusedValue && !item.hidden);
        if (state.searchFocused && search) search.focus();
        else if (option) option.focus();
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
    return up.tab === "requests" ? renderRequests() : up.tab === "prices" ? renderPrices() : renderGroups();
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
      agent: up.agent,
      mode: up.mode,
      rates: readRates(),
      model: up.model,
      limit: REQUEST_PAGE_SIZE,
      offset: up.tab === "requests" ? up.offset : 0,
      includeRequests: up.tab === "requests",
    };
  }

  function queryKey(params) {
    return JSON.stringify(params);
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
        }
      } else if (ctx && ctx.toast) {
        ctx.toast((res && res.error) || "读取用量数据失败", "error");
      }
    } catch (err) {
      if (!up.open || requestId !== up.requestId) return;
      if (ctx && ctx.toast) ctx.toast(errorText(err), "error");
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

  function applyFilter(field, value) {
    if (field === "range") {
      up.from = value;
      if (up.from === "custom" && !up.customFrom) {
        up.customFrom = isoDate(now());
        up.customTo = isoDate(now());
      }
    } else if (field === "agent") {
      up.agent = value;
      up.provider = "all";
      up.model = "all";
    } else if (field === "mode") {
      up.mode = value;
    } else if (field === "provider") {
      up.provider = value;
      up.model = "all";
    } else if (field === "model") {
      up.model = value;
    } else {
      return;
    }
    up.offset = 0;
    render({ summary: false, tabs: false, content: false });
    scheduleRefresh();
  }

  function onClick(e) {
    if (e.target.closest("[data-usage-close]")) {
      if (window.WorkspaceTabs) WorkspaceTabs.togglePanel("usage");
      return;
    }
    const edit = e.target.closest("[data-usage-rate]");
    if (edit) return editRate(up.data.prices[Number(edit.dataset.usageRate)]);
    const agent = e.target.closest("[data-usage-agent]");
    if (agent) return applyFilter("agent", agent.dataset.usageAgent);
    const metric = e.target.closest("[data-usage-metric]");
    if (metric) {
      up.metric = metric.dataset.usageMetric;
      return render({ filters: false, tabs: false, content: false });
    }
    const log = e.target.closest("[data-usage-log]");
    if (log) {
      const selected = up.data.requests[Number(log.dataset.usageLog)];
      up.expanded = up.expanded === selected.id ? null : selected.id;
      return render({ filters: false, summary: false, tabs: false });
    }
    const tab = e.target.closest("[data-usage-tab]");
    if (tab) {
      up.tab = tab.dataset.usageTab;
      up.offset = 0;
      render({ filters: false, summary: false });
      refresh();
      return;
    }
    const action = e.target.closest("[data-usage-action]");
    if (action && action.dataset.usageAction === "refresh") {
      refresh();
    }
    const page = e.target.closest("[data-usage-page]");
    if (page && !page.disabled) {
      up.offset = page.dataset.usagePage === "previous"
        ? Math.max(0, up.offset - REQUEST_PAGE_SIZE)
        : up.offset + REQUEST_PAGE_SIZE;
      refresh();
    }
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
    el.addEventListener("change", onChange);
    // 下拉交互统一由 UiSelect 接管（含键盘、点外关闭、change 回写）
    if (typeof window !== "undefined" && window.UiSelect) {
      window.UiSelect.bind(el);
      el.addEventListener("ui-select:change", (e) => applyFilter(e.detail.name, e.detail.value));
    }
  }

  function openContext() {
    up.open = true;
    clearTimeout(up.timer);
    clearInterval(up.pollTimer);
    panel().classList.remove("hidden");
    render();
    refresh();
    // Other agents can write session files without emitting renderer events.
    up.pollTimer = setInterval(() => {
      if (up.open && !document.hidden) refresh();
    }, 10000);
  }

  /** 切到其他视图：暂停轮询但保留上次数据快照，切回时零闪烁瞬显并在后台静默刷新。 */
  function clearContext() {
    if (!up.open && !up.pollTimer) return;
    up.open = false;
    panel().querySelector(".usage-price-editor")?.close();
    up.requestId += 1;
    up.refreshQueued = false;
    up.loading = false;
    up.expanded = null;
    clearTimeout(up.timer);
    clearInterval(up.pollTimer);
    up.pollTimer = null;
    const el = panel();
    el.classList.add("hidden");
    el.classList.remove("is-refreshing");
    el.removeAttribute("aria-busy");
  }

  function closeContext() {
    clearContext();
    up.data = null;
    up.expanded = null;
    up.offset = 0;
    const el = panel();
    el.replaceChildren();
    renderedRegions.clear();
  }

  function onUsageUpdated() {
    if (up.open) scheduleRefresh();
  }

  function contextActiveTab() {
    return null;
  }

  return { init, openContext, clearContext, closeContext, onUsageUpdated, contextActiveTab, refresh };
})();
