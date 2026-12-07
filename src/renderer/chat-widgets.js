"use strict";

// 声明式结构化交互组件注册表（已注册类型 + 严格参数校验 + 零模型 HTML/JS 执行 + 可读文本回退）：
// - 模型只选择注册表中的 widgetType 与 JSON 参数；布局、计算、交互与样式完全由前端代码负责；
// - 非法链接（如 javascript:）、未知组件类型、JSON 语法或参数类型错误时，自动降级为可读纯文本块，
//   绝不影响同一条回答里的其余正文；
// - 明确区分「本地实时调整」（滑块/步进/切换立即更新结果）与「提交给 Agent」（显式点击按钮并展示提交状态）。

(function initChatWidgets(root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiChatWidgets = api;
})(typeof window !== "undefined" ? window : globalThis, function createChatWidgets(root) {
  const WIDGET_FENCE_RE = /(?:^|\n)[ \t]{0,3}```widget[ \t]*\r?\n/i;

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function safeUrl(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (/^pi:\/\/(?:db|git|ssh|terminal)(?:\/|\?|$)/i.test(value)) return value;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
    } catch {
      return "";
    }
    return "";
  }

  function finiteNumber(value, fallback = null) {
    const num = typeof value === "number" ? value : Number(value);
    return Number.isFinite(num) ? num : fallback;
  }

  function clamp(num, min, max) {
    return Math.min(max, Math.max(min, num));
  }

  function formatNumber(num, decimals = 2) {
    if (!Number.isFinite(num)) return "0";
    const fixed = Number(num.toFixed(decimals));
    return fixed.toLocaleString("zh-CN", {
      minimumFractionDigits: Number.isInteger(fixed) ? 0 : Math.min(decimals, 2),
      maximumFractionDigits: decimals,
    });
  }

  /** 将文本按 ```widget 围栏拆分为普通 Markdown 段与 widget 段（不误伤其它代码块）。 */
  function hasWidgetBlocks(text) {
    return typeof text === "string" && WIDGET_FENCE_RE.test(text);
  }

  function splitSegments(text) {
    const source = String(text || "");
    const lines = source.replace(/\r\n?/g, "\n").split("\n");
    const segments = [];
    let mdBuf = [];
    let i = 0;

    const flushMd = () => {
      if (!mdBuf.length) return;
      segments.push({ kind: "md", text: mdBuf.join("\n") });
      mdBuf = [];
    };

    while (i < lines.length) {
      const open = lines[i].match(/^[ \t]{0,3}(`{3,})widget[ \t]*$/i);
      if (open) {
        flushMd();
        const fenceLen = open[1].length;
        const closeRe = new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`);
        const body = [];
        let closed = false;
        i += 1;
        while (i < lines.length) {
          if (closeRe.test(lines[i])) {
            closed = true;
            i += 1;
            break;
          }
          body.push(lines[i]);
          i += 1;
        }
        segments.push({ kind: "widget", raw: body.join("\n").trim(), closed });
        continue;
      }
      mdBuf.push(lines[i]);
      i += 1;
    }
    flushMd();
    return segments;
  }

  // --- 参数校验器（每种注册组件独立校验） ---

  function validateCostCalculator(rawParams) {
    if (!rawParams || typeof rawParams !== "object") return { ok: false, error: "参数必须为 JSON 对象" };
    const title = typeof rawParams.title === "string" && rawParams.title.trim()
      ? rawParams.title.trim().slice(0, 80)
      : "";
    if (!title) return { ok: false, error: "缺少有效标题 title" };
    if (!Array.isArray(rawParams.inputs) || rawParams.inputs.length === 0 || rawParams.inputs.length > 8) {
      return { ok: false, error: "inputs 需包含 1-8 个参数项" };
    }

    const inputs = [];
    const keySet = new Set();
    for (const item of rawParams.inputs) {
      if (!item || typeof item !== "object") return { ok: false, error: "inputs 存在无效条目" };
      const key = typeof item.key === "string" ? item.key.trim() : "";
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const min = finiteNumber(item.min);
      const max = finiteNumber(item.max);
      const val = finiteNumber(item.value);
      const step = finiteNumber(item.step, 1);
      if (!key || !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key) || keySet.has(key)) {
        return { ok: false, error: `参数键无效或重复：${key || "(空)"}` };
      }
      if (!label) return { ok: false, error: `参数 ${key} 缺少 label` };
      if (min === null || max === null || val === null || min >= max || step === null || step <= 0) {
        return { ok: false, error: `参数 ${label} 的数值范围无效` };
      }
      keySet.add(key);
      inputs.push({
        key,
        label: label.slice(0, 40),
        min,
        max,
        step,
        value: clamp(val, min, max),
        unit: typeof item.unit === "string" ? item.unit.trim().slice(0, 16) : "",
      });
    }

    if (!Array.isArray(rawParams.items) || rawParams.items.length === 0 || rawParams.items.length > 10) {
      return { ok: false, error: "items 需包含 1-10 个计费项" };
    }
    const items = [];
    for (const row of rawParams.items) {
      if (!row || typeof row !== "object") return { ok: false, error: "计费项格式无效" };
      const label = typeof row.label === "string" ? row.label.trim() : "";
      const unitPrice = finiteNumber(row.unitPrice, 0);
      const fixed = finiteNumber(row.fixed, 0);
      const divisor = finiteNumber(row.divisor, 1);
      const inputKeys = Array.isArray(row.inputKeys)
        ? row.inputKeys.filter((k) => typeof k === "string" && keySet.has(k))
        : (typeof row.inputKey === "string" && keySet.has(row.inputKey) ? [row.inputKey] : []);
      if (!label || unitPrice === null || fixed === null || divisor === null || divisor <= 0) {
        return { ok: false, error: `计费项「${label || "未命名"}」参数无效` };
      }
      if (!inputKeys.length && fixed === 0) {
        return { ok: false, error: `计费项「${label}」未关联有效输入参数` };
      }
      items.push({
        label: label.slice(0, 48),
        unitPrice,
        fixed,
        divisor,
        inputKeys,
        note: typeof row.note === "string" ? row.note.trim().slice(0, 96) : "",
      });
    }

    let submitAction = null;
    if (rawParams.submitAction && typeof rawParams.submitAction === "object") {
      const label = typeof rawParams.submitAction.label === "string" ? rawParams.submitAction.label.trim() : "";
      const promptTemplate = typeof rawParams.submitAction.promptTemplate === "string"
        ? rawParams.submitAction.promptTemplate.trim()
        : "";
      if (label && promptTemplate) {
        submitAction = {
          label: label.slice(0, 40),
          promptTemplate: promptTemplate.slice(0, 500),
        };
      }
    }

    let sourceUrl = "";
    if (typeof rawParams.sourceUrl === "string" && rawParams.sourceUrl.trim()) {
      sourceUrl = safeUrl(rawParams.sourceUrl);
      if (!sourceUrl) return { ok: false, error: "sourceUrl 协议不受支持" };
    }

    return {
      ok: true,
      params: {
        title,
        subtitle: typeof rawParams.subtitle === "string" ? rawParams.subtitle.trim().slice(0, 120) : "",
        currency: typeof rawParams.currency === "string" && rawParams.currency.trim() ? rawParams.currency.trim().slice(0, 6) : "¥",
        unitLabel: typeof rawParams.unitLabel === "string" ? rawParams.unitLabel.trim().slice(0, 24) : "",
        basis: typeof rawParams.basis === "string" ? rawParams.basis.trim().slice(0, 120) : "",
        sourceUrl,
        inputs,
        items,
        submitAction,
      },
    };
  }

  function validateMetricCards(rawParams) {
    if (!rawParams || typeof rawParams !== "object") return { ok: false, error: "参数必须为 JSON 对象" };
    if (!Array.isArray(rawParams.metrics) || !rawParams.metrics.length || rawParams.metrics.length > 8) {
      return { ok: false, error: "metrics 需包含 1-8 项指标" };
    }
    const metrics = [];
    for (const item of rawParams.metrics) {
      if (!item || typeof item !== "object") return { ok: false, error: "指标项无效" };
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const value = item.value != null ? String(item.value).trim() : "";
      if (!label || !value) return { ok: false, error: "指标缺少 label 或 value" };
      const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
      const url = rawUrl ? safeUrl(rawUrl) : "";
      if (rawUrl && !url) return { ok: false, error: `指标「${label}」包含非法链接协议` };
      metrics.push({
        label: label.slice(0, 40),
        value: value.slice(0, 48),
        delta: typeof item.delta === "string" ? item.delta.trim().slice(0, 24) : "",
        note: typeof item.note === "string" ? item.note.trim().slice(0, 80) : "",
        url,
      });
    }
    return {
      ok: true,
      params: {
        title: typeof rawParams.title === "string" ? rawParams.title.trim().slice(0, 80) : "",
        metrics,
      },
    };
  }

  function validateComparisonTable(rawParams) {
    if (!rawParams || typeof rawParams !== "object") return { ok: false, error: "参数必须为 JSON 对象" };
    if (!Array.isArray(rawParams.columns) || rawParams.columns.length < 2 || rawParams.columns.length > 10) {
      return { ok: false, error: "columns 需包含 2-10 列" };
    }
    if (!Array.isArray(rawParams.rows) || !rawParams.rows.length || rawParams.rows.length > 30) {
      return { ok: false, error: "rows 需包含 1-30 行" };
    }
    const columns = rawParams.columns.map((c) => String(c == null ? "" : c).trim().slice(0, 48));
    if (columns.some((c) => !c)) return { ok: false, error: "存在空列名" };
    const rows = rawParams.rows.map((row) =>
      Array.isArray(row) ? columns.map((_, idx) => String(row[idx] == null ? "" : row[idx]).trim().slice(0, 160)) : null
    );
    if (rows.some((r) => !r)) return { ok: false, error: "rows 中存在非数组行" };
    return {
      ok: true,
      params: {
        title: typeof rawParams.title === "string" ? rawParams.title.trim().slice(0, 80) : "",
        columns,
        rows,
      },
    };
  }

  /** 注册表：仅允许以下类型渲染为结构化交互组件。 */
  const REGISTRY = Object.freeze({
    cost_calculator: { label: "成本估算器", validate: validateCostCalculator },
    metric_cards: { label: "关键指标", validate: validateMetricCards },
    comparison_table: { label: "对比表", validate: validateComparisonTable },
  });

  function parseAndValidate(payload) {
    let data = payload;
    if (typeof payload === "string") {
      try {
        data = JSON.parse(payload);
      } catch {
        return { ok: false, error: "组件参数不是合法 JSON", raw: payload };
      }
    }
    if (!data || typeof data !== "object") {
      return { ok: false, error: "组件定义为空或格式无效", raw: payload };
    }
    const type = typeof data.type === "string" ? data.type.trim() : typeof data.widgetType === "string" ? data.widgetType.trim() : "";
    const entry = REGISTRY[type];
    if (!entry) {
      return { ok: false, error: `未注册的组件类型：${type || "(未指定)"}`, raw: data };
    }
    const params = data.params && typeof data.params === "object" ? data.params : data;
    const checked = entry.validate(params);
    if (!checked.ok) return { ok: false, error: checked.error, type, raw: data };
    return { ok: true, type, params: checked.params };
  }

  /** 纯函数计算：根据校验过的 cost_calculator 参数和当前输入值计算各项和总额。 */
  function computeCostBreakdown(params, values) {
    let total = 0;
    const rows = params.items.map((item) => {
      let product = 1;
      for (const key of item.inputKeys) {
        product *= finiteNumber(values[key], 0);
      }
      const subtotal = item.fixed + (item.inputKeys.length ? (product * item.unitPrice) / item.divisor : 0);
      total += subtotal;
      return { label: item.label, subtotal, note: item.note };
    });
    return { rows, total };
  }

  function fillPromptTemplate(template, values, totalText) {
    return String(template || "")
      .replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, key) => {
        if (key === "total") return totalText;
        return key in values ? String(values[key]) : "";
      })
      .trim();
  }

  function renderFallbackEl(reason, raw) {
    const el = document.createElement("div");
    el.className = "chat-widget chat-widget-fallback";
    el.setAttribute("role", "region");
    el.setAttribute("aria-label", "组件文本回退");
    const summaryText = typeof raw === "string"
      ? raw.slice(0, 600)
      : (() => {
        try { return JSON.stringify(raw, null, 2).slice(0, 600); } catch { return String(raw || ""); }
      })();
    el.innerHTML =
      '<div class="chat-widget-fallback-head">' +
        '<span class="chat-widget-badge chat-widget-badge--fallback">文本回退</span>' +
        `<span class="chat-widget-fallback-reason">${escapeHtml(reason || "组件参数校验未通过")}</span>` +
      "</div>" +
      (summaryText ? `<pre class="chat-widget-fallback-body"><code>${escapeHtml(summaryText)}</code></pre>` : "");
    return el;
  }

  function renderCostCalculatorEl(params, options = {}) {
    const values = {};
    for (const input of params.inputs) values[input.key] = input.value;

    const card = document.createElement("section");
    card.className = "chat-widget chat-widget--calculator";
    card.setAttribute("aria-label", params.title);

    const head = document.createElement("div");
    head.className = "chat-widget-head";
    head.innerHTML =
      '<div class="chat-widget-titles">' +
        `<h4 class="chat-widget-title">${escapeHtml(params.title)}</h4>` +
        (params.subtitle ? `<p class="chat-widget-subtitle">${escapeHtml(params.subtitle)}</p>` : "") +
      "</div>" +
      '<span class="chat-widget-badge chat-widget-badge--local" title="调整参数仅在本地实时重新计算，不会向 Agent 发送请求">本地实时调整</span>';
    card.appendChild(head);

    const controls = document.createElement("div");
    controls.className = "chat-widget-controls";
    const valueLabels = new Map();

    for (const input of params.inputs) {
      const field = document.createElement("div");
      field.className = "chat-widget-field";
      const inputId = `cw_${Math.random().toString(36).slice(2, 9)}_${input.key}`;

      const top = document.createElement("div");
      top.className = "chat-widget-field-top";
      const labelEl = document.createElement("label");
      labelEl.htmlFor = inputId;
      labelEl.textContent = input.label;

      const numInput = document.createElement("input");
      numInput.type = "number";
      numInput.className = "chat-widget-number";
      numInput.min = String(input.min);
      numInput.max = String(input.max);
      numInput.step = String(input.step);
      numInput.value = String(input.value);
      numInput.setAttribute("aria-label", `${input.label}数值`);

      const unitWrap = document.createElement("span");
      unitWrap.className = "chat-widget-num-wrap";
      unitWrap.appendChild(numInput);
      if (input.unit) {
        const unit = document.createElement("span");
        unit.className = "chat-widget-unit";
        unit.textContent = input.unit;
        unitWrap.appendChild(unit);
      }
      top.append(labelEl, unitWrap);

      const range = document.createElement("input");
      range.type = "range";
      range.id = inputId;
      range.className = "chat-widget-range";
      range.min = String(input.min);
      range.max = String(input.max);
      range.step = String(input.step);
      range.value = String(input.value);

      const syncVal = (nextRaw) => {
        const parsed = finiteNumber(nextRaw, values[input.key]);
        const clamped = clamp(parsed, input.min, input.max);
        values[input.key] = clamped;
        range.value = String(clamped);
        numInput.value = String(clamped);
        updateOutput();
      };
      range.addEventListener("input", () => syncVal(range.value));
      numInput.addEventListener("change", () => syncVal(numInput.value));

      valueLabels.set(input.key, { range, numInput });
      field.append(top, range);
      controls.appendChild(field);
    }
    card.appendChild(controls);

    const summary = document.createElement("div");
    summary.className = "chat-widget-summary";
    const totalLine = document.createElement("div");
    totalLine.className = "chat-widget-total";
    const breakdownEl = document.createElement("div");
    breakdownEl.className = "chat-widget-breakdown";
    summary.append(totalLine, breakdownEl);
    card.appendChild(summary);

    if (params.basis || params.sourceUrl) {
      const foot = document.createElement("div");
      foot.className = "chat-widget-basis";
      if (params.basis) {
        const span = document.createElement("span");
        span.textContent = params.basis;
        foot.appendChild(span);
      }
      if (params.sourceUrl) {
        const link = document.createElement("a");
        link.href = params.sourceUrl;
        link.target = "_blank";
        link.rel = "noreferrer";
        link.textContent = "查看计费依据";
        foot.appendChild(link);
      }
      card.appendChild(foot);
    }

    let lastTotalText = "";
    function updateOutput() {
      const result = computeCostBreakdown(params, values);
      lastTotalText = `${params.currency}${formatNumber(result.total)}${params.unitLabel ? ` ${params.unitLabel}` : ""}`;
      totalLine.innerHTML =
        '<span class="chat-widget-total-label">预估合计</span>' +
        `<strong class="chat-widget-total-value">${escapeHtml(lastTotalText)}</strong>`;
      breakdownEl.innerHTML = result.rows
        .map(
          (row) =>
            '<div class="chat-widget-row">' +
              `<span class="chat-widget-row-label">${escapeHtml(row.label)}${row.note ? ` <small>${escapeHtml(row.note)}</small>` : ""}</span>` +
              `<span class="chat-widget-row-val">${escapeHtml(params.currency + formatNumber(row.subtotal))}</span>` +
            "</div>"
        )
        .join("");
    }
    updateOutput();

    if (params.submitAction) {
      const actionBar = document.createElement("div");
      actionBar.className = "chat-widget-submit-bar";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chat-widget-submit-btn";
      btn.textContent = params.submitAction.label;
      const hint = document.createElement("span");
      hint.className = "chat-widget-submit-hint";
      hint.textContent = "点击后将当前参数作为新消息提交给 Agent";
      const status = document.createElement("span");
      status.className = "chat-widget-submit-status";
      status.setAttribute("role", "status");

      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const prompt = fillPromptTemplate(params.submitAction.promptTemplate, values, lastTotalText);
        if (!prompt) return;
        btn.disabled = true;
        status.textContent = "正在提交给 Agent…";
        try {
          const submit = typeof options.onSubmit === "function"
            ? options.onSubmit
            : typeof root.sendTextPrompt === "function"
              ? root.sendTextPrompt
              : null;
          if (!submit) throw new Error("当前环境不支持提交消息");
          const ok = await submit(prompt);
          status.textContent = ok === false ? "提交未完成，请稍后重试" : "已提交给 Agent";
        } catch (error) {
          status.textContent = `提交失败：${(error && error.message) || "未知错误"}`;
        } finally {
          btn.disabled = false;
        }
      });

      actionBar.append(btn, hint, status);
      card.appendChild(actionBar);
    }

    return card;
  }

  function renderMetricCardsEl(params) {
    const card = document.createElement("section");
    card.className = "chat-widget chat-widget--metrics";
    if (params.title) {
      const h = document.createElement("h4");
      h.className = "chat-widget-title";
      h.textContent = params.title;
      card.appendChild(h);
    }
    const grid = document.createElement("div");
    grid.className = "chat-widget-metrics-grid";
    for (const metric of params.metrics) {
      const tile = document.createElement("div");
      tile.className = "chat-widget-metric";
      tile.innerHTML =
        `<div class="chat-widget-metric-label">${escapeHtml(metric.label)}</div>` +
        `<div class="chat-widget-metric-value">${escapeHtml(metric.value)}</div>` +
        (metric.delta ? `<div class="chat-widget-metric-delta">${escapeHtml(metric.delta)}</div>` : "") +
        (metric.note ? `<div class="chat-widget-metric-note">${escapeHtml(metric.note)}</div>` : "");
      if (metric.url) {
        const link = document.createElement("a");
        link.className = "chat-widget-metric-link";
        link.href = metric.url;
        link.target = "_blank";
        link.rel = "noreferrer";
        link.textContent = "来源";
        tile.appendChild(link);
      }
      grid.appendChild(tile);
    }
    card.appendChild(grid);
    return card;
  }

  function renderComparisonTableEl(params) {
    const card = document.createElement("section");
    card.className = "chat-widget chat-widget--table";
    if (params.title) {
      const h = document.createElement("h4");
      h.className = "chat-widget-title";
      h.textContent = params.title;
      card.appendChild(h);
    }
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", params.title || "对比表格");
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const col of params.columns) {
      const th = document.createElement("th");
      th.textContent = col;
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    const tbody = document.createElement("tbody");
    for (const row of params.rows) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement("td");
        td.textContent = cell;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.append(thead, tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);
    return card;
  }

  function renderWidgetPayload(payload, options = {}) {
    if (options.streaming && options.closed === false) {
      const placeholder = document.createElement("div");
      placeholder.className = "chat-widget chat-widget-loading";
      placeholder.setAttribute("role", "status");
      placeholder.textContent = "正在生成交互组件…";
      return placeholder;
    }
    const validated = parseAndValidate(payload);
    if (!validated.ok) return renderFallbackEl(validated.error, validated.raw);
    if (validated.type === "cost_calculator") return renderCostCalculatorEl(validated.params, options);
    if (validated.type === "metric_cards") return renderMetricCardsEl(validated.params, options);
    if (validated.type === "comparison_table") return renderComparisonTableEl(validated.params, options);
    return renderFallbackEl(`未实现的组件类型：${validated.type}`, validated.raw);
  }

  /**
   * 渲染含 ```widget 的文本 part：把普通 Markdown 段与交互组件段交替渲染，
   * 组件校验失败只回退当前块，其余正文完全不受影响。
   */
  function renderPart(rec, text, { streaming = false, decorate = null, onSubmit = null } = {}) {
    if (!hasWidgetBlocks(text)) {
      if (rec.widgetFlow) {
        rec.widgetFlow = null;
        rec.el.className = "md";
      }
      return false;
    }
    if (!rec.widgetFlow || rec.widgetFlow.container !== rec.el) {
      if (root.Markdown && typeof root.Markdown.resetStream === "function") root.Markdown.resetStream(rec.el);
      rec.el.className = "md-flow";
      rec.el.textContent = "";
      rec.widgetFlow = { container: rec.el, items: [] };
    }
    const segments = splitSegments(text);
    const items = rec.widgetFlow.items;

    segments.forEach((segment, idx) => {
      let item = items[idx];
      if (item && item.kind !== segment.kind) {
        item.el.remove();
        item = null;
      }
      if (segment.kind === "md") {
        if (!item) {
          const el = document.createElement("div");
          el.className = "md";
          item = { kind: "md", el, rendered: undefined, streaming: undefined };
          items[idx] = item;
        }
        if (rec.el.children[idx] !== item.el) rec.el.insertBefore(item.el, rec.el.children[idx] || null);
        if (item.rendered !== segment.text || item.streaming !== streaming) {
          root.Markdown.renderInto(item.el, segment.text, { streaming, decorate });
          item.rendered = segment.text;
          item.streaming = streaming;
        }
      } else {
        const sig = `${segment.closed ? "1" : "0"}:${segment.raw}`;
        if (!item || item.sig !== sig || (!streaming && item.streaming)) {
          const nextEl = renderWidgetPayload(segment.raw, { streaming, closed: segment.closed, onSubmit });
          if (item && item.el.parentNode === rec.el) {
            rec.el.replaceChild(nextEl, item.el);
          } else {
            rec.el.insertBefore(nextEl, rec.el.children[idx] || null);
          }
          items[idx] = { kind: "widget", el: nextEl, sig, streaming };
        }
      }
    });

    for (const extra of items.splice(segments.length)) {
      if (extra && extra.el) extra.el.remove();
    }
    return true;
  }

  return {
    REGISTRY,
    safeUrl,
    hasWidgetBlocks,
    splitSegments,
    parseAndValidate,
    computeCostBreakdown,
    renderWidgetPayload,
    renderPart,
  };
});
