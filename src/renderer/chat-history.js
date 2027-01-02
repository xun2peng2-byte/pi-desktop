"use strict";

// --- 批量文件引用校验：把同一帧内所有消息块的候选文件合并为 1 次 resolvePaths IPC ---
let batchedFileChipRefs = [];
let batchedFileChipFrame = 0;

function flushBatchedFileChips() {
  batchedFileChipFrame = 0;
  if (!batchedFileChipRefs.length) return;
  const refs = batchedFileChipRefs;
  batchedFileChipRefs = [];
  if (typeof resolveFileRefs === "function") resolveFileRefs(refs);
}

function scheduleBatchedFileChips(container, fileContext = "") {
  if (!container || typeof container.querySelectorAll !== "function") return;
  const found = container.querySelectorAll("[data-file-path].file-ref-candidate, .file-chip[data-file-path]");
  if (!found.length) return;
  const sourceText = typeof fileContext === "string" ? fileContext : "";
  const sourceKey = typeof PiMemoryCache !== "undefined" && typeof PiMemoryCache.textFingerprint === "function"
    ? PiMemoryCache.textFingerprint(sourceText)
    : sourceText.slice(0, 64);
  for (let i = 0; i < found.length; i++) {
    const ref = found[i];
    ref.__fileContext = sourceText;
    ref.__fileContextKey = sourceKey;
    batchedFileChipRefs.push(ref);
  }
  if (!batchedFileChipFrame) {
    if (typeof requestAnimationFrame === "function") {
      batchedFileChipFrame = requestAnimationFrame(flushBatchedFileChips);
    } else {
      flushBatchedFileChips();
    }
  }
}
if (typeof window !== "undefined") window.scheduleBatchedFileChips = scheduleBatchedFileChips;

// --- 渐进式历史挂载 & 热会话 DOM LRU 缓存 ---
const INITIAL_FAST_WINDOW = 12;
const PROGRESSIVE_MOUNT_CHUNK = 10;
const HOT_SESSION_CACHE_LIMIT = 4;
const hotSessionCache = new Map();
let progressiveMountRaf = 0;
let progressiveMountJob = null;

function cancelProgressiveMount() {
  if (progressiveMountRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(progressiveMountRaf);
  }
  progressiveMountRaf = 0;
  progressiveMountJob = null;
}

function invalidateHotSessionCache(file) {
  if (!file) {
    hotSessionCache.clear();
    return;
  }
  hotSessionCache.delete(file);
}

function currentTranscriptViewMode() {
  return typeof transcriptPolicy === "function" ? (transcriptPolicy().mode || "standard") : "standard";
}

function currentTranscriptCacheKey() {
  const policy = typeof transcriptPolicy === "function" ? transcriptPolicy() : null;
  const mode = policy?.mode || "standard";
  const collapseTiming = policy?.collapseTiming || "immediate";
  const kernel = typeof activeKernel === "function"
    ? activeKernel()
    : (typeof state !== "undefined" ? (state.session?.backend || state.session?.model?.provider || "pi") : "pi");
  return `${mode}|${collapseTiming}|${kernel}`;
}

function tryCacheCurrentChat() {
  if (!displayedChatFile || state.isStreaming || !state.history?.revision) return false;
  if (!els.chat || typeof els.chat.querySelector !== "function") return false;
  if (window.GenUI && window.GenUI.viewCount > 0) return false;
  if ((state.pendingUserBlocks && state.pendingUserBlocks.length) ||
      (state.pendingVisionBlocks && state.pendingVisionBlocks.length) ||
      state.pendingAssistantBlock) return false;
  if (state.blocks.some((b) => b && (b.kind === "interactive" || b.streaming))) return false;
  const inner = els.chat.querySelector(".chat-inner");
  if (!inner || !inner.childElementCount || inner.childElementCount > 128) return false;
  cancelProgressiveMount();
  if (sentinelObserver) sentinelObserver.disconnect();
  inner.remove();
  hotSessionCache.delete(displayedChatFile);
  hotSessionCache.set(displayedChatFile, {
    file: displayedChatFile,
    revision: state.history.revision,
    transcriptMode: currentTranscriptViewMode(),
    transcriptCacheKey: currentTranscriptCacheKey(),
    blocks: state.blocks,
    toolBlocks: state.toolBlocks,
    currentActivityGroup: state.currentActivityGroup,
    renderStart: state.renderStart,
    history: { ...state.history },
    todo: state.todo,
    todoCollapsed: state.todoCollapsed,
    innerEl: inner,
    sentinelEl,
  });
  while (hotSessionCache.size > HOT_SESSION_CACHE_LIMIT) {
    const oldestKey = hotSessionCache.keys().next().value;
    hotSessionCache.delete(oldestKey);
  }
  return true;
}

function tryRestoreHotSession(file, history) {
  if (!file || !history || !history.revision || state.isStreaming) return false;
  const cached = hotSessionCache.get(file);
  if (!cached
      || cached.revision !== history.revision
      || cached.transcriptMode !== currentTranscriptViewMode()
      || cached.transcriptCacheKey !== currentTranscriptCacheKey()) {
    return false;
  }
  hotSessionCache.delete(file);
  clearChat();
  state.blocks = cached.blocks;
  state.toolBlocks = cached.toolBlocks;
  state.currentActivityGroup = cached.currentActivityGroup;
  state.renderStart = cached.renderStart;
  state.history = { ...cached.history, ...history, loading: false };
  state.todo = cached.todo;
  state.todoCollapsed = cached.todoCollapsed;
  if (typeof renderTodoPanel === "function") renderTodoPanel();
  if (window.FilePreviewDock) FilePreviewDock.syncSession(file);
  if (window.ArtifactDock) ArtifactDock.syncSession(file);
  state.currentAssistant = null;
  displayedChatFile = file;
  els.chat.replaceChildren(cached.innerEl);
  sentinelEl = cached.sentinelEl || cached.innerEl.querySelector(".chat-sentinel");
  if (sentinelEl) {
    sentinelObserver.disconnect();
    sentinelObserver.observe(sentinelEl);
    updateSentinel();
  }
  const surface = els.chat && els.chat.closest ? els.chat.closest(".chat-surface") : null;
  if (surface) surface.classList.remove("is-empty");
  const saved = chatReadingPositions.get(displayedChatFile);
  if (saved) {
    readingRestore = { saved, frame: 0, started: false };
    stickToBottom = false;
  }
  syncTurnNavigation({ revealActive: true });
  scheduleSessionInspectorRender();
  if (readingRestore) restoreChatPosition(readingRestore);
  else scrollToBottom(true);
  return true;
}

// Chat history pagination, block mounting, and message replay.
function clearChat() {
  rememberChatPosition();
  cancelReadingRestore();
  cancelProgressiveMount();
  batchedFileChipRefs = [];
  if (batchedFileChipFrame && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(batchedFileChipFrame);
    batchedFileChipFrame = 0;
  }
  if (typeof clearPendingToolOutputs === "function") clearPendingToolOutputs();
  const cachedDetached = tryCacheCurrentChat();
  displayedChatFile = null;
  cancelBottomSettle();
  if (window.IntelligentUI) IntelligentUI.reset();
  if (window.GenUI) GenUI.reset();
  if (window.PiChatSources) {
    PiChatSources.closePopover();
    PiChatSources.sessionRegistry.clear();
  }
  if (window.FilePreviewDock) FilePreviewDock.syncSession(null);
  if (window.ArtifactDock) ArtifactDock.syncSession(null);
  liveToolCalls.clear();
  pendingRenders.clear();
  if (renderRaf) {
    cancelAnimationFrame(renderRaf);
    renderRaf = 0;
  }
  nextRenderAt = 0;
  state.blocks = [];
  state.toolBlocks = new Map();
  state.turnSources = [];
  state.pendingUserBlocks = [];
  state.pendingAssistantBlock = null;
  state.currentActivityGroup = null;
  state.currentAssistant = null;
  state.retryArtifact = null;
  state.renderStart = 0;
  unresolvedFileRefs.clear();
  runSummary = null;
  syncRunUiTimer(); // 切换会话：旧会话的统计块随 DOM 一起卸载
  sentinelObserver.disconnect();
  sentinelEl = null;
  if (!cachedDetached) els.chat.innerHTML = "";
  const surface = els.chat && els.chat.closest ? els.chat.closest(".chat-surface") : null;
  if (surface) surface.classList.remove("is-empty");
  stickToBottom = true;
  updateChatScrollButton();
}

