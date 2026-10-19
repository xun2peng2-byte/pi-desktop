"use strict";

// ---------------------------------------------------------------------------
// 会话数据加载
// ---------------------------------------------------------------------------

let gitButtonRefreshSeq = 0;

/** 用户已经能看到这个会话了（切换 / 打开 / 切回前台）：对应通知立即算已读，不用再点一次铃铛。 */
function syncNotificationSeen(file) {
  if (typeof NotificationCenter !== "undefined") NotificationCenter.markSessionSeen(file);
}

function historyPageMatchesBundle(page, data) {
  const history = data && data.history;
  if (!page || !history) return false;
  if (!!page.partialStart !== !!history.partialStart || !!page.partialEnd !== !!history.partialEnd) return false;
  return JSON.stringify(page.messages || []) === JSON.stringify(data.messages || []);
}

async function refreshGitButton(status) {
  const seq = ++gitButtonRefreshSeq;
  const result = status || await api.gitProjStatus();
  if (seq !== gitButtonRefreshSeq) return;
  const label = document.getElementById("btn-git-label");
  if (!label) return;
  if (!result || !result.ok) {
    label.textContent = "Git";
    PiTooltip.setText(els.btnGit, "Git 管理（当前项目不是 git 仓库）");
    els.btnGit.setAttribute("aria-label", "Git 管理（当前项目不是 git 仓库）");
    return;
  }
  const branch = result.branch || "Git";
  const sync = [result.behind > 0 ? `↓${result.behind}` : "", result.ahead > 0 ? `↑${result.ahead}` : ""].filter(Boolean).join(" ");
  label.textContent = branch;
  const tip = `Git 管理（Ctrl+G）· ${branch}${sync ? " " + sync : ""}`;
  PiTooltip.setText(els.btnGit, tip);
  els.btnGit.setAttribute("aria-label", tip);
}

