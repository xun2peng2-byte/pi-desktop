// 独立子代理工作区：把 subagent 的结构化 details 还原成可切换、实时刷新的执行视图。
"use strict";

window.SubagentPanel = (() => {
  const api = window.piDesktop;
  const contexts = new Map();
  let activeId = null;
  let clockTimer = null;
  let renderQueued = false;

  const root = () => document.getElementById("subagent-panel");
  const textOf = (value) => {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (!Array.isArray(value.content)) return "";
    return value.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
  };
  const short = (value, max = 36) => {
    const clean = String(value || "").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  const tabId = (toolCallId) => `subagent:${toolCallId}`;

  const ICONS = {
    agent: '<svg viewBox="0 0 16 16"><circle cx="8" cy="4.2" r="2.2"/><path d="M3.7 13c.4-2.7 2-4.1 4.3-4.1s3.9 1.4 4.3 4.1" stroke-linecap="round"/><path d="M2.2 5.8v4.4M13.8 5.8v4.4" stroke-linecap="round"/></svg>',
    branch: '<svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg>',
    parent: '<svg viewBox="0 0 16 16"><path d="M9.5 3.2L4.7 8l4.8 4.8M5 8h7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copy: '<svg viewBox="0 0 16 16"><rect x="5.2" y="5.2" width="7.5" height="7.5" rx="1.5"/><path d="M10.8 5.2V4.1a1.5 1.5 0 00-1.5-1.5H4.1a1.5 1.5 0 00-1.5 1.5v5.2a1.5 1.5 0 001.5 1.5h1.1"/></svg>',
    tool: '<svg viewBox="0 0 16 16"><path d="M9.7 2.5a3.2 3.2 0 00-3.8 4.1l-3.3 3.3a1.6 1.6 0 002.3 2.3l3.3-3.3a3.2 3.2 0 004.1-3.8l-2 2-1.8-.4-.4-1.8 2-2z" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    retry: '<svg viewBox="0 0 16 16"><path d="M13 6a5.3 5.3 0 10.2 3.4" stroke-linecap="round"/><path d="M13 3v3h-3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function modeOf(args) {
    if (Array.isArray(args && args.tasks) && args.tasks.length) return "parallel";
    if (Array.isArray(args && args.chain) && args.chain.length) return "chain";
    return "single";
  }

  function modeLabel(mode) {
    return mode === "parallel" ? "并行任务" : mode === "chain" ? "链式任务" : "独立任务";
  }

  function titleFromArgs(args) {
    const mode = modeOf(args);
    if (mode === "single") {
      const agent = short(args && args.agent, 18) || "子代理";
      const task = short(args && args.task, 18);
      return task ? `${agent} · ${task}` : agent;
    }
    const source = mode === "parallel" ? args.tasks : args.chain;
    const agents = [...new Set(source.map((item) => item && item.agent).filter(Boolean))];
    const names = short(agents.join(" + "), 24);
    return `${mode === "parallel" ? "并行" : "代理链"} · ${names || source.length + " 个代理"}`;
  }

  function copyBlock(parentFile, block) {
    const id = tabId(block.toolCallId);
    const previous = contexts.get(id) || { id, toolCallId: block.toolCallId, parentFile, selectedKey: null };
    previous.parentFile = parentFile || previous.parentFile;
    previous.args = block.args && Object.keys(block.args).length ? block.args : previous.args || {};
    previous.status = block.status || previous.status || "waiting";
    previous.output = typeof block.output === "string" ? block.output : previous.output || "";
    if (block.details) previous.details = block.details;
    previous.startedAt = block.startedAt || previous.startedAt || null;
    previous.duration = block.duration != null ? block.duration : previous.duration;
    previous.error = null;
    previous.loading = false;
    contexts.set(id, previous);
    scheduleRender();
    syncClock();
    return previous;
  }

  function registerBlock(parentFile, block) {
    return copyBlock(parentFile, block);
  }

  function resultFailed(result) {
    return !!result && (
      (typeof result.exitCode === "number" && result.exitCode !== 0 && result.exitCode !== -1) ||
      result.timedOut === true || ["error", "aborted", "timeout"].includes(result.stopReason)
    );
  }

  function placeholderResults(args) {
    const mode = modeOf(args);
    if (mode === "parallel") return args.tasks.map((item) => ({ ...item, exitCode: -1, messages: [], usage: {} }));
    if (mode === "chain") return args.chain.map((item, index) => ({ ...item, step: index + 1, exitCode: -1, messages: [], usage: {} }));
    return [{ agent: args.agent || "子代理", task: args.task || "", exitCode: -1, messages: [], usage: {} }];
  }

  function resultItems(context) {
    const args = context.args || {};
    const details = context.details && typeof context.details === "object" ? context.details : null;
    const base = placeholderResults(args);
    const actual = details && Array.isArray(details.results) ? details.results : [];
    const count = Math.max(base.length, actual.length);
    const items = [];
    for (let index = 0; index < count; index++) {
      items.push({ key: `result:${index}`, role: modeOf(args) === "chain" ? `步骤 ${index + 1}` : "子代理", result: { ...(base[index] || {}), ...(actual[index] || {}) }, index });
    }
    const aggArgs = args.aggregator;
    const agg = details && details.aggregator;
    if ((aggArgs && aggArgs.agent && aggArgs.task) || agg) {
      items.push({ key: "aggregator", role: "汇总代理", result: { ...(aggArgs || {}), exitCode: -1, messages: [], usage: {}, ...(agg || {}) }, index: count });
    }
    return items;
  }

  function itemStatus(context, item, items) {
    const result = item.result;
    if (resultFailed(result)) return "error";
    if (context.status !== "running" && context.status !== "waiting") return "done";
    const mode = modeOf(context.args || {});
    if (item.key === "aggregator") {
      const actualAggregator = context.details && context.details.aggregator;
      return actualAggregator ? (actualAggregator.exitCode === -1 ? "running" : "done") : items.slice(0, -1).every((entry) => entry.result.exitCode !== -1) ? "running" : "waiting";
    }
    if (mode === "parallel") return result.exitCode === -1 ? "running" : "done";
    if (mode === "chain") {
      const actualCount = context.details && Array.isArray(context.details.results) ? context.details.results.length : 0;
      if (item.index < Math.max(0, actualCount - 1)) return "done";
      if (item.index === Math.max(0, actualCount - 1)) return "running";
      return "waiting";
    }
    return "running";
  }

  function statusLabel(status) {
    return status === "running" ? "运行中" : status === "done" ? "已完成" : status === "error" ? "失败" : "等待中";
  }

  function statusGlyph(status) {
    if (status === "done") return "✓";
    if (status === "error") return "×";
    if (status === "waiting") return "·";
    return "";
  }

  function finalOutput(result) {
    if (typeof result.finalOutput === "string" && result.finalOutput) return result.finalOutput;
    const messages = Array.isArray(result.messages) ? result.messages : [];
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (!message || message.role !== "assistant") continue;
      const text = textOf(message);
      if (text) return text;
    }
    return "";
  }

  function formatTokens(value) {
    const count = Number(value) || 0;
    if (count < 1000) return String(count);
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    return `${(count / 1000000).toFixed(1)}M`;
  }

  function formatDuration(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    if (value < 60) return `${value.toFixed(value < 10 ? 1 : 0)}s`;
    const minutes = Math.floor(value / 60);
    const rest = Math.floor(value % 60);
    return `${minutes}m ${rest}s`;
  }

  function elapsed(context) {
    if (context.duration != null) return context.duration;
    return context.startedAt ? (Date.now() - context.startedAt) / 1000 : 0;
  }

  function toolSummary(name, args) {
    args = args && typeof args === "object" ? args : {};
    if (name === "bash") return { label: "$", value: args.command || "" };
    const labels = { read: "读取", edit: "编辑", write: "写入", grep: "搜索", find: "查找", ls: "列表", todo: "任务" };
    const keys = ["path", "file_path", "filePath", "command", "pattern", "query", "url"];
    let value = "";
    for (const key of keys) {
      if (typeof args[key] === "string") { value = args[key]; break; }
    }
    return { label: labels[name] || name || "工具", value };
  }

  function renderActivity(result) {
    const messages = Array.isArray(result.messages) ? result.messages : [];
    const final = finalOutput(result).trim();
    const chunks = [];
    for (const message of messages) {
      if (!message) continue;
      if (message.role === "assistant") {
        for (const part of message.content || []) {
          if (part.type === "toolCall") {
            const summary = toolSummary(part.name, part.arguments);
            chunks.push(`<div class="sa-activity sa-tool-activity"><span class="sa-activity-icon">${ICONS.tool}</span><span class="sa-tool-name">${escapeHtml(summary.label)}</span><span class="sa-tool-value">${escapeHtml(short(summary.value, 160))}</span></div>`);
          } else if (part.type === "text" && part.text && part.text.trim() !== final) {
            chunks.push(`<div class="sa-activity sa-agent-message md">${window.Markdown.render(part.text)}</div>`);
          }
        }
      } else if (message.role === "toolResult") {
        const output = textOf(message).trim();
        if (output) {
          const summary = toolSummary(message.toolName, {});
          chunks.push(`<details class="sa-tool-result"><summary>${escapeHtml(summary.label)} 输出</summary><pre>${escapeHtml(output)}</pre></details>`);
        }
      }
    }
    if (!chunks.length && Array.isArray(result.recentActivity)) {
      for (const activity of result.recentActivity) {
        if (!activity) continue;
        if (activity.type === "toolCall") {
          const summary = toolSummary(activity.name, activity.args);
          chunks.push(`<div class="sa-activity sa-tool-activity"><span class="sa-activity-icon">${ICONS.tool}</span><span class="sa-tool-name">${escapeHtml(summary.label)}</span><span class="sa-tool-value">${escapeHtml(short(summary.value, 160))}</span></div>`);
        } else if (activity.type === "text" && activity.text && activity.text.trim() !== final) {
          chunks.push(`<div class="sa-activity sa-agent-message md">${window.Markdown.render(activity.text)}</div>`);
        }
      }
    }
    return chunks.join("") || '<div class="sa-quiet">尚未产生执行记录</div>';
  }

  function renderUsage(result) {
    const usage = result.usage || {};
    const model = result.actualProvider && result.actualModel
      ? `${result.actualProvider}/${result.actualModel}`
      : result.actualModel || result.model || "";
    const metrics = [
      ["轮次", usage.turns || 0],
      ["输入", formatTokens(usage.input)],
      ["输出", formatTokens(usage.output)],
      ["缓存", formatTokens(usage.cacheRead)],
      ["成本", usage.cost ? `$${Number(usage.cost).toFixed(4)}` : "$0"],
    ];
    return `<div class="sa-usage">${metrics.map(([label, value]) => `<div class="sa-metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div>` +
      (model || result.thinkingLevel || (result.worktree && result.worktree.branch)
        ? `<div class="sa-runtime-meta">${model ? `<span>${escapeHtml(model)}</span>` : ""}${result.thinkingLevel ? `<span>思考强度 ${escapeHtml(result.thinkingLevel)}</span>` : ""}${result.worktree && result.worktree.branch ? `<span>Worktree ${escapeHtml(result.worktree.branch)}</span>` : ""}</div>`
        : "");
  }

  function selectedItem(context, items) {
    let selected = items.find((item) => item.key === context.selectedKey);
    if (!selected) selected = items.find((item) => itemStatus(context, item, items) === "running") || items[0];
    if (selected) context.selectedKey = selected.key;
    return selected;
  }

  function renderContext(context) {
    const items = resultItems(context);
    const selected = selectedItem(context, items);
    const statuses = items.map((item) => itemStatus(context, item, items));
    const running = statuses.filter((status) => status === "running").length;
    const failed = statuses.filter((status) => status === "error").length;
    const done = statuses.filter((status) => status === "done").length;
    const overall = running ? "running" : failed ? "error" : context.status === "waiting" ? "waiting" : "done";
    const mode = (context.details && context.details.mode) || modeOf(context.args || {});
    const scope = (context.details && context.details.agentScope) || (context.args && context.args.agentScope) || "user";
    const result = selected ? selected.result : { agent: "子代理", task: "", usage: {}, messages: [] };
    const currentStatus = selected ? itemStatus(context, selected, items) : overall;
    const output = finalOutput(result) || (items.length === 1 ? context.output : "");
    const error = result.errorMessage || (resultFailed(result) && result.stderr) || "";

    return `<div class="sa-shell">
      <header class="sa-header ui-panel-head">
        <span class="ui-panel-title">${ICONS.branch}子代理</span>
        <div class="ui-panel-context sa-header-copy">
          <span class="sa-head-title">${escapeHtml(titleFromArgs(context.args || {}))}</span>
          <span class="sa-status ${overall}">${overall === "running" ? '<span class="sa-mini-spin"></span>' : statusGlyph(overall)} ${statusLabel(overall)}</span>
          <span class="sa-summary"><span>${escapeHtml(modeLabel(mode))}</span><span>${escapeHtml(scope)} 范围</span><span>${done}/${items.length} 完成</span><span class="sa-elapsed">${elapsed(context) ? formatDuration(elapsed(context)) : ""}</span></span>
        </div>
        <div class="ui-panel-actions">${context.workerId && overall === "running" ? `<button class="btn sa-worker-abort" type="button" data-abort-worker="${escapeHtml(context.workerId)}">停止任务</button>` : ""}${context.parentFile ? `<button class="ui-icon-btn sa-parent-link" data-tip="返回所属会话" aria-label="返回所属会话">${ICONS.parent}</button>` : ""}</div>
      </header>
      <div class="sa-body">
        <aside class="sa-agent-list">
          <div class="sa-list-title">代理</div>
          ${items.map((item) => {
            const status = itemStatus(context, item, items);
            return `<button class="sa-agent-item${item.key === (selected && selected.key) ? " active" : ""}" data-key="${escapeHtml(item.key)}">
              <span class="sa-agent-state ${status}">${status === "running" ? '<span class="sa-mini-spin"></span>' : statusGlyph(status)}</span>
              <span class="sa-agent-copy"><strong>${escapeHtml(item.result.agent || "子代理")}</strong><span>${escapeHtml(item.role)} · ${escapeHtml(short(item.result.task, 36) || statusLabel(status))}</span></span>
            </button>`;
          }).join("")}
        </aside>
        <main class="sa-detail">
          <section class="sa-agent-head">
            <div class="sa-agent-avatar">${ICONS.agent}</div>
            <div><div class="sa-role">${escapeHtml(selected ? selected.role : "子代理")}</div><h2>${escapeHtml(result.agent || "子代理")}</h2></div>
            <span class="sa-status ${currentStatus}">${currentStatus === "running" ? '<span class="sa-mini-spin"></span>' : statusGlyph(currentStatus)} ${statusLabel(currentStatus)}</span>
          </section>
          <section class="sa-section sa-task-section">
            <div class="sa-section-title"><span>任务</span><button class="sa-inline-icon sa-copy-task" data-tip="复制任务" aria-label="复制任务">${ICONS.copy}</button></div>
            <div class="sa-task">${escapeHtml(result.task || "未记录任务内容")}</div>
          </section>
          ${error ? `<div class="sa-error"><strong>执行失败</strong><span>${escapeHtml(error)}</span><button class="sa-inline-icon sa-copy-error" data-tip="复制错误信息" aria-label="复制错误信息">${ICONS.copy}</button></div>` : ""}
          <section class="sa-section">
            <div class="sa-section-title"><span>执行过程</span><span class="sa-count">${result.recentActivityTotal || (result.messages || []).length || 0}</span></div>
            <div class="sa-timeline">${renderActivity(result)}</div>
          </section>
          <section class="sa-section sa-result-section">
            <div class="sa-section-title"><span>交付结果</span>${output ? `<button class="sa-inline-icon sa-copy-result" data-tip="复制交付结果" aria-label="复制交付结果">${ICONS.copy}</button>` : ""}</div>
            ${output ? `<div class="sa-final md">${window.Markdown.render(output)}</div>` : `<div class="sa-running-empty">${currentStatus === "running" ? '<span class="sa-mini-spin"></span> 子代理正在处理…' : "未产生文本结果"}</div>`}
          </section>
          ${renderUsage(result)}
        </main>
      </div>
    </div>`;
  }

  function render() {
    renderQueued = false;
    const element = root();
    if (!element || !activeId) return;
    const context = contexts.get(activeId);
    if (!context) {
      element.innerHTML = '<div class="sa-center"><span class="sa-mini-spin"></span><span>正在读取子代理记录…</span></div>';
      return;
    }
    if (context.loading) {
      element.innerHTML = '<div class="sa-center"><span class="sa-mini-spin"></span><span>正在读取子代理记录…</span></div>';
      return;
    }
    if (context.error) {
      element.innerHTML = `<div class="sa-center sa-load-error"><div>${ICONS.branch}</div><strong>无法打开子代理记录</strong><span>${escapeHtml(context.error)}</span><button class="sa-retry" data-tip="重试" aria-label="重试">${ICONS.retry}</button></div>`;
      return;
    }
    // 保留详情区滚动位置与已展开的 <details> 索引，避免运行中更新打断阅读
    const prevDetail = element.querySelector(".sa-detail");
    const prevScrollTop = prevDetail ? prevDetail.scrollTop : 0;
    const openDetails = new Set();
    element.querySelectorAll(".sa-tool-result").forEach((node, idx) => {
      if (node.open) openDetails.add(idx);
    });
    try {
      element.innerHTML = renderContext(context);
      const nextDetail = element.querySelector(".sa-detail");
      if (nextDetail && prevScrollTop > 0) nextDetail.scrollTop = prevScrollTop;
      if (openDetails.size) {
        element.querySelectorAll(".sa-tool-result").forEach((node, idx) => {
          if (openDetails.has(idx)) node.open = true;
        });
      }
    } catch (error) {
      context.error = errorText(error);
      element.innerHTML = `<div class="sa-center sa-load-error"><div>${ICONS.branch}</div><strong>子代理记录渲染失败</strong><span>${escapeHtml(context.error)}</span></div>`;
    }
  }

  function updateClockText() {
    const element = root();
    const context = activeId && contexts.get(activeId);
    if (!element || !context) return;
    const elapsedEl = element.querySelector(".sa-elapsed");
    if (elapsedEl) {
      const sec = elapsed(context);
      elapsedEl.textContent = sec ? formatDuration(sec) : "";
    }
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      if (renderQueued) render();
    });
    // Electron 后台节流时 rAF 可能暂停；短定时器保证子代理状态仍会落到 UI。
    setTimeout(() => {
      if (renderQueued) render();
    }, 80);
  }

  function syncClock() {
    const context = activeId && contexts.get(activeId);
    const running = context && (context.status === "running" || context.status === "waiting");
    // 每秒只轻量更新耗时文本，绝不全量重建 DOM 破坏滚动/选区/折叠态
    if (running && !clockTimer) clockTimer = setInterval(updateClockText, 1000);
    else if (!running && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function updateFromEvent(parentFile, event) {
    if (!event || !event.toolCallId) return false;
    const id = tabId(event.toolCallId);
    const context = contexts.get(id);
    if (!context) return false;
    const previousStatus = context.status;
    context.parentFile = parentFile || context.parentFile;
    if (event.type === "tool_execution_start") {
      if (event.toolName !== "subagent") return false;
      context.args = event.args || context.args || {};
      context.status = "running";
      context.startedAt = context.startedAt || Date.now();
      context.duration = null;
      context.error = null;
    } else if (event.type === "tool_execution_update") {
      const partial = event.partialResult || {};
      context.status = "running";
      context.output = textOf(partial);
      if (partial.details) context.details = partial.details;
    } else if (event.type === "tool_execution_end") {
      const result = event.result || {};
      context.status = event.isError ? "error" : "done";
      context.output = textOf(result);
      if (result.details) context.details = result.details;
      if (context.startedAt) context.duration = (Date.now() - context.startedAt) / 1000;
    } else {
      return false;
    }
    if (activeId === id) render();
    else scheduleRender();
    syncClock();
    if (previousStatus !== context.status && window.WorkspaceTabs) window.WorkspaceTabs.render();
    return true;
  }

  async function loadContext(tab) {
    if (tab && typeof tab.toolCallId === "string" && tab.toolCallId.startsWith("worker:")) {
      const workerId = tab.toolCallId.slice("worker:".length);
      return loadWorkerContext(tab, workerId);
    }
    const context = contexts.get(tab.id) || { id: tab.id, toolCallId: tab.toolCallId, parentFile: tab.file, args: {}, status: "waiting" };
    context.loading = true;
    context.error = null;
    contexts.set(tab.id, context);
    render();
    let response;
    try {
      response = await api.loadSubagent(tab.file, tab.toolCallId);
    } catch (error) {
      context.loading = false;
      context.error = errorText(error);
      render();
      return;
    }
    if (!response || !response.ok) {
      context.loading = false;
      context.error = (response && response.error) || "读取失败";
      render();
      return;
    }
    const exchange = response.exchange || {};
    const call = exchange.call || {};
    const result = exchange.result || null;
    copyBlock(tab.file, {
      toolCallId: tab.toolCallId,
      args: call.arguments || {},
      status: result ? (result.isError ? "error" : "done") : "waiting",
      output: textOf(result),
      details: result && result.details,
    });
    render();
  }

  function workerStatusToBlockStatus(workerStatus) {
    if (workerStatus === "starting" || workerStatus === "running") return "running";
    if (workerStatus === "completed") return "done";
    if (workerStatus === "failed" || workerStatus === "aborted") return "error";
    return "waiting";
  }

  function workerToBlock(workerId, worker, subagentDetails) {
    const label = (worker && (worker.modelName || worker.modelId)) || "Pi Worker";
    const task = (worker && (worker.task || worker.title)) || "";
    return {
      toolCallId: `worker:${workerId}`,
      args: { agent: label, task },
      status: worker ? workerStatusToBlockStatus(worker.status) : "running",
      output: (worker && worker.finalOutput) || "",
      details: subagentDetails || (worker ? {
        mode: "single",
        agentScope: "pi-worker",
        workerId,
        results: [{
          agent: label,
          task,
          exitCode: worker.status === "completed" ? 0 : (worker.status === "failed" || worker.status === "aborted" ? 1 : -1),
          stopReason: worker.status === "aborted" ? "aborted" : worker.status === "failed" ? "error" : worker.status === "completed" ? "stop" : null,
          errorMessage: worker.error || "",
          actualProvider: worker.provider,
          actualModel: worker.modelId,
          model: label,
          thinkingLevel: worker.thinkingLevel !== "default" ? worker.thinkingLevel : "",
          finalOutput: worker.finalOutput || "",
          recentActivityTotal: worker.recentActivityTotal || 0,
          recentActivity: worker.recentActivity || [],
          messages: worker.messages || [],
          usage: {
            turns: worker.turnCount || 0,
            input: worker.usage?.input || 0,
            output: worker.usage?.output || 0,
            cacheRead: worker.usage?.cacheRead || 0,
            cost: worker.usage?.cost || 0,
          },
        }],
      } : null),
      startedAt: (worker && worker.startedAt) || Date.now(),
      duration: worker && worker.status !== "running" && worker.status !== "starting" ? worker.durationSec : null,
    };
  }

  async function loadWorkerContext(tab, workerId) {
    const context = contexts.get(tab.id) || { id: tab.id, toolCallId: tab.toolCallId, workerId, parentFile: tab.file, args: {}, status: "waiting" };
    context.workerId = workerId;
    context.loading = true;
    context.error = null;
    contexts.set(tab.id, context);
    render();
    try {
      const response = await api.piWorkerGet(workerId);
      if (!response || !response.ok || !response.worker) {
        throw new Error((response && response.error) || "读取 Pi 协作任务失败");
      }
      const block = workerToBlock(workerId, response.worker, response.subagent);
      const updated = copyBlock(response.worker.parentSessionFile || tab.file, block);
      updated.workerId = workerId;
      render();
    } catch (error) {
      context.loading = false;
      context.error = errorText(error);
      render();
    }
  }

  function openWorker(workerId, initialWorker = null) {
    if (!workerId || !window.WorkspaceTabs) return;
    const parentFile = (initialWorker && initialWorker.parentSessionFile) || (typeof state !== "undefined" ? state.activeFile : null);
    const block = workerToBlock(workerId, initialWorker, null);
    const ctx = copyBlock(parentFile, block);
    ctx.workerId = workerId;
    window.WorkspaceTabs.openSubagentTab(parentFile, block);
    loadWorkerContext({ id: tabId(block.toolCallId), toolCallId: block.toolCallId, file: parentFile }, workerId);
  }

  function updateFromWorkerEvent(payload) {
    if (!payload || !payload.worker || !payload.worker.id) return false;
    const worker = payload.worker;
    const id = tabId(`worker:${worker.id}`);
    const existing = contexts.get(id);
    if (!existing) return false;
    const previousStatus = existing.status;
    const block = workerToBlock(worker.id, worker, payload.subagent || null);
    const updated = copyBlock(worker.parentSessionFile || existing.parentFile, block);
    updated.workerId = worker.id;
    if (activeId === id) render();
    else scheduleRender();
    syncClock();
    if (previousStatus !== updated.status && window.WorkspaceTabs) window.WorkspaceTabs.render();
    return true;
  }

  function openContext(tab) {
    activeId = tab && tab.id;
    if (!activeId) return;
    if (contexts.has(activeId)) {
      render();
      syncClock();
    } else {
      loadContext(tab);
    }
  }

  function clearContext() {
    activeId = null;
    syncClock();
  }

  function closeContext(id) {
    contexts.delete(id);
    if (activeId === id) {
      activeId = null;
      if (root()) root().replaceChildren();
    }
    syncClock();
  }

  function isRunning(id) {
    const context = contexts.get(id);
    return !!context && (context.status === "running" || context.status === "waiting");
  }

  function bindEvents() {
    const element = root();
    if (!element) return;
    element.addEventListener("click", (event) => {
      const item = event.target.closest(".sa-agent-item");
      const context = activeId && contexts.get(activeId);
      if (item && context) {
        context.selectedKey = item.dataset.key;
        render();
        return;
      }
      if (event.target.closest(".sa-parent-link") && context && context.parentFile && window.WorkspaceTabs) {
        window.WorkspaceTabs.openSession(context.parentFile);
        return;
      }
      if (event.target.closest(".sa-copy-task") && context) {
        const selected = selectedItem(context, resultItems(context));
        if (selected) copyText(selected.result.task || "", "已复制任务");
        return;
      }
      if (event.target.closest(".sa-copy-result") && context) {
        const items = resultItems(context);
        const selected = selectedItem(context, items);
        const output = (selected && finalOutput(selected.result)) || (items.length === 1 ? context.output : "");
        if (output) copyText(output, "已复制交付结果");
        return;
      }
      if (event.target.closest(".sa-copy-error") && context) {
        const selected = selectedItem(context, resultItems(context));
        const err = selected && (selected.result.errorMessage || (resultFailed(selected.result) && selected.result.stderr));
        if (err) copyText(err, "已复制错误信息");
        return;
      }
      const codeCopy = event.target.closest("[data-copy]");
      if (codeCopy) {
        const code = codeCopy.closest("pre")?.querySelector("code");
        if (code) copyText(code.textContent || "", "已复制代码");
        return;
      }
      if (event.target.closest(".sa-worker-abort")) {
        const abortId = event.target.closest(".sa-worker-abort").dataset.abortWorker;
        if (abortId && api && typeof api.piWorkerAbort === "function") {
          api.piWorkerAbort(abortId).catch(() => {});
        }
        return;
      }
      if (event.target.closest(".sa-retry") && context) {
        loadContext({ id: context.id, file: context.parentFile, toolCallId: context.toolCallId });
      }
    });
  }

  bindEvents();

  if (typeof api !== "undefined" && api && typeof api.onPiWorkerEvent === "function") {
    api.onPiWorkerEvent((payload) => updateFromWorkerEvent(payload));
  }

  return { registerBlock, updateFromEvent, updateFromWorkerEvent, openWorker, openContext, clearContext, closeContext, isRunning, titleFromArgs, tabId };
})();