// --- 历史懒加载（性能）：首屏只渲染最后 INITIAL_RENDER 块，向上滚动自动加载 ---

const INITIAL_RENDER = 40;
const RENDER_STEP = 30;
let sentinelEl = null;

// 只保存提问的稳定标识和视口偏移，不缓存旧 DOM、消息或图片。
const chatReadingPositions = new Map();
let displayedChatFile = null;
let readingRestore = null;

function rememberChatPosition() {
  if (!displayedChatFile || readingRestore) return;
  // 正常贴底切换不读取旧 DOM 的几何信息。此时输入栏和状态行已变动，读高度会强制同步布局。
  if (stickToBottom) {
    chatReadingPositions.delete(displayedChatFile);
    return;
  }
  if (!els.chat.clientHeight) return;
  chatReadingPositions.delete(displayedChatFile);
  if (!mountedTurns.length || chatBottomDistance() <= 1) return;
  const top = els.chat.getBoundingClientRect().top;
  const turn = mountedTurns[turnAtHeight(top + 20)];
  if (!turn.el?.isConnected || (!turn.entryId && !turn.ts)) return;
  chatReadingPositions.set(displayedChatFile, {
    entryId: turn.entryId, ts: turn.ts, offset: turn.el.getBoundingClientRect().top - top,
  });
  if (chatReadingPositions.size > 64) chatReadingPositions.delete(chatReadingPositions.keys().next().value);
}

function cancelReadingRestore() {
  if (!readingRestore) return;
  cancelAnimationFrame(readingRestore.frame);
  readingRestore = null;
}

function readingTurnIndex(saved) {
  return state.blocks.findIndex(b => b.kind === "user" &&
    (saved.entryId && b.entryId ? saved.entryId === b.entryId : saved.ts && saved.ts === b.ts));
}

// 两次布局之间 content-visibility 和迟到的历史可能会改变锚点高度。
// 用户输入、会话切换、搜索和主动跳转都比尚未完成的恢复优先。
async function restoreChatPosition(job) {
  if (!job || readingRestore !== job || job.started) return;
  let index = readingTurnIndex(job.saved);
  if (index < 0 && state.sessionPreparing) return;
  job.started = true;
  // 深历史走现有分页接口。限定自动回读量，避免失效的锚点触发整本历史遍历。
  for (let page = 0; index < 0 && state.history.hasMore && page < 8; page++) {
    const cursor = state.history.cursor;
    await loadEarlierHistoryPage();
    if (readingRestore !== job) return;
    if (cursor === state.history.cursor) break;
    index = readingTurnIndex(job.saved);
  }
  if (index < 0) {
    chatReadingPositions.delete(displayedChatFile);
    cancelReadingRestore();
    scrollToBottom(true);
    return;
  }
  if (state.renderStart > index) insertEarlierBlocks(index);
  const anchor = state.blocks[index].el;
  let stable = 0, attempts = 0;
  const align = () => {
    if (readingRestore !== job) return;
    if (!anchor?.isConnected || !els.chat.clientHeight) return cancelReadingRestore();
    const diff = anchor.getBoundingClientRect().top - els.chat.getBoundingClientRect().top - job.saved.offset;
    if (Math.abs(diff) > 1) els.chat.scrollTop += diff;
    lastChatScrollTop = els.chat.scrollTop;
    stable = Math.abs(diff) <= 1 ? stable + 1 : 0;
    if (++attempts < 8 && stable < 2) {
      job.frame = requestAnimationFrame(align);
    } else {
      readingRestore = null;
      stickToBottom = chatBottomDistance() <= 1;
      updateChatScrollButton();
      scheduleActiveTurnUpdate();
    }
  };
  job.frame = requestAnimationFrame(align);
}

const sentinelObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      if (en.target === sentinelEl && en.isIntersecting && !readingRestore) loadEarlierBlocks();
    }
  },
  { root: els.chat, rootMargin: "400px" }
);

function updateSentinel() {
  if (!sentinelEl) return;
  const hasLocal = state.renderStart > 0;
  if (!hasLocal && !state.history.hasMore) {
    sentinelEl.classList.add("hidden");
    return;
  }
  sentinelEl.classList.remove("hidden");
  const remaining = hasLocal ? state.renderStart : state.history.remaining;
  sentinelEl.querySelector(".pill").textContent = state.history.loading
    ? "正在加载更早的消息…"
    : `↑ 加载更早的消息（还有 ${remaining} 条）`;
}

function ensureSentinel(inner) {
  sentinelEl = document.createElement("div");
  sentinelEl.className = "chat-sentinel";
  sentinelEl.innerHTML = '<span class="pill"></span>';
  sentinelEl.querySelector(".pill").addEventListener("click", loadEarlierBlocks);
  inner.appendChild(sentinelEl);
  sentinelObserver.disconnect();
  sentinelObserver.observe(sentinelEl);
  updateSentinel();
}

function insertEarlierBlocks(throughIndex = state.renderStart) {
  cancelProgressiveMount();
  if (state.renderStart <= 0) return;
  const inner = chatInner();
  const heightBefore = els.chat.scrollHeight;
  const topBefore = els.chat.scrollTop;
  const from = Math.max(0, Math.min(throughIndex, state.renderStart - RENDER_STEP));
  const frag = document.createDocumentFragment();
  for (let i = from; i < state.renderStart; i++) {
    const block = state.blocks[i];
    block.el = buildBlockEl(block);
    block.el.classList.add("chat-block-static");
    frag.appendChild(block.el);
  }
  state.renderStart = from;
  inner.insertBefore(frag, sentinelEl ? sentinelEl.nextSibling : inner.firstChild);
  updateSentinel();
  syncTurnNavigation();
  // 保持滚动位置，不跳屏
  els.chat.scrollTop = topBefore + els.chat.scrollHeight - heightBefore;
}

/**
 * 加载并前插上一页历史，保持用户当前看到的内容不跳动。
 * 本地尚有未挂载块时优先挂载，避免不必要的 IPC。
 */
async function loadEarlierBlocks() {
  if (state.renderStart > 0) {
    insertEarlierBlocks();
    return;
  }
  return loadEarlierHistoryPage();
}

let earlierHistoryLoad = null;

/** 超长轮次只补到最近一次提问。跨页的汇总统一由 prependHistoryMessages 挂载。 */
async function loadPartialTurnHistory() {
  const history = state.history;
  while (history === state.history && history.hasMore && history.partialStart && !state.isStreaming) {
    if (state.blocks.some((block) => block.kind === "user")) return;
    const cursor = history.cursor;
    await loadEarlierHistoryPage();
    if (history.cursor === cursor || history.cursor.position >= cursor.position) return;
  }
}

