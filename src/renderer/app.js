// pi desktop 渲染进程 —— 基于 pi RPC 事件的聊天界面
"use strict";

/* global Markdown, PiThinkingFilter, PiMemoryCache, PiMessageErrors, DatabaseReference, ChatReference */

const api = window.piDesktop;

// 桌面端有本机终端：Shell 代码块显示「运行」，只认当前系统终端能执行的语言标签。
Markdown.configure({ runShell: /Windows/i.test(navigator.userAgent) ? "windows" : "posix", moduleLinks: true, chatImages: true });

// ---------------------------------------------------------------------------
// DOM 引用
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const els = {
  boot: $("boot-screen"),
  bootMessage: $("boot-message"),
  bootCard: document.querySelector(".boot-card"),
  titlebarDrag: $("titlebar-drag"),
  btnSettingsRelaunch: $("settings-relaunch"),
  winMin: $("win-min"),
  winMax: $("win-max"),
  winClose: $("win-close"),
  btnImmersive: $("btn-immersive"),
  chat: $("chat"),
  chatSrStatus: $("chat-sr-status"),
  chatScrollBottom: $("chat-scroll-bottom"),
  chatTurnNavToggle: $("chat-turn-nav-toggle"),
  chatTurnNavBadge: $("chat-turn-nav-badge"),
  chatTurnNav: $("chat-turn-nav"),
  chatTurnRail: $("chat-turn-rail"),
  chatTurnQuery: $("chat-turn-query"),
  chatTurnNoMatch: $("chat-turn-no-match"),
  chatTurnNavCount: $("chat-turn-nav-count"),
  chatTurnNavList: $("chat-turn-nav-list"),
  chatTurnNavClose: $("chat-turn-nav-close"),
  chatTurnNavOlder: $("chat-turn-nav-older"),
  chatLoading: $("chat-loading"),
  input: $("input"),
  composerSendMode: $("composer-send-mode"),
  btnSend: $("btn-send"),
  btnStop: $("btn-stop"),
  streamingIndicator: $("streaming-indicator"),
  sessionChanges: $("session-changes"),
  slashPopup: $("slash-popup"),
  contextRefPopup: $("context-ref-popup"),
  modelPicker: $("model-picker"),
  modelPickerLabel: $("model-picker-label"),
  modelPickerEffort: $("model-picker-effort"),
  modelPopover: $("model-popover"),
  chatGPTFastToggle: $("codex-fast-toggle"),
  acpSwarmToggle: $("acp-swarm-toggle"),
  codexPermissions: $("codex-permissions"),
  permissionPicker: $("permission-picker"),
  permissionMenu: $("permission-menu"),
  sessionProjectLabel: $("session-project-label"),
  sessionProjectPicker: $("session-project-picker"),
  projectSwitcher: $("project-switcher"),
  composerMetrics: $("composer-metrics"),
  btnGeneralSettings: $("btn-general-settings"),
  btnCommandPalette: $("btn-command-palette"),
  btnRemoteControl: $("btn-remote-control"),
  usagePanel: $("usage-panel"),
  btnSound: $("btn-sound"),
  btnAutoPin: $("btn-auto-pin"),
  btnNotifications: $("btn-notifications"),
  notifBadge: $("notif-badge"),
  btnTopbarMore: $("btn-topbar-more"),
  topbarMoreMenu: $("topbar-more-menu"),
  btnTheme: $("btn-theme"),
  btnSystemProxy: $("btn-system-proxy"),
  btnProviderManager: $("btn-provider-manager"),
  themePopover: $("theme-popover"),
  themeList: $("theme-list"),
  accentList: $("accent-list"),
  appearanceManage: $("appearance-manage"),
  appearanceOverlay: $("appearance-overlay"),
  appearanceModal: $("appearance-modal"),
  btnSessionManager: $("btn-session-manager"),
  sessionManagerOverlay: $("session-manager-overlay"),
  sessionManagerModal: $("session-manager-modal"),
  sessionName: $("session-name"),
  pinnedSection: $("pinned-section"),
  pinnedSectionCount: $("pinned-section-count"),
  btnUnpinAll: $("btn-unpin-all"),
  pinnedList: $("pinned-list"),
  projectsSectionTitle: $("projects-section-title"),
  btnToggleProjects: $("btn-toggle-projects"),
  projectList: $("project-list"),
  btnAddProject: $("btn-add-project"),
  sessionList: $("session-list"),
  sessionFilter: $("session-filter"),
  sidebarSearch: $("sidebar-search"),
  btnSidebarSearch: $("btn-sidebar-search"),
  btnArchivedSessions: $("btn-archived-sessions"),
  archivedSessionsBadge: $("archived-sessions-badge"),
  btnActiveSessions: $("btn-active-sessions"),
  sidebarFilterBanner: $("sidebar-filter-banner"),
  sidebarFilterBannerIcon: $("sidebar-filter-banner-icon"),
  sidebarFilterBannerLabel: $("sidebar-filter-banner-label"),
  btnClearSidebarFilter: $("btn-clear-sidebar-filter"),
  sidebarOptionsMenu: $("sidebar-options-menu"),
  sidebarFilterAll: $("sidebar-filter-all"),
  sidebarFilterActive: $("sidebar-filter-active"),
  sidebarFilterArchived: $("sidebar-filter-archived"),
  sidebarArchivedCount: $("sidebar-archived-count"),
  sidebarOptionGroupByProject: $("sidebar-option-group-by-project"),
  sidebarOptionAutoPin: $("sidebar-option-auto-pin"),
  sidebarAutoPinInfo: $("sidebar-auto-pin-info"),
  archivedSessionBar: $("archived-session-bar"),
  btnUnarchiveActive: $("btn-unarchive-active"),
  btnUnarchiveActiveKbd: $("btn-unarchive-active-kbd"),
  btnNewSession: $("btn-new-session"),
  btnNewChat: $("btn-new-chat"),
  unscopedGroup: $("unscoped-group"),
  unscopedHead: $("unscoped-head"),
  connDot: $("conn-dot"),
  sidebar: $("sidebar"),
  sidebarResizer: $("sidebar-resizer"),
  btnSidebar: $("btn-sidebar"),
  btnCustomizeTools: $("btn-customize-tools"),
  sidebarToolsPopover: $("sidebar-tools-popover"),
  statusText: $("status-text"),
  queueChips: $("queue-chips"),
  todoPanel: $("todo-panel"),
  widgetArea: $("widget-area"),
  modalOverlay: $("modal-overlay"),
  modal: $("modal"),
  appModalOverlay: $("app-modal-overlay"),
  appModal: $("app-modal"),
  providersOverlay: $("providers-overlay"),
  providersModal: $("providers-modal"),
  btnSsh: $("btn-ssh"),
  sshOverlay: $("ssh-overlay"),
  sshModal: $("ssh-modal"),
  btnExtensions: $("btn-extensions"),
  extensionsOverlay: $("extensions-overlay"),
  extensionsModal: $("extensions-modal"),
  updateChip: $("update-chip"),
  updateChipLabel: $("update-chip-label"),
  updateOverlay: $("update-overlay"),
  updateModal: $("update-modal"),
  relaunchOverlay: $("relaunch-overlay"),
  btnAbout: $("btn-about"),
  aboutOverlay: $("about-overlay"),
  aboutModal: $("about-modal"),
  btnFeedback: $("btn-feedback"),
  btnSettingsFeedback: $("btn-settings-feedback"),
  feedbackOverlay: $("feedback-overlay"),
  feedbackModal: $("feedback-modal"),
  shortcutsOverlay: $("shortcuts-overlay"),
  shortcutsModal: $("shortcuts-modal"),
  remoteControlOverlay: $("remote-control-overlay"),
  remoteControlModal: $("remote-control-modal"),
  toasts: $("toasts"),
  btnComposeAdd: $("btn-compose-add"),
  composeAddMenu: $("compose-add-menu"),
  btnAttach: $("btn-attach"),
  btnDbRef: $("btn-db-ref"),
  dbRefPopover: $("db-ref-popover"),
  btnSshRef: $("btn-ssh-ref"),
  sshRefPopover: $("ssh-ref-popover"),
  attachTray: $("attach-tray"),
  dropOverlay: $("drop-overlay"),
  imagePreviewOverlay: $("image-preview-overlay"),
  imagePreviewStage: $("image-preview-stage"),
  imagePreviewImage: $("image-preview-image"),
  imagePreviewClose: $("image-preview-close"),
  btnGit: $("btn-git"),
  btnInspector: $("btn-inspector"),
  inspectorBadge: $("inspector-badge"),
  sessionWorkspace: $("session-workspace"),
  sessionInspector: $("session-inspector"),
  sessionInspectorResizer: $("session-inspector-resizer"),
  sessionInspectorTabs: $("session-inspector-tabs"),
  sessionInspectorBody: $("session-inspector-body"),
  sessionInspectorClose: $("session-inspector-close"),
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

const state = {
  cwd: null,
  emptyProjectCwd: null,
  projects: [],
  pinnedProjects: new Set(),
  connected: false,
  kernels: { mode: "auto" },
  switchingKernel: false,
  chatGPTAccountConnected: false,
  chatGPTFastMode: false,
  projectConnecting: false,
  sessionPreparing: false, // 新会话前端已切换，后端 new_session 尚未完成
  sendPreparing: false, // 用户已提交，正在等待项目/会话后端就绪
  session: null, // get_state 数据
  activeFile: null, // 当前展示的会话文件（事件按此区分前台/后台）
  activeMsgCount: 0, // 当前会话消息数（0 = 空会话，离开时自动清理）
  renderStart: 0, // 懒加载：DOM 中已渲染的起始块下标
  history: { cursor: 0, hasMore: false, total: 0, remaining: 0, loading: false },
  models: [],
  providerNames: {},
  providerMeta: {},
  thinkingLevels: ["off"],
  preferredModel: null, // 新会话与项目冷启动的乐观默认模型（与主进程 lastSelectedModel 对齐）
  preferredThinkingLevel: null, // 新会话的乐观思考档位（与主进程 lastSelectedThinkingLevel 对齐）
  autoThinking: false, // 思考档位「自动」：发送时按消息复杂度临时决定档位
  commands: [],
  sessions: [],
  pinned: new Set(), // 置顶会话文件
  archived: new Set(), // 已归档会话文件
  autoPin: false, // 发送消息时自动置顶会话
  fullAccess: false,
  projectFilter: "",
  runningSessions: new Map(), // 正在运行的会话：file -> cwd
  runDetails: new Map(), // 各会话运行阶段：file -> { cwd, phase, startedAt }
  runStarts: new Map(), // 各会话本次运行的开始时间：file -> ms（切换重挂时计时不重置）
  runPhase: null, // 当前会话运行阶段
  runStartedAt: null,
  runLastActivityAt: null,
  backgroundTasks: [], // 当前会话中尚未结束的异步测试（不随 agent_settled 清除）
  sessionFilter: "",
  sessionActiveOnly: false, // 只看运行中 / 待查看
  sessionArchivedOnly: false, // 只看已归档会话
  sidebarGroupByProject: true, // 是否按项目分组显示会话
  projectsCollapsed: false, // 项目栏折叠
  sidebarCollapsed: false, // 侧边栏折叠状态
  blocks: [], // 聊天块（按展示顺序）
  toolBlocks: new Map(), // toolCallId -> activityGroup 内的工具块
  currentActivityGroup: null, // 当前相邻工具批次的执行记录组；可见助手文本会切段
  currentAssistant: null, // 正在流式的助手块
  pendingAssistantBlock: null, // 发送瞬间预挂载的等待中助手占位壳（message_start 原位升级）
  acpPlan: [], // Antigravity ACP 实时计划条目
  retryArtifact: null, // 已隐藏但在恢复 prompt 失败时需要重新显示的助手块
  isStreaming: false,
  request: { status: "idle", runId: null, clientMessageId: null, error: null, updatedAt: 0 }, // 统一请求状态：idle | sending | streaming | completed | aborted | error
  suppressedRunIds: new Set(), // 用户主动停止后的 runId 集合，拦截迟到事件
  lastEventSeqByFile: new Map(), // 按会话记录已处理的事件序号，防重放乱序
  turnSources: [], // 当前轮次工具产出的已登记来源（稳定 sourceId）
  pendingUserBlocks: [], // 乐观展示的本地用户消息块，等待 message_start(user) 对齐
  queue: { steering: [], followUp: [] },
  sendQueues: new Map(), // sessionFile -> { items: [], paused }（本地发送队列，运行中发送的消息默认排队）
  statusEntries: new Map(),
  widgets: new Map(),
  todo: null, // todo/todo_batch 最新任务快照 { tasks: [...], nextId }
  todoCollapsed: true, // 每次进入会话默认折叠；当前会话内保留用户手动展开状态
  inspectorOpen: false,
  inspectorTab: "workspace",
  inspectorExpandedFile: null,
  inspectorToolId: null, // 右侧审阅栏当前展示的操作（聊天行或「活动」列表选中）
  stats: null,
  contextBreakdown: null, // 上下文构成（系统提示词 / 工具定义 / 对话消息），由内置扩展上报
  pendingAttachments: [], // 待发送附件（图片 base64 / 文件路径引用）
  sshConnections: [], // 已保存 SSH 连接（不含密码）
  sshRuntime: null,
  bootReady: false,
  systemProxyEnabled: false,
  systemProxyUrl: null,
};

let blockSeq = 0;
const nextBlockId = () => `b${++blockSeq}`;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 通知：统一走 NotificationCenter（分级 + 历史 + 系统通知），
// 这里只保留 toast()/mountToast() 的兼容入口与错误详情弹窗。
// ---------------------------------------------------------------------------

/** 兼容入口：纯操作反馈只弹 toast，不进通知中心（分级规则见 notification-classify.js）。 */
function toast(message, kind = "info", ms = 5200) {
  return NotificationCenter.notify(message, kind, { ms });
}

/** 兼容入口：扩展/更新模块自建 toast 元素后挂载。 */
function mountToast(el, ms) {
  return NotificationCenter.mount(el, { ms });
}

async function copyText(text, successMessage = "已复制", ms = 1200) {
  try {
    const result = await api.writeClipboardText(String(text == null ? "" : text));
    if (!result || !result.ok) throw new Error("剪贴板写入失败");
    if (successMessage) toast(successMessage, "info", ms);
    return true;
  } catch (error) {
    showErrorToast("复制失败", errorText(error));
    return false;
  }
}

globalThis.copyText = copyText;

function createErrorActionButton(action, { toastLink = false, onSuccess } = {}) {
  const button = document.createElement("button");
  button.className = toastLink ? "toast-detail-link toast-action-link" : "btn btn-send";
  button.textContent = action.label;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const label = button.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = action.pendingText || "正在处理…";
    try {
      const result = await action.run();
      if (result === false) return;
      if (onSuccess) onSuccess();
    } catch (error) {
      showErrorToast(
        `${action.label}失败`,
        errorText(error || "未知错误")
      );
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute("aria-busy");
        button.textContent = label;
      }
    }
  });
  return button;
}

