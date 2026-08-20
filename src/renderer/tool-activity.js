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
  return state.sendPreparing || state.isStreaming || !!(block && !block.finalized);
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
const TURN_FILES_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg>';
const TURN_GIT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2"/></svg>';

function turnProcessMetrics(block) {
  let notes = 0;
  let operations = 0;
  let failed = 0;
  for (const item of block.items || []) {
    if (item.kind === "assistant") notes++;
    if (item.kind === "activity") {
      operations += (item.items || []).length;
      failed += (item.items || []).filter((tool) => tool.status === "error").length;
    }
  }
  return { notes, operations, failed };
}

function turnProcessLabel(block) {
  const metrics = turnProcessMetrics(block);
  const parts = [];
  if (metrics.notes) parts.push(`${metrics.notes} 条说明`);
  if (metrics.operations) parts.push(`${metrics.operations} 项操作`);
  if (metrics.failed) parts.push(`${metrics.failed} 项失败`);
  return parts.length ? `分析与执行过程 · ${parts.join(" · ")}` : "分析与执行过程";
}

function syncTurnProcessItems(block) {
  for (const item of block.items || []) {
    if (!item.el) continue;
    item.el.classList.add("turn-process-item");
    item.el.hidden = !block.expanded;
  }
}

function refreshTurnProcess(block) {
  const el = block && block.el;
  if (!el) return;
  el.className = `turn-process${block.expanded ? " expanded" : ""}`;
  const header = el.querySelector(".turn-process-header");
  if (header) {
    header.setAttribute("aria-expanded", block.expanded ? "true" : "false");
    PiTooltip.setText(header, block.expanded ? "收起分析与执行过程" : "展开分析与执行过程");
  }
  const label = el.querySelector(".turn-process-label");
  if (label) label.textContent = turnProcessLabel(block);
  syncTurnProcessItems(block);
}