/** 直接拉取更早一页；同一会话的滚动、手动加载和终态总结复用同一个请求。 */
function loadEarlierHistoryPage() {
  const file = state.activeFile;
  const history = state.history;
  if (earlierHistoryLoad && earlierHistoryLoad.history === history) return earlierHistoryLoad.promise;
  if (state.sessionPreparing || !state.history.hasMore || state.history.loading || !file) return Promise.resolve();
  const cursor = state.history.cursor;
  state.history.loading = true;
  updateSentinel();
  const load = { file, history, promise: null };
  load.promise = (async () => {
    let response;
    try {
      response = await api.loadEarlierHistory(file, cursor);
    } catch (error) {
      response = { ok: false, error: error && error.message ? error.message : "加载更早消息失败" };
    }
    if (file !== state.activeFile || history !== state.history) return;
    if (!response || !response.ok) {
      toast((response && response.error) || "加载更早消息失败", "error");
      return;
    }
    // 等待 IPC 时用户可能已继续滚动，底部也可能又生成了内容。仅补偿本次
    // 前插造成的高度变化，包含最后一页加载完时「更早消息」入口消失的高度。
    const heightBefore = els.chat.scrollHeight;
    const topBefore = els.chat.scrollTop;
    prependHistoryMessages(response.page.messages || [], response.page);
    applyHistoryPage(response.page);
    updateSentinel();
    els.chat.scrollTop = topBefore + els.chat.scrollHeight - heightBefore;
  })().finally(() => {
    if (earlierHistoryLoad === load) earlierHistoryLoad = null;
    if (file === state.activeFile && history === state.history) {
      state.history.loading = false;
      updateSentinel();
    }
  });
  earlierHistoryLoad = load;
  return load.promise;
}

/** @param {object} page 主进程返回的历史分页元数据。 */
function applyHistoryPage(page) {
  state.history.cursor = page.cursor || 0;
  state.history.hasMore = !!page.hasMore;
  state.history.total = page.total || 0;
  state.history.remaining = page.remaining || 0;
  state.history.partialStart = !!page.partialStart;
  state.history.partialEnd = !!page.partialEnd;
  syncTurnNavigation();
}

/** @param {object[]} messages 更早一页消息；生成块后一次性前插。 */
function prependHistoryMessages(messages, page) {
  const built = createBlocksFromMessages(messages, { ...page, historical: true });
  const joinsPartialTurn = !!(page && page.partialEnd && state.history.partialStart);
  if (joinsPartialTurn && window.IntelligentUI) IntelligentUI.mergeEarlier(built.blocks, state.blocks);
  mergeToolBlocksAtBoundary(built);
  mergeActivityGroupsAtBoundary(built, page);
  const inner = chatInner();
  const deferDomMount = state.renderStart > 0;
  if (!deferDomMount) {
    const fragment = document.createDocumentFragment();
    for (const block of built.blocks) {
      block.el = buildBlockEl(block);
      block.el.classList.add("chat-block-static");
      fragment.appendChild(block.el);
    }
    state.blocks.unshift(...built.blocks);
    for (const [id, block] of built.toolBlocks) state.toolBlocks.set(id, block);
    inner.insertBefore(fragment, sentinelEl ? sentinelEl.nextSibling : inner.firstChild);
  } else {
    state.blocks.unshift(...built.blocks);
    state.renderStart += built.blocks.length;
    for (const [id, block] of built.toolBlocks) state.toolBlocks.set(id, block);
    updateSentinel();
  }
  if (joinsPartialTurn) {
    const boundaryUser = built.blocks.findLast((block) => block.kind === "user");
    if (boundaryUser) mountCompletedTurnDecoration(boundaryUser);
    if (state.inspectorTab === "turn") scheduleSessionInspectorRender();
  }
  // 首屏页没有 todo 快照时，用更早页的快照做种子（更早页的快照不会更新）
  if (!state.todo) replayTodoFromMessages(messages);
}

/** 从当前页移除边界处被较早页完整版本替代的工具块。 */
function detachCurrentToolBlock(block, replacementGroup) {
  const group = block.group;
  if (group) {
    const itemIndex = group.items.indexOf(block);
    if (itemIndex >= 0) group.items.splice(itemIndex, 1);
    if (block.el) block.el.remove();
    block.el = null;
    if (!group.items.length) {
      const groupIndex = state.blocks.indexOf(group);
      if (groupIndex >= 0) {
        state.blocks.splice(groupIndex, 1);
        if (groupIndex < state.renderStart) state.renderStart = Math.max(0, state.renderStart - 1);
      }
      if (group.el) group.el.remove();
      if (state.currentActivityGroup === group) state.currentActivityGroup = replacementGroup || null;
    } else {
      refreshActivityGroup(group);
    }
    return;
  }
  const index = state.blocks.indexOf(block);
  if (index >= 0) {
    state.blocks.splice(index, 1);
    if (index < state.renderStart) state.renderStart = Math.max(0, state.renderStart - 1);
  }
  if (block.el) block.el.remove();
}

/** @param {{blocks: object[], toolBlocks: Map<string, object>}} built 新页块集合。 */
function mergeToolBlocksAtBoundary(built) {
  for (const [id, older] of built.toolBlocks) {
    const newer = state.toolBlocks.get(id);
    if (!newer || newer === older) continue;
    older.status = newer.status;
    older.output = newer.output;
    older.details = newer.details;
    older.outputLineCount = newer.outputLineCount;
    older.lazyEntryId = newer.lazyEntryId;
    older.duration = newer.duration;
    older.exitCode = newer.exitCode;
    older.cancelled = newer.cancelled;
    older.truncated = newer.truncated;
    detachCurrentToolBlock(newer, older.group);
  }
}

/** 分页恰好切在连续工具批次中间时，把两页的执行记录继续合成一个。 */
function mergeActivityGroupsAtBoundary(built, page) {
  if (!page || !page.partialEnd || !state.history.partialStart) return;
  const older = built.lastActivityGroup;
  if (!older || !older.items.length) return;
  const firstUser = state.blocks.findIndex((block) => block.kind === "user");
  const prefix = firstUser < 0 ? state.blocks : state.blocks.slice(0, firstUser);
  const newer = prefix.find((block) => block.kind === "activity");
  if (!newer || newer === older) return;
  const newerIndex = prefix.indexOf(newer);
  if (prefix.slice(0, newerIndex).some((block) => block.kind === "assistant" || block.kind === "user")) return;

  for (const item of newer.items) {
    if (older.items.includes(item)) continue;
    item.group = older;
    item.el = null;
    older.items.push(item);
  }
  if (newer.startedAt != null && (older.startedAt == null || newer.startedAt < older.startedAt)) older.startedAt = newer.startedAt;
  if (newer.endedAt != null && (older.endedAt == null || newer.endedAt > older.endedAt)) older.endedAt = newer.endedAt;
  older.expanded = older.expanded || newer.expanded;
  older.closed = newer.closed;
  older.presentationLive = newer.presentationLive;
  const index = state.blocks.indexOf(newer);
  if (index >= 0) {
    state.blocks.splice(index, 1);
    if (index < state.renderStart) state.renderStart = Math.max(0, state.renderStart - 1);
  }
  if (newer.el) newer.el.remove();
  if (state.currentActivityGroup === newer) state.currentActivityGroup = older;
}

function showChatLoading(text) {
  els.chatLoading.querySelector(".chat-loading-text").textContent = text || "正在加载…";
  els.chatLoading.classList.remove("hidden");
}

function hideChatLoading() {
  els.chatLoading.classList.add("hidden");
}

