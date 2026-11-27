// pi desktop 渲染进程 —— 基于 pi RPC 事件的聊天界面
"use strict";

/* global Markdown, PiThinkingFilter, PiMemoryCache, PiMessageErrors, DatabaseReference, ChatReference */

const api = window.piDesktop;

// 桌面端有本机终端：Shell 代码块显示「运行」，只认当前系统终端能执行的语言标签。
Markdown.configure({ runShell: /Windows/i.test(navigator.userAgent) ? "windows" : "posix", moduleLinks: true });

// ---------------------------------------------------------------------------
// DOM 引用
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const els = {
  boot: $("boot-screen"),
  bootMessage: $("boot-message"),
  bootCard: document.querySelector(".boot-card"),
  titlebarDrag: $("titlebar-drag"),
  btnRelaunch: $("app-relaunch"),
  btnSettingsRelaunch: $("settings-relaunch"),
  winMin: $("win-min"),
  winMax: $("win-max"),
  winClose: $("win-close"),
  btnImmersive: $("btn-immersive"),
  chat: $("chat"),
  chatScrollBottom: $("chat-scroll-bottom"),
  chatTurnNavToggle: $("chat-turn-nav-toggle"),
  chatTurnNavBadge: $("chat-turn-nav-badge"),
  chatTurnNav: $("chat-turn-nav"),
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
  sessionChangesBar: $("session-changes-bar"),
  sessionChanges: $("session-changes"),
  slashPopup: $("slash-popup"),
  contextRefPopup: $("context-ref-popup"),
  modelPicker: $("model-picker"),
  modelPickerLabel: $("model-picker-label"),
  modelPickerEffort: $("model-picker-effort"),
  modelPopover: $("model-popover"),
  modelDrawer: $("model-drawer"),
  codexFastToggle: $("codex-fast-toggle"),
  sessionProjectLabel: $("session-project-label"),
  sessionProjectPicker: $("session-project-picker"),
  projectSwitcher: $("project-switcher"),
  composerMetrics: $("composer-metrics"),
  btnTerminal: $("btn-terminal"),
  btnGeneralSettings: $("btn-general-settings"),
  btnCommandPalette: $("btn-command-palette"),
  btnRemoteControl: $("btn-remote-control"),
  usagePanel: $("usage-panel"),
  btnSound: $("btn-sound"),
  btnNotifications: $("btn-notifications"),
  notifBadge: $("notif-badge"),
  btnExport: $("btn-export"),
  btnTheme: $("btn-theme"),
  btnSystemProxy: $("btn-system-proxy"),
  btnProvider: $("btn-provider"),
  btnProviderManager: $("btn-provider-manager"),
  providerPickerLabel: $("provider-picker-label"),
  providerPickerList: $("provider-picker-list"),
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
  pinnedList: $("pinned-list"),
  projectList: $("project-list"),
  btnAddProject: $("btn-add-project"),
  sessionList: $("session-list"),
  sessionFilter: $("session-filter"),
  sidebarSearch: $("sidebar-search"),
  btnSidebarSearch: $("btn-sidebar-search"),
  btnActiveSessions: $("btn-active-sessions"),
  btnNewSession: $("btn-new-session"),
  btnNewChat: $("btn-new-chat"),
  unscopedGroup: $("unscoped-group"),
  unscopedHead: $("unscoped-head"),
  connDot: $("conn-dot"),
  sidebar: $("sidebar"),
  sidebarResizer: $("sidebar-resizer"),
  btnSidebar: $("btn-sidebar"),
  statusText: $("status-text"),
  queueChips: $("queue-chips"),
  emptyStarters: $("empty-starters"),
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
  codexAccountConnected: false,
  codexFastMode: false,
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
  autoThinking: false, // 思考档位「自动」：发送时按消息复杂度临时决定档位
  commands: [],
  sessions: [],
  pinned: new Set(), // 置顶会话文件
  projectFilter: "",
  runningSessions: new Map(), // 正在运行的会话：file -> cwd
  runDetails: new Map(), // 各会话运行阶段：file -> { cwd, phase, startedAt }
  runStarts: new Map(), // 各会话本次运行的开始时间：file -> ms（切换重挂时计时不重置）
  runPhase: null, // 当前会话运行阶段
  runStartedAt: null,
  runLastActivityAt: null,
  backgroundTasks: [], // 当前会话中尚未结束的异步测试（不随 agent_settled 清除）
  turnPresentationRevision: 0, // 防止旧轮次的异步总结改写当前运行态
  settlingTurnRevision: null, // agent_end 与 settled 之间的运行代次
  sessionFilter: "",
  sessionActiveOnly: false, // 只看运行中 / 待查看
  projectsCollapsed: false, // 项目栏折叠
  sidebarCollapsed: false, // 侧边栏折叠状态
  blocks: [], // 聊天块（按展示顺序）
  toolBlocks: new Map(), // toolCallId -> activityGroup 内的工具块
  currentActivityGroup: null, // 当前相邻工具批次的执行记录组；可见助手文本会切段
  currentAssistant: null, // 正在流式的助手块
  retryArtifact: null, // 已隐藏但在恢复 prompt 失败时需要重新显示的助手块
  retryArtifactHandled: false, // 已在 agent_end 移除中间失败，避免隐藏重试消息时重复删块
  isStreaming: false,
  queue: { steering: [], followUp: [] },
  sendQueues: new Map(), // sessionFile -> { items: [], paused }（本地发送队列，运行中发送的消息默认排队）
  statusEntries: new Map(),
  widgets: new Map(),
  todo: null, // todo/todo_batch 最新任务快照 { tasks: [...], nextId }
  todoCollapsed: true, // 每次进入会话默认折叠；当前会话内保留用户手动展开状态
  inspectorOpen: false,
  inspectorTab: "files",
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

/** 错误详情弹窗（完整错误文本，可复制，可附带恢复操作） */
function showErrorDetail(title, detail, actions = []) {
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
  const previousFocus = document.activeElement;
  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      done();
    }
  };
  const done = () => {
    document.removeEventListener("keydown", onKeyDown, true);
    els.appModalOverlay.classList.add("hidden");
    if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
  };
  for (const action of actions) {
    if (!action || typeof action.run !== "function" || !action.label) continue;
    buttons.appendChild(createErrorActionButton(action, { onSuccess: done }));
  }
  m.appendChild(buttons);
  closeBtn.addEventListener("click", done);
  els.appModalOverlay.onclick = (e) => {
    if (e.target === els.appModalOverlay) done();
  };
  document.addEventListener("keydown", onKeyDown, true);
  els.appModalOverlay.classList.remove("hidden");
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