let activeAppModal = null;

function closeActiveAppModal() {
  if (!activeAppModal) return;
  const current = activeAppModal;
  activeAppModal = null;
  document.removeEventListener("keydown", current.onKeyDown, true);
  els.appModalOverlay.onclick = null;
  els.appModalOverlay.classList.add("hidden");
  if (typeof current.onForceClose === "function") current.onForceClose();
}

function openAppModal({ onClose, canClose = null, restoreFocus = true } = {}) {
  closeActiveAppModal();
  const previousFocus = restoreFocus ? document.activeElement : null;
  let closed = false;
  const finalize = () => {
    if (closed) return;
    closed = true;
    if (activeAppModal && activeAppModal.close === close) {
      activeAppModal = null;
      document.removeEventListener("keydown", onKeyDown, true);
      els.appModalOverlay.onclick = null;
    }
    els.appModalOverlay.classList.add("hidden");
    if (typeof onClose === "function") onClose();
    if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
  };
  const close = () => {
    if (closed) return;
    if (typeof canClose === "function" && !canClose()) return;
    finalize();
  };
  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  activeAppModal = { close, onKeyDown, onForceClose: finalize };
  els.appModalOverlay.onclick = (e) => {
    if (e.target === els.appModalOverlay) close();
  };
  document.addEventListener("keydown", onKeyDown, true);
  els.appModalOverlay.classList.remove("hidden");
  return close;
}