function applyConnectData(data, { retainConversation = false } = {}) {
  const adoptPending = (state.projectConnecting && !state.activeFile)
    || (state.sessionPreparing && !!state.activeFile?.startsWith("ephemeral-ui-new-"));
  if (data.state && data.integration) data.state.integration = data.integration;
  state.connected = true;
  state.projectConnecting = false;
  state.sessionPreparing = false;
  if (jumpPending) {
    // 切换前有点击「插队」待发的消息 → 放回原会话队列，不丢
    queueState().items.unshift(jumpPending);
    jumpPending = null;
  }
  // 跨项目加载会话（如点击其他项目的置顶会话）→ 跟随会话所属项目
  if (data.cwd && data.cwd !== state.cwd) {
    state.cwd = data.cwd;
    renderSessionList();
  }
  state.session = data.state
    ? { ...data.state, kernel: data.kernel || data.state.kernel || null }
    : data.state;
  // 主进程可能随会话隐含换内核（例如从列表点开 dsh 会话）：顶栏开关跟随真实内核。
  if (typeof KernelSwitch !== "undefined") KernelSwitch.adopt(data.agentKernel || data.kernel);
  state.activeFile = (data.state && data.state.sessionFile) || null;
  syncNotificationSeen(state.activeFile);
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
  refreshRunMetrics();
  if (data.stats) applyStats(data.stats);
  const connectedStreaming = !!(data.state && data.state.isStreaming);
  state.backgroundTasks = data.backgroundTasks || [];
  state.runLastActivityAt = Date.now();
  setStreaming(connectedStreaming);
  setRunPhase(connectedStreaming ? "thinking" : null);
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
  if (!retainConversation) {
    resetTurnNavigator();
    buildBlocksFromMessages(data.messages || [], { ...history, isStreaming: connectedStreaming });
    rebuildChat();
    refreshRunMetrics(); // 历史块建好后重算轮/步，避免沿用上一个会话的计数
  }
  if (typeof resetSessionFileChanges === "function") resetSessionFileChanges();
  if (!connectedStreaming && typeof finalizeSettledTurnPresentation === "function") {
    finalizeSettledTurnPresentation();
  }
  // 识别中的会话切走再切回：本地预渲染块在重建后恢复显示
  if (typeof restorePendingVisionBlocks === "function") restorePendingVisionBlocks();
  adoptLiveRunStats(); // 重挂到正在运行的会话：接管最后一轮的统计块继续实时跳动
  applyBackgroundTasks(state.backgroundTasks);
  updatePickerLabels(); // 弹层点击时才重建，避免每次切换都构建整棵模型树
  if (typeof updatePermissionPicker === "function") updatePermissionPicker(); // 权限档位只在 Codex / dsh 内核下出现
  els.sessionName.value = (data.state && data.state.sessionName) || "";
  restoreComposerDraft({ adoptPending });
  for (const err of data.errors || []) toast(err, "error", 8000);
  // 重挂到空闲会话：其排队中的消息自动续发（用户中断暂停过的除外）
  maybeDrainQueue();
  // 项目 / 会话切换后同步当前分支；Git 面板未懒加载时也必须显示。
  refreshGitButton();
  // 工作区标签栏：活动会话对齐标签（新建/切换/重命名落盘后都会走到这里）
  if (window.WorkspaceTabs) WorkspaceTabs.sync();
  // The RPC child can outlive a renderer reload while waiting for extension UI.
  // Restore those requests so a pending write confirmation is not orphaned.
  if (typeof resetExtensionUi === "function") resetExtensionUi();
  for (const request of Array.isArray(data.pendingUi) ? data.pendingUi : []) {
    if (typeof handleExtensionUi === "function") handleExtensionUi(request);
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

function resetConversationView(activeFile, { retainCapabilities = false, session = null, historyPage = null } = {}) {
  clearTimeout(nameTimer);
  const { messages = [], ...history } = historyPage || {
    cursor: 0, hasMore: false, total: 0, remaining: 0,
  };
  state.session = session;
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
  refreshRunMetrics();
  els.sessionName.value = (session && session.sessionName) || "";
  const streaming = !!(session && session.isStreaming);
  state.backgroundTasks = [];
  state.runLastActivityAt = Date.now();
  setStreaming(streaming);
  setRunPhase(streaming ? "thinking" : null);
  setStatusEntry("compaction", null);
  setStatusEntry("retry", null);
  resetTurnNavigator();
  buildBlocksFromMessages(messages, { ...state.history, isStreaming: streaming });
  rebuildChat();
  if (typeof resetSessionFileChanges === "function") resetSessionFileChanges();
  refreshRunMetrics();
  if (typeof restorePendingVisionBlocks === "function") restorePendingVisionBlocks();
  renderQueueChips();
  updatePickerLabels();
  restoreComposerDraft();
}

function renderProjectPending(cwd, seq) {
  if (seq !== projectConnectSeq || cwd !== state.cwd || !state.projectConnecting) return;
  state.sessionPreparing = false;
  resetConversationView(null);
}

/** 新会话点击后的乐观首屏：保留模型能力数据，聊天和标签先在本地立即切换。 */
function renderPendingNewSession(file) {
  const previous = state.session;
  const optimisticSession = previous
    ? { ...previous, sessionFile: file, sessionName: null, isStreaming: false }
    : { sessionFile: file, sessionName: null, isStreaming: false };
  state.sessionPreparing = true;
  resetConversationView(file, { retainCapabilities: true, session: optimisticSession });
  if (window.WorkspaceTabs) WorkspaceTabs.openPendingSession(file);
  els.input.focus();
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
  const sessionsReady = startupSessions || (isProjectSwitch ? null : refreshSessions(false));
  hideChatLoading();
  state.cwd = cwd;
  state.connected = false;
  state.projectConnecting = true;
  renderSessionList();
  setConnDot("connecting");
  setStatusEntry("boot", isProjectSwitch ? "正在准备项目…" : "正在启动 pi…");

  // 可见状态在当前帧完成，冷启动与首屏聚合全部留在后台。
  renderProjectPending(cwd, seq);

  const operation = (async () => {
    const res = await api.connect(cwd);
    if (seq !== projectConnectSeq || cwd !== state.cwd) return false;
    setStatusEntry("boot", null);
    if (!res || !res.ok) {
      // 清掉上一项目的聊天，避免错误页残留旧内容。
      renderProjectPending(cwd, seq);
      state.projectConnecting = false;
      rebuildChat();
      setConnDot("disconnected");
      if (!(res && (res.stale || res.cancelled))) {
        toast(`pi 启动失败：${res && res.error}`, "error", 12000);
      }
      return false;
    }
    setConnDot("connected");
    // 用户在冷项目准备期间点了新会话：保持已经显示的前端空会话，
    // 仅把项目频道标为就绪；紧接着的 new_session 会提交最终 bundle。
    if (!state.sessionPreparing) applyConnectData(res.data);
    state.connected = true;
    state.projectConnecting = false;
    cleanupEmptySession(prev); // 切换项目后，原项目的空会话自动删除
    const chromeRefresh = Promise.all([
      sessionsReady || refreshSessions(false),
      reloadProjects(false),
      refreshPoolStatus(false),
    ])
      .then(() => {
        if (seq !== projectConnectSeq || cwd !== state.cwd) return;
        renderSessionList();
      })
      .catch(() => {});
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
      res = { ok: false, error: String(error && error.message ? error.message : error) };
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
  const m = els.appModal;
  const overlay = els.appModalOverlay;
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
  const done = () => overlay.classList.add("hidden");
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
    await api.addProject(dir); // 浏览选中的目录顺手记入项目列表
    window.WorkspaceTabs.openGitTab(dir);
  });
  overlay.onclick = (e) => {
    if (e.target === overlay) done();
  };
  overlay.classList.remove("hidden");
}