const CHAT_BOTTOM_THRESHOLD = 80;
// 贴底重试窗口：覆盖 content-visibility 把屏幕外内容渲染出来所需的若干帧。
const CHAT_BOTTOM_SETTLE_MS = 1500;
let stickToBottom = true;
let bottomSettleRaf = 0;
let bottomSettleUntil = 0;

function chatBottomDistance() {
  const el = els.chat;
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function updateChatScrollButton() {
  const hasOverflow = els.chat.scrollHeight > els.chat.clientHeight + 1;
  els.chatScrollBottom.classList.toggle("hidden", !hasOverflow || stickToBottom);
}

els.chat.addEventListener("scroll", () => {
  // 贴底补偿期间的 scroll 事件几乎都不是用户意图：重建聊天清空 DOM 会把 scrollTop
  // 复位，补偿自己写入的 scrollTop 也会触发 scroll。这些事件如果参与判定，
  // 会在内容真正撑开之前把 stickToBottom 判成 false，贴底就再也执行不了。
  // 真正的用户滚动一定先经过 wheel / 触摸 / 按键 / 拖拽滚动条，那里已经取消了补偿。
  if (!bottomSettleRaf) stickToBottom = chatBottomDistance() < CHAT_BOTTOM_THRESHOLD;
  updateChatScrollButton();
});
// 用户一有主动滚动的动作就交还控制权，别把人硬拽回底部。
for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
  els.chat.addEventListener(type, cancelBottomSettle, { passive: true });
}
els.chat.addEventListener("load", (event) => {
  if (event.target instanceof HTMLImageElement) scrollToBottom();
}, true);

els.chatScrollBottom.addEventListener("click", () => {
  scrollToBottom(true);
});

function cancelBottomSettle() {
  if (bottomSettleRaf) cancelAnimationFrame(bottomSettleRaf);
  bottomSettleRaf = 0;
  bottomSettleUntil = 0;
}

function preserveChatScroll(anchor, update) {
  const top = anchor.getBoundingClientRect().top;
  cancelBottomSettle();
  stickToBottom = false;
  update();
  els.chat.scrollTop += anchor.getBoundingClientRect().top - top;
  updateChatScrollButton();
}

/**
 * 聊天块用了 content-visibility: auto：屏幕外的块先按 contain-intrinsic-size 占位
 * 参与布局，浏览器要到后面的帧才真正渲染它们。所以刚重建完聊天时同步读到的
 * scrollHeight 还是占位高度，一次性赋值只会贴到「占位版」的底部，等真实高度撑开后
 * 就停在半路——回答越长偏得越远，表现就是切回会话只看到开头、看不见模型输出。
 * 这里在随后的一小段时间里跟着变化的高度持续贴底；用户一动手就由
 * cancelBottomSettle 交还控制权。
 */
function settleScrollToBottom() {
  bottomSettleUntil = performance.now() + CHAT_BOTTOM_SETTLE_MS;
  if (bottomSettleRaf) return;
  let lastHeight = -1;
  const step = () => {
    bottomSettleRaf = 0;
    if (!stickToBottom) return; // 已经不该贴底了（如跳转到某一轮）
    const height = els.chat.scrollHeight;
    if (height !== lastHeight) {
      lastHeight = height;
      els.chat.scrollTop = height;
      updateChatScrollButton();
    }
    if (performance.now() < bottomSettleUntil) bottomSettleRaf = requestAnimationFrame(step);
  };
  bottomSettleRaf = requestAnimationFrame(step);
}

function scrollToBottom(force) {
  if (force) stickToBottom = true;
  if (force || stickToBottom) {
    els.chat.scrollTop = els.chat.scrollHeight;
    settleScrollToBottom();
  }
  updateChatScrollButton();
}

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
  if (isEmptyProjectCwd(p)) return "空项目";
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
  return isEmptyProjectCwd(cwd) ? "空项目" : String(cwd || "");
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

    const previousFocus = document.activeElement;
    let settled = false;
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        done(false);
        return;
      }
      if (event.key === "Tab") {
        const focusables = [...m.querySelectorAll("button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])")]
          .filter((el) => el.getClientRects().length);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown, true);
      els.appModalOverlay.classList.add("hidden");
      if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
      resolve(value);
    };
    const confirm = () => done(field ? field.value.trim() : true);
    cancelBtn.addEventListener("click", () => done(false));
    okBtn.addEventListener("click", confirm);
    els.appModalOverlay.onclick = (e) => {
      if (e.target === els.appModalOverlay) done(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    els.appModalOverlay.classList.remove("hidden");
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