/** 错误详情弹窗（完整错误文本，可复制，可附带恢复操作） */
function showErrorDetail(title, detail, actions = []) {
  closeActiveAppModal();
  const m = els.appModal;
  m.innerHTML = "";
  const h = document.createElement("h3");
  h.textContent = title || "错误详情";
  m.appendChild(h);
  const pre = document.createElement("pre");
  pre.className = "err-detail-pre";
  pre.textContent = detail;
  m.appendChild(pre);
  const buttons = document.createElement("div");
  buttons.className = "modal-buttons";
  const copyBtn = document.createElement("button");
  copyBtn.className = "btn";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", async () => {
    if (!await copyText(detail, "")) return;
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
  });
  const closeBtn = document.createElement("button");
  closeBtn.className = actions.length ? "btn" : "btn btn-send";
  closeBtn.textContent = "关闭";
  buttons.appendChild(copyBtn);
  buttons.appendChild(closeBtn);
  const done = openAppModal();
  for (const action of actions) {
    if (!action || typeof action.run !== "function" || !action.label) continue;
    buttons.appendChild(createErrorActionButton(action, { onSuccess: done }));
  }
  m.appendChild(buttons);
  closeBtn.addEventListener("click", done);
  closeBtn.focus();
}

/** 错误 toast：摘要 + 「查看详情」链接 + 可选恢复操作（带详情时记入通知中心） */
function showErrorToast(message, detail, actions = []) {
  const el = document.createElement("div");
  el.className = "toast error";
  el.textContent = message + " ";
  if (detail) {
    const link = document.createElement("button");
    link.className = "toast-detail-link";
    link.textContent = "查看详情";
    link.addEventListener("click", (event) => {
      event.stopPropagation();
      showErrorDetail(message, detail, actions);
      NotificationCenter.dismiss(el);
    });
    el.appendChild(link);
  }
  for (const action of actions) {
    if (!action || typeof action.run !== "function" || !action.label) continue;
    el.appendChild(createErrorActionButton(action, { toastLink: true, onSuccess: () => NotificationCenter.dismiss(el) }));
  }
  NotificationCenter.notify(message, "error", {
    toast: el,
    detail,
    ms: detail || actions.length ? 15000 : 8000,
  });
  return el;
}

