"use strict";

// Run statistics and grouped tool activity.
let runSummary = null; // 本轮运行状态 { startedAt, statsBlock, lastStopReason }（仅一个活跃运行，后台会话事件已被过滤）
let runUiTimer = null;

function ensureRunSummary() {
  if (!runSummary) runSummary = { startedAt: Date.now(), statsBlock: null, lastStopReason: null };
  return runSummary;
}

function hasActiveRunUi() {
  const block = runSummary && runSummary.statsBlock;
  return state.isStreaming || !!(block && !block.finalized);
}

function runUiDelay() {
  if (document.hidden) return 1000;
  const now = Date.now();
  const block = runSummary && runSummary.statsBlock;
  const starts = [];
  if (state.isStreaming && state.runStartedAt) starts.push(state.runStartedAt);
  if (block && !block.finalized) starts.push(block.startedAt);
  return starts.some((startedAt) => now - startedAt < 10000) ? 100 : 1000;
}

function syncRunUiTimer(restart = false) {
  if (restart && runUiTimer) {
    clearTimeout(runUiTimer);
    runUiTimer = null;
  }
  if (!hasActiveRunUi()) {
    if (runUiTimer) clearTimeout(runUiTimer);
    runUiTimer = null;
    return;
  }
  if (!runUiTimer) runUiTimer = setTimeout(tickRunUi, runUiDelay());
}

function tickRunUi() {
  runUiTimer = null;
  tickRunStats();
  updateRunIndicator();
  syncRunUiTimer();
}

document.addEventListener("visibilitychange", () => syncRunUiTimer(true));

/** 把 runStats 块渲染成当前时刻的耗时/成本；重复调用只做最小 DOM 更新。 */
function renderRunStatsEl(el, block) {
  const end = block.endedAt || Date.now();
  const secs = (end - block.startedAt) / 1000;
  const parts = [`<span class="rs-time">${fmtDuration(secs)}</span>`];
  if (block.cost) parts.push(`<span class="rs-cost">$${block.cost.toFixed(4)}</span>`);
  if (block.finalized && block.aborted) parts.push('<span class="rs-stop">已中断</span>');
  else if (block.finalized && block.error) parts.push('<span class="rs-stop rs-error">出错</span>');
  const dot = block.finalized ? "" : '<span class="rs-dot"></span>';
  const html = dot + parts.join(' <span class="rs-sep">·</span> ');
  if (el.innerHTML !== html) el.innerHTML = html;
}

/** 更新本轮耗时；统一调度器在前 10 秒按 100ms、之后按 1s 触发。 */
function tickRunStats() {
  const block = runSummary && runSummary.statsBlock;
  if (block && block.el && !block.finalized) renderRunStatsEl(block.el, block);
}

/** 新建本轮的 runStats 块并插入到指定位置（用户消息之后）。 */
function newRunStatsBlock(afterBlock, { startedAt } = {}) {
  const rs = ensureRunSummary();
  const block = {
    id: nextBlockId(),
    kind: "runStats",
    startedAt: startedAt || rs.startedAt,
    cost: 0,
    endedAt: null,
    finalized: false,
    aborted: false,
    error: false,
  };
  insertBlockAfter(block, afterBlock);
  rs.statsBlock = block;
  tickRunStats();
  syncRunUiTimer(true);
  return block;
}

/** 每条助手消息落地：成本累计到本轮统计块（实时刷新），并记录停止原因供定格时判定。 */
function trackAssistantEnd(message) {
  if (!runSummary) return;
  runSummary.lastStopReason = message.stopReason || null;
  const total = message.usage && message.usage.cost && message.usage.cost.total;
  if (total && runSummary.statsBlock) {
    runSummary.statsBlock.cost += total;
    if (runSummary.statsBlock.el) renderRunStatsEl(runSummary.statsBlock.el, runSummary.statsBlock);
  }
}

function finalizeRunStats({ aborted = false, error = false } = {}) {
  if (!runSummary) return;
  const block = runSummary.statsBlock;
  if (block) {
    block.finalized = true;
    block.aborted = aborted;
    block.error = error;
    block.endedAt = Date.now();
    if (block.el) renderRunStatsEl(block.el, block);
  }
  runSummary = null;
  syncRunUiTimer();
}