function renderTurnProcess(el, block) {
  block.el = el;
  el.innerHTML =
    `<button type="button" class="turn-process-header" aria-expanded="${block.expanded ? "true" : "false"}">` +
    `<span class="turn-process-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '<span class="turn-process-label"></span>' +
    '</button>';
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      if (!event.target.closest(".turn-process-header")) return;
      block.expanded = !block.expanded;
      refreshTurnProcess(block);
      scrollToBottom();
    });
  }
  refreshTurnProcess(block);
}

const TURN_FILE_STATUS = {
  added: { glyph: "A", label: "新增" },
  deleted: { glyph: "D", label: "删除" },
  renamed: { glyph: "R", label: "重命名" },
  untracked: { glyph: "?", label: "未跟踪" },
  modified: { glyph: "M", label: "修改" },
};
const TURN_FILES_PREVIEW_LIMIT = 3;

function turnFileDetailHtml(file) {
  const diffs = Array.isArray(file && file.diffs) ? file.diffs.filter(Boolean) : [];
  return diffs.length
    ? diffs.map((diff) => `<div class="diff turn-file-diff">${renderDiff(diff)}</div>`).join("")
    : '<div class="turn-file-detail-empty">本次工具未返回可展示的差异详情</div>';
}

function renderTurnFiles(el, block) {
  const files = Array.isArray(block.files) ? block.files : [];
  const gitProjects = PiTurnSummary.collectChangedProjects(files, block.cwd || state.cwd, state.projects);
  const showAllFiles = block.showAllFiles === true;
  const hiddenFileCount = Math.max(0, files.length - TURN_FILES_PREVIEW_LIMIT);
  const visibleFiles = showAllFiles ? files : files.slice(0, TURN_FILES_PREVIEW_LIMIT);
  el.className = `turn-files${files.length ? "" : " empty"}`;
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const rows = visibleFiles.map((file, index) => {
    const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
    const move = file.fromPath
      ? `<span class="turn-file-from" data-tip="${escapeHtml(file.fromPath)}">${escapeHtml(file.fromPath)} →</span>`
      : "";
    const expanded = !!(block.expandedFiles && block.expandedFiles.has(index));
    return `<li class="turn-file${expanded ? " expanded" : ""}">` +
      '<div class="turn-file-row">' +
      `<button type="button" class="turn-file-header" data-turn-file-index="${index}" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起" : "展开"}${escapeHtml(file.path)} 的更改详情">` +
      `<span class="turn-file-status ${escapeHtml(file.status || "modified")}" data-tip="${status.label}">${status.glyph}</span>` +
      `<span class="turn-file-path">${move}<code data-tip="${escapeHtml(file.path)}">${escapeHtml(file.path)}</code></span>` +
      '<span class="turn-file-stats" aria-label="行数变更">' +
      `<span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span>` +
      '</span>' +
      `<span class="turn-file-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button>' +
      `<button type="button" class="turn-file-pycharm" data-turn-file-pycharm="${index}" data-tip="在 PyCharm 中打开 ${escapeHtml(file.path)}" aria-label="在 PyCharm 中打开 ${escapeHtml(file.path)}">IDE</button>` +
      '</div>' +
      `<div class="turn-file-detail" data-turn-file-detail="${index}"${expanded ? "" : " hidden"}>${expanded ? turnFileDetailHtml(file) : ""}</div>` +
      '</li>';
  }).join("");
  const listToggle = hiddenFileCount
    ? '<button type="button" class="turn-files-toggle" ' +
      `aria-expanded="${showAllFiles ? "true" : "false"}" ` +
      `title="${showAllFiles ? "收起其他文件" : "显示其他文件"}">` +
      `<span>${showAllFiles ? "收起其他" : "再显示"} ${hiddenFileCount} 个文件</span>` +
      `<span class="turn-files-toggle-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button>'
    : "";
  const gitActions = gitProjects.length
    ? '<div class="turn-files-git-actions" role="group" aria-label="Git 审阅">' + gitProjects.map((cwd) => {
      const name = projectName(cwd);
      const title = `在 Git 中审阅 ${name}`;
      return `<button type="button" class="turn-files-git" data-turn-git-cwd="${escapeHtml(cwd)}" data-tip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">` +
        `${TURN_GIT_ICON}<span>${escapeHtml(title)}</span></button>`;
    }).join("") + '</div>'
    : "";
  el.innerHTML =
    '<div class="turn-files-heading">' +
    `<span class="turn-files-icon">${TURN_FILES_ICON}</span>` +
    '<span class="turn-files-title">文件变更</span>' +
    `<span class="turn-files-count">${files.length ? `${files.length} 个文件` : "未修改文件"}</span>` +
    (files.length
      ? '<span class="turn-files-stats" aria-label="总行数变更">' +
        `<span class="add">+${totals.add}</span><span class="del">-${totals.del}</span>` +
        '</span>'
      : "") +
    '</div>' +
    (rows ? `<ul class="turn-files-list">${rows}</ul>` : "") +
    listToggle +
    gitActions;
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      const gitButton = event.target.closest("[data-turn-git-cwd]");
      if (gitButton && el.contains(gitButton)) {
        if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(gitButton.dataset.turnGitCwd);
        return;
      }
      const listToggleButton = event.target.closest(".turn-files-toggle");
      if (listToggleButton && el.contains(listToggleButton)) {
        block.showAllFiles = block.showAllFiles !== true;
        renderTurnFiles(el, block);
        scrollToBottom();
        return;
      }
      const pycharmButton = event.target.closest("[data-turn-file-pycharm]");
      if (pycharmButton && el.contains(pycharmButton)) {
        const index = Number(pycharmButton.dataset.turnFilePycharm);
        const file = (Array.isArray(block.files) ? block.files : [])[index];
        if (!file || !window.piDesktop || typeof window.piDesktop.ideNavigate !== "function") return;
        const range = PiTurnSummary.changedLineRange(file);
        window.piDesktop.ideNavigate({
          projectRoot: block.cwd || state.cwd,
          filePath: file.path,
          startLine: range.startLine,
          endLine: range.endLine,
          reason: "查看 PI 修改",
        });
        return;
      }
      const button = event.target.closest(".turn-file-header");
      if (!button || !el.contains(button)) return;
      const index = Number(button.dataset.turnFileIndex);
      const currentFiles = Array.isArray(block.files) ? block.files : [];
      const file = currentFiles[index];
      const detail = el.querySelector(`[data-turn-file-detail="${index}"]`);
      if (!file || !detail) return;
      if (!block.expandedFiles) block.expandedFiles = new Set();
      const expanded = !block.expandedFiles.has(index);
      if (expanded) {
        block.expandedFiles.add(index);
        detail.innerHTML = turnFileDetailHtml(file);
      } else {
        block.expandedFiles.delete(index);
        detail.replaceChildren();
      }
      button.setAttribute("aria-expanded", expanded ? "true" : "false");
      PiTooltip.setText(button, `${expanded ? "收起" : "展开"}${file.path} 的更改详情`);
      detail.hidden = !expanded;
      button.closest(".turn-file").classList.toggle("expanded", expanded);
      scrollToBottom();
    });
  }
}

/**
 * 与最终答复连续（中间未被工具调用打断）的 assistant 文本块。
 * 模型常把「分析」与「总结」拆成相邻两条无工具消息输出；若总结不在最后一条，
 * 它会被收进「分析与执行过程」折叠区，表现为总结被算进分析。
 */