function escapeHtml(s) {
  return Markdown.escapeHtml(s == null ? "" : String(s));
}

// 轻量性能埋点：记录发送到界面反馈、服务端首段到达、浏览器首段可见三个时刻，供验收与瓶颈定位。
window.__piChatPerf = {
  last: null,
  history: [],
  begin(clientMessageId) {
    const entry = {
      clientMessageId: clientMessageId || "",
      sendAt: performance.now(),
      uiFeedbackMs: null,
      serverFirstChunkMs: null,
      browserFirstVisibleMs: null,
    };
    this.last = entry;
    this.history.push(entry);
    if (this.history.length > 30) this.history.shift();
    return entry;
  },
  markUiFeedback() {
    if (this.last && this.last.uiFeedbackMs == null) {
      this.last.uiFeedbackMs = Math.round((performance.now() - this.last.sendAt) * 10) / 10;
    }
  },
  markServerFirstChunk() {
    if (this.last && this.last.serverFirstChunkMs == null) {
      this.last.serverFirstChunkMs = Math.round((performance.now() - this.last.sendAt) * 10) / 10;
    }
  },
  markBrowserFirstVisible() {
    if (this.last && this.last.browserFirstVisibleMs == null) {
      this.last.browserFirstVisibleMs = Math.round((performance.now() - this.last.sendAt) * 10) / 10;
    }
  },
};