/** 把块插入到 afterBlock 之后（DOM 与 state.blocks 同步插入）。 */
function insertBlockAfter(block, afterBlock) {
  block.id = block.id || nextBlockId();
  const idx = state.blocks.indexOf(afterBlock);
  if (idx < 0) {
    appendBlock(block);
    return;
  }
  state.blocks.splice(idx + 1, 0, block);
  block.el = buildBlockEl(block);
  let anchor = null; // 之后第一个已挂载的块；都没有则追加到末尾
  for (let i = idx + 2; i < state.blocks.length; i++) {
    if (state.blocks[i].el) {
      anchor = state.blocks[i].el;
      break;
    }
  }
  chatInner().insertBefore(block.el, anchor);
  scrollToBottom();
}

/**
 * 重连/切换到正在运行的会话后，接管历史回放出的最后一轮统计块继续实时跳动
 * （计时从该轮用户消息的真实时间戳继续，而不是从 0 重来）；若最后一轮还只有
 * 用户消息（assistant 尚未产出），则补挂一个新的实时统计块。
 */
function adoptLiveRunStats() {
  if (!state.isStreaming) return;
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    const b = state.blocks[i];
    if (b.kind === "runStats") {
      b.finalized = false;
      b.aborted = false;
      b.error = false;
      b.endedAt = null;
      runSummary = { startedAt: b.startedAt, statsBlock: b, lastStopReason: null };
      tickRunStats();
      syncRunUiTimer(true);
      return;
    }
    if (b.kind === "user") {
      newRunStatsBlock(b, { startedAt: b.ts || Date.now() });
      return;
    }
  }
}

function newAssistantBlock(message, streaming) {
  return { kind: "assistant", message, streaming };
}

const COMMAND_TERMINAL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2"/></svg>';
const TOOL_DISCLOSURE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function createActivityGroup(startedAt = null) {
  return {
    id: nextBlockId(),
    kind: "activity",
    items: [],
    expanded: false,
    startedAt: timestampMs(startedAt),
    endedAt: null,
  };
}

function activityGroupMetrics(group) {
  const items = Array.isArray(group.items) ? group.items : [];
  const active = items.some((item) => item.status === "running" || item.status === "waiting");
  const failed = items.filter((item) => item.status === "error").length;
  return {
    count: items.length,
    failed,
    status: active ? "running" : failed ? "error" : "done",
  };
}

function activityTodoProgress(group) {
  for (let i = group.items.length - 1; i >= 0; i--) {
    const item = group.items[i];
    if (!isTodoTool(item.name)) continue;
    const snapshot = normalizeTodoDetails(item.details);
    if (!snapshot) continue;
    const tasks = snapshot.tasks.filter((task) => task.status !== "deleted");
    return { done: tasks.filter((task) => task.status === "completed").length, total: tasks.length };
  }
  return null;
}

function activityGroupSummary(group, metrics) {
  if (metrics.status === "running") return `正在执行 ${metrics.count} 项操作`;
  if (metrics.failed) return `已执行 ${metrics.count} 项操作 · ${metrics.failed} 项失败`;
  return `已执行 ${metrics.count} 项操作`;
}

function refreshActivityGroup(group) {
  const el = group && group.el;
  if (!el) return;
  const metrics = activityGroupMetrics(group);
  el.className = `activity-group st-${metrics.status}${group.expanded ? " expanded" : ""}`;
  const summary = el.querySelector(".activity-summary");
  if (summary) summary.textContent = activityGroupSummary(group, metrics);
  const todo = activityTodoProgress(group);
  const todoMeta = el.querySelector(".activity-todo-meta");
  if (todoMeta) {
    todoMeta.hidden = !todo;
    todoMeta.textContent = todo ? `任务 ${todo.done}/${todo.total}` : "";
  }
  const header = el.querySelector(".activity-header");
  if (header) {
    header.setAttribute("aria-expanded", group.expanded ? "true" : "false");
    header.title = group.expanded ? "收起执行记录" : "展开执行记录";
  }
}

function mountActivityItems(group) {
  const body = group.el && group.el.querySelector(".activity-body");
  if (!body) return;
  body.replaceChildren();
  for (const item of group.items) {
    item.el = buildBlockEl(item);
    body.appendChild(item.el);
    hydrateInlineToolBlock(item);
  }
}