function appendBlock(block, { reveal = false } = {}) {
  block.id = block.id || nextBlockId();
  state.blocks.push(block);
  const inner = chatInner();
  const empty = els.chat.querySelector(".chat-empty");
  if (empty) empty.remove();
  const surface = els.chat && els.chat.closest ? els.chat.closest(".chat-surface") : null;
  if (surface) surface.classList.remove("is-empty");
  block.el = buildBlockEl(block);
  inner.appendChild(block.el);
  if (block.kind === "user") {
    syncTurnNavigation({ revealActive: true });
    if (state.inspectorTab === "turn") scheduleSessionInspectorRender();
  }
  // 主动提交新问题时直接回到本轮，后台追加内容仍尊重用户的阅读位置。
  scrollToBottom(reveal);
}

function rerenderBlock(block, { scroll = true } = {}) {
  if (block.parentTool) { rerenderBlock(block.parentTool, { scroll }); return; }
  if (block.kind === "tool" && block.group) refreshActivityGroup(block.group);
  if (!block.el) return;
  if (block.kind === "assistant") {
    const bodyEl = block.bodyEl && block.bodyEl.parentNode === block.el
      ? block.bodyEl
      : (block.bodyEl = block.el.querySelector(".assistant-body"));
    renderAssistantBody(bodyEl, block);
  } else if (block.kind === "activity") {
    refreshActivityGroup(block);
  } else if (block.kind === "tool") {
    renderToolCard(block.el, block);
  }
  if (scroll) scrollToBottom();
}

/** 回执只补操作按钮。识图或服务端修正正文时也保留外层节点和滚动锚点。 */
function rerenderUserBlock(block, { preserveContent = false } = {}) {
  if (!block || block.kind !== "user" || !block.el) return;
  const el = block.el;
  el.classList.toggle("is-optimistic", !!block.__optimistic);
  if (preserveContent) {
    if (!el.querySelector(".user-message-actions")) el.insertAdjacentHTML("beforeend", userMessageActionsHtml(block));
    return;
  }
  const next = buildBlockEl(block);
  el.replaceChildren(...next.childNodes);
  scrollToBottom();
}

// 隐藏窗口的 rAF 自动暂停，只累积每个块的最新状态。昂贵的富文本批次才让出后续帧。
const pendingRenders = new Set();
let renderRaf = 0;
let nextRenderAt = 0;

function flushPendingRenderBatch() {
  renderRaf = 0;
  if (!pendingRenders.size) return;
  const start = performance.now();
  if (start < nextRenderAt) {
    renderRaf = requestAnimationFrame(flushPendingRenderBatch);
    return;
  }
  const batch = [...pendingRenders];
  pendingRenders.clear();
  for (const b of batch) rerenderBlock(b, { scroll: false });
  scrollToBottom(false, { fromStream: true });
  const end = performance.now();
  const cost = end - start;
  nextRenderAt = cost > 6 ? end + Math.min(20, cost * 1.2) : 0;
}

function scheduleRender(block, { immediate = false, sync = false } = {}) {
  if (sync) {
    pendingRenders.delete(block);
    rerenderBlock(block, { scroll: false });
    scrollToBottom(false, { fromStream: true });
    return;
  }
  pendingRenders.add(block);
  if (immediate) nextRenderAt = 0;
  if (!renderRaf) renderRaf = requestAnimationFrame(flushPendingRenderBatch);
}

function flushScheduledRender(block) {
  pendingRenders.delete(block);
  rerenderBlock(block);
}

function rebuildChat() {
  cancelProgressiveMount();
  // clearChat 已释放旧界面，不再次清空回放过程中登记的组件状态。
  if (window.FilePreviewDock) FilePreviewDock.syncSession(state.activeFile);
  if (window.ArtifactDock) ArtifactDock.syncSession(state.activeFile);
  state.currentAssistant = null;
  displayedChatFile = state.activeFile;
  if (!state.blocks.length) {
    renderEmptyState();
    syncTurnNavigation();
    scheduleSessionInspectorRender();
    return;
  }
  // 只渲染最后一段，更早的消息滚动到顶部时按需加载
  const targetRenderStart = Math.max(0, state.blocks.length - INITIAL_RENDER);
  const saved = chatReadingPositions.get(displayedChatFile);
  if (saved) {
    const index = readingTurnIndex(saved);
    state.renderStart = index >= 0 ? Math.min(targetRenderStart, Math.max(0, index - 4)) : targetRenderStart;
    readingRestore = { saved, frame: 0, started: false };
    stickToBottom = false;
  } else {
    const useProgressive = typeof requestAnimationFrame === "function"
      && (typeof document === "undefined" || !document.hidden)
      && (state.blocks.length - targetRenderStart) > INITIAL_FAST_WINDOW;
    state.renderStart = useProgressive
      ? Math.max(targetRenderStart, state.blocks.length - INITIAL_FAST_WINDOW)
      : targetRenderStart;
  }
  const inner = chatInner();
  ensureSentinel(inner);
  const frag = document.createDocumentFragment(); // 一次性挂载，避免逐个 append 触发回流
  for (let i = state.renderStart; i < state.blocks.length; i++) {
    const block = state.blocks[i];
    block.el = buildBlockEl(block);
    block.el.classList.add("chat-block-static");
    frag.appendChild(block.el);
  }
  inner.appendChild(frag);
  syncTurnNavigation({ revealActive: true });
  scheduleSessionInspectorRender();
  if (readingRestore) {
    restoreChatPosition(readingRestore);
  } else {
    scrollToBottom(true);
    if (state.renderStart > targetRenderStart) {
      const job = { file: displayedChatFile, targetStart: targetRenderStart };
      progressiveMountJob = job;
      const step = () => {
        progressiveMountRaf = 0;
        if (progressiveMountJob !== job || displayedChatFile !== job.file || state.renderStart <= job.targetStart) {
          progressiveMountJob = null;
          return;
        }
        const from = Math.max(job.targetStart, state.renderStart - PROGRESSIVE_MOUNT_CHUNK);
        const keepOffset = !stickToBottom;
        const heightBefore = keepOffset ? els.chat.scrollHeight : 0;
        const topBefore = keepOffset ? els.chat.scrollTop : 0;
        const chunkFrag = document.createDocumentFragment();
        for (let i = from; i < state.renderStart; i++) {
          const block = state.blocks[i];
          block.el = buildBlockEl(block);
          block.el.classList.add("chat-block-static");
          chunkFrag.appendChild(block.el);
        }
        state.renderStart = from;
        inner.insertBefore(chunkFrag, sentinelEl ? sentinelEl.nextSibling : inner.firstChild);
        updateSentinel();
        syncTurnNavigation();
        if (keepOffset) {
          els.chat.scrollTop = topBefore + els.chat.scrollHeight - heightBefore;
        } else {
          scrollToBottom(true);
        }
        if (state.renderStart > job.targetStart) {
          progressiveMountRaf = requestAnimationFrame(step);
        } else {
          progressiveMountJob = null;
        }
      };
      progressiveMountRaf = requestAnimationFrame(step);
    }
  }
}

// --- 历史消息 → 块 ------------------------------------------------------------

function toolBlockFromCall(toolCall, startedAt = null) {
  const block = {
    id: nextBlockId(),
    kind: "tool",
    toolCallId: toolCall.id,
    name: toolCall.name,
    args: toolCall.arguments || toolCall.args || {},
    status: "waiting",
    output: "",
    details: null,
  };
  const ts = typeof timestampMs === "function" ? timestampMs(startedAt ?? toolCall.startedAt ?? toolCall.timestamp) : null;
  if (ts != null) block.startedAt = ts;
  if (typeof toolCall.title === "string" && toolCall.title) block.title = toolCall.title;
  if (typeof toolCall.toolKind === "string" && toolCall.toolKind) block.toolKind = toolCall.toolKind;
  else if (typeof toolCall.kind === "string" && toolCall.kind) block.toolKind = toolCall.kind;
  if (typeof toolCall.rawKind === "string" && toolCall.rawKind) block.rawKind = toolCall.rawKind;
  if (typeof toolCall.target === "string" && toolCall.target) block.target = toolCall.target;
  if (Array.isArray(toolCall.locations) && toolCall.locations.length) block.locations = toolCall.locations;
  return block;
}