/** 屏幕阅读器状态播报（只用于完成/停止/错误/复制等离散事件，不逐 token 播报）。 */
function announceChatStatus(message) {
  const el = els.chatSrStatus;
  if (!el || !message) return;
  const text = String(message).trim();
  if (!text) return;
  el.textContent = "";
  setTimeout(() => {
    if (el.isConnected) el.textContent = text;
  }, 20);
}

const CHAT_BOTTOM_THRESHOLD = 40;
// 贴底重试窗口：覆盖 content-visibility 把屏幕外内容渲染出来所需的若干帧。
const CHAT_BOTTOM_SETTLE_MS = 1500;
let stickToBottom = true;
let bottomSettleRaf = 0;
let bottomSettleUntil = 0;
let bottomSettleTimer = null;
let bottomSettleObserver = null;
let bottomSettleTarget = null;
let bottomSettleLastHeight = -1;
let bottomSettleStableSince = 0;
let lastChatScrollTop = 0;
let programmaticScrollUntil = 0;
let returningToLatest = false;

function hasChatTextSelection() {
  const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  try {
    const range = selection.getRangeAt(0);
    return els.chat.contains(range.startContainer) || els.chat.contains(range.endContainer);
  } catch {
    return false;
  }
}

function prefersReducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function chatBottomDistance() {
  const el = els.chat;
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

let chatScrollLabelEl = null;
let chatScrollBtnVisible = false;
let chatScrollBtnLive = false;
let chatScrollBtnLabel = "";

function updateChatScrollButton(measuredScrollHeight, measuredClientHeight, options = {}) {
  if (!els.chatScrollBottom) return;
  let visible = chatScrollBtnVisible;
  if (!options.phaseOnly) {
    visible = false;
    if (!stickToBottom) {
      // 上翻阅读期间流式追加底部内容只会保持偏离底部：按钮已显示时跳过 scrollHeight 强制布局读取。
      if (options.fromStream && chatScrollBtnVisible && measuredScrollHeight === undefined) {
        visible = true;
      } else {
        const sh = measuredScrollHeight !== undefined ? measuredScrollHeight : els.chat.scrollHeight;
        const ch = measuredClientHeight !== undefined ? measuredClientHeight : els.chat.clientHeight;
        visible = sh - ch - els.chat.scrollTop > 1;
      }
    }
  }
  const live = visible && !!state.isStreaming;
  if (visible !== chatScrollBtnVisible) {
    chatScrollBtnVisible = visible;
    els.chatScrollBottom.classList.toggle("is-visible", visible);
    els.chatScrollBottom.classList.toggle("hidden", !visible);
  }
  if (live !== chatScrollBtnLive) {
    chatScrollBtnLive = live;
    els.chatScrollBottom.classList.toggle("has-live", live);
  }
  if (!visible) return;
  const phaseText = state.isStreaming && typeof runPhaseLabel === "function" && state.runPhase
    ? runPhaseLabel(state.runPhase)
    : "生成中";
  const label = state.isStreaming ? `${phaseText} · 回到最新` : "回到最新";
  if (label !== chatScrollBtnLabel) {
    chatScrollBtnLabel = label;
    els.chatScrollBottom.setAttribute("aria-label", label);
    if (!chatScrollLabelEl) chatScrollLabelEl = els.chatScrollBottom.querySelector(".chat-scroll-live-label");
    if (chatScrollLabelEl) chatScrollLabelEl.textContent = label;
  }
}

function releaseBottomStick() {
  cancelBottomSettle();
  programmaticScrollUntil = 0;
  if (stickToBottom) {
    stickToBottom = false;
    updateChatScrollButton();
  }
}

// 窗口、侧栏和多行输入都会改变可视区域。浏览器可能先滚动锚点再通知
// ResizeObserver，此时保留原来的跟随状态，避免把换行造成的位移当成上翻。
let chatViewportWidth = 0;
let chatViewportHeight = 0;
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => {
    chatViewportWidth = els.chat.clientWidth;
    chatViewportHeight = els.chat.clientHeight;
    // 换行与 content-visibility 的实际高度可能在下一帧才稳定。
    if (stickToBottom) scrollToBottom();
    else updateChatScrollButton();
  }).observe(els.chat);
}

