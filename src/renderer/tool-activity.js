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
  return state.sendPreparing || state.isStreaming || !!state.backgroundTasks?.length || !!(block && !block.finalized);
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
  tickLiveToolTimers();
  if (typeof tickLiveReasoningTimers === "function") tickLiveReasoningTimers();
  updateRunIndicator();
  syncRunUiTimer();
}

function isAcpSession() {
  return state.session?.backend === "antigravity-acp" || state.session?.model?.provider === "antigravity-acp";
}

/** Codex 风格耗时文案：<1 秒 / 18 秒 / 2 分 5 秒 / 1 小时 2 分。 */
function formatCodexDuration(secs) {
  if (secs == null || !Number.isFinite(secs) || secs < 0) return "";
  if (secs < 1) return "<1 秒";
  const total = Math.round(secs);
  if (total < 60) return `${total} 秒`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 运行中工具行实时耗时更新：仅改已有文本节点，零 DOM 重建、零强制布局；<2s 不显示免跳动。 */
function tickLiveToolTimers() {
  if (!state || !state.toolBlocks || !state.toolBlocks.size) return;
  const now = Date.now();
  for (const block of state.toolBlocks.values()) {
    if (!block || block.status !== "running" || !block.startedAt || !block.el) continue;
    const metaEl = block.el.querySelector(":scope > .tool-item-header > .tool-meta.is-live");
    if (!metaEl) continue;
    const secs = Math.max(0, now - block.startedAt) / 1000;
    const hide = secs < 2;
    if (metaEl.hidden !== hide) metaEl.hidden = hide;
    if (!hide) {
      const text = formatCodexDuration(secs);
      if (metaEl.textContent !== text) metaEl.textContent = text;
    }
  }
}

document.addEventListener("visibilitychange", () => syncRunUiTimer(true));

/** 一轮的「耗时 · 成本」短文本（回答操作行里用）。 */
function runStatsText(block) {
  if (!block) return "";
  const secs = ((block.endedAt || Date.now()) - block.startedAt) / 1000;
  return block.cost ? `${fmtDuration(secs)} · $${block.cost.toFixed(4)}` : fmtDuration(secs);
}

/** 正常结束的轮次：耗时/成本已并进回答下方的操作行，正文上方不再单独占一行。 */
function runStatsFolded(block) {
  return !!block.foldedIntoActions && block.finalized && !block.aborted && !block.error;
}

/**
 * 独立 .run-stats 行在 Codex 风格下隐藏：
 * 轮次耗时已统一融入「已工作 Xs ›」与回答底部悬停遥测，避免用户气泡下方悬空一行等宽数字。
 */
function renderRunStatsEl(el) {
  el.hidden = true;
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
      b.foldedIntoActions = false;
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
const TURN_WORKED_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>';
const TURN_FILES_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z"/><path d="M9.5 2v3.5H13"/><path d="M6 8.5h4M8 6.5v4"/></svg>';
const TURN_GIT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2"/></svg>';
const TURN_ROLLBACK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3 2.5 6.5 6 10"/><path d="M3 6.5h6a4 4 0 0 1 0 8H7"/></svg>';

/** 搜索类工具：折叠摘要用匹配行数而不是输出行数。 */
const TOOL_SEARCH_NAMES = new Set(["search", "grep", "glob", "find", "web_search"]);

/** 折叠行的灰色补充说明：搜索类工具用匹配数，其余用输出首行的行数摘要。 */
function toolRowMeta(name, block) {
  const lineCount = block.outputLineCount || (block.output ? block.output.split("\n").length : 0);
  const parts = [];
  if (TOOL_SEARCH_NAMES.has(name)) {
    if (lineCount) parts.push(`${lineCount} 行`);
  } else if (typeof block.args?.pattern === "string") {
    parts.push("搜索");
  } else if (lineCount) {
    parts.push(`${lineCount} 行`);
  }
  if (block.duration != null) parts.push(fmtDuration(block.duration));
  return parts.join(" · ");
}

// 常见内建工具：动作名已经说清楚了，行里不再重复原始工具名（DSH 同样只给动作名）。
const TOOL_COMMON_NAMES = new Set([
  "read", "read_image", "edit", "write", "apply_patch", "bash", "run_code",
  "todo", "todo_batch", "grep", "glob", "find", "ls", "web_search", "artifact", "draw_diagram",
  "enter_plan_mode", "exit_plan_mode",
  "pi_worker_list_models", "pi_worker_run", "pi_worker_start",
  "pi_worker_wait", "pi_worker_status", "pi_worker_message", "pi_worker_abort",
]);

/** 展示用工具名：只有标签不足以区分的工具才补上原始名称，避免行内噪音。 */
function toolRowKey(name) {
  if (typeof name !== "string" || !name) return "";
  return TOOL_COMMON_NAMES.has(name) || toolRowLabel(name) === name ? "" : name;
}

/**
 * 折叠行里紧随标题的灰色预览：只放「目标」（工具名与参数）。
 * 行数与耗时统一由 tool-meta 渲染，避免两边各说一遍。
 */
function toolRowPreview(name, keyArg) {
  if (name === "ls" && (!keyArg || keyArg === ".")) return "当前目录";
  return joinPreview([toolRowKey(name), keyArg]);
}

// 路径只在展示层缩短，完整目标保留在提示和预览按钮上。窄窗口先让目录让位。
function toolTargetHtml(name, preview, block = null, { omitSep = false } = {}) {
  if (!preview) return "";
  const sep = omitSep ? "" : '<span class="tool-sep" aria-hidden="true"></span>';
  const shimmer = block && block.status === "running" ? " codex-shimmer" : "";
  if (!["read", "read_image", "edit", "write", "apply_patch"].includes(name)) {
    return `${sep}<span class="tool-preview${shimmer}">${escapeHtml(preview)}</span>`;
  }
  const rel = typeof inspectorRelativePath === "function" ? inspectorRelativePath(preview, state.cwd) : String(preview).replace(/\\/g, "/");
  const parts = rel.split("/");
  const file = parts.pop();
  const directory = parts.length > 2 ? ["…", ...parts.slice(-2)] : parts;
  const prefix = directory.length ? `${directory.join("/")}/` : "";
  const loc = Array.isArray(block?.locations) ? block.locations[0] : null;
  const openPath = loc?.path || preview;
  const lineAttr = Number.isFinite(loc?.line) && loc.line > 0 ? ` data-fp-line="${loc.line}"` : "";
  const anchorAttr = block && typeof window !== "undefined" && window.FilePreviewDock && block.status === "done"
    ? ` data-tool-fp-open="${escapeHtml(openPath)}"${lineAttr}${name === "read" ? "" : " data-fp-source"}`
    : "";
  return `${sep}<span class="tool-preview tool-path${shimmer}">` +
    `<span class="tool-path-dir" dir="rtl"><bdi dir="ltr">${escapeHtml(prefix)}</bdi></span>` +
    `<span class="tool-path-name${anchorAttr ? " is-clickable" : ""}"${anchorAttr}>${escapeHtml(file)}</span></span>`;
}

/** 折叠摘要只占一行，展开详情可查看原文。 */
function clipRowText(text, limit = 72) {
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length <= limit) return value;
  const clipped = `${value.slice(0, limit)}…`;
  return clipped;
}

// Codex 在 Windows 上将整个 PowerShell 启动命令写入历史。只简化显示，
// 详情、复制和查阅过滤仍使用原始命令。
function commandRowPreview(raw) {
  const command = raw.trim();
  const shell = command.match(/^(?:"(?:[^"]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"|(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-(?:NoProfile|NoLogo|NonInteractive)\s+)*-(?:Command|c)\s+([\s\S]+)$/i);
  let body = shell?.[1] || command;
  if (shell && /^(['"])[\s\S]*\1$/.test(body)) body = body.slice(1, -1);
  return clipRowText(body.replace(/\s+/g, " "), 300) || "（命令内容不可用）";
}

function commandRowLabel(block) {
  if (block.cancelled) return "已中断";
  if (block.status === "error") return "运行失败";
  if (block.status === "done") return "已运行";
  return block.status === "running" ? "正在运行" : "等待运行";
}

function editRowLabel(block, patch = null) {
  const running = block.status === "running" || block.status === "waiting";
  const text = typeof patch === "string" ? patch : "";
  const isDelete = block.name === "apply_patch" && (/\*\*\* Delete File:|^\+\+\+ \/dev\/null/m.test(text));
  if (isDelete) return running ? "正在删除" : "已删除";
  const isCreate = block.name === "write" || (block.name === "apply_patch" && (/\*\*\* Add File:|^--- \/dev\/null/m.test(text)));
  if (isCreate) return running ? "正在创建" : "已创建";
  return running ? "正在编辑" : "已编辑";
}

function explorationRowLabel(item) {
  const bucket = typeof classifyExplorationBucket === "function" ? classifyExplorationBucket(item) : null;
  const running = item.status === "running" || item.status === "waiting";
  if (bucket === "file") return running ? "正在读取" : "读取";
  if (bucket === "search") return running ? "正在搜索" : "搜索";
  if (bucket === "list") return running ? "正在浏览" : "列出";
  return toolRowLabel(item.name);
}

/** DSH 行内分隔符固定为「 · 」：`Bash · rg -n tool …`。 */
function joinPreview(parts) {
  return parts
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" · ");
}

/** 当前「工作步骤展示」策略。 */
function transcriptPolicy() {
  return PiTranscriptView.policy();
}


function showToolInChat(item) {
  if (transcriptPolicy().mode === "compact") {
    return item.status === "running" || item.status === "waiting" || item.status === "error" || item.cancelled || !isLocalLookup(item);
  }
  return true;
}

function isExplorationItem(item) {
  return typeof classifyExplorationBucket === "function" && classifyExplorationBucket(item) !== null;
}

function explorationBasename(raw) {
  const cleaned = String(raw || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function explorationTargetText(item) {
  const args = item?.args || {};
  const bucket = typeof classifyExplorationBucket === "function" ? classifyExplorationBucket(item) : null;
  if (bucket === "file") {
    const p = args.path || args.file_path || args.filePath || args.Path || item.target || (Array.isArray(item.locations) && item.locations[0]?.path) || "";
    if (p) return explorationBasename(p);
    const cmd = args.command || args.cmd || args.CommandLine || "";
    return cmd ? clipRowText(commandRowPreview(cmd), 48) : "";
  }
  if (bucket === "search") {
    let q = args.pattern || args.query || args.queries || args.glob || args.text || item.target || "";
    if (Array.isArray(q)) q = q.filter((entry) => typeof entry === "string").join(", ");
    if (q) return clipRowText(String(q).replace(/\s+/g, " "), 42);
    const cmd = args.command || args.cmd || args.CommandLine || "";
    return cmd ? clipRowText(commandRowPreview(cmd), 42) : "";
  }
  if (bucket === "list") {
    const d = args.path || args.dir || args.directory || args.Path || item.target || "";
    if (d && d !== ".") return explorationBasename(d);
    return "";
  }
  return "";
}

function explorationStats(items) {
  const fileKeys = new Set();
  let unnamedFiles = 0;
  let searches = 0;
  let lists = 0;
  let failed = 0;
  let live = false;
  for (const item of items || []) {
    if (!item) continue;
    if (item.status === "error" || item.cancelled) failed++;
    if (item.status === "running" || item.status === "waiting") live = true;
    const bucket = typeof classifyExplorationBucket === "function" ? classifyExplorationBucket(item) : null;
    if (bucket === "file") {
      const args = item.args || {};
      const key = String(args.path || args.file_path || args.filePath || args.Path || item.target || "").trim().replace(/\\/g, "/");
      if (key) fileKeys.add(key.toLowerCase());
      else unnamedFiles++;
    } else if (bucket === "search") {
      searches++;
    } else if (bucket === "list") {
      lists++;
    }
  }
  return {
    files: fileKeys.size + unnamedFiles,
    searches,
    lists,
    failed,
    live,
    count: (items || []).length,
  };
}

/**
 * Codex 风格探索合并文案：
 * - 单项：正在读取/已读取 <basename>、正在搜索/已搜索 "<query>"、正在浏览/已浏览 <dir>
 * - 多项：正在探索/已探索 N 个文件、M 次搜索（、K 个目录），省略为 0 的计数项。
 */
function explorationSummaryText(items, { running = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return "";
  if (list.length === 1) {
    const item = list[0];
    const bucket = typeof classifyExplorationBucket === "function" ? classifyExplorationBucket(item) : null;
    const target = explorationTargetText(item);
    if (bucket === "file") {
      return target ? `${running ? "正在读取" : "已读取"} ${target}` : (running ? "正在读取文件" : "已读取文件");
    }
    if (bucket === "search") {
      return target ? `${running ? "正在搜索" : "已搜索"} "${target}"` : (running ? "正在搜索代码" : "已搜索代码");
    }
    if (bucket === "list") {
      return target ? `${running ? "正在浏览" : "已浏览"} ${target}` : (running ? "正在浏览目录" : "已浏览目录");
    }
  }
  const stats = explorationStats(list);
  const parts = [];
  if (stats.files > 0) parts.push(`${stats.files} 个文件`);
  if (stats.searches > 0) parts.push(`${stats.searches} 次搜索`);
  if (stats.lists > 0) parts.push(`${stats.lists} 个目录`);
  const prefix = running ? "正在探索" : "已探索";
  return parts.length ? `${prefix} ${parts.join("、")}` : prefix;
}

function segmentActivityItems(items) {
  const segments = [];
  for (const item of items || []) {
    if (isExplorationItem(item)) {
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === "exploration") prev.items.push(item);
      else segments.push({ kind: "exploration", items: [item] });
    } else {
      segments.push({ kind: "tool", item });
    }
  }
  return segments;
}

function isPureExplorationItems(items) {
  return Array.isArray(items) && items.length > 0 && items.every(isExplorationItem);
}

function isMixedExplorationItems(items) {
  if (!Array.isArray(items) || items.length < 2) return false;
  let hasExp = false;
  let hasOther = false;
  for (const item of items) {
    if (isExplorationItem(item)) hasExp = true;
    else hasOther = true;
    if (hasExp && hasOther) return true;
  }
  return false;
}

/** 完全展开模式不收起整轮过程：标题仍作为分隔保留，但不再提供折叠。 */
function turnProcessExpanded(block) {
  const policy = transcriptPolicy();
  if (!policy.foldCompletedTurns || block?.foldable === false) return true;
  return !!block?.expanded && !(policy.mode === "compact" && block.deferredCollapse);
}

/**
 * 扁平化规则（Codex 极简左轨）：
 * - 纯探索批次保持单行可折叠「正在探索/已探索 …」（除非 verbose 全展开）。
 * - 混合批次（探索 + 命令/编辑）或已展开整轮过程内的操作批次扁平化外层标题，避免套娃双标题。
 */
function activityGroupFlat(group) {
  const policy = transcriptPolicy();
  if (policy.stepGrouping === "none") return true;
  const visibleItems = (group?.items || []).filter(showToolInChat);
  if (isPureExplorationItems(visibleItems)) {
    return policy.stepGrouping === "history" && group?.presentationLive === true;
  }
  if (isMixedExplorationItems(visibleItems)) {
    return policy.mode !== "compact" || (!!group?.processOwner && turnProcessExpanded(group.processOwner));
  }
  if (group?.processOwner && turnProcessExpanded(group.processOwner)) {
    return true;
  }
  if (!policy.showToolDetails && group?.expanded && group.processOwner?.manualChoice) {
    return !group.processOwner.items.some((other) =>
      other !== group && other.kind === "activity" && other.items.some(showToolInChat));
  }
  return policy.stepGrouping === "history" && group?.presentationLive === true;
}

function activityGroupExpanded(group) {
  return activityGroupFlat(group) || !!group.expanded;
}

function hasProcessNote(item) {
  if (item.kind !== "assistant") return true;
  if (item.absorbedIntoActivity) return false;
  if (transcriptPolicy().showToolDetails) return true;
  return !!PiThinkingFilter.visibleMessageText(item.message).trim() || messageHasStructuredContent(item.message);
}

function turnProcessMetrics(block) {
  let notes = 0;
  let operations = 0;
  let failed = 0;
  const categories = new Set();
  const visibleTools = [];
  for (const item of block.items || []) {
    if (item.kind === "activity") {
      const metrics = activityGroupActivity(item);
      operations += metrics.count;
      failed += metrics.failed;
      for (const category of metrics.categories) categories.add(category);
      for (const tool of metrics.items) visibleTools.push(tool);
    } else if (hasProcessNote(item)) {
      notes++;
    }
  }
  return {
    notes,
    operations,
    failed,
    categories: [...categories],
    explorationOnly: visibleTools.length > 0 && isPureExplorationItems(visibleTools),
    explorationItems: visibleTools.filter(isExplorationItem),
  };
}

function commandSummary(count) {
  return count === 1 ? "已运行命令" : `已运行 ${count} 条命令`;
}

function turnProcessLabel(metrics, block = null) {
  const { categories, operations, failed, notes, explorationOnly, explorationItems } = metrics;
  if (!operations && !notes) return "";
  if (block && typeof block.durationSec === "number" && Number.isFinite(block.durationSec) && block.durationSec >= 0) {
    return `已工作 ${formatCodexDuration(block.durationSec)}`;
  }
  if (!operations) return notes ? "查看过程说明" : "";
  if (failed) return `共 ${operations} 项操作`;
  if (explorationOnly && explorationItems?.length) {
    return explorationSummaryText(explorationItems, { running: false });
  }
  if (categories.length === 1 && categories[0] === "commands") {
    return commandSummary(operations);
  }
  if (categories.length === 1) return ACTIVITY_CATEGORIES[categories[0]].done;
  if (categories.length === 2) return activityCategorySummary(categories);
  return `已完成 ${operations} 项操作`;
}

function isSuppressedProcessAssistant(item) {
  if (!item || item.kind !== "assistant") return false;
  if (item.absorbedIntoActivity) return true;
  if (item.processOwner?.hasOperations && !transcriptPolicy().showToolDetails) {
    const hasProse = !!PiThinkingFilter.visibleMessageText(item.message).trim();
    if (!hasProse && !messageHasStructuredContent(item.message)) return true;
  }
  return false;
}

function syncTurnProcessItem(item, el, expanded) {
  el.classList.add("turn-process-item");
  el.toggleAttribute("data-process-expanded", expanded);
  const suppressed = isSuppressedProcessAssistant(item);
  el.hidden = !expanded || suppressed || (item.kind === "activity" && !item.items.some(showToolInChat));
  if (expanded && item.kind === "assistant" && Array.isArray(item.partEls)) {
    const hideReasoning = !!item.absorbedIntoActivity || (!!item.absorbReasoning && !transcriptPolicy().showToolDetails);
    for (const rec of item.partEls) {
      if (rec && rec.type === "thinking" && rec.el && !rec.expanded) {
        rec.el.hidden = !!rec.empty || hideReasoning;
      }
    }
  }
}

function refreshTurnProcess(block) {
  const el = block && block.el;
  if (!el) {
    // 折叠标题还在懒加载窗口外：过程项已经挂载，仍要按当前档位同步显隐。
    const expanded = turnProcessExpanded(block);
    for (const item of block.items || []) {
      if (item.el) syncTurnProcessItem(item, item.el, expanded);
    }
    return;
  }
  if (!turnProcessExpanded(block) && !block.manualChoice && (block.items || []).some((item) => item.el?.contains(document.activeElement))) {
    block.expanded = true;
    if (transcriptPolicy().mode === "compact") block.deferredCollapse = false;
  }
  const policy = transcriptPolicy();
  const foldable = policy.foldCompletedTurns && block.foldable !== false;
  const expanded = turnProcessExpanded(block);
  el.className = `turn-process${expanded ? " expanded" : ""}${foldable ? "" : " static"}`;
  const header = el.querySelector(".turn-process-header");
  if (header) {
    header.disabled = !foldable;
    if (foldable) header.setAttribute("aria-expanded", expanded ? "true" : "false");
    else header.removeAttribute("aria-expanded");
  }
  const metrics = turnProcessMetrics(block);
  el.hidden = !metrics.operations && !metrics.notes;
  const iconEl = el.querySelector(".turn-process-icon");
  if (iconEl) iconEl.innerHTML = TURN_WORKED_ICON;
  el.querySelector(".turn-process-label").textContent = turnProcessLabel(metrics, block);
  const failure = el.querySelector(".turn-process-failure");
  failure.hidden = !metrics.failed;
  failure.textContent = failure.hidden ? "" : `${metrics.failed} 项失败`;
  for (const item of block.items) {
    if (item.kind === "activity" && item.el) refreshActivityGroup(item);
    else if (item.el) syncTurnProcessItem(item, item.el, expanded);
  }
}

function renderTurnProcess(el, block) {
  block.el = el;
  el.innerHTML =
    `<button type="button" class="turn-process-header" aria-expanded="${block.expanded ? "true" : "false"}">` +
    '<span class="turn-process-icon" aria-hidden="true"></span>' +
    '<span class="turn-process-label"></span>' +
    '<span class="activity-failure turn-process-failure" hidden></span>' +
    `<span class="turn-process-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '</button>';
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      if (!event.target.closest(".turn-process-header") || !transcriptPolicy().foldCompletedTurns || block.foldable === false) return;
      preserveChatScroll(el, () => {
        // 用户亲手开合后，不再由「下次有新消息时」替它收起。
        block.expanded = !turnProcessExpanded(block);
        block.deferredCollapse = false;
        block.manualChoice = true;
        // 单一批次直接显示工具行，不要求用户连续展开两个相同的标题。
        const groups = block.items.filter((item) => item.kind === "activity" && item.items.some(showToolInChat));
        if (block.expanded && groups.length === 1) {
          const [group] = groups;
          group.expanded = true;
          if (group.el) refreshActivityGroup(group);
        }
        if (!block.expanded) el.querySelector(".turn-process-header").focus({ preventScroll: true });
        refreshTurnProcess(block);
      });
    });
  }
  refreshTurnProcess(block);
}

const TURN_FILE_STATUS = {
  added: { glyph: "A", label: "新增" },
  deleted: { glyph: "D", label: "删除" },
  renamed: { glyph: "R", label: "重命名" },
  untracked: { glyph: "?", label: "未跟踪" },
  conflict: { glyph: "U", label: "冲突" },
  modified: { glyph: "M", label: "修改" },
};
const TURN_FILES_PREVIEW_LIMIT = 3;

function turnFileDetailHtml(file) {
  const diffs = Array.isArray(file && file.diffs) ? file.diffs.filter(Boolean) : [];
  const path = escapeHtml(inspectorRelativePath(file.absolutePath || file.path, state.cwd));
  return diffs.length
    ? diffs.map((diff, i) => `<div class="diff turn-file-diff" data-review-file="${path}" ` +
        `data-review-part="${diffs.length > 1 ? `第 ${i + 1} 次修改 · ` : ""}">${renderDiff(diff, true)}</div>`).join("")
    : '<div class="turn-file-detail-empty">本次工具未返回可展示的差异详情</div>';
}

function quoteReviewLine(event) {
  const button = event.target.closest(".turn-file-diff .review-line");
  if (!button) return;
  if (els.input.readOnly) return toast("消息正在发送，请稍后添加意见", "warning");
  const { reviewFile, reviewPart } = button.closest(".turn-file-diff").dataset;
  const location = `${reviewFile} · ${reviewPart}${button.dataset.reviewLine}`;
  ChatComposer.addQuote(`${location}\n${button.parentElement.textContent}`, "review");
}

els.chat.addEventListener("click", quoteReviewLine);
els.sessionInspectorBody.addEventListener("click", quoteReviewLine);

async function openCheckpointTimeline(selector) {
  const module = await import("./workbench/checkpoints.mjs");
  return module.open({ api, sessionFile: state.activeFile, selector, notify: text => toast(text, "info") });
}

async function rollbackTurnFiles(block) {
  if (!block || block.rollbackPending || block.rolledBack) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请结束后再回退文件", "warning");
    return;
  }
  const confirmed = await confirmDialog({
    title: "撤销本轮文件改动？",
    message: "将按本轮检查点恢复工作区文件，保留对话记录。若相关文件之后有改动，将停止恢复。",
    okText: "撤销改动", cancelText: "取消",
  });
  if (!confirmed || state.isStreaming || state.activeFile !== block.rollbackSelector.sessionFile) return;
  block.rollbackPending = true;
  renderTurnFiles(block.el, block);
  try {
    await openCheckpointTimeline(block.rollbackSelector);
  } catch (error) {
    toast(`文件回退失败：${errorText(error)}`, "error", 8000);
  } finally {
    block.rollbackPending = false;
    if (block.el && block.el.isConnected) renderTurnFiles(block.el, block);
  }
}

function renderTurnFiles(el, block) {
  const files = Array.isArray(block.files) ? block.files : [];
  const gitProjects = PiTurnSummary.collectChangedProjects(files, block.cwd || state.cwd, state.projects);
  const showAllFiles = block.showAllFiles === true;
  const hiddenFileCount = Math.max(0, files.length - TURN_FILES_PREVIEW_LIMIT);
  const visibleFiles = showAllFiles ? files : files.slice(0, TURN_FILES_PREVIEW_LIMIT);
  el.className = `turn-files turn-files-compact${files.length ? "" : " empty"}`;
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const hasStats = files.some((file) => file.statsKnown !== false);
  const rows = visibleFiles.map((file, index) => {
    const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
    const path = file.path.replace(/\\/g, "/");
    const split = path.lastIndexOf("/") + 1;
    const move = file.fromPath
      ? `<span class="turn-file-from" data-tip="${escapeHtml(file.fromPath)}">${escapeHtml(file.fromPath)} →</span>`
      : "";
    const expanded = !!(block.expandedFiles && block.expandedFiles.has(index));
    const statsHtml = file.statsKnown === false
      ? ""
      : '<span class="turn-file-stats" aria-label="行数变更">' +
        `<span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span>` +
        '</span>';
    return `<li class="turn-file${expanded ? " expanded" : ""}">` +
      '<div class="turn-file-row">' +
      `<button type="button" class="turn-file-header" data-turn-file-index="${index}" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起" : "展开"}${escapeHtml(file.path)} 的更改详情">` +
      (status === TURN_FILE_STATUS.modified ? "" : `<span class="turn-file-status ${escapeHtml(file.status)}" data-tip="${status.label}">${status.glyph}</span>`) +
      `<span class="turn-file-path">${move}<span class="turn-file-dir">${escapeHtml(path.slice(0, split))}</span>` +
      `<span class="turn-file-name">${escapeHtml(path.slice(split))}</span></span>` +
      statsHtml +
      '</button>' +
      (file.status !== "deleted" && window.FilePreviewDock
        ? `<button type="button" class="turn-file-preview" data-fp-open="${escapeHtml(file.path)}" data-fp-cwd="${escapeHtml(file.cwd || block.cwd || state.cwd || "")}" data-fp-source ` +
          `data-tip="在侧栏预览 ${escapeHtml(file.path)}" aria-label="在侧栏预览 ${escapeHtml(file.path)}">${FILE_PREVIEW_ICON}</button>`
        : "") +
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
  const rollbackLabel = block.rolledBack ? "已撤销" : block.rollbackPending ? "撤销中…" : "撤销";
  const reviewAction = files.length ? '<button type="button" class="btn turn-files-review" data-turn-review aria-controls="session-inspector">审阅差异</button>' : "";
  const rollbackAction = block.rollbackSelector
    ? `<button type="button" class="turn-files-git turn-files-rollback${block.rolledBack ? " rolled-back" : ""}" data-turn-rollback ` +
      `${block.rollbackPending || block.rolledBack ? "disabled " : ""}data-tip="${rollbackLabel}本轮文件改动" aria-label="${rollbackLabel}本轮文件改动">` +
      `<span>${rollbackLabel}</span>${TURN_ROLLBACK_ICON}</button>`
    : "";
  const gitActions = gitProjects.map((cwd) => {
      const name = projectName(cwd);
      const title = `在 Git 中审阅 ${name}`;
      return `<button type="button" class="turn-files-git" data-turn-git-cwd="${escapeHtml(cwd)}" data-tip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">` +
        `${TURN_GIT_ICON}${gitProjects.length > 1 ? `<span>${escapeHtml(name)}</span>` : ""}</button>`;
    }).join("");
  const fileActions = reviewAction || rollbackAction || gitActions
    ? `<div class="turn-files-git-actions" role="group" aria-label="文件操作">${gitActions}${rollbackAction}${reviewAction}</div>`
    : "";
  el.innerHTML =
    '<div class="turn-files-heading">' +
    `<span class="turn-files-icon" aria-hidden="true">${TURN_FILES_ICON}</span>` +
    '<div class="turn-files-summary">' +
    `<span class="turn-files-title">${files.length ? `已修改 ${files.length} 个文件` : "未修改文件"}</span>` +
    (files.length && hasStats
      ? '<span class="turn-files-stats" aria-label="总行数变更">' +
        `<span class="add">+${totals.add}</span><span class="del">-${totals.del}</span>` +
        '</span>'
      : "") +
    '</div>' + fileActions + '</div>' +
    (rows ? `<ul class="turn-files-list">${rows}</ul>` : "") +
    listToggle;
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      if (event.target.closest("[data-turn-review]")) {
        openTurnReview(block);
        return;
      }
      const rollbackButton = event.target.closest("[data-turn-rollback]");
      if (rollbackButton && el.contains(rollbackButton)) {
        rollbackTurnFiles(block);
        return;
      }
      const gitButton = event.target.closest("[data-turn-git-cwd]");
      if (gitButton && el.contains(gitButton)) {
        if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(gitButton.dataset.turnGitCwd);
        return;
      }
      const listToggleButton = event.target.closest(".turn-files-toggle");
      if (listToggleButton && el.contains(listToggleButton)) {
        preserveChatScroll(el, () => {
          block.showAllFiles = block.showAllFiles !== true;
          renderTurnFiles(el, block);
          el.querySelector(".turn-files-toggle")?.focus({ preventScroll: true });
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
      preserveChatScroll(el, () => {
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
      });
    });
  }
}

/**
 * 与最终答复连续（中间未被工具调用打断）的 assistant 文本块。
 * 模型常把「分析」与「总结」拆成相邻两条无工具消息输出；若总结不在最后一条，
 * 它会被收进「分析与执行过程」折叠区，表现为总结被算进分析。
 */
function finalAnswerAssistantBlocks(turnBlocks) {
  const lastTool = turnBlocks.findLastIndex((block) => block.kind === "tool" || block.kind === "activity");
  const tail = turnBlocks.slice(lastTool + 1).filter((block) => block.kind === "assistant");
  // Codex 明确区分进度和最终回答。没有阶段标记的模型保留原有连续正文。
  const final = tail.filter((block) => block.message?.phase === "final_answer");
  return final.length ? final : tail;
}

/** exit_plan_mode 的工具块不进活动批次，单独作为方案卡片显示。 */
function isPlanCardBlock(block) {
  return !!block && block.kind === "tool" && block.name === "exit_plan_mode";
}

/** 计算本轮工作耗时（秒），优先取 runStats，其次取轮次起止时间戳。 */
function resolveTurnProcessDurationSec(userBlock, turnBlocks, finalBlock, statsBlock) {
  if (statsBlock && typeof statsBlock.durationMs === "number" && Number.isFinite(statsBlock.durationMs) && statsBlock.durationMs >= 0) {
    return statsBlock.durationMs / 1000;
  }
  if (statsBlock && statsBlock.startedAt != null && statsBlock.endedAt != null && statsBlock.endedAt >= statsBlock.startedAt) {
    return (statsBlock.endedAt - statsBlock.startedAt) / 1000;
  }
  let earliest = timestampMs(userBlock?.ts ?? userBlock?.timestamp ?? statsBlock?.startedAt);
  let latest = timestampMs(finalBlock?.message?.timestamp ?? finalBlock?.timestamp ?? statsBlock?.endedAt);
  for (const b of turnBlocks || []) {
    const tStart = timestampMs(b.startedAt ?? b.message?.timestamp ?? b.timestamp);
    const tEnd = timestampMs(b.endedAt ?? b.message?.timestamp ?? b.timestamp);
    if (tStart != null && (earliest == null || tStart < earliest)) earliest = tStart;
    if (tEnd != null && (latest == null || tEnd > latest)) latest = tEnd;
  }
  if (earliest != null && latest != null && latest >= earliest) {
    return (latest - earliest) / 1000;
  }
  return null;
}

/** 仅最新一轮的回答操作条标记 .is-latest-turn，历史轮次保持 hover 浮现。 */
function syncLatestTurnActions(blocks) {
  let latest = null;
  for (let i = (blocks || []).length - 1; i >= 0; i--) {
    if (blocks[i] && blocks[i].kind === "turnActions") {
      latest = blocks[i];
      break;
    }
  }
  for (const b of blocks || []) {
    if (!b || b.kind !== "turnActions") continue;
    const isLatest = b === latest;
    if (b.isLatestTurn !== isLatest) b.isLatestTurn = isLatest;
    if (b.el) b.el.classList.toggle("is-latest-turn", isLatest);
  }
}

/** 分页拼接、历史回放和实时收尾共用。看到提问只说明找到了起点，不代表已经结束。 */
function decorateCompletedTurnBlocks(blocks, userBlock, { historical = false, isStreaming = state.isStreaming } = {}) {
  const userIndex = blocks.indexOf(userBlock);
  if (userIndex < 0) return null;
  let end = userIndex + 1;
  while (end < blocks.length && blocks[end].kind !== "user") end++;
  const latest = !historical && end === blocks.length;
  if (latest && isStreaming) return null;

  const turnBlocks = blocks.slice(userIndex + 1, end);
  const answers = finalAnswerAssistantBlocks(turnBlocks);
  const finalBlock = answers.at(-1);
  if (!finalBlock || finalBlock.streaming || finalBlock.stopReason === "toolUse" || finalBlock.isTurnFinal) return null;
  const statsBlock = turnBlocks.find((block) => block.kind === "runStats") || null;
  const interrupted = statsBlock?.aborted || statsBlock?.error || ["aborted", "error"].includes(finalBlock.stopReason);
  const hasProse = !!PiThinkingFilter.visibleMessageText(finalBlock.message).trim();
  if (!interrupted && !hasProse && !messageHasStructuredContent(finalBlock.message)) return null;
  const deferCollapse = latest && !interrupted && transcriptPolicy().collapseTiming === "next-input";
  finalBlock.isTurnFinal = true;

  // 生图工具的成品随最终回复显示，即使模型只交付了一个文件名。读取、调试用图留在过程里。
  const generated = turnBlocks.filter((block) => block.kind === "activity")
    .flatMap((group) => group.items)
    .filter((item) => item?.name === "generate_image" && item.status === "done" && !item.cancelled)
    .map((item) => item.details?.path).filter((path) => typeof path === "string" && path);
  if (!interrupted && generated.length && !answers.some((answer) =>
    /!\[[^\]\n]*\]\(/.test(PiThinkingFilter.visibleMessageText(answer.message)) || messageImages(answer.message).length
  )) {
    finalBlock.generatedImages = [...new Set(generated)];
    if (finalBlock.bodyEl) appendGeneratedImages(finalBlock);
  }

  // 终态只保留最终答复和摘要入口；重新展开时由用户主动打开过程。
  // 运行期间批次是展开的（操作行直接可见），这里连同已挂载的行一起收回折叠态。
  for (const block of turnBlocks) {
    if (block.kind !== "activity") continue;
    block.closed = true;
    block.presentationLive = deferCollapse;
    if (!deferCollapse && !interrupted) block.expanded = !!block.el?.contains(document.activeElement);
    if (block.el) renderActivityGroup(block.el, block);
  }

  // 连续答复文本（如「分析…」+「总结…」两条无工具消息）留在可见区，不折叠。
  const answerBlocks = new Set(answers);
  // 交互回答前的说明也是正文，不应因为调用了 artifact 就收进执行过程。
  for (let i = 0; i < turnBlocks.length; i++) {
    if (turnBlocks[i].kind !== "interactive") continue;
    for (let j = i - 1; j >= 0; j--) {
      const previous = turnBlocks[j];
      if (previous.kind === "activity" && (previous.items || []).every((item) => isArtifactTool(item.name))) continue;
      if (previous.kind === "assistant") {
        if (PiThinkingFilter.visibleMessageText(previous.message).trim()) answerBlocks.add(previous);
        continue;
      }
      break;
    }
  }
  const finalIndex = blocks.indexOf(finalBlock);
  // 方案卡片留在可见区：回看时一眼能看到这一轮是按哪个方案做的
  const processItems = blocks
    .slice(userIndex + 1, finalIndex)
    .filter((block) => !answerBlocks.has(block) && !isPlanCardBlock(block) && block.kind !== "runStats" && block.kind !== "interactive");
  let processBlock = null;
  if (processItems.length) {
    const durationSec = resolveTurnProcessDurationSec(userBlock, turnBlocks, finalBlock, statsBlock);
    processBlock = {
      id: nextBlockId(),
      kind: "turnProcess",
      items: processItems,
      durationSec,
      expanded: deferCollapse,
      deferredCollapse: deferCollapse,
      presentationLive: deferCollapse,
      foldable: !interrupted,
    };
    for (const item of processItems) {
      item.processOwner = processBlock;
      if (item.kind === "assistant" && PiThinkingFilter.visibleMessageText(item.message).trim()) {
        item.isCommentary = true;
        if (item.el) item.el.classList.add("is-commentary");
      }
    }
    const processMetrics = turnProcessMetrics(processBlock);
    processBlock.hasOperations = processMetrics.operations > 0;
    if (processMetrics.operations > 0 || processMetrics.notes > 0) {
      // 含工作过程的轮次：把过程与最终回复内的推理吸收进「已工作 Xs」，避免展开时间线或顶层堆叠裸「已思考 >」。
      finalBlock.absorbReasoning = true;
      if (Array.isArray(finalBlock.partEls)) {
        for (const rec of finalBlock.partEls) {
          if (rec && rec.type === "thinking" && rec.el && !rec.expanded) {
            rec.el.hidden = true;
          }
        }
      }
      if (processBlock.hasOperations) {
        for (const item of processItems) {
          if (item.kind !== "assistant") continue;
          item.absorbReasoning = true;
          if (Array.isArray(item.partEls)) {
            for (const rec of item.partEls) {
              if (rec && rec.type === "thinking" && rec.el && !rec.expanded) {
                rec.el.hidden = !transcriptPolicy().showToolDetails || !!item.absorbedIntoActivity;
              }
            }
          }
        }
      }
    }
    const firstAnswer = turnBlocks.some((block) => block.kind === "interactive")
      ? turnBlocks.find((block) => answerBlocks.has(block) || block.kind === "interactive")
      : null;
    blocks.splice(blocks.indexOf(firstAnswer || processItems[0]), 0, processBlock);
  }

  const inlineIds = new Set(turnBlocks.filter((block) => block.kind === "interactive").map((block) => block.info?.id).filter(Boolean));
  const artifacts = collectTurnArtifacts(turnBlocks).filter((info) => !inlineIds.has(info.id));
  const files = PiTurnSummary.collectChangedFiles(turnBlocks, state.cwd);
  const localLinks = (block) => Markdown.localLinks(PiThinkingFilter.visibleMessageText(block.message));
  const outputs = PiTurnSummary.collectTurnOutputs({
    blocks: turnBlocks, files, cwd: state.cwd,
    progress: processItems.filter((item) => item.kind === "assistant").flatMap(localLinks),
    delivered: [...answers.flatMap(localLinks).map((link) => link.path), ...(finalBlock.generatedImages || [])],
  });
  const artifactsBlock = artifacts.length || outputs.length ? { id: nextBlockId(), kind: "turnArtifacts", artifacts, outputs } : null;
  if (artifactsBlock) blocks.splice(blocks.indexOf(finalBlock) + 1, 0, artifactsBlock);

  const filesBlock = files.length
    ? {
        id: nextBlockId(),
        kind: "turnFiles",
        files,
        cwd: state.cwd,
        expandedFiles: new Set(),
        rollbackSelector: {
          entryId: userBlock.entryId || "",
          rawText: userBlock.rawText || "",
          timestamp: userBlock.ts || null,
          sessionFile: state.activeFile,
        },
      }
    : null;
  if (filesBlock) blocks.splice(blocks.indexOf(artifactsBlock || finalBlock) + 1, 0, filesBlock);
  const actionsBlock = hasProse
    ? { id: nextBlockId(), kind: "turnActions", answers, statsBlock, isLatestTurn: false }
    : null;
  if (actionsBlock && statsBlock) {
    statsBlock.foldedIntoActions = true;
    if (statsBlock.el) renderRunStatsEl(statsBlock.el, statsBlock);
  }
  if (actionsBlock) blocks.splice(blocks.indexOf(filesBlock || artifactsBlock || finalBlock) + 1, 0, actionsBlock);
  syncLatestTurnActions(blocks);
  return { processBlock, finalBlock, artifactsBlock, filesBlock, actionsBlock };
}

function mountTurnDecoration(block) {
  if (!block) return;
  const index = state.blocks.indexOf(block);
  if (index >= 0 && index < state.renderStart) {
    state.renderStart += 1;
    return;
  }
  block.el = buildBlockEl(block);
  let anchor = null;
  for (let i = index + 1; i < state.blocks.length; i++) {
    if (state.blocks[i].el) {
      anchor = state.blocks[i].el;
      break;
    }
  }
  chatInner().insertBefore(block.el, anchor);
}

function mountCompletedTurnDecoration(userBlock) {
  const decoration = decorateCompletedTurnBlocks(state.blocks, userBlock);
  if (!decoration) return;
  mountTurnDecoration(decoration.processBlock);
  mountTurnDecoration(decoration.artifactsBlock);
  mountTurnDecoration(decoration.filesBlock);
  mountTurnDecoration(decoration.actionsBlock);
  syncLatestTurnActions(state.blocks);
  if (decoration.finalBlock.el) decoration.finalBlock.el.classList.add("turn-final");
}

/** 只有实时运行真正结束才提示完成。历史回放与补页不触发完成提醒。 */
function finalizeSettledTurnPresentation() {
  if (state.isStreaming || !state.activeFile) return;
  closeCurrentActivityGroup();
  const userBlock = state.blocks.findLast((block) => block.kind === "user");
  if (userBlock) mountCompletedTurnDecoration(userBlock);
  else loadPartialTurnHistory();
  setSessionInspectorSummary();
  scrollToBottom();
}

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function createActivityGroup(startedAt = null, expanded = false) {
  return {
    id: nextBlockId(),
    kind: "activity",
    items: [],
    expanded,
    closed: false,
    presentationLive: false,
    startedAt: timestampMs(startedAt),
    endedAt: null,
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

const ACTIVITY_CATEGORIES = Object.freeze({
  generateImage: { live: "正在生成图片", done: "已生成图片", icon: "generic" },
  read: { live: "正在读取文件", done: "已读取文件", icon: "read" },
  readImage: { live: "正在读取图片", done: "已读取图片", icon: "read" },
  search: { live: "正在搜索代码", done: "已搜索代码", icon: "search" },
  write: { live: "正在写入文件", done: "已写入文件", icon: "edit" },
  edit: { live: "正在修改文件", done: "已修改文件", icon: "edit" },
  commands: { live: "正在运行命令", done: "已运行命令", icon: "bash" },
  code: { live: "正在执行代码", done: "已执行代码", icon: "code" },
  webSearch: { live: "正在搜索网页", done: "已搜索网页", icon: "search" },
  webFetch: { live: "正在访问网页", done: "已访问网页", icon: "web" },
  database: { live: "正在查询数据库", done: "已查询数据库", icon: "database" },
  ssh: { live: "正在执行远程操作", done: "已执行远程操作", icon: "ssh" },
  swarm: { live: "正在蜂群协作", done: "已完成蜂群协作", icon: "swarm" },
  subagents: { live: "正在协调子任务", done: "已协调子任务", icon: "generic" },
  plan: { live: "正在更新计划", done: "已更新计划", icon: "todo" },
  questions: { live: "等待你的操作", done: "已发起询问", icon: "generic" },
  mcp: { live: "正在调用外部工具", done: "已调用外部工具", icon: "mcp" },
  tools: { live: "正在调用工具", done: "已调用工具", icon: "generic" },
});

function activityCategory(item) {
  const name = activityToolName(item);
  if (name === "generate_image") return "generateImage";
  if (name === "read_image" || (name === "read" && (item.images?.length || /\.(png|jpe?g|webp|gif|bmp|svg)(?:$|[?#])/i.test(item.args?.file_path || item.args?.path || "")))) return "readImage";
  if (["grep", "grep_search", "glob", "find", "find_by_name", "search", "search_files", "search_code", "file_search"].includes(name) || name.endsWith("_inspect")) return "search";
  if (LOOKUP_TOOLS.has(name)) return "read";
  if (["write", "write_file", "write_to_file"].includes(name)) return "write";
  if (["edit", "edit_file", "apply_patch", "str_replace_editor", "replace_file_content", "multi_replace_file_content"].includes(name)) return "edit";
  if (SHELL_TOOLS.has(name) || ["run_command", "command_status", "send_command_input", "write_stdin", "test_run", "manage_task"].includes(name) || name.startsWith("terminal_")) return "commands";
  if (["code", "run_code"].includes(name)) return "code";
  if (["web_search", "search_web"].includes(name)) return "webSearch";
  if (["web_fetch", "fetch", "read_url", "read_url_content", "browser", "window_debug"].includes(name) || name.startsWith("browser_")) return "webFetch";
  if (name === "database" || name.startsWith("db_")) return "database";
  if (name === "remote_pc" || name.startsWith("ssh_")) return "ssh";
  if (["swarm", "post_message", "read_board", "swarm_wait", "run_workflow"].includes(name)) return "swarm";
  if (name === "subagent" || name.startsWith("subagent_") || name.startsWith("pi_worker_")) return "subagents";
  if (["todo", "todo_batch", "todo_write", "checklist", "create_goal", "get_goal", "update_goal", "schedule"].includes(name)) return "plan";
  if (["ask_user_question", "request_user_input"].includes(name)) return "questions";
  if (typeof item?.name === "string" && /^mcp[_-]/.test(item.name)) return "mcp";
  return "tools";
}

function activityDetail(item) {
  const args = item.args || {};
  for (const key of ["title", "description", "objective", "task", "task_name", "name", "question", "questions", "prompt", "message", "command", "cmd", "queries", "query", "pattern", "url", "uri", "file_path", "path", "target", "action", "status"]) {
    let value = args[key];
    if (key === "questions" && Array.isArray(value)) value = value.find((entry) => typeof entry?.question === "string" && entry.question.trim())?.question;
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) value = value.join(", ");
    if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim();
  }
  return "";
}

/** 标题、统计和展开列表共用同一批可见操作，嵌套调用按真实 id 去重。 */
function activityGroupActivity(group) {
  const items = (group.items || []).filter(showToolInChat);
  const counts = new Map();
  const seen = new Set();
  let count = 0;
  let failed = 0;
  let live = null;
  let liveTime = -Infinity;
  const visit = (item) => {
    if (!item || (item.toolCallId && seen.has(item.toolCallId))) return;
    if (item.toolCallId) seen.add(item.toolCallId);
    count++;
    if (item.status === "error" || item.cancelled) failed++;
    const category = activityCategory(item);
    counts.set(category, (counts.get(category) || 0) + 1);
    if (item.status === "running" || item.status === "waiting") {
      const time = timestampMs(item.startedAt) ?? 0;
      if (time >= liveTime) { live = item; liveTime = time; }
    }
    for (const child of item.nestedTools || []) if (showToolInChat(child)) visit(child);
  };
  for (const item of items) visit(item);
  const categories = [...counts].sort((a, b) => b[1] - a[1]).map(([category]) => category);
  const status = live ? "running" : failed ? "error" : "done";
  return { items, count, categories, live: group.closed ? null : live, failed, status };
}

function activityGroupSummary(group, activity = activityGroupActivity(group)) {
  if (!activity.count) return "";
  if (isPureExplorationItems(activity.items)) {
    return explorationSummaryText(activity.items, { running: !!activity.live });
  }
  if (activity.live) return ACTIVITY_CATEGORIES[activityCategory(activity.live)].live;
  if (activity.failed) return "操作记录";
  if (activity.categories.length === 1 && activity.categories[0] === "commands") {
    return commandSummary(activity.count);
  }
  return activityCategorySummary(activity.categories);
}

function activityCategorySummary(categories) {
  const labels = categories.slice(0, 3).map((category) => ACTIVITY_CATEGORIES[category].done);
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return labels[0] + "并" + labels[1].replace(/^已/, "");
  return labels.join("，") + (categories.length > 3 ? "等" : "");
}

/**
 * 统一跨内核 Codex 步骤标题：
 * - 纯探索批次显示「正在探索 / 已探索 N 个文件、M 次搜索」（单项显示目标名）。
 * - 命令/编辑/工具不再按内核分叉，也不再把运行中命令伪装成「正在思考」。
 */
function activityGroupHeading(group, activity = activityGroupActivity(group)) {
  const items = activity.items;
  if (!items.length) return { icon: "think", title: "", detail: "" };
  if (isPureExplorationItems(items)) {
    const running = !!activity.live;
    const singleBucket = items.length === 1 ? classifyExplorationBucket(items[0]) : null;
    const icon = singleBucket === "file" ? "read" : "search";
    return {
      icon,
      title: explorationSummaryText(items, { running }),
      detail: "",
    };
  }
  if (items.length === 1) {
    const [item] = items;
    if (item.name === "bash" || SHELL_TOOLS.has(activityToolName(item))) {
      const rawCommand = typeof item.args?.command === "string" ? item.args.command : (typeof item.args?.CommandLine === "string" ? item.args.CommandLine : "");
      return {
        icon: "bash",
        title: commandRowLabel(item),
        detail: transcriptPolicy().showToolDetails
          ? (item.target || activityDetail(item) || commandRowPreview(rawCommand))
          : commandRowPreview(rawCommand || item.target || ""),
      };
    }
    if (item.name === "edit" || item.name === "write" || item.name === "apply_patch") {
      return {
        icon: "edit",
        title: editRowLabel(item, typeof toolPatch === "function" ? toolPatch(item) : null),
        detail: item.target || toolKeyArg(item.args, item.name) || activityDetail(item),
      };
    }
    if (transcriptPolicy().showToolDetails) {
      return {
        icon: toolIconName(item.name),
        title: toolRowLabel(item.name),
        detail: item.target || activityDetail(item) || toolKeyArg(item.args, item.name),
      };
    }
  }
  const category = activity.live ? activityCategory(activity.live) : activity.categories[0];
  return {
    icon: category ? ACTIVITY_CATEGORIES[category].icon : "think",
    title: activityGroupSummary(group, activity),
    detail: transcriptPolicy().showToolDetails && activity.live
      ? (activity.live.target || activityDetail(activity.live))
      : "",
  };
}

function activityGroupMetaText() {
  return "";
}

function scheduleActivityBodySync(group, { follow = false } = {}) {
  if (!group || !group.el) return;
  if (follow) group._pendingFollow = true;
  if (group._fadeRaf) return;
  group._fadeRaf = requestAnimationFrame(() => {
    group._fadeRaf = 0;
    const shouldFollow = !!group._pendingFollow;
    group._pendingFollow = false;
    const el = group.el;
    if (!el || !el.isConnected) return;
    const body = el.querySelector(":scope > .activity-body");
    if (!body) return;
    if (shouldFollow && !group.closed && group.followBody) {
      body.scrollTop = body.scrollHeight;
    }
    updateActivityScrollFades(group);
  });
}

function refreshActivityGroup(group) {
  if (state.inspectorOpen || (group && (group.items || []).some((item) => item && /^(edit|write|apply_patch|todo|todo_batch)$/.test(item.name || "")))) {
    scheduleSessionInspectorRender();
  }
  const el = group && group.el;
  if (!el) return;
  const metrics = activityGroupActivity(group);
  const pureExploration = isPureExplorationItems(metrics.items);
  const flat = activityGroupFlat(group);
  const expanded = flat || !!group.expanded;
  const heading = activityGroupHeading(group, metrics);
  const processExpanded = !group.processOwner || turnProcessExpanded(group.processOwner);
  // 整轮过程收起后批次是过程项：重绘时保留 turn-process-item 与 data-process-expanded。
  const className = `activity-group st-${metrics.status}${group.closed ? " closed" : ""}${expanded ? " expanded" : ""}${flat ? " flat" : ""}${pureExploration ? " is-exploration" : ""}${group.processOwner ? " turn-process-item" : ""}${el.classList.contains("chat-block-static") ? " chat-block-static" : ""}`;
  if (el.className !== className) el.className = className;
  if (group.processOwner) el.toggleAttribute("data-process-expanded", processExpanded);
  el.hidden = !metrics.count || !processExpanded;
  const summary = el.querySelector(":scope > .activity-header > .activity-summary");
  if (summary) {
    if (summary.textContent !== heading.title) summary.textContent = heading.title;
    summary.classList.toggle("codex-shimmer", !!metrics.live && !expanded);
  }
  const leadingIcon = el.querySelector(":scope > .activity-header .activity-leading-icon");
  if (leadingIcon && leadingIcon.dataset.icon !== heading.icon) {
    leadingIcon.innerHTML = toolIconSvg(heading.icon);
    leadingIcon.dataset.icon = heading.icon;
  }
  const current = el.querySelector(":scope > .activity-header > .activity-current");
  if (current) {
    const detail = expanded ? "" : heading.detail;
    const label = current.querySelector(".activity-current-text");
    current.hidden = !detail;
    if (label) {
      if (label.textContent !== detail) label.textContent = detail;
      label.classList.toggle("codex-shimmer", !!metrics.live && !expanded && !!detail);
    }
  }
  const todo = activityTodoProgress(group);
  const todoMeta = el.querySelector(":scope > .activity-header > .activity-todo-meta");
  if (todoMeta) {
    todoMeta.hidden = !todo;
    todoMeta.textContent = todo ? `任务 ${todo.done}/${todo.total}` : "";
  }
  const metaBadge = el.querySelector(":scope > .activity-header > .activity-meta");
  if (metaBadge) {
    const metaText = activityGroupMetaText(group, metrics);
    metaBadge.hidden = !metaText;
    if (metaText && metaBadge.textContent !== metaText) metaBadge.textContent = metaText;
  }
  const header = el.querySelector(":scope > .activity-header");
  if (header) {
    header.hidden = flat;
    header.setAttribute("aria-expanded", expanded ? "true" : "false");
    header.setAttribute("aria-controls", `${group.id}-body`);
    header.setAttribute("aria-label", `${expanded ? "收起" : "展开"}：${summary?.textContent || "工作步骤"}${metrics.failed ? `，${metrics.failed} 项操作失败` : ""}`);
  }
  const failure = el.querySelector(":scope > .activity-header > .activity-failure");
  if (failure) { failure.hidden = !metrics.failed; failure.textContent = metrics.failed ? `${metrics.failed} 项失败` : ""; }
  if (metrics.items.length !== group.items.length) {
    // 切到简洁模式时移除已挂载的查阅行，包括之前手动展开的输出。
    for (const item of group.items) {
      if (!item.el || showToolInChat(item)) continue;
      item.el.remove();
      item.el = null;
    }
  }
  if (expanded) mountActivityItems(group, metrics.items, { flat });
  if (expanded && !flat && el.isConnected) {
    scheduleActivityBodySync(group, { follow: !group.closed && !!group.followBody });
  }
}

/** 新操作落地时的入场动效：整行上浮淡入，可在批次内依次错开。 */
function playRowEntrance(block, index) {
  const el = block && block.el;
  if (!el) return;
  el.classList.add("tool-row-enter");
  el.style.setProperty("--row-enter-index", String(Math.min(index || 0, 7)));
  el.addEventListener("animationend", () => el.classList.remove("tool-row-enter"), { once: true });
}

function renderSubExplorationGroup(group, key, items) {
  if (!group._subExplorationMap) group._subExplorationMap = new Map();
  let sub = group._subExplorationMap.get(key);
  if (!sub) {
    const el = document.createElement("div");
    el.className = "activity-group is-exploration is-sub-exploration";
    el.innerHTML =
      '<button type="button" class="activity-header" aria-expanded="false">' +
      `<span class="activity-icon" aria-hidden="true"><span class="activity-leading-icon"></span><span class="activity-chevron">${TOOL_DISCLOSURE_ICON}</span></span>` +
      '<span class="activity-summary"></span>' +
      '<span class="activity-failure" hidden></span>' +
      '</button><div class="activity-body" role="region" aria-label="探索步骤"></div>';
    sub = { el, expanded: false, items: [] };
    el.querySelector(".activity-header").addEventListener("click", (event) => {
      event.stopPropagation();
      preserveChatScroll(el, () => {
        sub.expanded = !sub.expanded;
        updateSubExplorationGroup(group, sub, sub.items);
      });
    });
    group._subExplorationMap.set(key, sub);
  }
  updateSubExplorationGroup(group, sub, items);
  return sub.el;
}

function updateSubExplorationGroup(group, sub, items) {
  sub.items = items;
  const el = sub.el;
  const stats = explorationStats(items);
  const running = !group.closed && stats.live;
  const status = running ? "running" : stats.failed ? "error" : "done";
  const singleBucket = items.length === 1 ? classifyExplorationBucket(items[0]) : null;
  const icon = singleBucket === "file" ? "read" : "search";
  const title = explorationSummaryText(items, { running });
  const className = `activity-group is-exploration is-sub-exploration st-${status}${group.closed ? " closed" : ""}${sub.expanded ? " expanded" : ""}`;
  if (el.className !== className) el.className = className;
  const header = el.querySelector(":scope > .activity-header");
  if (header) {
    header.setAttribute("aria-expanded", sub.expanded ? "true" : "false");
    header.setAttribute("aria-label", `${sub.expanded ? "收起" : "展开"}：${title}`);
  }
  const leadingIcon = el.querySelector(":scope > .activity-header .activity-leading-icon");
  if (leadingIcon && leadingIcon.dataset.icon !== icon) {
    leadingIcon.innerHTML = toolIconSvg(icon);
    leadingIcon.dataset.icon = icon;
  }
  const summary = el.querySelector(":scope > .activity-header > .activity-summary");
  if (summary) {
    if (summary.textContent !== title) summary.textContent = title;
    summary.classList.toggle("codex-shimmer", running && !sub.expanded);
  }
  const failure = el.querySelector(":scope > .activity-header > .activity-failure");
  if (failure) {
    failure.hidden = !stats.failed;
    failure.textContent = stats.failed ? `${stats.failed} 项失败` : "";
  }
  const body = el.querySelector(":scope > .activity-body");
  if (!body) return;
  if (!sub.expanded) {
    body.hidden = true;
    return;
  }
  body.hidden = false;
  items.forEach((item, index) => {
    if (!item.el) item.el = buildBlockEl(item);
    if (item.el.parentNode !== body || body.children[index] !== item.el) {
      body.insertBefore(item.el, body.children[index] || null);
    }
  });
  while (body.children.length > items.length) {
    body.lastElementChild.remove();
  }
}

function mountActivityItems(group, items, { flat = false } = {}) {
  const body = group.el && group.el.querySelector(":scope > .activity-body");
  if (!body) return;
  // 首次展开时让各行依次淡入；再次展开不再重播，避免重复刷屏。
  const entrance = !group.entrancePlayed;
  group.entrancePlayed = true;
  const coalesceRuns = flat && transcriptPolicy().stepGrouping !== "none" && !isPureExplorationItems(items);
  const desired = [];
  if (coalesceRuns) {
    const segments = segmentActivityItems(items);
    segments.forEach((segment, segIndex) => {
      if (segment.kind === "exploration") {
        const first = segment.items[0];
        const key = first.toolCallId || first.id || `exp-${segIndex}`;
        desired.push(renderSubExplorationGroup(group, key, segment.items));
      } else {
        const item = segment.item;
        if (!item.el) {
          item.el = buildBlockEl(item);
          if (entrance || !group.closed) playRowEntrance(item, entrance ? segIndex : 0);
        }
        desired.push(item.el);
      }
    });
  } else {
    items.forEach((item, index) => {
      if (!item.el) {
        item.el = buildBlockEl(item);
        if (entrance || !group.closed) playRowEntrance(item, entrance ? index : 0);
      }
      desired.push(item.el);
    });
  }
  const desiredSet = new Set(desired);
  for (const child of [...body.children]) {
    if (!desiredSet.has(child)) child.remove();
  }
  desired.forEach((node, index) => {
    if (node.parentNode !== body || body.children[index] !== node) {
      body.insertBefore(node, body.children[index] || null);
    }
  });
}

function updateActivityScrollFades(group) {
  const body = group.el?.querySelector(":scope > .activity-body");
  if (!body) return;
  group.el.classList.toggle("scroll-above", body.scrollTop > 1);
  group.el.classList.toggle("scroll-below", body.scrollHeight - body.clientHeight - body.scrollTop > 1);
}

function renderActivityGroup(el, group) {
  group.el = el;
  // 保留成员的 DOM 与展开状态；切换展示档位只改变呈现，不重建消息。
  if (!el.querySelector(":scope > .activity-header")) el.innerHTML =
    `<button type="button" class="activity-header" aria-expanded="${group.expanded ? "true" : "false"}">` +
    `<span class="activity-icon" aria-hidden="true"><span class="activity-leading-icon"></span><span class="activity-chevron">${TOOL_DISCLOSURE_ICON}</span></span>` +
    '<span class="activity-summary"></span>' +
    '<span class="activity-current" hidden><span class="activity-current-text"></span></span>' +
    '<span class="activity-todo-meta" hidden></span>' +
    '<span class="activity-meta" hidden></span>' +
    '<span class="activity-failure" hidden></span>' +
    `</button><div class="activity-body" id="${group.id}-body" role="region" aria-label="这批工作步骤"></div>`;
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    const toggle = () => {
      if (activityGroupFlat(group)) return;
      preserveChatScroll(el, () => {
        group.expanded = !group.expanded;
        group.followBody = group.expanded && !group.closed;
        if (!group.expanded) el.querySelector(":scope > .activity-header").focus({ preventScroll: true });
        refreshActivityGroup(group);
        if (group.expanded) {
          const body = el.querySelector(":scope > .activity-body");
          body.scrollTop = group.closed ? 0 : body.scrollHeight;
          updateActivityScrollFades(group);
        }
      });
    };
    el.addEventListener("click", (event) => {
      const header = event.target.closest(".activity-header");
      if (header && header.parentElement === el) toggle();
    });
    el.addEventListener("keydown", (event) => {
      const header = event.target.closest(".activity-header");
      if (!header || header.parentElement !== el || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      toggle();
    });
    el.querySelector(":scope > .activity-body").addEventListener("scroll", () => {
      const body = el.querySelector(":scope > .activity-body");
      group.followBody = !group.closed && body.scrollHeight - body.clientHeight - body.scrollTop <= 2;
      updateActivityScrollFades(group);
    }, { passive: true });
  }
  refreshActivityGroup(group);
}

/** 说明开始时结束上一批的语义范围；保留用户手动选择的开合状态。 */
function closeCurrentActivityGroup() {
  const group = state.currentActivityGroup;
  state.currentActivityGroup = null;
  if (!group) return;
  group.closed = true;
  refreshActivityGroup(group);
}

function attachToolToActivityGroup(group, toolBlock, timing = {}) {
  if (toolBlock.group === group && group.items.includes(toolBlock)) return;
  // 先采样旧内容的阅读位置，再追加行；滚动事件尚未派发时也不能抢回底部。
  const scrollBody = group.el?.querySelector(".activity-body");
  if (scrollBody && activityGroupExpanded(group) && !activityGroupFlat(group)) {
    group.followBody = !group.closed && scrollBody.scrollHeight - scrollBody.clientHeight - scrollBody.scrollTop <= 2;
  }
  toolBlock.group = group;
  group.items.push(toolBlock);
  const startedAt = timestampMs(timing.startedAt ?? toolBlock.startedAt);
  const endedAt = timestampMs(timing.endedAt);
  if (startedAt != null && (group.startedAt == null || startedAt < group.startedAt)) group.startedAt = startedAt;
  if (endedAt != null && (group.endedAt == null || endedAt > group.endedAt)) group.endedAt = endedAt;
  refreshActivityGroup(group);
}

function ensureCurrentActivityGroup(startedAt = Date.now()) {
  const current = state.currentActivityGroup;
  if (current && state.blocks.includes(current)) return current;
  // 详细模式下运行中的批次默认展开：每个操作以单行折叠态直接出现在对话里，
  // 整轮结束由过程折叠收回（DSH 的会话手感）；简洁/标准模式只留一行批次标题。
  // 历史回放走 chat-history 的收起状态。
  const group = createActivityGroup(startedAt);
  group.presentationLive = true;
  state.currentActivityGroup = group;
  appendBlock(group);
  return group;
}

function appendToolBlock(toolBlock, timing) {
  attachToolToActivityGroup(ensureCurrentActivityGroup(timing && timing.startedAt), toolBlock, timing);
}

/** 收起时机为「下次有新消息时」：新提问发出（或改回「回答结束后」）时收回上一轮保留展开的过程。 */
function collapseDeferredTurnProcesses() {
  for (const block of state.blocks) {
    if (block.kind !== "turnProcess") continue;
    if (!block.presentationLive && !block.deferredCollapse) continue;
    const collapse = block.deferredCollapse && !block.manualChoice;
    const focused = (block.items || []).some((item) => item.el?.contains(document.activeElement));
    block.presentationLive = false;
    block.deferredCollapse = false;
    if (collapse && !focused) block.expanded = false;
    for (const item of block.items || []) {
      if (item.kind !== "activity") continue;
      if (collapse && !focused) item.expanded = false;
      if (focused && item.el?.contains(document.activeElement)) item.expanded = true;
      item.presentationLive = false;
      if (item.el) renderActivityGroup(item.el, item);
    }
    refreshTurnProcess(block);
  }
}

/** 切换展示模式时的阅读锚点：视口里第一个不会随模式显隐的块。 */
function transcriptViewAnchor() {
  const top = els.chat.getBoundingClientRect().top;
  for (const child of chatInner().children) {
    if (child.hidden || child.classList.contains("assistant-without-prose") || child.classList.contains("turn-process-item") || child.classList.contains("activity-group")) continue;
    if (child.getBoundingClientRect().bottom > top) return child;
  }
  return null;
}

/** 「工作步骤展示」变化后就地重绘现有对话：贴底阅读的留在新底部，其余读者保持阅读位置。 */
function applyTranscriptViewToChat(policy = transcriptPolicy()) {
  const update = () => {
    if (policy.collapseTiming === "completion") collapseDeferredTurnProcesses();
    const latestProcess = [...state.blocks].reverse().find((block) => block.kind === "turnProcess");
    if (latestProcess && policy.collapseTiming === "next-input" && latestProcess.foldable !== false) {
      const processIndex = state.blocks.indexOf(latestProcess);
      if (!state.blocks.slice(processIndex + 1).some((block) => block.kind === "user")) {
        latestProcess.presentationLive = true;
        if (!latestProcess.manualChoice) {
          latestProcess.expanded = true;
          latestProcess.deferredCollapse = true;
        }
      }
    }
    for (const block of state.blocks) {
      if (block.kind !== "activity" || !block.processOwner) continue;
      block.presentationLive = block.processOwner.presentationLive === true;
    }
    for (const block of state.blocks) {
      if (block.kind !== "activity" || !block.el) continue;
      renderActivityGroup(block.el, block);
      for (const item of block.items) {
        if (item.el && (item.name === "bash" || item.nestedTools?.length)) renderToolCard(item.el, item);
      }
    }
    // 过程项要在批次重绘之后同步显隐。
    for (const block of state.blocks) {
      if (block.kind === "turnProcess") refreshTurnProcess(block);
    }
    tickRunStats();
    updateRunIndicator();
  };
  const anchor = stickToBottom ? null : transcriptViewAnchor();
  if (anchor) preserveChatScroll(anchor, update);
  else {
    update();
    scrollToBottom();
  }
}

PiTranscriptView.subscribe(applyTranscriptViewToChat);

function commandDetailHtml(block) {
  const command = block.args && typeof block.args.command === "string" ? block.args.command : "";
  const displayCommand = command || "（命令内容不可用）";
  return `<span class="tool-command-detail"><span class="tool-command-prompt" aria-hidden="true">$</span><code>${escapeHtml(displayCommand)}</code></span>`;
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

const ARTIFACT_CARD_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M2 5.5h12" stroke-linecap="round"/>' +
  '<path d="M6.6 8.2L5 9.8l1.6 1.6M9.4 8.2L11 9.8l-1.6 1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ARTIFACT_TYPE_LABELS = { html: "HTML", markdown: "文档", document: "文档", svg: "SVG", diagram: "图解" };

function isArtifactTool(name) {
  return name === "artifact" || name === "draw_diagram";
}

/** artifact 工具调用的展示信息：完成后以 details（主进程落盘结果）为准，运行中退回调用参数。 */
function artifactToolInfo(block) {
  const args = block && block.args && typeof block.args === "object" ? block.args : {};
  const details = block && block.details && typeof block.details === "object" ? block.details : {};
  return {
    action: String(details.action || args.action || ""),
    id: String(details.id || args.id || ""),
    title: String(details.title || args.title || "Artifact"),
    type: String(details.type || (block.name === "draw_diagram" ? "diagram" : args.type) || ""),
    version: Number(details.version) || null,
  };
}

/** 改动了 Artifact 的调用（读取与失败的不算）。 */
function isArtifactChangeBlock(block) {
  return !!block && block.kind === "tool" && isArtifactTool(block.name) && block.status !== "error" && artifactToolInfo(block).action !== "read";
}

/** 新建 / 重写显示成卡片；逐节填写和局部修改是同一份成品的进度，按普通工具行显示，免得刷屏。 */
function isArtifactCardBlock(block) {
  return isArtifactChangeBlock(block) && ["create", "rewrite"].includes(artifactToolInfo(block).action);
}

function artifactCardHtml(info, status) {
  const running = status === "running" || status === "waiting";
  const ready = status === "done" && /^[a-f0-9]{12}$/.test(info.id);
  const meta = running
    ? (info.action === "create" ? "正在生成…" : "正在更新…")
    : [ARTIFACT_TYPE_LABELS[info.type] || "", info.version ? `v${info.version}` : "", info.action === "create" ? "新建" : "已更新"].filter(Boolean).join(" · ");
  const data = ready
    ? ` data-artifact-open="${escapeHtml(info.id)}" data-artifact-version="${info.version || ""}" data-artifact-title="${escapeHtml(info.title)}"`
    : " disabled";
  return `<button type="button" class="artifact-card"${data} aria-label="${escapeHtml(`打开 Artifact：${info.title}`)}">` +
    `<span class="artifact-card-icon">${running ? '<span class="spinner"></span>' : ARTIFACT_CARD_ICON}</span>` +
    '<span class="artifact-card-text">' +
    `<span class="artifact-card-title">${escapeHtml(info.title)}</span>` +
    `<span class="artifact-card-meta">${escapeHtml(meta)}</span>` +
    '</span>' +
    (ready ? '<span class="artifact-card-action">打开</span>' : "") +
    '</button>';
}

function renderArtifactToolCard(el, block) {
  el.className = `tool-card artifact-tool-card st-${block.status || "waiting"}`;
  el.removeAttribute("role");
  el.removeAttribute("tabindex");
  el.innerHTML = artifactCardHtml(artifactToolInfo(block), block.status);
}

/** 本轮产出的 Artifact（同一个多次修改只保留最后一次），在最终答复下方以卡片列出。 */
function collectTurnArtifacts(turnBlocks) {
  const found = new Map();
  const visit = (block) => {
    if (!block) return;
    if (block.kind === "activity" || block.kind === "turnProcess") {
      for (const item of block.items || []) visit(item);
      return;
    }
    if (block.status !== "done" || !isArtifactChangeBlock(block)) return;
    const info = artifactToolInfo(block);
    if (!/^[a-f0-9]{12}$/.test(info.id)) return;
    const created = found.has(info.id) ? found.get(info.id).action === "create" : info.action === "create";
    found.delete(info.id);
    found.set(info.id, { ...info, action: created ? "create" : info.action });
  };
  for (const block of turnBlocks) visit(block);
  return [...found.values()];
}

function renderTurnArtifacts(el, block) {
  el.className = "turn-artifacts";
  for (const info of block.artifacts || []) {
    if (window.IntelligentUI && IntelligentUI.isInteractive(info.type)) {
      const host = document.createElement("div");
      el.appendChild(host);
      IntelligentUI.render(host, { info, toolCalls: [], pending: false });
    } else {
      el.insertAdjacentHTML("beforeend", artifactCardHtml(info, "done"));
    }
  }
  if (!block.outputs?.length) return;
  const details = document.createElement("details");
  details.className = "turn-outputs";
  details.innerHTML = `<summary>${TOOL_DISCLOSURE_ICON}<span>中间产物 · ${block.outputs.length}</span>` +
    `<span class="turn-output-hint">${escapeHtml(block.outputs.map((item) => item.label).join("、"))}</span></summary>`;
  details.addEventListener("toggle", () => {
    block.outputsOpen = details.open;
    if (!details.open) return;
    if (!details.querySelector(".turn-output-row")) {
      for (const { path, label } of block.outputs) {
        details.insertAdjacentHTML("beforeend", '<div class="turn-output-row md">' +
          Markdown.fileReference(path, label) +
          '<button type="button" data-output-action="reveal" data-tip="在文件夹中显示">打开位置</button>' +
          '<button type="button" data-output-action="attach" data-tip="引用到下一条消息">引用</button></div>');
      }
    }
    processFileChips(details, { recheck: true });
  });
  details.open = !!block.outputsOpen;
  el.appendChild(details);
}

function isPiWorkerCardTool(name) {
  return name === "pi_worker_run" || name === "pi_worker_start" || name === "pi_worker_message";
}

function renderPiWorkerCard(el, block) {
  const args = block.args || {};
  const liveWorker = window.AcpOrchestrator
    ? AcpOrchestrator.findLatestWorkerForBlock(block)
    : null;
  if (liveWorker && liveWorker.id) {
    block.details = { ...(block.details || {}), workerId: liveWorker.id };
  }
  const configuredModel = window.AcpOrchestrator && AcpOrchestrator.getStatus?.()?.resolvedModel;
  const modelLabel = (liveWorker && (liveWorker.modelName || liveWorker.modelId))
    || args.model
    || (configuredModel && (configuredModel.name || configuredModel.id))
    || "Pi Worker";
  const actionLabel = block.name === "pi_worker_message"
    ? "追问返工"
    : block.name === "pi_worker_start"
      ? "后台派活"
      : "委派执行";
  const titleText = (liveWorker && liveWorker.title)
    || args.title
    || (typeof args.task === "string" ? args.task : "")
    || (typeof args.message === "string" ? args.message : "")
    || actionLabel;

  let status = block.status || "waiting";
  if (liveWorker) {
    if (liveWorker.status === "starting" || liveWorker.status === "running") status = "running";
    else if (liveWorker.status === "failed" || liveWorker.status === "aborted") status = "error";
    else if (liveWorker.status === "completed") status = "done";
  }

  const stateHtml = status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : status === "error"
      ? '<span class="tool-status error">✗</span>'
      : status === "done"
        ? '<span class="tool-status done">✓</span>'
        : '<span class="tool-status">…</span>';

  const metaParts = [];
  if (liveWorker && status === "running" && liveWorker.currentActivity) {
    metaParts.push(clipRowText(liveWorker.currentActivity, 36));
  } else {
    metaParts.push(status === "running" ? "运行中" : status === "error" ? "失败" : status === "done" ? "已完成" : "等待中");
  }
  if (liveWorker && liveWorker.turnCount > 0) metaParts.push(`${liveWorker.turnCount} 轮`);
  if (liveWorker && liveWorker.worktree && liveWorker.worktree.branch) metaParts.push(liveWorker.worktree.branch);
  const secs = liveWorker && liveWorker.durationSec > 0 ? liveWorker.durationSec : block.duration;
  if (secs != null && secs > 0) metaParts.push(fmtDuration(secs));

  el.className = `tool-card subagent-launch pi-worker-launch st-${status}`;
  el.removeAttribute("role");
  el.removeAttribute("tabindex");
  el.removeAttribute("aria-label");
  el.innerHTML = `<button type="button" class="tool-header subagent-open" aria-label="打开 Pi 协作详情：${escapeHtml(modelLabel)}">
    ${stateHtml}
    <span class="subagent-tool-icon"><svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg></span>
    <span class="tool-name">Pi 协作</span>
    <span class="subagent-mode">${escapeHtml(modelLabel)}</span>
    <span class="tool-keyarg">${escapeHtml(clipRowText(titleText, 64))}</span>
    <span class="tool-meta">${escapeHtml(metaParts.join(" · "))}</span>
    <span class="subagent-open-icon"><svg viewBox="0 0 16 16"><path d="M5 3.5h7.5V11M12.3 3.7L4 12" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
  </button>`;
}

function openPiWorkerBlock(block) {
  if (!block || !window.SubagentPanel) return;
  const workerId = block.details?.workerId
    || block.args?.workerId
    || (window.AcpOrchestrator && AcpOrchestrator.findLatestWorkerForBlock(block)?.id);
  if (workerId && typeof window.SubagentPanel.openWorker === "function") {
    const worker = window.AcpOrchestrator ? AcpOrchestrator.getWorker(workerId) : null;
    window.SubagentPanel.openWorker(workerId, worker);
    return;
  }
  openSubagentBlock(block);
}

function refreshLivePiWorkerCards() {
  if (!state || !state.toolBlocks) return;
  for (const block of state.toolBlocks.values()) {
    if (!block || !block.el || !isPiWorkerCardTool(block.name)) continue;
    renderPiWorkerCard(block.el, block);
  }
}

function openSubagentBlock(block) {
  if (!window.WorkspaceTabs || !window.SubagentPanel || !block || !block.toolCallId) return;
  window.WorkspaceTabs.openSubagentTab(block.parentFile || state.activeFile, block);
}

/** 工具行默认原位展开；Ctrl/Cmd+点击与子调用仍可在右侧审阅栏查看。 */
function bindToolRowOpen(el, block) {
  if (el.dataset.rowOpenBound) return;
  el.dataset.rowOpenBound = "1";
  el.addEventListener("click", (event) => {
    if (!event.target.closest(".tool-item-header")) return;
    const nestedId = event.target.closest("[data-nested-tool]")?.dataset.nestedTool;
    const target = nestedId ? state.toolBlocks.get(nestedId) || block.nestedTools?.find((item) => item.toolCallId === nestedId) : block;
    if (nestedId || event.ctrlKey || event.metaKey) {
      if (target?.toolCallId) openSessionInspectorTool(target);
      return;
    }
    preserveChatScroll(el, () => {
      block.expanded = !block.expanded;
      syncInlineToolDetails(el, block);
      if (block.group) updateActivityScrollFades(block.group);
    });
  });
}

function syncInlineToolDetails(el, block) {
  const header = el.querySelector(":scope > .tool-item-header");
  if (!header) return;
  const expanded = block.expanded === true;
  el.classList.toggle("expanded", expanded);
  header.setAttribute("aria-expanded", String(expanded));
  header.setAttribute("aria-label", `${expanded ? "收起" : "展开"}详情，${header.textContent.trim()}`);
  const detailId = `${block.id || block.toolCallId}-detail`;
  header.setAttribute("aria-controls", detailId);
  let body = el.querySelector(":scope > .tool-inline-body");
  if (!expanded) { if (body) body.hidden = true; return; }
  if (!body) {
    body = document.createElement("div");
    body.className = "tool-inline-body";
    body.id = detailId;
    el.appendChild(body);
  }
  body.hidden = false;
  renderToolBody(body, block);
  if (block.lazyEntryId && !block.lazyLoading) {
    const file = state.activeFile;
    hydrateToolBlock(block).then(() => {
      if (state.activeFile === file && block.expanded && block.el === el && el.isConnected) syncInlineToolDetails(el, block);
    }, () => {});
  }
}

function restoreNestedCalls(parent, snapshot) {
  if (!snapshot?.calls) return;
  parent.nestedIncomplete = snapshot.complete === false;
  parent.nestedTools = snapshot.calls.map((call) => {
    const live = parent.nestedTools?.find((item) => item.toolCallId === call.id);
    return live || { kind: "tool", toolCallId: call.id, name: call.name, args: call.arguments || {},
      status: call.status === "error" ? "error" : call.status === "unfinished" ? "waiting" : "done",
      duration: call.durationMs == null ? null : call.durationMs / 1000, parentTool: parent,
      output: call.error || "历史仅保存调用摘要，完整结果未记录。" };
  });
}

function renderNestedCalls(el, block) {
  const items = block.nestedTools?.filter(showToolInChat);
  if (!items?.length) return;
  const details = document.createElement("details");
  details.className = "tool-nested-calls";
  const summary = document.createElement("summary");
  summary.textContent = `${items.length} 个子调用${block.nestedIncomplete ? "（摘要不完整）" : ""}`;
  details.open = block.nestedExpanded === true;
  summary.addEventListener("click", (event) => {
    event.preventDefault();
    preserveChatScroll(el, () => { block.nestedExpanded = !details.open; details.open = block.nestedExpanded; });
  });
  details.appendChild(summary);
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "btn tool-item-header";
    button.dataset.nestedTool = item.toolCallId;
    button.textContent = `${item.status === "error" ? "✗" : item.status === "running" ? "…" : "✓"} ${item.name} · ${toolKeyArg(item.args, item.name) || ""}`;
    details.appendChild(button);
  }
  el.appendChild(details);
}

function renderToolCard(el, block) {
  if (block.toolCallId) el.dataset.toolCallId = block.toolCallId;
  else delete el.dataset.toolCallId;
  if (block.name === "subagent") {
    renderSubagentCard(el, block);
    return;
  }
  if (isPiWorkerCardTool(block.name)) {
    renderPiWorkerCard(el, block);
    return;
  }
  // 计划模式提交的方案：聊天里的方案卡片，等待用户批准
  if (block.name === "exit_plan_mode" && window.PlanMode) {
    PlanMode.renderToolBlock(el, block);
    return;
  }
  if (isArtifactCardBlock(block) && !(window.IntelligentUI && IntelligentUI.isInteractive(artifactToolInfo(block).type))) {
    renderArtifactToolCard(el, block);
    return;
  }
  const isCommand = block.name === "bash" || SHELL_TOOLS.has(activityToolName(block));
  const isChangeDisclosure = block.name === "edit" || block.name === "write" || block.name === "apply_patch";
  const isExploration = isExplorationItem(block);
  // 重渲染（运行中状态更新）不能打断正在播放的入场动效。
  const entering = el.classList.contains("tool-row-enter");
  el.className = `tool-card${isCommand ? " tool-card-command" : ""}${isChangeDisclosure ? " tool-card-edit" : ""} st-${block.status || "waiting"}${entering ? " tool-row-enter" : ""}`;
  const locPath = Array.isArray(block.locations) && block.locations[0]?.path ? block.locations[0].path : "";
  const keyArg = (isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args, block.name))
    || block.target
    || locPath
    || (typeof block.title === "string" && block.title !== block.name ? block.title : "");

  const patch = toolPatch(block);
  const failedPatch = block.name === "apply_patch" && block.status === "error";

  // diff 统计徽章（+增 -删）
  let stats = null;
  if (patch && !failedPatch) stats = diffStats(patch);
  else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    stats = { add: textLineCount(block.args.content), del: 0 };
  }
  const badgeHtml =
    stats && (stats.add || stats.del)
      ? `<span class="diff-badge">` +
        (stats.add ? `<span class="add">+${stats.add}</span>` : "") +
        (stats.del ? `<span class="del">-${stats.del}</span>` : "") +
        `</span>`
      : "";

  const statusHtml = block.status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : block.status === "done"
      ? '<span class="tool-status done">✓</span>'
      : block.status === "error"
        ? '<span class="tool-status error">✗</span>'
        : '<span class="tool-status">…</span>';

  const rowVerb = isExploration
    ? explorationRowLabel(block)
    : isCommand
      ? commandRowLabel(block)
      : isChangeDisclosure
        ? editRowLabel(block, patch)
        : toolRowLabel(block.name);
  const mcpInfo = typeof parseMcpToolName === "function" ? parseMcpToolName(block.name) : null;
  const mcpPillHtml = mcpInfo ? `<span class="tool-mcp-pill" data-tip="MCP · ${escapeHtml(mcpInfo.server)}">${escapeHtml(mcpInfo.server)}</span>` : "";
  const shimmerName = block.status === "running" ? " codex-shimmer" : "";
  const nameHtml = `<span class="tool-name${shimmerName}">${escapeHtml(rowVerb)}</span>${mcpPillHtml}`;

  let metaHtml = "";
  if (block.status === "running" && block.startedAt) {
    const liveSecs = Math.max(0, (Date.now() - block.startedAt) / 1000);
    metaHtml = `<span class="tool-meta is-live"${liveSecs < 2 ? " hidden" : ""}>${liveSecs >= 2 ? escapeHtml(formatCodexDuration(liveSecs)) : ""}</span>`;
  } else if ((block.status === "done" || block.status === "error") && !(isChangeDisclosure && badgeHtml)) {
    const rowMeta = toolRowMeta(block.name, block);
    if (rowMeta) metaHtml = `<span class="tool-meta">${escapeHtml(rowMeta)}</span>`;
  }
  const exitPillHtml = block.exitCode != null && block.exitCode !== 0
    ? `<span class="tool-exit-pill">退出码 ${escapeHtml(String(block.exitCode))}</span>`
    : "";

  el.classList.add("tool-card-inline", isCommand ? "tool-card-inline-command" : "tool-card-inline-disclosure");
  if (isChangeDisclosure) el.classList.add("tool-card-inline-edit");
  const rawCommand = typeof block.args?.command === "string" ? block.args.command : (typeof block.args?.CommandLine === "string" ? block.args.CommandLine : "");
  const preview = isCommand ? commandRowPreview(rawCommand || block.target || "") : toolRowPreview(block.name, keyArg);
  const omitSep = isCommand || isChangeDisclosure || isExploration;
  const headerClass = isCommand ? "tool-command-header" : "tool-disclosure-header tool-inline-header";
  el.innerHTML =
    `<button type="button" class="tool-detail-header ${headerClass} tool-item-header">` +
    statusHtml +
    `<span class="tool-leading" aria-hidden="true">` +
    `<span class="tool-leading-icon">${toolIconSvg(toolIconName(block.name))}</span>` +
    `<span class="tool-leading-chevron">${TOOL_DISCLOSURE_ICON}</span>` +
    "</span>" +
    nameHtml +
    toolTargetHtml(block.name, preview, block, { omitSep }) +
    badgeHtml +
    toolReviewBadge(block) +
    exitPillHtml +
    metaHtml +
    '</button>' +
    toolFilePreviewButton(block);
  bindToolRowOpen(el, block);
  renderNestedCalls(el, block);
  syncInlineToolDetails(el, block);
}

const FILE_PREVIEW_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M9.5 2.5v11" /></svg>';

/** 读取 / 编辑 / 写入 / ACP locations 命中文件时，行尾提供「在侧栏预览」按钮。 */
function toolFilePreviewButton(block) {
  if (typeof window === "undefined" || !window.FilePreviewDock || block.status !== "done") return "";
  const isFileTool = ["read", "edit", "write", "apply_patch"].includes(block.name);
  const firstLoc = Array.isArray(block.locations) ? block.locations.find((l) => l && typeof l.path === "string" && l.path.trim()) : null;
  if (!isFileTool && !firstLoc) return "";
  const args = block.args || {};
  const target = [args.path, args.file_path, args.filePath, args.Path, firstLoc?.path].find((value) => typeof value === "string" && value.trim());
  if (!target) return "";
  const lineAttr = Number.isFinite(firstLoc?.line) && firstLoc.line > 0 ? ` data-fp-line="${firstLoc.line}"` : "";
  const tipTarget = firstLoc?.line ? `${target}:${firstLoc.line}` : target;
  return `<button type="button" class="tool-file-preview" data-fp-open="${escapeHtml(target)}"${lineAttr} ${block.name === "read" ? "" : "data-fp-source "}` +
    `data-tip="在侧栏预览 ${escapeHtml(tipTarget)}" aria-label="在侧栏预览 ${escapeHtml(tipTarget)}">${FILE_PREVIEW_ICON}</button>`;
}

/**
 * 构建工具正文（行内详情与右侧审阅栏共用）：完整命令与输出 / diff / 参数 / 任务快照。
 * 注意：.tool-output 始终保持纯文本节点（不嵌子 HTML），确保流式期可用 Text.appendData 零重排追加。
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
  const failedPatch = block.name === "apply_patch" && block.status === "error";
  let argsHtml = block.name === "bash" && includeCommand ? commandDetailHtml(block) : "";
  let outputHtml = "";
  let outputToolbarHtml = "";
  let exitHtml = "";
  let extraMetaHtml = "";
  if (failedPatch) {
    const errorText = block.details && typeof block.details.error === "string"
      ? block.details.error
      : block.output || "工具执行失败";
    outputHtml = `<div class="tool-output error">补丁未应用\n${escapeHtml(errorText)}</div>`;
  } else if (patch) {
    outputHtml = `<div class="diff">${renderDiff(patch)}</div>`;
  } else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    outputToolbarHtml = '<div class="tool-inline-bar"><span class="tool-inline-bar-label">写入内容</span><button type="button" class="tool-inline-btn" data-tool-copy-output>复制内容</button></div>';
    outputHtml = `<div class="tool-output">${escapeHtml(block.args.content)}</div>`;
  } else if (isTodoTool(block.name)) {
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
      const rawJson = JSON.stringify(block.args, null, 2);
      const argLines = rawJson.split("\n").length;
      argsHtml = argLines > 6
        ? `<details class="tool-args-details"><summary>调用参数（${argLines} 行）</summary><div class="tool-args">${escapeHtml(rawJson)}</div></details>`
        : `<div class="tool-args">${escapeHtml(rawJson)}</div>`;
    }
    if (block.output) {
      const hasManyLines = block.output.split("\n").length > 8;
      outputToolbarHtml =
        '<div class="tool-inline-bar">' +
        `<span class="tool-inline-bar-label">${block.name === "bash" ? "终端输出" : "输出"}</span>` +
        (hasManyLines ? '<button type="button" class="tool-inline-btn" data-tool-tail>滚至底部</button>' : "") +
        '<button type="button" class="tool-inline-btn" data-tool-copy-output>复制输出</button>' +
        "</div>";
      outputHtml = `<div class="tool-output ${block.status === "error" || block.outputLoadError ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
    if (block.images && block.images.length) {
      outputHtml += `<div class="tool-images">${block.images.map((img) =>
        `<button type="button" class="message-image-trigger" data-image-preview aria-label="放大查看图片"><img src="data:${img.mimeType};base64,${img.data}" alt="工具结果图片"></button>`).join("")}</div>`;
    }
  }

  // ACP locations / resources 元数据芯片
  if (Array.isArray(block.locations) && block.locations.length > 1 && typeof window !== "undefined" && window.FilePreviewDock) {
    const locChips = block.locations
      .filter((loc) => loc && typeof loc.path === "string" && loc.path.trim())
      .slice(0, 6)
      .map((loc) => {
        const rel = typeof inspectorRelativePath === "function" ? inspectorRelativePath(loc.path, state.cwd) : loc.path;
        const label = loc.line ? `${rel}:${loc.line}` : rel;
        return `<button type="button" class="tool-loc-chip" data-tool-fp-open="${escapeHtml(loc.path)}"${loc.line ? ` data-fp-line="${loc.line}"` : ""}>${escapeHtml(label)}</button>`;
      })
      .join("");
    if (locChips) extraMetaHtml += `<div class="tool-extra-chips">${locChips}</div>`;
  }
  if (Array.isArray(block.details?.resources) && block.details.resources.length) {
    const resChips = block.details.resources
      .filter((res) => res && (res.uri || res.name))
      .slice(0, 6)
      .map((res) => {
        const label = res.name || res.uri;
        return /^https?:\/\//i.test(res.uri || "")
          ? `<a class="tool-loc-chip" href="${escapeHtml(res.uri)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`
          : `<span class="tool-loc-chip">${escapeHtml(label)}</span>`;
      })
      .join("");
    if (resChips) extraMetaHtml += `<div class="tool-extra-chips">${resChips}</div>`;
  }

  if (block.name === "bash" || block.exitCode != null) {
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
    argsHtml +
    outputToolbarHtml +
    (outputHtml || (block.status === "running" ? '<div class="tool-output">执行中…</div>' : "")) +
    extraMetaHtml +
    exitHtml;
}

/** 历史分页里的操作只带 entryId：面板打开时再读回完整输出（调用前需确认会话未切换）。 */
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
    block.images = resultImages(response.message);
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

// --- 块列表操作 -------------------------------------------------------------

function toolReviewBadge(block) {
  const review = block.details?.review;
  if (!review?.label) return "";
  const level = { low: "低风险", medium: "中风险", high: "高风险" }[review.risk];
  if (!level) return "";
  const decision = review.decision === "full" ? "完全权限" : review.decision === "auto" ? "规则允许" : "已确认";
  return `<span class="tool-review-badge" data-risk="${escapeHtml(review.risk)}" data-tip="${escapeHtml(review.label)}" aria-label="${escapeHtml(review.label)}">${level} · ${decision}</span>`;
}