function restoreToolResultMeta(toolBlock, message) {
  if (!toolBlock || !message) return;
  const details = (message.details && typeof message.details === "object") ? message.details : null;
  if (message.args && typeof message.args === "object" && Object.keys(message.args).length) {
    toolBlock.args = toolBlock.args && typeof toolBlock.args === "object"
      ? { ...toolBlock.args, ...message.args }
      : { ...message.args };
  }
  const title = message.title || details?.title;
  if (typeof title === "string" && title) toolBlock.title = title;
  const toolKind = message.toolKind || message.kind || details?.toolKind || details?.kind;
  if (typeof toolKind === "string" && toolKind) toolBlock.toolKind = toolKind;
  const rawKind = message.rawKind || details?.rawKind;
  if (typeof rawKind === "string" && rawKind) toolBlock.rawKind = rawKind;
  const target = message.target || details?.target;
  if (typeof target === "string" && target) toolBlock.target = target;
  const acpStatus = message.acpStatus || message.status || details?.acpStatus;
  if (typeof acpStatus === "string" && acpStatus) toolBlock.acpStatus = acpStatus;
  const locations = Array.isArray(message.locations) && message.locations.length
    ? message.locations
    : (Array.isArray(details?.locations) && details.locations.length ? details.locations : null);
  if (locations) toolBlock.locations = locations;

  const exitCode = message.exitCode ?? message.exit_code ?? details?.exitCode ?? details?.exit_code;
  if (exitCode != null) toolBlock.exitCode = exitCode;

  const endedAt = typeof timestampMs === "function" ? timestampMs(message.timestamp) : null;
  const rawDurationMs = Number.isFinite(message.durationMs)
    ? message.durationMs
    : Number.isFinite(details?.durationMs) ? details.durationMs : null;
  const rawDurationSec = Number.isFinite(message.duration)
    ? message.duration
    : Number.isFinite(details?.duration) ? details.duration : null;
  if (rawDurationMs != null && rawDurationMs >= 0) {
    toolBlock.duration = rawDurationMs / 1000;
  } else if (rawDurationSec != null && rawDurationSec >= 0) {
    toolBlock.duration = rawDurationSec;
  } else if (endedAt != null && Number.isFinite(toolBlock.startedAt) && endedAt >= toolBlock.startedAt) {
    toolBlock.duration = (endedAt - toolBlock.startedAt) / 1000;
  }
}

function isAcpQuietThinkingSession() {
  if (typeof isAcpThinkingSuppressed === "function") return isAcpThinkingSuppressed();
  return typeof state !== "undefined" && (state.session?.backend === "antigravity-acp" || state.session?.model?.provider === "antigravity-acp");
}

/** 只有思考的消息也要留下：思考行本身就是会话里可见的一步操作（ACP 静默思考内核除外）。 */
function messageHasThinking(message) {
  if (isAcpQuietThinkingSession()) return false;
  const content = message && message.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (!part || part.type !== "thinking" || part.redacted) return false;
    const raw = String(part.thinking || "");
    const cleaned = typeof PiThinkingFilter !== "undefined" && typeof PiThinkingFilter.stripDcpTags === "function"
      ? PiThinkingFilter.stripDcpTags(raw)
      : raw;
    return !!cleaned.trim();
  });
}

function messageHasStructuredContent(message) {
  const parts = Array.isArray(message && message.content) ? message.content : [];
  return parts.some((p) => p && (p.type === "widget" || p.type === "source" || (p.type === "image" && chatImagePayload(p))));
}

function assistantMessageVisible(message, { hasVisibleProse }) {
  return hasVisibleProse || messageHasThinking(message) || ["error", "aborted"].includes(message.stopReason) || messageHasStructuredContent(message);
}

/**
 * 只有可见正文、错误/中断或结构化媒体内容才是工具批次的展示边界；
 * 纯思考（thinking-only）或被抑制的空助手消息不拆断连续探索工具调用。
 */
function assistantClosesActivityGroup(message, { hasVisibleProse }) {
  return !!hasVisibleProse || ["error", "aborted"].includes(message?.stopReason) || messageHasStructuredContent(message);
}

/** 空响应没有可删的块；只移除紧邻的中间错误，不能越过工具删掉正常说明。 */
function removeRetryError(blocks) {
  const block = blocks.at(-1);
  if (block?.kind !== "assistant" || block.stopReason !== "error") return null;
  blocks.pop();
  pendingRenders.delete(block);
  block.el?.remove();
  if (state.currentAssistant === block) state.currentAssistant = null;
  return block;
}