function renderActivityGroup(el, group) {
  group.el = el;
  el.innerHTML =
    `<button type="button" class="activity-header" aria-expanded="${group.expanded ? "true" : "false"}">` +
    `<span class="activity-icon">${COMMAND_TERMINAL_ICON}</span>` +
    '<span class="activity-summary"></span>' +
    '<span class="activity-todo-meta" hidden></span>' +
    `<span class="activity-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '</button><div class="activity-body"></div>';
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    const toggle = () => {
      group.expanded = !group.expanded;
      if (group.expanded) mountActivityItems(group);
      else {
        el.querySelector(".activity-body").replaceChildren();
        for (const item of group.items) item.el = null;
      }
      refreshActivityGroup(group);
    };
    el.addEventListener("click", (event) => {
      if (event.target.closest(".activity-header")) toggle();
    });
    el.addEventListener("keydown", (event) => {
      if (!event.target.closest(".activity-header") || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      toggle();
    });
  }
  if (group.expanded) mountActivityItems(group);
  else for (const item of group.items) item.el = null;
  refreshActivityGroup(group);
}

function attachToolToActivityGroup(group, toolBlock, timing = {}) {
  if (toolBlock.group === group && group.items.includes(toolBlock)) return;
  toolBlock.group = group;
  group.items.push(toolBlock);
  const startedAt = timestampMs(timing.startedAt ?? toolBlock.startedAt);
  const endedAt = timestampMs(timing.endedAt);
  if (startedAt != null && (group.startedAt == null || startedAt < group.startedAt)) group.startedAt = startedAt;
  if (endedAt != null && (group.endedAt == null || endedAt > group.endedAt)) group.endedAt = endedAt;
  if (group.el && group.expanded) {
    const body = group.el.querySelector(".activity-body");
    toolBlock.el = buildBlockEl(toolBlock);
    body.appendChild(toolBlock.el);
    hydrateInlineToolBlock(toolBlock);
  }
  refreshActivityGroup(group);
}

function ensureCurrentActivityGroup(startedAt = Date.now()) {
  const current = state.currentActivityGroup;
  if (current && state.blocks.includes(current)) return current;
  const group = createActivityGroup(startedAt);
  state.currentActivityGroup = group;
  appendBlock(group);
  return group;
}

function appendToolBlock(toolBlock, timing) {
  attachToolToActivityGroup(ensureCurrentActivityGroup(timing && timing.startedAt), toolBlock, timing);
}

function commandDetailHtml(block) {
  const command = block.args && typeof block.args.command === "string" ? block.args.command : "";
  const displayCommand = command || "（命令内容不可用）";
  return `<span class="tool-command-detail"><span class="tool-command-prompt" aria-hidden="true">$</span><code title="${escapeHtml(displayCommand)}">${escapeHtml(displayCommand)}</code></span>`;
}

function renderSubagentCard(el, block) {
  const args = block.args || {};
  const mode = Array.isArray(args.tasks) && args.tasks.length ? "parallel" : Array.isArray(args.chain) && args.chain.length ? "chain" : "single";
  const jobs = mode === "parallel" ? args.tasks : mode === "chain" ? args.chain : [{ agent: args.agent, task: args.task }];
  const agents = [...new Set(jobs.map((job) => job && job.agent).filter(Boolean))];
  const task = jobs.map((job) => job && job.task).find(Boolean) || "";
  const details = block.details && typeof block.details === "object" ? block.details : null;
  const results = details && Array.isArray(details.results) ? details.results : [];
  const failed = results.filter((result) => result && ((result.exitCode !== 0 && result.exitCode !== -1) || ["error", "aborted", "timeout"].includes(result.stopReason))).length;
  const done = results.filter((result) => result && result.exitCode !== -1).length;
  const status = block.status || "waiting";
  const stateHtml = status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : status === "error" || failed
      ? '<span class="tool-status error">✗</span>'
      : status === "done"
        ? '<span class="tool-status done">✓</span>'
        : '<span class="tool-status">…</span>';
  const modeText = mode === "parallel" ? `${jobs.length} 个并行代理` : mode === "chain" ? `${jobs.length} 步代理链` : (agents[0] || "子代理");
  let progress = status === "running" ? "运行中" : status === "error" ? "失败" : status === "done" ? "已完成" : "等待中";
  if (jobs.length > 1 && results.length) progress = `${done}/${jobs.length} 完成${failed ? ` · ${failed} 失败` : ""}`;
  if ((status === "done" || status === "error") && block.duration != null) progress += ` · ${fmtDuration(block.duration)}`;
  el.className = `tool-card subagent-launch st-${status}`;
  el.removeAttribute("role");
  el.removeAttribute("tabindex");
  el.removeAttribute("aria-label");
  el.innerHTML = `<button type="button" class="tool-header subagent-open" aria-label="打开子代理窗口：${escapeHtml(modeText)}">
    ${stateHtml}
    <span class="subagent-tool-icon"><svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg></span>
    <span class="tool-name">子代理</span>
    <span class="subagent-mode">${escapeHtml(modeText)}</span>
    <span class="tool-keyarg">${escapeHtml(task)}</span>
    <span class="tool-meta">${escapeHtml(progress)}</span>
    <span class="subagent-open-icon"><svg viewBox="0 0 16 16"><path d="M5 3.5h7.5V11M12.3 3.7L4 12" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
  </button>`;
}

const INLINE_SUMMARY_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

function inlineToolShowsBody(block, patch) {
  if (block.name === "bash" || isTodoTool(block.name)) return true;
  if (patch || block.name === "write") return true;
  if (block.status === "error") return true;
  if (INLINE_SUMMARY_ONLY_TOOLS.has(block.name)) return false;
  return !!block.output || block.status === "running" || !!block.lazyEntryId;
}

function openSubagentBlock(block) {
  if (!window.WorkspaceTabs || !window.SubagentPanel || !block || !block.toolCallId) return;
  window.WorkspaceTabs.openSubagentTab(block.parentFile || state.activeFile, block);
}

function renderToolCard(el, block) {
  if (block.toolCallId) el.dataset.toolCallId = block.toolCallId;
  else delete el.dataset.toolCallId;
  if (block.name === "subagent") {
    renderSubagentCard(el, block);
    return;
  }
  const isCommand = block.name === "bash";
  const isChangeDisclosure = block.name === "edit" || block.name === "write";
  const hasInlineDisclosure = isCommand || isChangeDisclosure;
  el.className = `tool-card${isCommand ? " tool-card-command" : ""}${isChangeDisclosure ? " tool-card-edit" : ""} st-${block.status || "waiting"}${hasInlineDisclosure && block.expanded ? " expanded" : ""}`;
  const keyArg = isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args);

  const details = block.details || {};
  const patch = typeof details.patch === "string" && details.patch ? details.patch : null;

  // diff 统计徽章（+增 −删）
  let stats = null;
  if (patch) stats = diffStats(patch);
  else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    stats = { add: textLineCount(block.args.content), del: 0 };
  }
  const badgeHtml =
    stats && (stats.add || stats.del)
      ? `<span class="diff-badge">` +
        (stats.add ? `<span class="add">+${stats.add}</span>` : "") +
        (stats.del ? `<span class="del">−${stats.del}</span>` : "") +
        `</span>`
      : "";

  const statusHtml = block.status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : block.status === "done"
      ? '<span class="tool-status done">✓</span>'
      : block.status === "error"
        ? '<span class="tool-status error">✗</span>'
        : '<span class="tool-status">…</span>';

  const nameHtml = `<span class="tool-name">${escapeHtml(TOOL_LABELS[block.name] || block.name)}</span>`;

  // 非命令工具保留行数与耗时；命令通过第二层 disclosure 按需显示输出。
  let metaHtml = "";
  if (!isCommand && (block.status === "done" || block.status === "error")) {
    const parts = [];
    const lineCount = block.outputLineCount || (block.output ? block.output.split("\n").length : 0);
    if (lineCount) parts.push(`${lineCount} 行`);
    if (block.duration != null) parts.push(fmtDuration(block.duration));
    if (parts.length) metaHtml = `<span class="tool-meta">· ${parts.join(" · ")}</span>`;
  }

  el.classList.add("tool-card-inline");
  if (isCommand) {
    el.classList.add("tool-card-inline-command");
    const expanded = !!block.expanded;
    el.innerHTML =
      `<button type="button" class="tool-command-header" aria-expanded="${expanded ? "true" : "false"}" title="${expanded ? "收起命令输出" : "展开命令输出"}">` +
      statusHtml +
      commandDetailHtml(block) +
      `<span class="tool-command-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button><div class="tool-body"></div>';
    if (!el.dataset.commandBound) {
      el.dataset.commandBound = "1";
      const toggle = () => {
        const header = el.querySelector(".tool-command-header");
        const restoreFocus = document.activeElement === header;
        block.expanded = !block.expanded;
        renderToolCard(el, block);
        if (restoreFocus) el.querySelector(".tool-command-header").focus();
        if (block.expanded) hydrateInlineToolBlock(block);
      };
      el.addEventListener("click", (event) => {
        if (event.target.closest(".tool-command-header")) toggle();
      });
      el.addEventListener("keydown", (event) => {
        if (!event.target.closest(".tool-command-header") || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        toggle();
      });
    }
    const body = el.querySelector(".tool-body");
    if (!expanded) return;
    renderToolBody(body, block, { includeCommand: false });
    body.hidden = !body.childElementCount;
    return;
  }

  if (isChangeDisclosure) {
    el.classList.add("tool-card-inline-edit");
    const expanded = !!block.expanded;
    const detailLabel = block.name === "write" ? "写入" : "编辑";
    el.innerHTML =
      `<button type="button" class="tool-edit-header tool-inline-header" aria-expanded="${expanded ? "true" : "false"}" title="${expanded ? "收起" : "展开"}${detailLabel}详情">` +
      statusHtml +
      nameHtml +
      `<span class="tool-keyarg">${escapeHtml(keyArg)}</span>` +
      badgeHtml +
      metaHtml +
      `<span class="tool-edit-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button><div class="tool-body"></div>';
    if (!el.dataset.editBound) {
      el.dataset.editBound = "1";
      const toggle = () => {
        const header = el.querySelector(".tool-edit-header");
        const restoreFocus = document.activeElement === header;
        block.expanded = !block.expanded;
        renderToolCard(el, block);
        if (restoreFocus) el.querySelector(".tool-edit-header").focus();
        if (block.expanded) hydrateInlineToolBlock(block);
      };
      el.addEventListener("click", (event) => {
        if (event.target.closest(".tool-edit-header")) toggle();
      });
      el.addEventListener("keydown", (event) => {
        if (!event.target.closest(".tool-edit-header") || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        toggle();
      });
    }
    const body = el.querySelector(".tool-body");
    if (!expanded) return;
    renderToolBody(body, block);
    body.hidden = !body.childElementCount;
    return;
  }

  el.innerHTML =
    '<div class="tool-inline-header">' +
    statusHtml +
    nameHtml +
    `<span class="tool-keyarg">${escapeHtml(keyArg)}</span>` +
    badgeHtml +
    metaHtml +
    '</div><div class="tool-body"></div>';
  const body = el.querySelector(".tool-body");
  const showBody = inlineToolShowsBody(block, patch);
  body.hidden = !showBody;
  if (showBody) {
    renderToolBody(body, block);
    if (!body.childElementCount) body.hidden = true;
  }
}

/**
 * 按需构建工具正文；折叠历史卡片不持有大段输出 DOM。
 * @param {HTMLElement} body 工具正文容器。
 * @param {object} block 工具块数据。
 */
function renderToolBody(body, block, options = {}) {
  const includeCommand = options.includeCommand !== false;
  const hasTodoSnapshot = isTodoTool(block.name) && normalizeTodoDetails(block.details);
  if (block.lazyEntryId && !hasTodoSnapshot) {
    body.innerHTML =
      (block.name === "bash" && includeCommand ? commandDetailHtml(block) : "") +
      `<div class="tool-output">${block.lazyLoading ? "正在读取工具输出…" : "工具输出尚未读取"}</div>`;
    return;
  }
  const details = block.details || {};
  const patch = typeof details.patch === "string" && details.patch ? details.patch : null;
  // 正文规则：命令显示完整命令与输出；编辑/新文件显示 diff（增绿删红）；
  // write 无 patch 时预览文件内容；其余工具显示参数 JSON + 输出
  let argsHtml = block.name === "bash" && includeCommand ? commandDetailHtml(block) : "";
  let outputHtml = "";
  let exitHtml = "";
  if (patch) {
    outputHtml = `<div class="diff">${renderDiff(patch)}</div>`;
  } else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    outputHtml = `<div class="tool-output">${escapeHtml(block.args.content)}</div>`;
  } else if (isTodoTool(block.name)) {
    // todo：正文直接渲染该次调用后的任务列表快照，不给原始 JSON
    const snapshot = normalizeTodoDetails(block.details);
    const errorText = block.details && typeof block.details.error === "string" ? block.details.error : null;
    if (errorText) {
      outputHtml = `<div class="tool-output error">${escapeHtml(errorText)}</div>`;
    } else if (snapshot) {
      const visible = snapshot.tasks.filter((t) => t.status !== "deleted");
      outputHtml = visible.length
        ? `<div class="tool-todo">${visible.map(todoRowHtml).join("")}</div>`
        : '<div class="tool-output">（列表已清空）</div>';
    } else if (block.output) {
      outputHtml = `<div class="tool-output ${block.status === "error" ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
  } else {
    if (block.name !== "bash" && block.args && Object.keys(block.args).length) {
      argsHtml = escapeHtml(JSON.stringify(block.args, null, 2));
    }
    if (block.output) {
      outputHtml = `<div class="tool-output ${block.status === "error" || block.outputLoadError ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
  }

  if (block.name === "bash") {
    const exitParts = [];
    if (block.cancelled) exitParts.push("已取消");
    else if (block.exitCode != null) exitParts.push(`退出码 ${block.exitCode}`);
    if (block.truncated) exitParts.push("输出被截断");
    if (exitParts.length) {
      const exitError = block.cancelled || (block.exitCode != null && block.exitCode !== 0);
      exitHtml = `<div class="tool-exit${exitError ? " error" : ""}">${escapeHtml(exitParts.join(" · "))}</div>`;
    }
  }

  body.innerHTML =
    (argsHtml ? (block.name === "bash" ? argsHtml : `<div class="tool-args">${argsHtml}</div>`) : "") +
    (outputHtml || (block.status === "running" ? '<div class="tool-output">执行中…</div>' : "")) +
    exitHtml;
}

function inlineToolNeedsHydration(block) {
  if (!block || !block.lazyEntryId || block.name === "subagent") return false;
  if (block.name === "bash" && !block.expanded) return false;
  if ((block.name === "edit" || block.name === "write") && !block.expanded) return false;
  if (isTodoTool(block.name) && normalizeTodoDetails(block.details)) return false;
  if (INLINE_SUMMARY_ONLY_TOOLS.has(block.name) && block.status !== "error") return false;
  return true;
}

async function hydrateToolBlock(block) {
  if (!block || !block.lazyEntryId) return;
  if (isTodoTool(block.name) && normalizeTodoDetails(block.details)) {
    block.lazyEntryId = null;
    return;
  }
  if (block.lazyPromise) return block.lazyPromise;

  const file = state.activeFile;
  const entryId = block.lazyEntryId;
  block.lazyLoading = true;
  block.lazyPromise = (async () => {
    let response;
    try {
      response = await api.loadHistoryMessage(file, entryId);
    } catch (error) {
      response = { ok: false, error: error && error.message ? error.message : "工具输出读取失败" };
    }
    if (file !== state.activeFile) return;
    if (!response || !response.ok) {
      block.output = (response && response.error) || "工具输出读取失败";
      block.lazyEntryId = null;
      block.outputLoadError = true;
      return;
    }
    block.output = resultText(response.message);
    block.details = response.message.details || null;
    block.lazyEntryId = null;
    block.outputLoadError = false;
  })();
  try {
    await block.lazyPromise;
  } finally {
    block.lazyLoading = false;
    block.lazyPromise = null;
  }
}

function hydrateInlineToolBlock(block) {
  if (!inlineToolNeedsHydration(block) || block.lazyLoading) return;
  const loading = hydrateToolBlock(block);
  const rerender = () => {
    if (block.el && block.el.isConnected && block.group && block.group.expanded) renderToolCard(block.el, block);
  };
  rerender();
  loading.then(rerender, rerender);
}

// --- 块列表操作 -------------------------------------------------------------