els.chat.addEventListener("scroll", () => {
  const currentTop = els.chat.scrollTop;
  const resizing = stickToBottom && chatViewportWidth &&
    (chatViewportWidth !== els.chat.clientWidth || chatViewportHeight !== els.chat.clientHeight);
  if (returningToLatest || resizing || bottomMotionFrame || readingRestore) {
    lastChatScrollTop = currentTop;
    return;
  }
  const isProgrammatic = !!bottomSettleRaf || performance.now() < programmaticScrollUntil;
  if (!isProgrammatic && currentTop < lastChatScrollTop - 2) {
    // 内容收缩时浏览器也会降低 scrollTop，仍在底部就继续跟随。
    stickToBottom = chatBottomDistance() <= 1;
  } else if (!bottomSettleRaf) {
    // 主动向上微滚时，即使只离开几像素也不能被下一帧拉回去。
    const threshold = stickToBottom || currentTop > lastChatScrollTop ? CHAT_BOTTOM_THRESHOLD : 2;
    stickToBottom = chatBottomDistance() < threshold;
  }
  lastChatScrollTop = currentTop;
  updateChatScrollButton();
});
// 用户一有主动滚动的动作就交还控制权，别把人硬拽回底部。
for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
  els.chat.addEventListener(type, () => {
    cancelReadingRestore();
    cancelBottomSettle();
  }, { passive: true });
}
els.chat.addEventListener("wheel", (event) => {
  if (event.deltaY < 0) releaseBottomStick();
}, { passive: true });
let chatTouchStartY = null;
els.chat.addEventListener("touchstart", (event) => {
  chatTouchStartY = event.touches && event.touches.length ? event.touches[0].clientY : null;
}, { passive: true });
els.chat.addEventListener("touchmove", (event) => {
  if (chatTouchStartY == null || !event.touches || !event.touches.length) return;
  if (event.touches[0].clientY - chatTouchStartY > 6) releaseBottomStick();
}, { passive: true });
els.chat.addEventListener("touchend", () => {
  chatTouchStartY = null;
}, { passive: true });
els.chat.addEventListener("pointerdown", (event) => {
  if (event.offsetX >= els.chat.clientWidth) releaseBottomStick();
}, { passive: true });
els.chat.addEventListener("keydown", (event) => {
  if (["ArrowUp", "PageUp", "Home"].includes(event.key)) releaseBottomStick();
}, { passive: true });
els.chat.addEventListener("load", (event) => {
  if (event.target instanceof HTMLImageElement) scrollToBottom();
}, true);

els.chatScrollBottom.addEventListener("click", () => {
  cancelReadingRestore();
  cancelBottomSettle();
  stickToBottom = true;
  updateChatScrollButton();
  // 流式输出中直接瞬间回底，避免 smooth 动画追不上持续增长的 scrollHeight 而卡停。
  if (!state.isStreaming && "onscrollend" in els.chat && !prefersReducedMotion() && chatBottomDistance() > 1) {
    returningToLatest = true;
    els.chat.scrollTo({ top: els.chat.scrollHeight, behavior: "smooth" });
  } else {
    scrollToBottom(true);
  }
});
els.chat.addEventListener("scrollend", () => {
  if (!returningToLatest) return;
  returningToLatest = false;
  // 动画期间新到的分片和图片也要跟上。
  scrollToBottom(true);
});

function cancelBottomSettle() {
  cancelBottomMotion();
  instantBottom = false;
  if (returningToLatest) {
    returningToLatest = false;
    els.chat.scrollTo({ top: els.chat.scrollTop, behavior: "instant" });
    stickToBottom = chatBottomDistance() <= 1;
    updateChatScrollButton();
  }
  if (bottomSettleRaf) cancelAnimationFrame(bottomSettleRaf);
  bottomSettleRaf = 0;
  bottomSettleUntil = 0;
  bottomSettleLastHeight = -1;
  bottomSettleStableSince = 0;
  if (bottomSettleTimer) {
    clearTimeout(bottomSettleTimer);
    bottomSettleTimer = null;
  }
  if (bottomSettleObserver) {
    bottomSettleObserver.disconnect();
    bottomSettleTarget = null;
  }
}

function preserveChatScroll(anchor, update) {
  const top = anchor.getBoundingClientRect().top;
  cancelBottomSettle();
  stickToBottom = false;
  update();
  els.chat.scrollTop += anchor.getBoundingClientRect().top - top;
  lastChatScrollTop = els.chat.scrollTop;
  updateChatScrollButton();
}

/**
 * 聊天块用了 content-visibility: auto：屏幕外的块先按 contain-intrinsic-size 占位
 * 参与布局，浏览器要到后面的帧才真正渲染它们。所以刚重建完聊天时同步读到的
 * scrollHeight 还是占位高度，一次性赋值只会贴到「占位版」的底部，等真实高度撑开后
 * 就停在半路——回答越长偏得越远，表现就是切回会话只看到开头、看不见模型输出。
 * 优先在 1.5s 贴底窗口内用 ResizeObserver 监听 .chat-inner 的真实高度变化（空闲时零 rAF 轮询），
 * 既覆盖慢加载的 Mermaid / 图片 / GenUI / content-visibility 撑高，又不空转布局读取；
 * 用户一动手就由 cancelBottomSettle / releaseBottomStick 交还控制权。
 */