function createBlocksFromMessages(messages, options = {}) {
  const blocks = [];
  const toolBlocks = new Map();
  let activityGroup = null;
  // 按用户消息切段：每轮（提问 → 最终回答）的耗时/成本统计块锚在该轮用户消息之后，
  // 与实时路径的 runStats 位置一致（历史块以消息时间戳直接定格）
  let turn = null;
  const makeTurn = (startTs, anchorBlock, userBlock) => ({
    cost: 0,
    startTs: startTs || null,
    lastTs: null,
    hasAssistant: false,
    hadTools: false,
    firstTokenMs: null,
    llmDurationMs: 0,
    lastStepTokPerSec: null,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    anchorBlock,
    userBlock,
    lastStopReason: null,
    sources: [],
    lastProseAssistant: null,
  });
  const ensureActivityGroup = (startedAt) => {
    if (activityGroup) return activityGroup;
    activityGroup = createActivityGroup(startedAt);
    blocks.push(activityGroup);
    if (turn && !turn.anchorBlock) turn.anchorBlock = activityGroup;
    return activityGroup;
  };
  const flushTurn = (historical) => {
    if (!turn || !turn.hasAssistant || !turn.anchorBlock) return;
    if (options.partialStart && !turn.userBlock) return;
    // 历史回放时把该轮工具提取出的已登记来源挂到本轮最终可见助手块上（只读还原，不触发任何工具或请求）。
    if (turn.sources && turn.sources.length && turn.lastProseAssistant && window.PiChatSources) {
      turn.lastProseAssistant.sources = PiChatSources.mergeSourceList([
        ...(turn.lastProseAssistant.sources || []),
        ...turn.sources,
      ]);
    }
    const statsBlock = {
      id: nextBlockId(),
      kind: "runStats",
      startedAt: turn.startTs || turn.lastTs || Date.now(),
      cost: turn.cost,
      endedAt: turn.lastTs || turn.startTs || Date.now(),
      finalized: true,
      hasTools: !!turn.hadTools,
      aborted: turn.lastStopReason === "aborted",
      error: turn.lastStopReason === "error",
    };
    if (turn.firstTokenMs != null) statsBlock.firstTokenMs = turn.firstTokenMs;
    if (turn.llmDurationMs > 0) {
      statsBlock.llmDurationMs = turn.llmDurationMs;
      statsBlock.durationMs = turn.llmDurationMs;
    }
    if (turn.lastStepTokPerSec != null) statsBlock.tokPerSec = turn.lastStepTokPerSec;
    if (turn.inputTokens > 0) statsBlock.inputTokens = turn.inputTokens;
    if (turn.outputTokens > 0) statsBlock.outputTokens = turn.outputTokens;
    if (turn.totalTokens > 0) statsBlock.totalTokens = turn.totalTokens;
    blocks.splice(blocks.indexOf(turn.anchorBlock) + 1, 0, statsBlock);
    if (turn.userBlock) decorateCompletedTurnBlocks(blocks, turn.userBlock, { historical, isStreaming: !!options.isStreaming });
  };
  const historyMessages = messages || [];
  for (let messageIndex = 0; messageIndex < historyMessages.length; messageIndex++) {
    const message = historyMessages[messageIndex];
    const previousMessage = messageIndex > 0 ? historyMessages[messageIndex - 1] : null;
    if (!message || !message.role) continue;
    // 同轮自动修正留下的隐藏消息：记下被重写的界面，重建后它们照样折叠，新界面在下方
    if (message.role === "custom" && message.customType === "pi-desktop-genui-autofix") window.GenUI?.markAutofix(message.details && message.details.hashes);
    if (message.role === "system" || (message.role === "custom" && message.display === false)) continue;

    if (message.role === "user") {
      const rawText = messageText(message).trim();
      if (isAutoContinueMessage(rawText)) {
        removeRetryError(blocks);
        continue;
      }
      const parsed = parseUserMessage(rawText);
      const text = parsed.text;
      const images = messageImages(message);
      if (!text && !images.length && !parsed.databaseReferences.length && !parsed.contextReferences.length) continue;
      flushTurn(true);
      activityGroup = null;
      const userBlock = {
        id: nextBlockId(), kind: "user", text, rawText, images,
        databaseRefs: parsed.databaseReferences, contextRefs: parsed.contextReferences,
        entryId: message.__historyEntryId || null,
        ts: message.timestamp || null,
      };
      blocks.push(userBlock);
      turn = makeTurn(message.timestamp, userBlock, userBlock);
      continue;
    }

    if (message.role === "assistant") {
      // Pi 的内部重试不会写入用户消息：两个相邻 assistant 中，前一个 error
      // 就是已经被下一次尝试取代的传输层中间失败。最后一次失败没有后继，仍保留。
      if (previousMessage && previousMessage.role === "assistant" && previousMessage.stopReason === "error") {
        removeRetryError(blocks);
      }
      const hasVisibleProse = !!PiThinkingFilter.visibleMessageText(message).trim();
      const visible = assistantMessageVisible(message, { hasVisibleProse });
      const closesActivity = assistantClosesActivityGroup(message, { hasVisibleProse });
      // GPT/Codex 常按“阶段说明 -> 工具批次 -> 下一段说明”输出。只有可见正文/终态/媒体
      // 才是展示边界；纯思考或纯 toolCall 消息继续并入上一批，避免拆碎连续探索调用。
      if (closesActivity) {
        if (activityGroup) activityGroup.closed = true;
        activityGroup = null;
      }
      // 活动批次仍处于打开态时出现的纯思考过渡消息并入当前批次，避免落到后续 edit/bash 工具之后形成错位孤立「已思考」。
      const absorbedIntoActivity = !!(visible && !closesActivity && activityGroup);
      if (absorbedIntoActivity) {
        const thinkingNote = (message.content || [])
          .filter((part) => part && part.type === "thinking" && !part.redacted && String(part.thinking || "").trim())
          .map((part) => String(part.thinking || "").trim())
          .join("\n\n");
        if (thinkingNote) (activityGroup.absorbedThinking ||= []).push(thinkingNote);
      }
      const stepFirstTokenMs = Number.isFinite(message.acpTiming?.firstTokenMs)
        ? message.acpTiming.firstTokenMs
        : Number.isFinite(message.firstTokenMs) ? message.firstTokenMs : null;
      const stepStartTs = typeof timestampMs === "function" ? timestampMs(message.timestamp) : null;
      const stepEndTs = typeof timestampMs === "function" ? timestampMs(message.__historyEndedAt) : null;
      const stepDurationMs = Number.isFinite(message.acpTiming?.totalDurationMs)
        ? message.acpTiming.totalDurationMs
        : Number.isFinite(message.totalDurationMs)
          ? message.totalDurationMs
          : (stepStartTs != null && stepEndTs != null && stepEndTs >= stepStartTs ? stepEndTs - stepStartTs : null);
      const block = visible && !absorbedIntoActivity
        ? {
            id: nextBlockId(),
            kind: "assistant",
            message,
            streaming: false,
            stopReason: message.stopReason,
            usage: message.usage,
            ...(stepFirstTokenMs != null ? { firstTokenMs: stepFirstTokenMs } : {}),
            ...(stepDurationMs != null ? { durationMs: stepDurationMs } : {}),
          }
        : null;
      let stepTelemetry = null;
      if (typeof window !== "undefined" && window.PiRunMetrics && typeof PiRunMetrics.getTurnTelemetry === "function") {
        const probe = block || {
          kind: "assistant",
          message,
          usage: message.usage,
          ...(stepFirstTokenMs != null ? { firstTokenMs: stepFirstTokenMs } : {}),
          ...(stepDurationMs != null ? { durationMs: stepDurationMs } : {}),
        };
        stepTelemetry = PiRunMetrics.getTurnTelemetry(probe);
        if (block && stepTelemetry) block.runStats = stepTelemetry;
      }
      if (block) blocks.push(block);
      // 累计本轮成本、遥测与起止时间；切段时把统计块锚回该轮开头（用户消息之后）
      if (!turn) turn = makeTurn(message.timestamp, block, null);
      if (!turn.anchorBlock && block) turn.anchorBlock = block;
      if (hasVisibleProse) turn.lastProseAssistant = block;
      turn.hasAssistant = true;
      turn.lastStopReason = message.stopReason || null;
      if (stepFirstTokenMs != null && turn.firstTokenMs == null) turn.firstTokenMs = stepFirstTokenMs;
      if (stepDurationMs != null && stepDurationMs > 0) turn.llmDurationMs += stepDurationMs;
      if (stepTelemetry) {
        if (stepTelemetry.tokPerSec != null) turn.lastStepTokPerSec = stepTelemetry.tokPerSec;
        if (stepTelemetry.inputTokens != null) turn.inputTokens += stepTelemetry.inputTokens;
        if (stepTelemetry.outputTokens != null) turn.outputTokens += stepTelemetry.outputTokens;
        if (stepTelemetry.totalTokens != null) turn.totalTokens += stepTelemetry.totalTokens;
      }
      if (message.__historyEndedAt != null || message.timestamp) turn.lastTs = message.__historyEndedAt ?? message.timestamp;
      const total = message.usage && message.usage.cost && message.usage.cost.total;
      if (total) turn.cost += total;
      for (const part of message.content || []) {
        if (part?.type !== "toolCall") continue;
        turn.hadTools = true;
        const toolBlock = toolBlockFromCall(part, message.timestamp);
        if (isPlanCardBlock(toolBlock)) {
          // 方案卡片单独一块；之后的工具调用另起一批
          if (activityGroup) activityGroup.closed = true;
          activityGroup = null;
          blocks.push(toolBlock);
        } else {
          attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, { startedAt: message.timestamp });
        }
        if (toolBlock.toolCallId) toolBlocks.set(toolBlock.toolCallId, toolBlock);
      }
      continue;
    }

    if (message.role === "toolResult") {
      if (turn) turn.hadTools = true;
      let toolBlock = toolBlocks.get(message.toolCallId);
      if (!toolBlock) {
        toolBlock = {
          id: nextBlockId(),
          kind: "tool",
          toolCallId: message.toolCallId,
          name: message.toolName || "tool",
          args: message.args && typeof message.args === "object" ? { ...message.args } : {},
          status: "done",
          output: "",
          details: null,
        };
        attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, { startedAt: message.timestamp });
        if (message.toolCallId) toolBlocks.set(message.toolCallId, toolBlock);
      }
      toolBlock.output = resultText(message);
      toolBlock.images = resultImages(message);
      toolBlock.details = message.details || null;
      toolBlock.status = message.isError || (toolBlock.details && toolBlock.details.error) ? "error" : "done";
      restoreToolResultMeta(toolBlock, message);
      toolBlock.cancelled = !!(message.cancelled || (toolBlock.details && toolBlock.details.cancelled));
      toolBlock.outputLineCount = message.__outputLineCount || 0;
      toolBlock.lazyEntryId = message.__historyEntryId || null;
      if (window.IntelligentUI) IntelligentUI.replay(blocks, toolBlock);
      if (window.PiChatSources && turn) {
        const extracted = PiChatSources.extractFromToolBlock(toolBlock);
        if (extracted.length) {
          PiChatSources.sessionRegistry.register(extracted);
          turn.sources.push(...extracted);
        }
      }
      restoreNestedCalls(toolBlock, message.nestedCalls);
      if (turn) turn.cost += message.usage?.cost?.total || 0;
      const endedAt = timestampMs(message.timestamp);
      if (endedAt != null && toolBlock.group && (toolBlock.group.endedAt == null || endedAt > toolBlock.group.endedAt)) toolBlock.group.endedAt = endedAt;
      continue;
    }

    if (message.role === "bashExecution") {
      if (turn) turn.hadTools = true;
      const failed = !!message.cancelled || (message.exitCode != null && message.exitCode !== 0);
      const toolBlock = {
        id: nextBlockId(),
        kind: "tool",
        name: "bash",
        args: { command: message.command || "" },
        status: failed ? "error" : "done",
        output: message.output || "",
        outputLineCount: message.__outputLineCount || (message.output ? message.output.split("\n").length : 0),
        lazyEntryId: message.__historyEntryId || null,
        exitCode: message.exitCode,
        cancelled: !!message.cancelled,
        truncated: !!message.truncated,
        fullOutputPath: message.fullOutputPath || null,
        details: null,
      };
      if (Number.isFinite(message.durationMs) && message.durationMs >= 0) toolBlock.duration = message.durationMs / 1000;
      else if (Number.isFinite(message.duration) && message.duration >= 0) toolBlock.duration = message.duration;
      attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, {
        startedAt: message.timestamp,
        endedAt: message.timestamp,
      });
      continue;
    }

    if (message.role === "compactionSummary" || message.role === "branchSummary") {
      const text = typeof message.summary === "string" ? message.summary.trim() : "";
      if (text) {
        blocks.push({
          id: nextBlockId(),
          kind: "summary",
          text,
          summaryType: message.role === "branchSummary" ? "branch" : "compaction",
          expanded: false,
        });
      }
      continue;
    }

    // 扩展 / 自定义消息
    const text = messageText(message).trim();
    if (text) blocks.push({ id: nextBlockId(), kind: "notice", text, level: "" });
  }
  if (!options.partialEnd) flushTurn(!!options.historical);
  for (const block of blocks) {
    if (block.kind === "activity" && block !== activityGroup) block.closed = true;
  }
  if (activityGroup && !options.isStreaming && !options.partialEnd) activityGroup.closed = true;
  // 重开运行中会话时，只有尾部尚未关闭的活动批次保持 live 展示态，绝不把已结束的旧批次重新标成运行中。
  if (options.isStreaming && activityGroup && !activityGroup.closed) {
    activityGroup.presentationLive = true;
  }
  return { blocks, toolBlocks, lastActivityGroup: activityGroup };
}