function finalAnswerAssistantBlocks(turnBlocks) {
  const list = [];
  for (let i = turnBlocks.length - 1; i >= 0; i--) {
    const block = turnBlocks[i];
    if (block.kind === "assistant") {
      list.unshift(block);
      continue;
    }
    if (block.kind === "tool" || block.kind === "activity") break;
  }
  return list;
}

function decorateCompletedTurnBlocks(blocks, userBlock) {
  const userIndex = blocks.indexOf(userBlock);
  if (userIndex < 0) return null;
  const nextUserOffset = blocks.slice(userIndex + 1).findIndex((block) => block.kind === "user");
  const end = nextUserOffset < 0 ? blocks.length : userIndex + 1 + nextUserOffset;
  const turnBlocks = blocks.slice(userIndex + 1, end);
  if (turnBlocks.some((block) => ["turnProcess", "turnFiles", "turnActions"].includes(block.kind) || block.isTurnFinal)) return null;

  // 终态只保留最终答复和摘要入口；重新展开时由用户主动打开过程。
  for (const block of turnBlocks) {
    if (block.kind === "activity") block.expanded = false;
    if (block.kind === "tool") block.expanded = false;
  }

  let finalBlock = null;
  for (let i = turnBlocks.length - 1; i >= 0; i--) {
    if (turnBlocks[i].kind === "assistant") {
      finalBlock = turnBlocks[i];
      break;
    }
  }
  if (!finalBlock) return null;
  finalBlock.isTurnFinal = true;

  // 连续答复文本（如「分析…」+「总结…」两条无工具消息）留在可见区，不折叠。
  const answerBlocks = new Set(finalAnswerAssistantBlocks(turnBlocks));
  const finalIndex = blocks.indexOf(finalBlock);
  const processItems = blocks
    .slice(userIndex + 1, finalIndex)
    .filter((block) => !answerBlocks.has(block) && !["runStats", "turnProcess", "turnFiles", "turnActions"].includes(block.kind));
  let processBlock = null;
  if (processItems.length) {
    processBlock = {
      id: nextBlockId(),
      kind: "turnProcess",
      items: processItems,
      expanded: false,
    };
    for (const item of processItems) item.processOwner = processBlock;
    blocks.splice(blocks.indexOf(processItems[0]), 0, processBlock);
  }

  const files = PiTurnSummary.collectChangedFiles(turnBlocks);
  const filesBlock = files.length
    ? { id: nextBlockId(), kind: "turnFiles", files, cwd: state.cwd, expandedFiles: new Set() }
    : null;
  if (filesBlock) blocks.splice(blocks.indexOf(finalBlock) + 1, 0, filesBlock);
  const actionsBlock = PiThinkingFilter.visibleMessageText(finalBlock.message).trim()
    ? { id: nextBlockId(), kind: "turnActions", answerBlock: finalBlock }
    : null;
  if (actionsBlock) blocks.splice(blocks.indexOf(filesBlock || finalBlock) + 1, 0, actionsBlock);
  return { processBlock, finalBlock, filesBlock, actionsBlock };
}

function mountTurnDecoration(block) {
  if (!block) return;
  block.el = buildBlockEl(block);
  const index = state.blocks.indexOf(block);
  let anchor = null;
  for (let i = index + 1; i < state.blocks.length; i++) {
    if (state.blocks[i].el) {
      anchor = state.blocks[i].el;
      break;
    }
  }
  chatInner().insertBefore(block.el, anchor);
}

function mountCompletedTurnDecoration(decoration) {
  if (!decoration) return;
  mountTurnDecoration(decoration.processBlock);
  mountTurnDecoration(decoration.filesBlock);
  mountTurnDecoration(decoration.actionsBlock);
  if (decoration.finalBlock.el) decoration.finalBlock.el.classList.add("turn-final");
}

function latestAssistantBlock() {
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    if (state.blocks[i].kind === "assistant") return state.blocks[i];
  }
  return null;
}

function turnUserBefore(block) {
  const end = state.blocks.indexOf(block);
  for (let i = end - 1; i >= 0; i--) {
    if (state.blocks[i].kind === "user") return state.blocks[i];
  }
  return null;
}

function finalizeLatestTurnPresentation(finalBlock = latestAssistantBlock()) {
  const userBlock = finalBlock && turnUserBefore(finalBlock);
  if (!userBlock) return false;
  const decoration = decorateCompletedTurnBlocks(state.blocks, userBlock);
  if (!decoration) {
    if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
    return !!finalBlock.isTurnFinal;
  }
  mountCompletedTurnDecoration(decoration);
  if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
  else if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
  scrollToBottom();
  return true;
}