const CHAT_BOTTOM_FALLBACK_STABLE_MS = 180;
let bottomMotionFrame = 0;
let instantBottom = false;

function cancelBottomMotion() {
  if (bottomMotionFrame) cancelAnimationFrame(bottomMotionFrame);
  bottomMotionFrame = 0;
}

// 只跟随新增的一小段内容。按经过的时间缓动，目标随换行、图片、工具行一起移动。
// 累积浮点位置而非逐帧取整，避免在高刷屏上卡在最后几像素。
function followChatGrowth() {
  const el = els.chat;
  let previous = performance.now();
  let position = el.scrollTop;
  const step = () => {
    bottomMotionFrame = 0;
    if (!stickToBottom || hasChatTextSelection()) return;
    const now = performance.now();
    const target = el.scrollHeight - el.clientHeight;
    const dt = Math.max(1, now - previous);
    previous = now;
    const distance = target - position;
    position = distance > 140 || distance <= 1 || dt > 100 || prefersReducedMotion()
      ? target : target - distance * Math.exp(-dt / 12);
    programmaticScrollUntil = now + 24;
    el.scrollTop = position;
    lastChatScrollTop = el.scrollTop;
    if (target - position > 0) bottomMotionFrame = requestAnimationFrame(step);
  };
  bottomMotionFrame = requestAnimationFrame(step);
}

function snapChatToBottomIfNeeded() {
  if (!stickToBottom || hasChatTextSelection()) return false;
  if (bottomMotionFrame) return false;
  const height = els.chat.scrollHeight;
  const distance = height - els.chat.clientHeight - els.chat.scrollTop;
  const instant = instantBottom;
  instantBottom = false;
  if (distance <= 1 && height === bottomSettleLastHeight) return false;
  bottomSettleLastHeight = height;
  if (!instant && distance > 1 && distance <= 140 && state.isStreaming && !prefersReducedMotion()) {
    followChatGrowth();
    return true;
  }
  if (distance <= 1) return false;
  programmaticScrollUntil = performance.now() + 24;
  els.chat.scrollTop = height;
  lastChatScrollTop = els.chat.scrollTop;
  updateChatScrollButton();
  return true;
}

function settleScrollToBottom() {
  const now = performance.now();
  bottomSettleUntil = now + CHAT_BOTTOM_SETTLE_MS;
  bottomSettleStableSince = 0;

  // 有 ResizeObserver 且存在 .chat-inner 时，事件驱动跟底：首帧对齐一次，后续仅在实际撑高时回调。
  const inner = typeof ResizeObserver === "function" && els.chat.querySelector
    ? els.chat.querySelector(".chat-inner")
    : null;
  if (inner) {
    const alreadyObserving = bottomSettleObserver && bottomSettleTarget === inner;
    if (!bottomSettleObserver) {
      bottomSettleObserver = new ResizeObserver(() => {
        if (performance.now() >= bottomSettleUntil || !stickToBottom) {
          cancelBottomSettle();
          return;
        }
        snapChatToBottomIfNeeded();
      });
    }
    if (!alreadyObserving) {
      bottomSettleObserver.disconnect();
      bottomSettleObserver.observe(inner);
      bottomSettleTarget = inner;
    }
    if (!bottomSettleTimer) {
      const scheduleStop = () => {
        const remaining = bottomSettleUntil - performance.now();
        if (remaining <= 16) {
          bottomSettleTimer = null;
          cancelBottomSettle();
        } else {
          bottomSettleTimer = setTimeout(scheduleStop, Math.ceil(remaining));
        }
      };
      bottomSettleTimer = setTimeout(scheduleStop, CHAT_BOTTOM_SETTLE_MS);
    }
    if ((!alreadyObserving || instantBottom) && !bottomSettleRaf && !bottomMotionFrame) {
      bottomSettleRaf = requestAnimationFrame(() => {
        bottomSettleRaf = 0;
        if (!stickToBottom || hasChatTextSelection()) return;
        snapChatToBottomIfNeeded();
      });
    }
    return;
  }

  // 无 ResizeObserver 或尚无 .chat-inner 时的回退：按时间（而非刷新率帧数）确认高度稳定。
  if (bottomSettleRaf) return;
  const step = () => {
    bottomSettleRaf = 0;
    if (!stickToBottom) return; // 已经不该贴底了（如跳转到某一轮）
    if (hasChatTextSelection()) return; // 用户正在选中正文，不拉回底部
    const ts = performance.now();
    if (snapChatToBottomIfNeeded()) {
      bottomSettleStableSince = ts;
    } else if (!bottomSettleStableSince) {
      bottomSettleStableSince = ts;
    } else if (ts - bottomSettleStableSince >= CHAT_BOTTOM_FALLBACK_STABLE_MS) {
      return;
    }
    if (ts < bottomSettleUntil) bottomSettleRaf = requestAnimationFrame(step);
  };
  bottomSettleRaf = requestAnimationFrame(step);
}