/** @param {object[]} messages 当前首屏消息；替换聊天块状态。 */
function buildBlocksFromMessages(messages, options) {
  clearChat();
  const built = createBlocksFromMessages(messages, options);
  state.blocks = built.blocks;
  state.toolBlocks = built.toolBlocks;
  state.currentActivityGroup = built.lastActivityGroup;
  replayTodoFromMessages(messages, { reset: true });
}

function cloneLiveAssistantMessage(message) {
  if (!message || typeof message !== "object") return null;
  const content = Array.isArray(message.content)
    ? message.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      return {
        ...part,
        ...(part.arguments && typeof part.arguments === "object" ? { arguments: { ...part.arguments } } : {}),
      };
    })
    : [];
  return { ...message, role: "assistant", content };
}

function isLiveAssistantAtTail(assistantMessage) {
  if (!assistantMessage || !Array.isArray(state.blocks) || !state.blocks.length) return false;
  const lastUserIdx = state.blocks.findLastIndex((block) => block && block.kind === "user");
  const tail = state.blocks.slice(lastUserIdx + 1);
  const lastAssistant = tail.findLast((block) => block && block.kind === "assistant");
  if (!lastAssistant || !lastAssistant.message || lastAssistant.streaming) return false;
  if (Number.isFinite(assistantMessage.timestamp) && Number.isFinite(lastAssistant.message.timestamp)
      && lastAssistant.message.timestamp >= assistantMessage.timestamp) {
    return true;
  }
  return JSON.stringify(lastAssistant.message.content || []) === JSON.stringify(assistantMessage.content || []);
}

function mergeStreamingText(snapshotText, existingText, isDeltaShell) {
  const snap = typeof snapshotText === "string" ? snapshotText : "";
  const cur = typeof existingText === "string" ? existingText : "";
  if (!cur) return snap;
  if (!snap) return cur;
  if (cur.startsWith(snap)) return cur;
  if (snap.endsWith(cur) || snap.startsWith(cur)) return snap;
  if (!isDeltaShell) return snap.length > cur.length ? snap : cur;
  // Delta shell missed message_start and only accumulated post-attach suffix chunks.
  // Align the longest suffix of snapshot matching a prefix of cur so neither prefix nor post-snapshot deltas are lost.
  const maxOverlap = Math.min(snap.length, cur.length);
  for (let len = maxOverlap; len > 0; len--) {
    if (snap.endsWith(cur.slice(0, len))) return snap + cur.slice(len);
  }
  return snap + cur;
}

function mergeLiveAssistantMessage(existingMsg, snapshotMsg) {
  if (!existingMsg || typeof existingMsg !== "object") return snapshotMsg;
  if (!snapshotMsg || typeof snapshotMsg !== "object") return existingMsg;
  const isDeltaShell = !Number.isFinite(existingMsg.timestamp);
  const curContent = Array.isArray(existingMsg.content) ? existingMsg.content : [];
  const snapContent = Array.isArray(snapshotMsg.content) ? snapshotMsg.content : [];
  const maxLen = Math.max(curContent.length, snapContent.length);
  const mergedContent = [];
  for (let i = 0; i < maxLen; i++) {
    const curPart = curContent[i];
    const snapPart = snapContent[i];
    if (!curPart) {
      mergedContent[i] = snapPart;
    } else if (!snapPart) {
      mergedContent[i] = curPart;
    } else if (snapPart.type === "text" && curPart.type === "text") {
      mergedContent[i] = { ...snapPart, ...curPart, text: mergeStreamingText(snapPart.text, curPart.text, isDeltaShell) };
    } else if (snapPart.type === "thinking" && curPart.type === "thinking") {
      mergedContent[i] = { ...snapPart, ...curPart, thinking: mergeStreamingText(snapPart.thinking, curPart.thinking, isDeltaShell) };
    } else if (snapPart.type === "toolCall" && curPart.type === "toolCall") {
      const curArgs = curPart.arguments && typeof curPart.arguments === "object" ? curPart.arguments : {};
      const snapArgs = snapPart.arguments && typeof snapPart.arguments === "object" ? snapPart.arguments : {};
      mergedContent[i] = {
        ...snapPart,
        ...curPart,
        arguments: Object.keys(curArgs).length ? curArgs : snapArgs,
      };
    } else {
      mergedContent[i] = curPart;
    }
  }
  return {
    ...snapshotMsg,
    ...existingMsg,
    ...(Number.isFinite(existingMsg.timestamp)
      ? { timestamp: existingMsg.timestamp }
      : Number.isFinite(snapshotMsg.timestamp) ? { timestamp: snapshotMsg.timestamp } : {}),
    role: "assistant",
    content: mergedContent,
  };
}

