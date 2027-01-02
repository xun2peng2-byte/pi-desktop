"use strict";

// ---------------------------------------------------------------------------
// 会话数据加载
// ---------------------------------------------------------------------------

let gitButtonRefreshSeq = 0;
let lastGitButtonCwd = null;

/** 用户已经能看到这个会话了（切换 / 打开 / 切回前台）：对应通知立即算已读，不用再点一次铃铛。 */
function syncNotificationSeen(file) {
  NotificationCenter.markSessionSeen(file);
}

function messageContentSig(content) {
  if (typeof content === "string") return `s:${content.length}`;
  if (!Array.isArray(content)) return "e";
  let out = `a:${content.length}`;
  for (let i = 0; i < content.length; i++) {
    const p = content[i];
    if (!p) continue;
    if (p.type === "text") out += `:t${(p.text || "").length}`;
    else if (p.type === "thinking") out += `:h${(p.thinking || "").length}`;
    else if (p.type === "toolCall") out += `:c${p.id || ""}`;
    else out += `:${p.type || ""}`;
  }
  return out;
}

function messagesStructurallyEqual(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    if (!a || !b) return false;
    if (a.role !== b.role || a.timestamp !== b.timestamp || a.__historyEntryId !== b.__historyEntryId ||
        a.toolCallId !== b.toolCallId || a.stopReason !== b.stopReason || a.isError !== b.isError) {
      return false;
    }
    if (messageContentSig(a.content) !== messageContentSig(b.content)) return false;
  }
  return true;
}

function historyPageMatchesBundle(page, data) {
  const history = data && data.history;
  if (!page || !history) return false;
  if (page.revision && history.revision) return page.revision === history.revision;
  if (!!page.partialStart !== !!history.partialStart || !!page.partialEnd !== !!history.partialEnd) return false;
  if (Number.isFinite(page.total) && Number.isFinite(history.total) && page.total !== history.total) return false;
  return messagesStructurallyEqual(page.messages || [], data.messages || []);
}

async function refreshGitButton(status) {
  const seq = ++gitButtonRefreshSeq;
  const targetCwd = state.cwd || null;
  const result = status || await api.gitProjStatus();
  if (seq !== gitButtonRefreshSeq) return;
  lastGitButtonCwd = targetCwd;
  const label = document.getElementById("btn-git-label");
  if (!label) return;
  const count = document.getElementById("btn-git-count");
  els.btnGit.hidden = !!(result && result.notRepo); // 不是仓库时没有分支可显示，入口留给左栏 Git
  if (!result || !result.ok) {
    count.hidden = true;
    label.textContent = "Git";
    PiTooltip.setText(els.btnGit, "Git 管理（当前项目不是 git 仓库）");
    els.btnGit.setAttribute("aria-label", "Git 管理（当前项目不是 git 仓库）");
    return;
  }
  const branch = result.branch || "Git";
  const sync = [result.behind > 0 ? `↓${result.behind}` : "", result.ahead > 0 ? `↑${result.ahead}` : ""].filter(Boolean).join(" ");
  label.textContent = branch;
  const changed = new Set([...result.staged, ...result.unstaged, ...result.conflicts].map((entry) => entry.path).concat(result.untracked)).size;
  count.hidden = changed === 0;
  count.textContent = changed > 99 ? "99+" : String(changed);
  const tip = `当前项目 Git（${branch}${sync ? " " + sync : ""}${changed ? ` · ${changed} 个文件有改动` : ""}）`;
  PiTooltip.setText(els.btnGit, tip);
  els.btnGit.setAttribute("aria-label", PiPlatform.shortcutText(tip));
}

function syncDocumentChatKernel(session = state.session) {
  if (typeof document === "undefined" || !document.documentElement) return;
  const kernel = typeof activeKernel === "function"
    ? activeKernel()
    : (session?.backend || (session?.model?.provider === "antigravity-acp" ? "antigravity-acp" : session?.model?.provider === "codex-app-server" ? "codex" : "pi"));
  if (kernel) document.documentElement.dataset.chatKernel = kernel;
}