function scrollToBottom(force) {
  const options = arguments.length > 1 ? arguments[1] : null;
  if (returningToLatest && !force) return;
  returningToLatest = false;
  if (force) {
    if (typeof cancelReadingRestore === "function") cancelReadingRestore();
    cancelBottomMotion();
    instantBottom = true;
    stickToBottom = true;
  }
  // 读 scrollHeight 会强制布局刚插入的消息。多次分片和预览在下一帧只对齐一次，
  // 被遮挡的窗口等恢复显示再定位。用户滚动可在该帧之前取消跟随。
  if (stickToBottom && !document.hidden) settleScrollToBottom();
  updateChatScrollButton(undefined, undefined, !force && options?.fromStream ? { fromStream: true } : undefined);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) cancelBottomSettle();
  else if (stickToBottom) scrollToBottom();
});

function fmtTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60e3) return "刚刚";
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)} 天前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

function fmtTokens(n) {
  if (n == null) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}

/** 时长单位换算：9.9s → 42s → 1m 5s → 1h 2m（不再只显示秒） */
function fmtDuration(secs) {
  if (secs == null || !isFinite(secs) || secs < 0) return "0s";
  if (secs < 10) return secs.toFixed(1) + "s";
  const total = Math.round(secs);
  if (total < 60) return total + "s";
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text || "")
      .join("\n");
  }
  return "";
}

function messageImages(message) {
  const content = message && message.content;
  if (!Array.isArray(content)) return [];
  return content.filter((c) => c && c.type === "image");
}

function projectName(p) {
  if (isEmptyProjectCwd(p)) return "无项目";
  // 工作树显示为「原项目 ⎇ 名字」
  const worktree = window.Worktrees && Worktrees.forCwd(p);
  if (worktree) return `${projectName(worktree.project)} ⎇ ${worktree.name}`;
  const value = String(p || "");
  return value.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || value;
}

function isEmptyProjectCwd(cwd) {
  return !!state.emptyProjectCwd && cwd === state.emptyProjectCwd;
}

function projectLocationLabel(cwd) {
  return isEmptyProjectCwd(cwd) ? "无项目" : String(cwd || "");
}

function parseUserMessage(rawText) {
  const chatReferences = ChatReference.parse(rawText);
  const databaseReferences = DatabaseReference.parse(chatReferences.text);
  return {
    text: databaseReferences.text,
    databaseReferences: databaseReferences.references,
    contextReferences: chatReferences.references,
  };
}

// ---------------------------------------------------------------------------
// 应用内确认弹窗（Electron 不支持 window.confirm）
// ---------------------------------------------------------------------------

/**
 * 确认弹窗。传 input（{ value, placeholder, label }）时多一个输入框，确定后返回输入的文字（取消返回 false）。
 */
function confirmDialog({ title, message, okText = "确定", cancelText = "取消", danger = false, input = null }) {
  return new Promise((resolve) => {
    closeActiveAppModal();
    const m = els.appModal;
    m.innerHTML = "";
    const h = document.createElement("h3");
    h.textContent = title;
    m.appendChild(h);
    if (message) {
      const msg = document.createElement("div");
      msg.className = "modal-message";
      msg.textContent = message;
      m.appendChild(msg);
    }
    let field = null;
    if (input) {
      field = document.createElement("input");
      field.type = "text";
      field.className = "modal-input";
      field.value = input.value || "";
      field.placeholder = input.placeholder || "";
      field.spellcheck = false;
      if (input.label) field.setAttribute("aria-label", input.label);
      m.appendChild(field);
    }
    const buttons = document.createElement("div");
    buttons.className = "modal-buttons";
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn";
    cancelBtn.textContent = cancelText;
    const okBtn = document.createElement("button");
    okBtn.className = danger ? "btn btn-stop" : "btn btn-send";
    okBtn.textContent = okText;
    buttons.appendChild(cancelBtn);
    buttons.appendChild(okBtn);
    m.appendChild(buttons);

    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const closeModal = openAppModal({ onClose: () => settle(false) });
    const done = (value) => {
      settle(value);
      closeModal();
    };
    const confirm = () => done(field ? field.value.trim() : true);
    cancelBtn.addEventListener("click", () => done(false));
    okBtn.addEventListener("click", confirm);
    if (field) {
      field.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !PiPlatform.isImeKey(event)) {
          event.preventDefault();
          confirm();
        }
      });
      field.focus();
      field.select();
    } else {
      (danger ? cancelBtn : okBtn).focus();
    }
  });
}