/**
 * 中途切入正在运行的会话（如手机端发起的 Antigravity ACP 轮次）：
 * 把主进程快照中的进行中助手消息与运行中工具恢复到当前视图，
 * 后续增量 message_update / tool_execution_update / tool_execution_end / message_end 无缝衔接。
 */
function hydrateLiveTurn(liveTurn, { runId = null } = {}) {
  if (!liveTurn || typeof liveTurn !== "object") return;
  const assistantMessage = cloneLiveAssistantMessage(liveTurn.assistantMessage);
  let hydratedAny = false;

  if (assistantMessage && !isLiveAssistantAtTail(assistantMessage)) {
    const hasVisibleProse = typeof PiThinkingFilter !== "undefined" && PiThinkingFilter?.visibleMessageText
      ? !!PiThinkingFilter.visibleMessageText(assistantMessage).trim()
      : assistantMessage.content.some((part) => part && part.type === "text" && String(part.text || "").trim());
    const closesActivity = typeof assistantClosesActivityGroup === "function"
      ? assistantClosesActivityGroup(assistantMessage, { hasVisibleProse })
      : !!hasVisibleProse;
    if (!state.currentAssistant) {
      if (typeof removePendingAssistantBlock === "function") removePendingAssistantBlock();
      if (closesActivity && typeof closeCurrentActivityGroup === "function") {
        closeCurrentActivityGroup();
      }
      const block = typeof newAssistantBlock === "function"
        ? newAssistantBlock(assistantMessage, true)
        : { kind: "assistant", message: assistantMessage, streaming: true };
      block.runId = runId || state.request?.runId || null;
      block.status = "streaming";
      block.hasVisibleProse = hasVisibleProse;
      if (closesActivity) block.activityBoundaryApplied = true;
      state.currentAssistant = block;
      appendBlock(block);
      hydratedAny = true;
    } else if (!state.currentAssistant.frozen) {
      const merged = mergeLiveAssistantMessage(state.currentAssistant.message, assistantMessage);
      const changed = JSON.stringify(merged.content || []) !== JSON.stringify(state.currentAssistant.message?.content || [])
        || merged.timestamp !== state.currentAssistant.message?.timestamp;
      if (changed) {
        state.currentAssistant.message = merged;
        const mergedVisibleProse = typeof PiThinkingFilter !== "undefined" && PiThinkingFilter?.visibleMessageText
          ? !!PiThinkingFilter.visibleMessageText(merged).trim()
          : hasVisibleProse;
        if (mergedVisibleProse) state.currentAssistant.hasVisibleProse = true;
        rerenderBlock(state.currentAssistant);
        hydratedAny = true;
      }
    }
  }

  const activeTools = Array.isArray(liveTurn.activeTools) ? liveTurn.activeTools : [];
  if (activeTools.length && typeof removePendingAssistantBlock === "function") {
    removePendingAssistantBlock();
  }
  for (const tool of activeTools) {
    if (!tool || typeof tool !== "object") continue;
    const toolCallId = tool.toolCallId || tool.id;
    if (!toolCallId) continue;
    let block = state.toolBlocks.get(toolCallId);
    if (block && (block.status === "done" || block.status === "error")) continue;
    const toolName = tool.toolName || tool.name || "tool";
    const args = (tool.args && typeof tool.args === "object" ? { ...tool.args }
      : (tool.arguments && typeof tool.arguments === "object" ? { ...tool.arguments } : {}));
    const partialOutput = tool.partialResult != null && typeof resultText === "function"
      ? resultText(tool.partialResult)
      : (typeof tool.partialResult === "string" ? tool.partialResult : "");
    const partialDetails = (tool.partialResult && typeof tool.partialResult === "object" && tool.partialResult.details) || null;
    const startedAt = Number.isFinite(tool.startedAt) ? tool.startedAt : Date.now();
    if (!block) {
      block = {
        id: typeof nextBlockId === "function" ? nextBlockId() : undefined,
        kind: "tool",
        toolCallId,
        name: toolName,
        args,
        status: "running",
        startedAt,
        lastActivityAt: Date.now(),
        duration: null,
        output: partialOutput,
        details: partialDetails,
        streaming: false,
      };
      if (typeof tool.title === "string" && tool.title) block.title = tool.title;
      if (typeof tool.toolKind === "string" && tool.toolKind) block.toolKind = tool.toolKind;
      else if (typeof tool.kind === "string" && tool.kind) block.toolKind = tool.kind;
      if (typeof tool.rawKind === "string" && tool.rawKind) block.rawKind = tool.rawKind;
      if (typeof tool.target === "string" && tool.target) block.target = tool.target;
      if (typeof tool.status === "string" && tool.status) block.acpStatus = tool.status;
      if (Array.isArray(tool.locations) && tool.locations.length) block.locations = tool.locations;
      if (tool.exitCode != null) block.exitCode = tool.exitCode;
      state.toolBlocks.set(toolCallId, block);
      if (typeof isPlanCardBlock === "function" && isPlanCardBlock(block)) {
        if (typeof closeCurrentActivityGroup === "function") closeCurrentActivityGroup();
        appendBlock(block);
      } else if (typeof appendToolBlock === "function") {
        appendToolBlock(block, { startedAt });
      } else {
        appendBlock(block);
      }
      hydratedAny = true;
    } else {
      if (block.status === "waiting") block.status = "running";
      if (!block.startedAt) block.startedAt = startedAt;
      if (partialOutput && !block.output) block.output = partialOutput;
      if (partialDetails && !block.details) block.details = partialDetails;
      if (typeof tool.title === "string" && tool.title) block.title = tool.title;
      if (typeof tool.toolKind === "string" && tool.toolKind) block.toolKind = tool.toolKind;
      else if (typeof tool.kind === "string" && tool.kind) block.toolKind = tool.kind;
      if (typeof tool.rawKind === "string" && tool.rawKind) block.rawKind = tool.rawKind;
      if (typeof tool.target === "string" && tool.target) block.target = tool.target;
      if (typeof tool.status === "string" && tool.status) block.acpStatus = tool.status;
      if (Array.isArray(tool.locations) && tool.locations.length) block.locations = tool.locations;
      if (tool.exitCode != null) block.exitCode = tool.exitCode;
      rerenderBlock(block, { scroll: false });
      hydratedAny = true;
    }
    if (typeof liveToolCalls !== "undefined" && liveToolCalls?.add) liveToolCalls.add(toolCallId);
  }

  if (Array.isArray(liveTurn.plan)) {
    state.acpPlan = liveTurn.plan;
    if (typeof window !== "undefined" && typeof window.applyAcpPlanUpdate === "function") {
      window.applyAcpPlanUpdate(liveTurn.plan);
    }
  }
  if (hydratedAny) {
    state.activeMsgCount = Math.max(state.activeMsgCount || 0, 1);
    if (typeof updateRunIndicator === "function") updateRunIndicator();
  }
}