function applyConnectData(data, { retainConversation = false, adoptDraft = false } = {}) {
  const previousFile = state.activeFile;
  const adoptPending = adoptDraft
    || (state.projectConnecting && !state.activeFile)
    || (state.sessionPreparing && !!state.activeFile?.startsWith("ephemeral-ui-new-"));
  if (data.state && data.integration) data.state.integration = data.integration;
  state.connected = true;
  state.projectConnecting = false;
  state.sessionPreparing = false;
  // 跨项目加载会话（如点击其他项目的置顶会话）→ 跟随会话所属项目
  if (data.cwd && data.cwd !== state.cwd) {
    state.cwd = data.cwd;
    renderSessionList();
  }
  state.session = data.state;
  syncDocumentChatKernel(state.session);
  if (data.kernels) state.kernels = data.kernels;
  state.activeFile = (data.state && data.state.sessionFile) || null;
  if (adoptPending) window.SideChat?.adopt(composerOwner?.key);
  syncNotificationSeen(state.activeFile);
  if (data.state && data.state.model && data.state.model.id) {
    const emptySession = !((data.messages && data.messages.length) || (data.history && data.history.total));
    if (!state.preferredModel || emptySession) state.preferredModel = data.state.model;
  }
  if (data.state && typeof data.state.thinkingLevel === "string" && data.state.thinkingLevel) {
    const emptySession = !((data.messages && data.messages.length) || (data.history && data.history.total));
    if (!state.preferredThinkingLevel || emptySession) state.preferredThinkingLevel = data.state.thinkingLevel;
  }
  const history = data.history || {
    cursor: 0,
    hasMore: false,
    total: (data.messages || []).length,
    remaining: 0,
  };
  state.activeMsgCount = history.total;
  state.history = { ...history, loading: false };
  state.models = data.models || [];
  state.providerNames = data.providerNames || {};
  state.providerMeta = data.providerMeta || {};
  state.thinkingLevels = data.thinkingLevels || ["off"];
  state.commands = data.commands || [];
  refreshContextReferencePopup();
  state.stats = null;
  state.contextBreakdown = null;
  if (data.stats) state.stats = data.stats;
  const connectedStreaming = !!(data.state && data.state.isStreaming);
  state.backgroundTasks = data.backgroundTasks || [];
  state.runLastActivityAt = Date.now();
  // 若用户在会话尚在冷启动/新建时已同步提交并挂载乐观气泡，随真实 sessionFile 原地保留不清空。
  const rekeyedOptimistic = adoptPending && !(data.messages && data.messages.length)
    && typeof rekeyOptimisticTurn === "function"
    && rekeyOptimisticTurn(previousFile, state.activeFile);
  const effectiveRetain = retainConversation || rekeyedOptimistic;
  const preservePreparingSend = !connectedStreaming && (state.sendPreparing || rekeyedOptimistic ||
    (previousFile === state.activeFile && state.request?.status === "sending"));
  if (!preservePreparingSend) {
    setRequestStatus(connectedStreaming ? "streaming" : "idle", { runId: data.runId || null, clientMessageId: null, error: null });
  }
  const runDetail = state.activeFile
    ? (typeof findRunDetail === "function" ? findRunDetail(state.activeFile) : state.runDetails?.get?.(state.activeFile))
    : null;
  const resolvedPhase = connectedStreaming
    ? (data.liveTurn?.phase || runDetail?.phase || "thinking")
    : preservePreparingSend
      ? (state.runPhase || "sending")
      : null;
  setStreaming(connectedStreaming);
  queueState().running = connectedStreaming;
  if (runDetail?.startedAt) setRunPhase(resolvedPhase, { startedAt: runDetail.startedAt });
  else setRunPhase(resolvedPhase);
  setStatusEntry("compaction", null);
  setStatusEntry("retry", null);
  state.queue = { steering: [], followUp: [] };
  // 新会话首跑期间队列挂在 "__pending__" 下：会话文件生成后迁移过去
  const pendingQ = state.sendQueues.get("__pending__");
  if (state.activeFile && pendingQ && pendingQ.items.length) {
    const qs = queueState();
    if (!qs.items.length) {
      qs.items = pendingQ.items;
      qs.paused = pendingQ.paused;
      state.sendQueues.delete("__pending__");
    }
  }
  pruneEmptySendQueues();
  renderQueueChips();
  if (!effectiveRetain) {
    resetTurnNavigator();
    const restoredHot = !connectedStreaming && typeof tryRestoreHotSession === "function"
      && tryRestoreHotSession(state.activeFile, state.history);
    if (!restoredHot) {
      buildBlocksFromMessages(data.messages || [], { ...history, isStreaming: connectedStreaming });
      rebuildChat();
    }
    if (connectedStreaming && data.liveTurn && typeof hydrateLiveTurn === "function") {
      hydrateLiveTurn(data.liveTurn, { runId: data.runId || null });
    }
    resetSessionFileChanges();
    // 识别中的会话切走再切回：本地预渲染块在重建后恢复显示
    restorePendingVisionBlocks();
  } else {
    if (connectedStreaming && data.liveTurn && typeof hydrateLiveTurn === "function") {
      hydrateLiveTurn(data.liveTurn, { runId: data.runId || null });
    }
    if (typeof rebindSessionFileChanges === "function") {
      rebindSessionFileChanges(state.activeFile);
    }
  }
  if (connectedStreaming && Array.isArray(data.liveTurn?.plan)) {
    state.acpPlan = data.liveTurn.plan;
    if (typeof window !== "undefined" && typeof window.applyAcpPlanUpdate === "function") {
      window.applyAcpPlanUpdate(data.liveTurn.plan);
    }
  } else if (!effectiveRetain && previousFile !== state.activeFile) {
    state.acpPlan = [];
    if (typeof window !== "undefined" && typeof window.applyAcpPlanUpdate === "function") {
      window.applyAcpPlanUpdate([]);
    }
  }
  // 块与 stats 都就绪后仅计算一次运行指标与上下文提醒，避免同一次连接重复遍历 state.blocks。
  refreshRunMetrics();
  if (data.stats && typeof maybeWarnContextUsage === "function" && typeof contextPercentOf === "function") {
    maybeWarnContextUsage(contextPercentOf(state.stats));
  }
  if (effectiveRetain && readingRestore) restoreChatPosition(readingRestore);
  adoptLiveRunStats(); // 重挂到正在运行的会话：接管最后一轮的统计块继续实时跳动
  loadPartialTurnHistory();
  applyBackgroundTasks(state.backgroundTasks);
  if (typeof rebuildModelPicker === "function") rebuildModelPicker(); // 仅在弹层打开时原地更新，避免每次切换构建整棵模型树
  else updatePickerLabels();
  if (typeof window !== "undefined" && typeof window.updateAcpModePicker === "function") {
    window.updateAcpModePicker();
  }
  if (typeof setConnDot === "function") setConnDot("connected");
  els.sessionName.value = (data.state && data.state.sessionName) || "";
  restoreComposerDraft({ adoptPending });
  for (const err of data.errors || []) toast(err, "error", 8000);
  // 重挂到空闲会话：其排队中的消息自动续发（用户中断暂停过的除外）
  maybeDrainQueue();
  // 同一项目内切会话无需重复查 gitProjStatus；切换项目或首次进入时再刷新分支按钮。
  if (state.cwd !== lastGitButtonCwd) refreshGitButton();
  // 工作区标签栏：活动会话对齐标签（新建/切换/重命名落盘后都会走到这里）
  if (window.WorkspaceTabs) WorkspaceTabs.sync();
  // The RPC child can outlive a renderer reload while waiting for extension UI.
  // Restore those requests so a pending write confirmation is not orphaned.
  resetExtensionUi();
  for (const request of Array.isArray(data.pendingUi) ? data.pendingUi : []) {
    handleExtensionUi(request, { replay: true });
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function bootError(message) {
  els.bootCard.classList.add("error");
  els.bootMessage.textContent = message;
}

let projectConnectSeq = 0;
let projectConnectPromise = null;

// 原地重挂，不走项目切换的空白首屏。用户开始其他导航后，旧定时器和回执都失效。
function scheduleSessionReconnect(unsaved = false, delay = 1500) {
  const { activeFile: file, cwd } = state;
  const seq = ++projectConnectSeq;
  const current = () => seq === projectConnectSeq && file === state.activeFile && cwd === state.cwd && !state.connected;
  state.projectConnecting = true;
  setConnDot("connecting");
  projectConnectPromise = new Promise(resolve => setTimeout(resolve, delay)).then(async () => {
    if (!current()) return false;
    try {
      const fresh = !file || unsaved || file.startsWith("ephemeral-");
      const res = fresh ? await api.newSession(cwd) : await api.switchSession(file);
      if (!current()) return false;
      const bundle = fresh ? res?.bundle : res?.data;
      const target = bundle?.state?.sessionFile;
      if (!res?.ok || !target || (!fresh && target !== file)) throw new Error(res?.error || "无法恢复原会话");
      if (fresh && target !== file && state.sendQueues.has(file)) {
        state.sendQueues.set(target, state.sendQueues.get(file));
        state.sendQueues.delete(file);
      }
      applyConnectData(bundle, { retainConversation: true, adoptDraft: fresh });
      renderSessionList();
      refreshPoolStatus();
      return true;
    } catch (error) {
      if (current()) {
        state.projectConnecting = false;
        setConnDot("disconnected");
        showErrorToast("重连失败，已保留对话。点击侧栏原会话可重试。", errorText(error));
      }
      return false;
    }
  });
  return projectConnectPromise;
}

function resetConversationView(activeFile, { retainCapabilities = false, session = null, historyPage = null } = {}) {
  clearTimeout(nameTimer);
  const { messages = [], ...history } = historyPage || {
    cursor: 0, hasMore: false, total: 0, remaining: 0,
  };
  state.session = session;
  syncDocumentChatKernel(state.session);
  state.activeFile = activeFile;
  syncNotificationSeen(activeFile);
  state.activeMsgCount = Number.isFinite(history.total) ? history.total : messages.length;
  state.history = { ...history, loading: false };
  if (!retainCapabilities) {
    state.models = [];
    state.providerNames = {};
    state.providerMeta = {};
    state.thinkingLevels = ["off"];
    state.autoThinking = false;
    state.commands = [];
  }
  refreshContextReferencePopup();
  state.queue = { steering: [], followUp: [] };
  state.stats = null;
  state.contextBreakdown = null;
  state.todo = null;
  state.acpPlan = [];
  if (typeof window !== "undefined" && typeof window.applyAcpPlanUpdate === "function") {
    window.applyAcpPlanUpdate([]);
  }
  els.sessionName.value = (session && session.sessionName) || "";
  const streaming = !!(session && session.isStreaming);
  state.backgroundTasks = [];
  state.runLastActivityAt = Date.now();
  setRequestStatus(streaming ? "streaming" : "idle", { runId: null, clientMessageId: null, error: null });
  setStreaming(streaming);
  setRunPhase(streaming ? "thinking" : null);
  setStatusEntry("compaction", null);
  setStatusEntry("retry", null);
  resetTurnNavigator();
  const restoredHot = !streaming && typeof tryRestoreHotSession === "function"
    && tryRestoreHotSession(activeFile, state.history);
  if (!restoredHot) {
    buildBlocksFromMessages(messages, { ...state.history, isStreaming: streaming });
    rebuildChat();
  }
  resetSessionFileChanges();
  refreshRunMetrics();
  restorePendingVisionBlocks();
  renderQueueChips();
  updatePickerLabels();
  if (typeof window !== "undefined" && typeof window.updateAcpModePicker === "function") {
    window.updateAcpModePicker();
  }
  restoreComposerDraft();
}

function resolveOptimisticModel(preferred) {
  const source = (preferred && preferred.id ? preferred : null)
    || (state.preferredModel && state.preferredModel.id ? state.preferredModel : null)
    || (state.session && state.session.model && state.session.model.id ? state.session.model : null);
  if (!source) return null;
  const matched = Array.isArray(state.models)
    ? state.models.find((item) => item && item.id === source.id && (!source.provider || item.provider === source.provider))
    : null;
  return matched ? { ...matched } : { ...source };
}

function buildOptimisticNewSession(file) {
  const model = resolveOptimisticModel();
  if (!model && !file) return null;
  const thinkingLevel = model && model.reasoning
    ? (state.preferredThinkingLevel || (state.session && state.session.thinkingLevel) || "off")
    : "off";
  return {
    sessionFile: file,
    sessionName: null,
    ...(model ? { model } : {}),
    thinkingLevel,
    isStreaming: false,
  };
}

function renderProjectPending(cwd, seq) {
  if (seq !== projectConnectSeq || cwd !== state.cwd || !state.projectConnecting) return;
  state.sessionPreparing = false;
  resetConversationView(null, { retainCapabilities: true, session: buildOptimisticNewSession(null) });
}

/** 新会话点击后的乐观首屏：保留模型能力数据与首选模型，聊天和标签先在本地立即切换。 */
function renderPendingNewSession(file) {
  state.sessionPreparing = true;
  resetConversationView(file, { retainCapabilities: true, session: buildOptimisticNewSession(file) });
  if (window.WorkspaceTabs) WorkspaceTabs.openPendingSession(file);
  els.input.focus();
}

/** 取消进行中的项目连接（例如直接新建会话接管当前视图），防止旧连接晚到覆写新视图。 */
function cancelPendingProjectConnect() {
  projectConnectSeq += 1;
  state.projectConnecting = false;
  projectConnectPromise = null;
  setStatusEntry("boot", null);
}

/** 等待当前项目连接完成；输入内容保留，失败时不会误发给上一个项目。 */
function ensureProjectReady() {
  if (state.projectConnecting && projectConnectPromise) return projectConnectPromise;
  return Promise.resolve(!!state.connected);
}

/** 发送命令前的唯一就绪门：项目和乐观新会话都完成后才允许路由到活动频道。 */
function ensureConversationReady() {
  if (state.sessionPreparing && sessionPreparePromise) return sessionPreparePromise;
  return ensureProjectReady();
}

async function connectTo(cwd, startupSessions = null) {
  const visiblePrev = snapshotActiveSession();
  const interruptedPrev = invalidatePendingNewSession();
  const prev = interruptedPrev || visiblePrev;
  const seq = ++projectConnectSeq;
  const isProjectSwitch = els.boot.classList.contains("hidden");
  const wasConnected = state.connected;
  const sessionsReady = startupSessions || (isProjectSwitch ? null : refreshSessions(false));
  hideChatLoading();
  state.cwd = cwd;
  state.connected = false;
  state.projectConnecting = true;
  renderSessionList();
  let connDotTimer = null;
  if (!isProjectSwitch || !wasConnected) {
    setConnDot("connecting");
  } else if (typeof setTimeout === "function") {
    connDotTimer = setTimeout(() => {
      connDotTimer = null;
      if (seq === projectConnectSeq && state.projectConnecting) setConnDot("connecting");
    }, 350);
  }
  const clearConnDotTimer = () => {
    if (connDotTimer && typeof clearTimeout === "function") {
      clearTimeout(connDotTimer);
      connDotTimer = null;
    }
  };
  setStatusEntry("boot", null);

  // 可见状态在当前帧完成，冷启动与首屏聚合全部留在后台。
  renderProjectPending(cwd, seq);
  if (!isProjectSwitch && !state.models?.length) setStatusEntry("boot", "正在准备内置工具，首次打开可能需要一点时间…");

  const operation = (async () => {
    let res;
    try { res = await api.connect(cwd); }
    catch (error) { res = { ok: false, error: errorText(error) }; }
    clearConnDotTimer();
    if (seq !== projectConnectSeq || cwd !== state.cwd) return false;
    setStatusEntry("boot", null);
    if (!res || !res.ok) {
      // 清掉上一项目的聊天，避免错误页残留旧内容。
      renderProjectPending(cwd, seq);
      state.projectConnecting = false;
      rebuildChat();
      setConnDot("disconnected");
      if (!(res && (res.stale || res.cancelled))) {
        const detail = res?.error || "未收到启动结果";
        const help = /ENOSPC|空间不足/i.test(detail) ? "磁盘可用空间不足，请清理空间后重新打开 PI Desktop。"
          : /EPERM|EACCES|拒绝访问/i.test(detail) ? "无法读写工作目录。请在左侧添加有读写权限的文件夹后重试。"
          : /内置|运行时|pi cli|node\.exe/i.test(detail) ? "内置组件启动失败，请重启 PI Desktop。如仍失败，请用最新安装包覆盖安装。"
          : "暂时无法打开会话，请检查项目文件夹并重新连接。";
        showErrorToast(help, detail);
      }
      return false;
    }
    setConnDot("connected");
    // 用户在冷项目准备期间点了新会话：保持已经显示的前端空会话，
    // 仅把项目频道标为就绪；紧接着的 new_session 会提交最终 bundle。
    if (!state.sessionPreparing) {
      const alreadyEmpty = !state.blocks.length
        && !(res.data && Array.isArray(res.data.messages) && res.data.messages.length);
      applyConnectData(res.data, { retainConversation: alreadyEmpty, adoptDraft: alreadyEmpty });
    }
    state.connected = true;
    state.projectConnecting = false;
    cleanupEmptySession(prev); // 切换项目后，原项目的空会话自动删除
    const prevSessionsSig = isProjectSwitch
      ? `${state.projects.join("\0")}\n${state.sessions.map((s) => `${s.file}:${s.mtime || 0}:${s.title || ""}`).join("\0")}`
      : "";
    const chromeRefresh = Promise.all([
      sessionsReady || refreshSessions(false),
      reloadProjects(false),
      refreshPoolStatus(false),
    ])
      .then(() => {
        if (seq !== projectConnectSeq || cwd !== state.cwd) return;
        const nextSessionsSig = isProjectSwitch
          ? `${state.projects.join("\0")}\n${state.sessions.map((s) => `${s.file}:${s.mtime || 0}:${s.title || ""}`).join("\0")}`
          : "";
        if (!isProjectSwitch || nextSessionsSig !== prevSessionsSig) renderSessionList();
      })
      .catch(() => { /* ignore background sidebar refresh failure */ });
    // 启动恢复标签依赖会话列表；普通项目切换不应被这些附属 IPC 阻塞。
    if (!isProjectSwitch) await chromeRefresh;
    return true;
  })();
  projectConnectPromise = operation;
  try {
    return await operation;
  } finally {
    if (projectConnectPromise === operation) projectConnectPromise = null;
  }
}

/** 顶栏选择项目：有历史时在目标目录延续当前会话，而非打开该项目的其他会话。 */
function switchCurrentSessionProject(cwd) {
  if (cwd === state.cwd && !state.projectConnecting) return Promise.resolve(true);
  if (!state.activeFile || !state.activeMsgCount) return switchProject(cwd);
  if (state.projectConnecting || state.sessionPreparing || state.sendPreparing) {
    toast("请等待当前会话准备完成后再切换项目", "warning");
    return Promise.resolve(false);
  }
  const sourceFile = state.activeFile;
  const seq = ++projectConnectSeq;
  state.projectConnecting = true;
  setConnDot("connecting");
  setStatusEntry("boot", "正在将当前会话延续到项目…");
  const operation = (async () => {
    let res;
    try {
      res = await api.connect(cwd, sourceFile);
    } catch (error) {
      res = { ok: false, error: errorText(error) };
    }
    if (seq !== projectConnectSeq) return false;
    state.projectConnecting = false;
    setStatusEntry("boot", null);
    setConnDot("connected");
    if (!res || !res.ok) {
      if (!res || (!res.stale && !res.cancelled)) toast(`切换项目失败：${(res && res.error) || "未知错误"}`, "error");
      return false;
    }
    applyConnectData(res.data);
    refreshSessions();
    return true;
  })();
  projectConnectPromise = operation;
  return operation.finally(() => {
    if (projectConnectPromise === operation) projectConnectPromise = null;
  });
}

/** Git 标签：项目选择弹窗（项目列表 + 浏览目录，选中后打开/激活该仓库的 Git 标签） */
async function openGitTabPicker() {
  const projects = await api.listProjects();
  closeActiveAppModal();
  const m = els.appModal;
  m.innerHTML =
    `<h3>打开 Git 标签</h3>` +
    `<div class="modal-message">选择要打开的项目（每个项目一个 Git 标签）：</div>` +
    `<div class="gitwin-list">` +
    projects
      .map(
        (p) =>
          `<button class="gitwin-item" data-cwd="${escapeHtml(p)}">` +
          `<span class="gitwin-name">${escapeHtml(projectName(p))}</span>` +
          `<span class="gitwin-path">${escapeHtml(p)}</span></button>`
      )
      .join("") +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="gitwin-cancel">取消</button>` +
    `<button class="btn" id="gitwin-browse">浏览其他目录…</button>` +
    `</div>`;
  const done = openAppModal();
  m.querySelectorAll(".gitwin-item").forEach((btn) =>
    btn.addEventListener("click", () => {
      done();
      window.WorkspaceTabs.openGitTab(btn.dataset.cwd);
    })
  );
  m.querySelector("#gitwin-cancel").addEventListener("click", done);
  m.querySelector("#gitwin-browse").addEventListener("click", async () => {
    done();
    const dir = await api.pickFolder();
    if (!dir) return;
    if (!await api.addProject(dir)) return;
    window.WorkspaceTabs.openGitTab(dir);
  });
}