/** 超长运行轮次的首屏可能不含用户起点；终态时自动补页后再生成总结。 */
async function finalizeSettledTurnPresentation() {
  const file = state.activeFile;
  const finalBlock = latestAssistantBlock();
  if (!file || !finalBlock) return;
  if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
  try {
    while (
      file === state.activeFile &&
      !turnUserBefore(finalBlock) &&
      state.history.hasMore &&
      state.history.partialStart
    ) {
      const cursor = state.history.cursor;
      await loadEarlierHistoryPage();
      if (state.history.cursor >= cursor) break;
    }
    if (file === state.activeFile) finalizeLatestTurnPresentation(finalBlock);
  } catch (error) {
    console.warn(`[pi-desktop] 自动生成会话总结失败: ${error && error.message ? error.message : error}`);
  }
}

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
  if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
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
    PiTooltip.setText(header, group.expanded ? "收起执行记录" : "展开执行记录");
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
  return `<span class="tool-command-detail"><span class="tool-command-prompt" aria-hidden="true">$</span><code data-tip="${escapeHtml(displayCommand)}">${escapeHtml(displayCommand)}</code></span>`;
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

function openSubagentBlock(block) {
  if (!window.WorkspaceTabs || !window.SubagentPanel || !block || !block.toolCallId) return;
  window.WorkspaceTabs.openSubagentTab(block.parentFile || state.activeFile, block);
}

function bindInlineToolDisclosure(el, block) {
  if (el.dataset.disclosureBound) return;
  el.dataset.disclosureBound = "1";
  const toggle = () => {
    const header = el.querySelector(".tool-item-header");
    const restoreFocus = document.activeElement === header;
    block.expanded = !block.expanded;
    renderToolCard(el, block);
    if (restoreFocus) el.querySelector(".tool-item-header").focus();
    if (block.expanded) hydrateInlineToolBlock(block);
  };
  el.addEventListener("click", (event) => {
    if (event.target.closest(".tool-item-header")) toggle();
  });
  el.addEventListener("keydown", (event) => {
    if (!event.target.closest(".tool-item-header") || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    toggle();
  });
}

function renderToolCard(el, block) {
  if (block.toolCallId) el.dataset.toolCallId = block.toolCallId;
  else delete el.dataset.toolCallId;
  if (block.name === "subagent") {
    renderSubagentCard(el, block);
    return;
  }
  const isCommand = block.name === "bash";
  const isChangeDisclosure = block.name === "edit" || block.name === "write" || block.name === "apply_patch";
  const expanded = !!block.expanded;
  el.className = `tool-card${isCommand ? " tool-card-command" : ""}${isChangeDisclosure ? " tool-card-edit" : ""} st-${block.status || "waiting"}${expanded ? " expanded" : ""}`;
  const keyArg = isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args, block.name);

  const patch = toolPatch(block);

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

  // 折叠摘要保留行数与耗时；所有工具正文都通过第二层 disclosure 按需显示。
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
    el.innerHTML =
      `<button type="button" class="tool-command-header tool-item-header" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起命令输出" : "展开命令输出"}">` +
      statusHtml +
      commandDetailHtml(block) +
      `<span class="tool-command-chevron tool-item-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button><div class="tool-body" hidden></div>';
    bindInlineToolDisclosure(el, block);
    const body = el.querySelector(".tool-body");
    if (!expanded) return;
    renderToolBody(body, block, { includeCommand: false });
    body.hidden = !body.childElementCount;
    return;
  }

  el.classList.add("tool-card-inline-disclosure");
  if (isChangeDisclosure) el.classList.add("tool-card-inline-edit");
  const detailLabel = isChangeDisclosure
    ? (block.name === "write" ? "写入" : block.name === "apply_patch" ? "应用补丁" : "编辑")
    : (TOOL_LABELS[block.name] || block.name || "工具");
  const headerClass = isChangeDisclosure ? "tool-edit-header" : "tool-detail-header";
  const chevronClass = isChangeDisclosure ? "tool-edit-chevron" : "tool-detail-chevron";
  el.innerHTML =
    `<button type="button" class="${headerClass} tool-disclosure-header tool-inline-header tool-item-header" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起" : "展开"}${escapeHtml(detailLabel)}详情">` +
    statusHtml +
    nameHtml +
    `<span class="tool-keyarg">${escapeHtml(keyArg)}</span>` +
    badgeHtml +
    metaHtml +
    `<span class="${chevronClass} tool-disclosure-chevron tool-item-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '</button><div class="tool-body" hidden></div>';
  bindInlineToolDisclosure(el, block);
  const body = el.querySelector(".tool-body");
  if (!expanded) return;
  renderToolBody(body, block);
  body.hidden = !body.childElementCount;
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
  const patch = toolPatch(block);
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
  if (!block || !block.lazyEntryId || block.name === "subagent" || !block.expanded) return false;
  if (isTodoTool(block.name) && normalizeTodoDetails(block.details)) return false;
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
