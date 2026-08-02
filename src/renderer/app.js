// pi desktop 渲染进程 —— 基于 pi RPC 事件的聊天界面
"use strict";

/* global Markdown, PiThinkingFilter, PiMemoryCache, PiMessageErrors */

const api = window.piDesktop;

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
  winMin: $("win-min"),
  winMax: $("win-max"),
  winClose: $("win-close"),
  chat: $("chat"),
  chatLoading: $("chat-loading"),
  input: $("input"),
  btnSend: $("btn-send"),
  btnStop: $("btn-stop"),
  streamingIndicator: $("streaming-indicator"),
  slashPopup: $("slash-popup"),
  modelPicker: $("model-picker"),
  modelPickerLabel: $("model-picker-label"),
  modelPopover: $("model-popover"),
  thinkingPicker: $("thinking-picker"),
  thinkingPickerLabel: $("thinking-picker-label"),
  thinkingPopover: $("thinking-popover"),
  stats: $("stats"),
  statsPopover: $("stats-popover"),
  btnUsageDashboard: $("btn-usage-dashboard"),
  usagePanel: $("usage-panel"),
  btnSound: $("btn-sound"),
  btnExport: $("btn-export"),
  btnTheme: $("btn-theme"),
  themePopover: $("theme-popover"),
  themeList: $("theme-list"),
  accentList: $("accent-list"),
  sessionName: $("session-name"),
  pinnedSection: $("pinned-section"),
  pinnedList: $("pinned-list"),
  projectList: $("project-list"),
  btnAddProject: $("btn-add-project"),
  sessionList: $("session-list"),
  sessionFilter: $("session-filter"),
  btnNewSession: $("btn-new-session"),
  connDot: $("conn-dot"),
  sidebar: $("sidebar"),
  sidebarResizer: $("sidebar-resizer"),
  btnSidebar: $("btn-sidebar"),
  statusText: $("status-text"),
  statusRight: $("status-right"),
  sidebarFooter: $("sidebar-footer"),
  queueChips: $("queue-chips"),
  widgetArea: $("widget-area"),
  modalOverlay: $("modal-overlay"),
  modal: $("modal"),
  appModalOverlay: $("app-modal-overlay"),
  appModal: $("app-modal"),
  providersOverlay: $("providers-overlay"),
  providersModal: $("providers-modal"),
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
  toasts: $("toasts"),
  btnAttach: $("btn-attach"),
  attachTray: $("attach-tray"),
  dropOverlay: $("drop-overlay"),
  btnGit: $("btn-git"),
  btnDb: $("btn-db"),
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

const state = {
  cwd: null,
  projects: [],
  connected: false,
  projectConnecting: false,
  session: null, // get_state 数据
  activeFile: null, // 当前展示的会话文件（事件按此区分前台/后台）
  activeMsgCount: 0, // 当前会话消息数（0 = 空会话，离开时自动清理）
  renderStart: 0, // 懒加载：DOM 中已渲染的起始块下标
  history: { cursor: 0, hasMore: false, total: 0, remaining: 0, loading: false },
  models: [],
  thinkingLevels: ["off"],
  commands: [],
  sessions: [],
  pinned: new Set(), // 置顶会话文件
  runningSessions: new Map(), // 正在运行的会话：file -> cwd
  runStarts: new Map(), // 各会话本次运行的开始时间：file -> ms（切换重挂时计时不重置）
  sessionFilter: "",
  sidebarCollapsed: false, // 侧边栏折叠状态
  blocks: [], // 聊天块（按展示顺序）
  toolBlocks: new Map(), // toolCallId -> activityGroup 内的工具块
  currentActivityGroup: null, // 当前用户请求唯一的执行记录组
  currentAssistant: null, // 正在流式的助手块
  retryArtifact: null, // 已隐藏但在恢复 prompt 失败时需要重新显示的助手块
  retryArtifactHandled: false, // 已在 agent_end 移除中间失败，避免隐藏重试消息时重复删块
  isStreaming: false,
  queue: { steering: [], followUp: [] },
  sendQueues: new Map(), // sessionFile -> { items: [], paused }（本地发送队列，运行中发送的消息默认排队）
  statusEntries: new Map(),
  widgets: new Map(),
  todo: null, // todo/todo_batch 最新任务快照 { tasks: [...], nextId }
  stats: null,
  pendingAttachments: [], // 待发送附件（图片 base64 / 文件路径引用）
};

let blockSeq = 0;
const nextBlockId = () => `b${++blockSeq}`;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function toast(message, kind = "info", ms = 5200) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  els.toasts.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/** 错误详情弹窗（完整错误文本，可复制） */
function showErrorDetail(title, detail) {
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
  copyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(detail);
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
  });
  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-send";
  closeBtn.textContent = "关闭";
  buttons.appendChild(copyBtn);
  buttons.appendChild(closeBtn);
  m.appendChild(buttons);
  const done = () => els.appModalOverlay.classList.add("hidden");
  closeBtn.addEventListener("click", done);
  els.appModalOverlay.onclick = (e) => {
    if (e.target === els.appModalOverlay) done();
  };
  els.appModalOverlay.classList.remove("hidden");
}

/** 错误 toast：摘要 + 「查看详情」链接展开完整错误 */
function showErrorToast(message, detail) {
  const el = document.createElement("div");
  el.className = "toast error";
  el.textContent = message + " ";
  if (detail) {
    const link = document.createElement("button");
    link.className = "toast-detail-link";
    link.textContent = "查看详情";
    link.addEventListener("click", () => {
      showErrorDetail(message, detail);
      el.remove();
    });
    el.appendChild(link);
  }
  els.toasts.appendChild(el);
  setTimeout(() => el.remove(), detail ? 15000 : 8000);
}

function escapeHtml(s) {
  return Markdown.escapeHtml(s == null ? "" : String(s));
}

let stickToBottom = true;
els.chat.addEventListener("scroll", () => {
  const el = els.chat;
  stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
});

function scrollToBottom(force) {
  if (force || stickToBottom) els.chat.scrollTop = els.chat.scrollHeight;
}

function fmtTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60e3) return "刚刚";
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)} 天前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

/** 会话列表按日期分组：今天 / 昨天 / 本周 / 更早 */
function sessionDayGroup(ms) {
  const d = new Date(ms);
  const now = new Date();
  const dayStart = (t) => { const x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
  const days = Math.floor((dayStart(now) - dayStart(d)) / 86400e3);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 7) return "本周";
  return "更早";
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

function fmtPercent(p) {
  if (p == null) return "?";
  return p >= 10 ? String(Math.round(p)) : p.toFixed(1);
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
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

// ---------------------------------------------------------------------------
// 应用内确认弹窗（Electron 不支持 window.confirm）
// ---------------------------------------------------------------------------

function confirmDialog({ title, message, okText = "确定", cancelText = "取消", danger = false }) {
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

    const done = (value) => {
      els.appModalOverlay.classList.add("hidden");
      resolve(value);
    };
    cancelBtn.addEventListener("click", () => done(false));
    okBtn.addEventListener("click", () => done(true));
    els.appModalOverlay.onclick = (e) => {
      if (e.target === els.appModalOverlay) done(false);
    };
    els.appModalOverlay.classList.remove("hidden");
    okBtn.focus();
  });
}

// ---------------------------------------------------------------------------
// 聊天块：模型 + 渲染
// ---------------------------------------------------------------------------

function chatInner() {
  let inner = els.chat.querySelector(".chat-inner");
  if (!inner) {
    els.chat.innerHTML = "";
    inner = document.createElement("div");
    inner.className = "chat-inner";
    els.chat.appendChild(inner);
  }
  return inner;
}

function renderEmptyState() {
  const pending = state.projectConnecting;
  const unavailable = !pending && !state.connected;
  els.chat.innerHTML = `
    <div class="chat-empty">
      <span class="empty-logo">π</span>
      <h2>${pending || unavailable ? escapeHtml(projectName(state.cwd || "")) : "开始新的对话"}</h2>
      <p>${pending
        ? `正在准备 <b>${escapeHtml(state.cwd || "")}</b> 的项目环境…`
        : unavailable
          ? `暂时无法连接 <b>${escapeHtml(state.cwd || "")}</b>。`
          : `pi 已在 <b>${escapeHtml(state.cwd || "")}</b> 就绪。<br>可以让它读代码、修 bug、跑命令、做重构。`}</p>
      <div class="empty-suggestions" ${pending || unavailable ? "hidden" : ""}>
        <button class="suggestion-chip" data-q="介绍一下这个项目的整体结构、入口和核心模块">
          <span class="suggestion-title">项目结构概览</span><span class="suggestion-sub">入口 · 核心模块</span>
        </button>
        <button class="suggestion-chip" data-q="检查最近的改动，找出潜在问题并给出修复建议">
          <span class="suggestion-title">审查最近改动</span><span class="suggestion-sub">潜在问题 · 修复建议</span>
        </button>
        <button class="suggestion-chip" data-q="为核心逻辑补充单元测试，先分析现有测试覆盖情况">
          <span class="suggestion-title">补充单元测试</span><span class="suggestion-sub">先分析覆盖情况</span>
        </button>
      </div>
      <p class="hint-keys">Enter 发送 · Shift+Enter 换行 · 可粘贴 / 拖入图片与文件 · / 命令 · Esc 中断</p>
    </div>`;
  els.chat.querySelectorAll(".suggestion-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      els.input.value = chip.dataset.q;
      autogrow();
      els.input.focus();
    });
  });
}

// 中文化动作标签（Codex 风格：动作 + 目标）
const TOOL_LABELS = {
  read: "读取",
  edit: "编辑",
  write: "写入",
  grep: "搜索",
  find: "查找",
  ls: "列表",
  todo: "任务",
  todo_batch: "任务",
  subagent: "子代理",
};

// 从 unified diff 统计增删行数
function diffStats(patch) {
  let add = 0, del = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) add++;
    else if (line.startsWith("-")) del++;
  }
  return { add, del };
}

function toolKeyArg(args) {
  if (!args || typeof args !== "object") return "";
  const preferred = ["path", "command", "pattern", "file_path", "filePath", "query", "url"];
  for (const key of preferred) {
    if (typeof args[key] === "string") return args[key];
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string") return value.length > 90 ? value.slice(0, 90) + "…" : value;
  }
  return "";
}

function resultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result.output === "string") return result.output;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text || "")
      .join("\n");
  }
  return "";
}

// --- todo 面板（rpiv-todo 扩展支持） --------------------------------------------
//
// rpiv-todo 的 TUI 面板用组件工厂注册 setWidget，RPC 模式会丢弃工厂（仅支持字符串
// 数组），因此桌面端收不到任何面板数据。但每次 todo 工具调用的 result.details 都带
// 完整任务快照 { tasks, nextId }，历史消息中也持久化了 details —— 这里直接解析快照，
// 自己渲染面板。与扩展本体一致的规则：
//   - 错误结果（details.error / isError）不改状态；
//   - 重放 = 取最后一条合法快照（last-write-wins）；
//   - status === "deleted" 不显示；clear 后快照为空 → 面板隐藏。

const TODO_TOOL_NAME = "todo";
const TODO_BATCH_TOOL_NAME = "todo_batch";
const TODO_TOOL_NAMES = new Set([TODO_TOOL_NAME, TODO_BATCH_TOOL_NAME]);

function isTodoTool(name) {
  return TODO_TOOL_NAMES.has(name);
}
const TODO_STATUSES = new Set(["pending", "in_progress", "completed", "deleted"]);
const TODO_ACTION_LABELS = { create: "新建", update: "更新", list: "列表", get: "查看", delete: "删除", clear: "清空", batch: "批量" };

// 自动重试是传输层恢复动作：新旧标记都不渲染，也不另起一轮统计。
const AUTO_CONTINUE_PREFIXES = ["[[pi-desktop:auto-retry]]", "（系统自动发送："];

function isAutoContinueMessage(text) {
  return AUTO_CONTINUE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** 归一化单条任务（rpiv-todo v2 格式）；非法条目返回 null。 */
function normalizeTodoTask(t) {
  if (!t || typeof t.id !== "number") return null;
  return {
    id: t.id,
    subject: typeof t.subject === "string" ? t.subject : "",
    status: TODO_STATUSES.has(t.status) ? t.status : "pending",
    activeForm: typeof t.activeForm === "string" ? t.activeForm : "",
    blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.filter((n) => typeof n === "number") : [],
  };
}

/** 归一化 todo 工具 details 为面板快照；不是合法快照时返回 null。 */
function normalizeTodoDetails(details) {
  if (!details || typeof details !== "object" || typeof details.nextId !== "number") return null;
  if (Array.isArray(details.tasks)) {
    return { tasks: details.tasks.map(normalizeTodoTask).filter(Boolean), nextId: details.nextId };
  }
  // 兼容 pi 官方示例扩展 todo.ts 的旧快照格式（details.todos + done 布尔）
  if (Array.isArray(details.todos)) {
    const tasks = details.todos
      .map((t) => (t && typeof t.id === "number"
        ? { id: t.id, subject: typeof t.text === "string" ? t.text : "", status: t.done ? "completed" : "pending", activeForm: "", blockedBy: [] }
        : null))
      .filter(Boolean);
    return { tasks, nextId: details.nextId };
  }
  return null;
}

/** 实时通道：todo 工具成功执行后记录最新任务快照。 */
function applyTodoDetails(details) {
  const snapshot = normalizeTodoDetails(details);
  if (snapshot) state.todo = snapshot;
}

/**
 * 重放通道：从一页历史消息中按顺序应用 todo 快照。
 * reset 用于会话整体加载（先清空再重放）；翻前页（更早的消息）时 state.todo 为 null
 * 说明首屏页没有任何快照，用更早页的最后一条做种子，否则不动（更早的快照必然更旧）。
 */
function replayTodoFromMessages(messages, { reset = false } = {}) {
  if (reset) state.todo = null;
  for (const message of messages || []) {
    if (!message || message.role !== "toolResult" || !isTodoTool(message.toolName)) continue;
    const snapshot = normalizeTodoDetails(message.details);
    if (snapshot) state.todo = snapshot;
  }
}

/** 单条任务行 HTML（执行记录中的 todo 工具正文使用）。 */
function todoRowHtml(task) {
  const terminal = task.status === "completed" || task.status === "deleted";
  const glyph = task.status === "completed" ? "✓" : task.status === "in_progress" ? "◐" : "○";
  const cls = task.status === "completed" ? "done" : task.status === "in_progress" ? "active" : "pending";
  let subject = escapeHtml(task.subject);
  if (task.status === "in_progress" && task.activeForm) {
    subject += ` <span class="todo-af">${escapeHtml(task.activeForm)}</span>`;
  }
  const blocked = !terminal && task.blockedBy.length > 0;
  const blockedHtml = blocked
    ? `<span class="todo-blocked" title="被这些任务阻塞">⛔ ${task.blockedBy.map((id) => "#" + id).join(" ")}</span>`
    : "";
  return `<div class="todo-row ${cls}"><span class="todo-glyph">${glyph}</span><span class="todo-subject">${subject}</span>${blockedHtml}</div>`;
}

/** todo 工具卡的标题关键参数：动作 · 主题/#id。 */
function todoKeyArg(args) {
  if (!args || typeof args.action !== "string") return "";
  const parts = [TODO_ACTION_LABELS[args.action] || args.action];
  if (typeof args.subject === "string" && args.subject) parts.push(args.subject);
  else if (typeof args.id === "number") parts.push(`#${args.id}`);
  return parts.join(" · ");
}

function renderDiff(patch) {
  return patch
    .split("\n")
    .map((line) => {
      let cls = "diff-ctx";
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) cls = "diff-meta";
      else if (line.startsWith("@@")) cls = "diff-hunk";
      else if (line.startsWith("+")) cls = "diff-add";
      else if (line.startsWith("-")) cls = "diff-del";
      return `<div class="${cls}">${escapeHtml(line) || " "}</div>`;
    })
    .join("");
}

function buildBlockEl(block) {
  switch (block.kind) {
    case "user": {
      // pi CLI 风格：❯ 前缀 + 纯文本，不用气泡
      const el = document.createElement("div");
      el.className = "msg-user-line";
      const imgs = (block.images || [])
        .map((img) => {
          const src = img.source ? `data:${img.source.mediaType};base64,${img.source.data}` : `data:${img.mimeType};base64,${img.data}`;
          return `<img src="${src}" alt="附件">`;
        })
        .join("");
      el.innerHTML = `<span class="user-chevron">❯</span><div class="user-text">${escapeHtml(block.text)}${imgs}</div>`;
      return el;
    }

    case "assistant": {
      // 无头像，全宽纯文本
      const el = document.createElement("div");
      el.className = "msg-assistant";
      el.innerHTML = `<div class="assistant-body"></div>`;
      renderAssistantBody(el.querySelector(".assistant-body"), block);
      return el;
    }

    case "activity": {
      const el = document.createElement("div");
      renderActivityGroup(el, block);
      return el;
    }

    case "tool": {
      const el = document.createElement("div");
      renderToolCard(el, block);
      if (block.name === "subagent") {
        el.addEventListener("click", (e) => {
          if (e.target.closest(".tool-header")) openSubagentBlock(block);
        });
      }
      return el;
    }

    case "notice": {
      const el = document.createElement("div");
      el.className = `notice ${block.level || ""}`;
      el.innerHTML = `<span class="pill">${escapeHtml(block.text)}</span>`;
      return el;
    }

    case "runStats": {
      const el = document.createElement("div");
      el.className = "run-stats";
      renderRunStatsEl(el, block);
      return el;
    }

    default:
      return document.createElement("div");
  }
}

// --- 助手消息：增量渲染（性能） ------------------------------------------------
// 每个文本 part 对应一个 DOM 元素，仅在该 part 内容变化时重渲染，
// 流式期间避免整条消息反复 innerHTML（长消息下是 O(n²) 的 Markdown 解析）。
// 思考过程不展示（Codex 风格）：流式时仅显示「思考中」动效。

// 部分模型把思考过程以内联标签放在文本里：统一折叠不展示。
const stripThinkParts = (parts) => PiThinkingFilter.stripThinkingParts(parts);

function createTextEl() {
  const el = document.createElement("div");
  el.className = "md";
  return el;
}

function renderAssistantBody(bodyEl, block) {
  const content = (block.message && block.message.content) || [];
  const visible = content.filter((p) => p.type === "text");
  const visibleTexts = stripThinkParts(visible.map((p) => p.text));
  const fileContext = visibleTexts.join("\n");
  if (!block.partEls) block.partEls = [];

  // meta 元素始终在最后（bodyEl 重建后需重新挂载）
  if (!block.metaEl) {
    block.metaEl = document.createElement("div");
    block.metaEl.className = "assistant-meta";
    block.metaEl.style.display = "none";
  }
  if (block.metaEl.parentNode !== bodyEl) bodyEl.appendChild(block.metaEl);

  // part 数变少时移除多余元素（消息被替换等场景）
  while (block.partEls.length > visible.length) {
    const rec = block.partEls.pop();
    if (rec.el && rec.el.parentNode) rec.el.parentNode.removeChild(rec.el);
  }

  for (let i = 0; i < visible.length; i++) {
    const part = visible[i];
    let rec = block.partEls[i];
    if (!rec) {
      rec = { type: null, el: null, rendered: undefined };
      block.partEls[i] = rec;
    }
    if (rec.type !== part.type) {
      if (rec.el && rec.el.parentNode) rec.el.parentNode.removeChild(rec.el);
      rec.el = null;
      rec.rendered = undefined;
      rec.type = part.type;
    }
    if (!rec.el || rec.el.parentNode !== bodyEl) {
      // 元素不存在或挂在旧 bodyEl 上（rebuildChat 后），重新创建
      rec.el = createTextEl();
      rec.rendered = undefined;
      bodyEl.insertBefore(rec.el, block.metaEl);
    }
    // 文本：仅可见内容变化时重渲染；内联 reasoning 段已在上面统一过滤。
    const text = visibleTexts[i];
    if (rec.rendered !== text) {
      rec.empty = !text.trim();
      rec.el.innerHTML = Markdown.render(text);
      rec.el.style.display = rec.empty ? "none" : "";
      rec.rendered = text;
      processFileChips(rec.el, { sourceText: fileContext });
    } else {
      rec.el
        .querySelectorAll("[data-file-path].file-ref-candidate, a.file-chip[data-file-path]")
        .forEach((ref) => setFileRefContext(ref, fileContext));
    }
  }

  // 流式占位符：还没有可见文本输出时显示「思考中」动效（不展示思考内容）
  const anyText = visible.some((p, i) => block.partEls[i] && block.partEls[i].empty === false);
  if (!anyText && block.streaming) {
    if (!block.phEl) {
      block.phEl = document.createElement("span");
      block.phEl.className = "streaming-thought";
      block.phEl.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span>思考中</span>';
    }
    if (!block.phEl.parentNode) bodyEl.insertBefore(block.phEl, block.metaEl);
  } else if (block.phEl && block.phEl.parentNode) {
    block.phEl.parentNode.removeChild(block.phEl);
  }

  const meta = [];
  if (block.stopReason === "error") {
    const errorText = PiMessageErrors.getAssistantErrorText(block.message);
    meta.push(
      '<span class="assistant-error" role="alert">' +
        '<span class="assistant-error-label">出错</span>' +
        `<span class="assistant-error-message">${escapeHtml(errorText)}</span>` +
      "</span>"
    );
  }
  if (block.stopReason === "aborted") meta.push("已中断");
  const metaHtml = meta.join(" · ");
  if (block.metaEl.innerHTML !== metaHtml) block.metaEl.innerHTML = metaHtml;
  block.metaEl.style.display = meta.length ? "" : "none";
}

// --- 本轮运行状态（挂在用户消息下的实时耗时/成本行） ---------------------------
// 一次用户提问 → agent 完成回答 算「一轮」。runStats 块从 message_start(user) 起
// 就挂在该轮问题下方并持续跳动（脉动圆点 + 递增耗时 + 随步骤累加的成本）；
// 轮次结束时定格为最终值（中断/出错带标签），保持原位不消失——
// Codex 风格：完成信息作为该轮提问的状态头留在原地，不打断阅读流。
// steer 插队提问会先定格上一段再另起一段；自动重试（willRetry）不算轮次结束。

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
    el.addEventListener("click", (event) => {
      if (!event.target.closest(".activity-header")) return;
      group.expanded = !group.expanded;
      if (group.expanded) mountActivityItems(group);
      else {
        el.querySelector(".activity-body").replaceChildren();
        for (const item of group.items) item.el = null;
      }
      refreshActivityGroup(group);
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
  return `<div class="tool-command-detail"><span class="tool-command-prompt" aria-hidden="true">$</span><code>${escapeHtml(command || "（命令内容不可用）")}</code></div>`;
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
  el.className = `tool-card${isCommand ? " tool-card-command" : ""} st-${block.status || "waiting"}`;
  const keyArg = isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args);

  const details = block.details || {};
  const patch = typeof details.patch === "string" && details.patch ? details.patch : null;

  // diff 统计徽章（+增 −删）
  let stats = null;
  if (patch) stats = diffStats(patch);
  else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    stats = { add: block.args.content.split("\n").length, del: 0 };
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

  // 非命令工具保留行数与耗时；命令详情直接显示具体命令与输出。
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
    el.innerHTML = `${commandDetailHtml(block)}<div class="tool-body"></div>`;
  } else {
    el.innerHTML =
      '<div class="tool-inline-header">' +
      statusHtml +
      nameHtml +
      `<span class="tool-keyarg">${escapeHtml(keyArg)}</span>` +
      badgeHtml +
      metaHtml +
      '</div><div class="tool-body"></div>';
  }
  const body = el.querySelector(".tool-body");
  const showBody = inlineToolShowsBody(block, patch);
  body.hidden = !showBody;
  if (showBody) {
    renderToolBody(body, block, { includeCommand: !isCommand });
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

function clearChat() {
  state.blocks = [];
  state.toolBlocks.clear();
  state.currentActivityGroup = null;
  state.currentAssistant = null;
  state.retryArtifact = null;
  state.retryArtifactHandled = false;
  state.renderStart = 0;
  unresolvedFileRefs.clear();
  runSummary = null;
  syncRunUiTimer(); // 切换会话：旧会话的统计块随 DOM 一起卸载
  sentinelObserver.disconnect();
  sentinelEl = null;
  els.chat.innerHTML = "";
}

// --- 历史懒加载（性能）：首屏只渲染最后 INITIAL_RENDER 块，向上滚动自动加载 ---

const INITIAL_RENDER = 40;
const RENDER_STEP = 30;
let sentinelEl = null;

const sentinelObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      if (en.isIntersecting) loadEarlierBlocks();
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

function insertEarlierBlocks() {
  if (state.renderStart <= 0) return;
  const inner = chatInner();
  const heightBefore = els.chat.scrollHeight;
  const from = Math.max(0, state.renderStart - RENDER_STEP);
  const frag = document.createDocumentFragment();
  for (let i = from; i < state.renderStart; i++) {
    const block = state.blocks[i];
    block.el = buildBlockEl(block);
    frag.appendChild(block.el);
  }
  state.renderStart = from;
  inner.insertBefore(frag, sentinelEl ? sentinelEl.nextSibling : inner.firstChild);
  updateSentinel();
  // 保持滚动位置，不跳屏
  els.chat.scrollTop += els.chat.scrollHeight - heightBefore;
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
  if (!state.history.hasMore || state.history.loading || !state.activeFile) return;
  const file = state.activeFile;
  const cursor = state.history.cursor;
  state.history.loading = true;
  updateSentinel();
  const heightBefore = els.chat.scrollHeight;
  const topBefore = els.chat.scrollTop;
  const response = await api.loadEarlierHistory(file, cursor);
  if (file !== state.activeFile) return;
  state.history.loading = false;
  if (!response || !response.ok) {
    updateSentinel();
    toast((response && response.error) || "加载更早消息失败", "error");
    return;
  }
  prependHistoryMessages(response.page.messages || [], response.page);
  applyHistoryPage(response.page);
  updateSentinel();
  els.chat.scrollTop = topBefore + els.chat.scrollHeight - heightBefore;
}

/** @param {object} page 主进程返回的历史分页元数据。 */
function applyHistoryPage(page) {
  state.history.cursor = page.cursor || 0;
  state.history.hasMore = !!page.hasMore;
  state.history.total = page.total || 0;
  state.history.remaining = page.remaining || 0;
  state.history.partialStart = !!page.partialStart;
  state.history.partialEnd = !!page.partialEnd;
}

/** @param {object[]} messages 更早一页消息；生成块后一次性前插。 */
function prependHistoryMessages(messages, page) {
  const built = createBlocksFromMessages(messages, page);
  mergeToolBlocksAtBoundary(built);
  mergeActivityGroupsAtBoundary(built, page);
  const inner = chatInner();
  const fragment = document.createDocumentFragment();
  for (const block of built.blocks) {
    block.el = buildBlockEl(block);
    fragment.appendChild(block.el);
  }
  state.blocks.unshift(...built.blocks);
  for (const [id, block] of built.toolBlocks) state.toolBlocks.set(id, block);
  inner.insertBefore(fragment, sentinelEl ? sentinelEl.nextSibling : inner.firstChild);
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
      if (groupIndex >= 0) state.blocks.splice(groupIndex, 1);
      if (group.el) group.el.remove();
      if (state.currentActivityGroup === group) state.currentActivityGroup = replacementGroup || null;
    } else {
      refreshActivityGroup(group);
    }
    return;
  }
  const index = state.blocks.indexOf(block);
  if (index >= 0) state.blocks.splice(index, 1);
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

/** 分页恰好切在同一用户请求中间时，把两页的执行记录继续合成一个。 */
function mergeActivityGroupsAtBoundary(built, page) {
  if (!page || !page.partialEnd || !state.history.partialStart) return;
  const older = built.lastActivityGroup;
  if (!older || !older.items.length) return;
  const firstUser = state.blocks.findIndex((block) => block.kind === "user");
  const prefix = firstUser < 0 ? state.blocks : state.blocks.slice(0, firstUser);
  const newer = prefix.find((block) => block.kind === "activity");
  if (!newer || newer === older) return;

  for (const item of newer.items) {
    if (older.items.includes(item)) continue;
    item.group = older;
    item.el = null;
    older.items.push(item);
  }
  if (newer.startedAt != null && (older.startedAt == null || newer.startedAt < older.startedAt)) older.startedAt = newer.startedAt;
  if (newer.endedAt != null && (older.endedAt == null || newer.endedAt > older.endedAt)) older.endedAt = newer.endedAt;
  older.expanded = older.expanded || newer.expanded;
  const index = state.blocks.indexOf(newer);
  if (index >= 0) state.blocks.splice(index, 1);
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

function appendBlock(block) {
  block.id = block.id || nextBlockId();
  state.blocks.push(block);
  const inner = chatInner();
  const empty = els.chat.querySelector(".chat-empty");
  if (empty) empty.remove();
  block.el = buildBlockEl(block);
  inner.appendChild(block.el);
  scrollToBottom();
}

function rerenderBlock(block) {
  if (block.kind === "tool" && block.group) refreshActivityGroup(block.group);
  if (!block.el) return;
  if (block.kind === "assistant") {
    renderAssistantBody(block.el.querySelector(".assistant-body"), block);
  } else if (block.kind === "activity") {
    refreshActivityGroup(block);
  } else if (block.kind === "tool") {
    renderToolCard(block.el, block);
  }
  scrollToBottom();
}

// 流式块的节流重渲染
const pendingRenders = new Set();
let renderScheduled = false;
function scheduleRender(block) {
  pendingRenders.add(block);
  if (renderScheduled) return;
  renderScheduled = true;
  setTimeout(() => {
    renderScheduled = false;
    for (const b of pendingRenders) rerenderBlock(b);
    pendingRenders.clear();
    scrollToBottom();
  }, 60);
}

function rebuildChat() {
  // 注意：不要在这里清空 state.blocks（历史数据由 buildBlocksFromMessages 填充）
  els.chat.innerHTML = "";
  state.currentAssistant = null;
  if (!state.blocks.length) {
    renderEmptyState();
    return;
  }
  // 只渲染最后一段，更早的消息滚动到顶部时按需加载
  state.renderStart = Math.max(0, state.blocks.length - INITIAL_RENDER);
  const inner = chatInner();
  ensureSentinel(inner);
  const frag = document.createDocumentFragment(); // 一次性挂载，避免逐个 append 触发回流
  for (let i = state.renderStart; i < state.blocks.length; i++) {
    const block = state.blocks[i];
    block.el = buildBlockEl(block);
    frag.appendChild(block.el);
  }
  inner.appendChild(frag);
  scrollToBottom(true);
}

// --- 历史消息 → 块 ------------------------------------------------------------

function toolBlockFromCall(toolCall) {
  return {
    id: nextBlockId(),
    kind: "tool",
    toolCallId: toolCall.id,
    name: toolCall.name,
    args: toolCall.arguments || {},
    status: "waiting",
    output: "",
    details: null,
    expanded: false,
  };
}

function assistantMessageVisible(message) {
  const content = Array.isArray(message && message.content) ? message.content : [];
  const texts = content.filter((part) => part && part.type === "text").map((part) => part.text || "");
  return stripThinkParts(texts).some((text) => text.trim()) || ["error", "aborted"].includes(message && message.stopReason);
}

/** 移除当前用户轮次里最后一个助手块；返回被移除的块。 */
function removeLastAssistantBlock(blocks) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.kind === "user") break;
    if (block.kind !== "assistant") continue;
    blocks.splice(i, 1);
    if (block.el) block.el.remove();
    if (state.currentAssistant === block) state.currentAssistant = null;
    return block;
  }
  return null;
}

function createBlocksFromMessages(messages, options = {}) {
  const blocks = [];
  const toolBlocks = new Map();
  let sawUser = false;
  let activityGroup = null;
  // 按用户消息切段：每轮（提问 → 最终回答）的耗时/成本统计块锚在该轮用户消息之后，
  // 与实时路径的 runStats 位置一致（历史块以消息时间戳直接定格）
  let turn = null; // { cost, startTs, lastTs, hasAssistant, anchorBlock, lastStopReason }
  const ensureActivityGroup = (startedAt) => {
    if (activityGroup) return activityGroup;
    activityGroup = createActivityGroup(startedAt);
    blocks.push(activityGroup);
    if (turn && !turn.anchorBlock) turn.anchorBlock = activityGroup;
    return activityGroup;
  };
  const flushTurn = () => {
    if (!turn || !turn.hasAssistant || !turn.anchorBlock) return;
    if (options.partialStart && !sawUser) return;
    const statsBlock = {
      id: nextBlockId(),
      kind: "runStats",
      startedAt: turn.startTs || turn.lastTs || Date.now(),
      cost: turn.cost,
      endedAt: turn.lastTs || turn.startTs || Date.now(),
      finalized: true,
      aborted: turn.lastStopReason === "aborted",
      error: turn.lastStopReason === "error",
    };
    blocks.splice(blocks.indexOf(turn.anchorBlock) + 1, 0, statsBlock);
  };
  const historyMessages = messages || [];
  for (let messageIndex = 0; messageIndex < historyMessages.length; messageIndex++) {
    const message = historyMessages[messageIndex];
    const previousMessage = messageIndex > 0 ? historyMessages[messageIndex - 1] : null;
    if (!message || !message.role) continue;

    if (message.role === "user") {
      const text = messageText(message).trim();
      if (isAutoContinueMessage(text)) {
        // 历史回放时同时移除被判定为无效的短前言/空回复，让重试保持为同一轮。
        removeLastAssistantBlock(blocks);
        continue;
      }
      flushTurn();
      sawUser = true;
      turn = null;
      activityGroup = null;
      const images = messageImages(message);
      if (!text && !images.length) continue;
      const userBlock = { id: nextBlockId(), kind: "user", text, images, ts: message.timestamp || null };
      blocks.push(userBlock);
      turn = { cost: 0, startTs: message.timestamp || null, lastTs: null, hasAssistant: false, anchorBlock: userBlock, lastStopReason: null };
      continue;
    }

    if (message.role === "assistant") {
      // Pi 的内部重试不会写入用户消息：两个相邻 assistant 中，前一个 error
      // 就是已经被下一次尝试取代的传输层中间失败。最后一次失败没有后继，仍保留。
      if (previousMessage && previousMessage.role === "assistant" && previousMessage.stopReason === "error") {
        removeLastAssistantBlock(blocks);
      }
      const visible = assistantMessageVisible(message);
      const block = visible
        ? {
            id: nextBlockId(),
            kind: "assistant",
            message,
            streaming: false,
            stopReason: message.stopReason,
            usage: message.usage,
          }
        : null;
      if (block) blocks.push(block);
      // 累计本轮成本与起止时间；切段时把统计块锚回该轮开头（用户消息之后）
      if (!turn) turn = { cost: 0, startTs: message.timestamp || null, lastTs: null, hasAssistant: false, anchorBlock: block, lastStopReason: null };
      if (!turn.anchorBlock && block) turn.anchorBlock = block;
      turn.hasAssistant = true;
      turn.lastStopReason = message.stopReason || null;
      if (message.timestamp) turn.lastTs = message.timestamp;
      const total = message.usage && message.usage.cost && message.usage.cost.total;
      if (total) turn.cost += total;
      for (const part of message.content || []) {
        if (part.type !== "toolCall") continue;
        const toolBlock = toolBlockFromCall(part);
        attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, { startedAt: message.timestamp });
        if (toolBlock.toolCallId) toolBlocks.set(toolBlock.toolCallId, toolBlock);
      }
      continue;
    }

    if (message.role === "toolResult") {
      let toolBlock = toolBlocks.get(message.toolCallId);
      if (!toolBlock) {
        toolBlock = {
          id: nextBlockId(),
          kind: "tool",
          toolCallId: message.toolCallId,
          name: message.toolName || "tool",
          args: {},
          status: "done",
          output: "",
          details: null,
          expanded: false,
        };
        attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, { startedAt: message.timestamp });
        if (message.toolCallId) toolBlocks.set(message.toolCallId, toolBlock);
      }
      toolBlock.output = resultText(message);
      toolBlock.details = message.details || null;
      toolBlock.status = message.isError || (toolBlock.details && toolBlock.details.error) ? "error" : "done";
      toolBlock.outputLineCount = message.__outputLineCount || 0;
      toolBlock.lazyEntryId = message.__historyEntryId || null;
      const endedAt = timestampMs(message.timestamp);
      if (endedAt != null && (toolBlock.group.endedAt == null || endedAt > toolBlock.group.endedAt)) toolBlock.group.endedAt = endedAt;
      continue;
    }

    if (message.role === "bashExecution") {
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
        expanded: false,
      };
      attachToolToActivityGroup(ensureActivityGroup(message.timestamp), toolBlock, {
        startedAt: message.timestamp,
        endedAt: message.timestamp,
      });
      continue;
    }

    // 扩展 / 自定义消息
    const text = messageText(message).trim();
    if (text) blocks.push({ id: nextBlockId(), kind: "notice", text, level: "" });
  }
  if (!options.partialEnd) flushTurn();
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

// ---------------------------------------------------------------------------
// RPC 事件处理
// ---------------------------------------------------------------------------

function handleEvent(raw) {
  if (!raw || typeof raw !== "object") return;
  const { __sf, ...event } = raw;

  // 按会话记录运行开始时间（先于前/后台过滤：后台会话的起止也要记账，
  // 这样切换到正在运行的会话时，「工作中」计时接着走而不是从 0 重来）
  if (__sf) {
    if (event.type === "agent_start") state.runStarts.set(__sf, Date.now());
    else if (event.type === "agent_end" || event.type === "agent_settled" || event.type === "__rpc_exit__") {
      state.runStarts.delete(__sf);
    }
  }

  // 用量是全局看板数据，后台会话的 usage 更新也必须穿透当前会话过滤。
  if (event.type === "__usage_updated__") {
    if (window.UsagePanel) window.UsagePanel.onUsageUpdated(event);
    return;
  }

  // 已打开的子代理标签先接收结构化工具事件，后台父会话同样实时更新。
  if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type) && window.SubagentPanel) {
    window.SubagentPanel.updateFromEvent(__sf || state.activeFile, event);
  }

  // 后台会话事件：不干扰当前视图；项目正在切换时 activeFile 为空，
  // 旧频道的迟到事件也必须走后台路径，不能写进新项目的空白页。
  if (__sf && __sf !== state.activeFile) {
    if (event.type === "agent_settled") {
      const s = state.sessions.find((x) => x.file === __sf);
      toast(`后台会话${s ? `「${s.title}」` : ""}已完成`, "info", 4000);
      notifyDone();
      refreshSessions();
      if (window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
    }
    return;
  }

  switch (event.type) {
    case "__pool_status__": {
      // 运行指示：主进程推送的运行中会话清单（跨项目）
      if (applyRunningSessions(event.running || [])) {
        renderSessionList();
        renderProjects();
      }
      return;
    }

    case "__rpc_exit__": {
      // 只有当前活动会话的意外退出才提示（主动停止已被主进程过滤）
      if (!state.connected) return;
      state.connected = false;
      setConnDot("disconnected");
      setStreaming(false);
      finalizeRunStats({ error: true }); // 进程死了，本轮定格为出错
      if (jumpPending) {
        // 进程死在插队中断途中 → 消息放回队列，不丢
        queueState().items.unshift(jumpPending);
        jumpPending = null;
        renderQueueChips();
      }
      const code = event.code != null ? `code ${event.code}` : event.signal || "unknown";
      if (SMOKE) console.log(`[smoke] rpc exit event ${code}`);
      toast(`pi 进程意外退出（${code}），正在自动重连…`, "error", 8000);
      setTimeout(() => {
        if (!state.connected && state.cwd) connectTo(state.cwd);
      }, 1500);
      return;
    }

    case "agent_start":
      setStreaming(true);
      setStatusEntry("agent", "运行中…");
      abortRequested = false;
      ensureRunSummary();
      return;

    case "agent_end":
    case "agent_settled":
      if (event.type === "agent_end") {
        if (event.willRetry || event.autoRetryPending) {
          // 中间失败不是本轮最终结果。立即移除，避免在下一次尝试开始前闪出红框。
          state.retryArtifact = removeLastAssistantBlock(state.blocks);
          state.retryArtifactHandled = true;
        } else {
          state.retryArtifact = null;
          state.retryArtifactHandled = false;
        }
      }
      if (!event.autoRetryPending && !event.willRetry) {
        setStreaming(false);
        setStatusEntry("agent", null);
      }
      // willRetry 的 agent_end 只是自动重试的中继：运行未结束，统计块保持跳动
      if (!event.willRetry && !event.autoRetryPending) {
        finalizeRunStats({
          aborted: abortRequested || !!(runSummary && runSummary.lastStopReason === "aborted"),
          error: !!(runSummary && runSummary.lastStopReason === "error"),
        });
      }
      if (event.type === "agent_settled") {
        if (event.autoRetryPending) return;
        if (runHadActivity && !abortRequested) notifyDone();
        runHadActivity = false;
        const wasAborted = abortRequested;
        abortRequested = false;
        refreshStats();
        refreshSessionsDebounced();
        handleQueueOnSettle(wasAborted, __sf);
        // 当前会话完成但其标签未激活（正在看 Git/数据库页）→ 标签打未读点
        if (__sf && window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
        if (SMOKE) {
          const assistant = state.blocks.find((b) => b.kind === "assistant");
          console.log(`[smoke] settled, blocks=${state.blocks.length}, streamed=${JSON.stringify(messageText((assistant || {}).message || {}))}`);
        }
      }
      return;

    case "auto_retry_failed":
      // 恢复 prompt 未能发出时，刚才的错误就是最终结果，必须重新展示。
      if (state.retryArtifact && !state.blocks.includes(state.retryArtifact)) appendBlock(state.retryArtifact);
      state.retryArtifact = null;
      state.retryArtifactHandled = false;
      setStreaming(false);
      setStatusEntry("agent", null);
      finalizeRunStats({ error: true });
      runHadActivity = false;
      refreshStats();
      refreshSessionsDebounced();
      return;

    case "message_start": {
      const message = event.message;
      if (!message) return;
      if (message.role === "user") {
        const text = messageText(message).trim();
        if (isAutoContinueMessage(text)) {
          // agent_end 已经处理过当前无效块；重连等丢事件场景再走兜底移除。
          if (state.retryArtifactHandled) {
            state.retryArtifact = null;
            state.retryArtifactHandled = false;
          } else removeLastAssistantBlock(state.blocks);
          return;
        }
        state.retryArtifact = null;
        state.retryArtifactHandled = false;
        state.activeMsgCount++;
        state.currentActivityGroup = null;
        const images = messageImages(message);
        if (text || images.length) {
          const userBlock = { kind: "user", text, images, ts: message.timestamp || null };
          appendBlock(userBlock);
          // steer 插队提问：上一段统计先定格，再为本问题另起一段
          if (runSummary && runSummary.statsBlock && !runSummary.statsBlock.finalized) finalizeRunStats({});
          newRunStatsBlock(userBlock);
        }
      } else if (message.role === "assistant") {
        // 已收到下一次模型消息，说明恢复 prompt 确实启动；旧错误不再需要回滚。
        state.retryArtifact = null;
        state.retryArtifactHandled = false;
        state.activeMsgCount++;
        // 首条助手消息产生时 pi 才把会话文件落盘 → 尽快刷新列表换成真实数据
        if (pendingStubs.has(state.activeFile)) refreshSessionsDebounced();
        const block = newAssistantBlock(message, true);
        state.currentAssistant = block;
        appendBlock(block);
      }
      return;
    }

    case "message_update": {
      const message = event.message;
      if (!message || message.role !== "assistant") return;
      let block = state.currentAssistant;
      if (!block) {
        block = newAssistantBlock(message, true);
        state.currentAssistant = block;
        appendBlock(block);
        return;
      }
      block.message = message;
      scheduleRender(block);
      return;
    }

    case "message_end": {
      const message = event.message;
      if (!message) return;
      if (message.role === "assistant") {
        const block = state.currentAssistant;
        trackAssistantEnd(message); // 无论块是否存在（迟连接漏 start）都累计本轮成本
        if (block) {
          block.message = message;
          block.streaming = false;
          block.stopReason = message.stopReason;
          block.usage = message.usage;
          if (assistantMessageVisible(message)) {
            rerenderBlock(block);
          } else {
            const index = state.blocks.indexOf(block);
            if (index >= 0) state.blocks.splice(index, 1);
            if (block.el) block.el.remove();
          }
          state.currentAssistant = null;
        }
        // 迟连接时补齐未收到 start 事件的工具记录；仍归入本次用户请求的唯一执行组。
        for (const part of message.content || []) {
          if (part.type === "toolCall" && part.id && !state.toolBlocks.has(part.id)) {
            const toolBlock = toolBlockFromCall(part);
            state.toolBlocks.set(part.id, toolBlock);
            appendToolBlock(toolBlock, { startedAt: message.timestamp });
          }
        }
        // 每条助手消息落地即刷新右上角 token/上下文统计，
        // 不必等整轮 agent_settled（一轮可能跑很久，期间一直显示旧值）
        refreshStats();
        // 消息落地时复查文件 chip：轮次中「待生成」的文件此刻一般已写完，
        // 之前降级为普通样式的引用可升级为可点击 chip
        recheckUnresolvedFileChips();
      } else if (message.role === "toolResult" && message.usage) {
        refreshStats();
      }
      return;
    }

    case "tool_execution_start": {
      let block = state.toolBlocks.get(event.toolCallId);
      if (!block) {
        block = { kind: "tool", toolCallId: event.toolCallId, expanded: false };
        state.toolBlocks.set(event.toolCallId, block);
      }
      block.name = event.toolName;
      block.args = event.args || {};
      block.status = "running";
      block.startedAt = Date.now(); // 计时
      block.duration = null;
      block.output = "";
      block.details = null;
      if (!block.group) appendToolBlock(block, { startedAt: block.startedAt });
      else rerenderBlock(block);
      scrollToBottom();
      return;
    }

    case "tool_execution_update": {
      const block = state.toolBlocks.get(event.toolCallId);
      if (!block) return;
      block.output = resultText(event.partialResult);
      block.details = (event.partialResult && event.partialResult.details) || block.details;
      // 快速路径：直接更新输出文本（textContent 天然防注入且零解析开销）
      const outEl = block.el && block.el.querySelector(".tool-output");
      if (outEl) {
        const text = block.output || "执行中…";
        if (outEl.textContent !== text) outEl.textContent = text;
        scrollToBottom();
      } else {
        scheduleRender(block);
      }
      return;
    }

    case "tool_execution_end": {
      const block = state.toolBlocks.get(event.toolCallId);
      if (!block) return;
      const endedAt = Date.now();
      if (block.startedAt) block.duration = (endedAt - block.startedAt) / 1000;
      block.output = resultText(event.result);
      block.details = (event.result && event.result.details) || null;
      const logicalError = !!event.isError || !!(block.details && block.details.error);
      block.status = logicalError ? "error" : "done";
      if (block.group && (block.group.endedAt == null || endedAt > block.group.endedAt)) block.group.endedAt = endedAt;
      if (isTodoTool(event.toolName) && !logicalError) applyTodoDetails(block.details);
      rerenderBlock(block);
      scrollToBottom();
      return;
    }

    case "queue_update":
      state.queue = { steering: event.steering || [], followUp: event.followUp || [] };
      renderQueueChips();
      return;

    case "compaction_start":
      setStatusEntry("compaction", "正在压缩上下文…");
      return;

    case "compaction_end": {
      setStatusEntry("compaction", null);
      if (event.result) {
        appendBlock({
          kind: "notice",
          text: `上下文已压缩 · ${fmtTokens(event.result.tokensBefore)} → ${fmtTokens(event.result.estimatedTokensAfter)} tokens`,
          level: "",
        });
      } else if (event.aborted) {
        appendBlock({ kind: "notice", text: "上下文压缩已取消", level: "warn" });
      } else if (event.errorMessage) {
        appendBlock({ kind: "notice", text: `上下文压缩失败：${event.errorMessage}`, level: "error" });
      }
      refreshStats();
      return;
    }

    case "auto_retry_start":
      setStatusEntry("retry", `第 ${event.attempt}/${event.maxAttempts} 次重试（${fmtDuration((event.delayMs || 0) / 1000)}后）…`);
      return;

    case "auto_retry_end":
      setStatusEntry("retry", null);
      if (event.success === false && event.finalError) {
        toast(`多次重试后仍失败：${event.finalError}`, "error", 9000);
      }
      return;

    case "summarization_retry_scheduled":
      setStatusEntry("retry", `摘要重试 ${event.attempt}/${event.maxAttempts}…`);
      return;

    case "summarization_retry_finished":
      setStatusEntry("retry", null);
      return;

    case "extension_error":
      toast(`扩展出错：${event.error || "未知错误"}`, "error", 8000);
      return;

    case "extension_ui_request":
      handleExtensionUi(event);
      return;

    case "bash_execution_update":
      return; // v1 无内置终端

    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// 完成提示音（WebAudio 合成双音，无需音频文件）
// ---------------------------------------------------------------------------

let audioCtx = null;
let runHadActivity = false; // 本次运行产生过活动（区分加载回放，避免误响）
let abortRequested = false; // 用户主动中断时不播放提示音

function soundOn() {
  return localStorage.getItem("piDesktop.sound") !== "off"; // 默认开
}

const ICON_BELL = '<svg viewBox="0 0 16 16"><path d="M8 2.3c-2 0-3.4 1.4-3.4 3.4 0 2.5-.7 3.6-1.3 4.3-.2.3 0 .7.4.7h8.6c.4 0 .6-.4.4-.7-.6-.7-1.3-1.8-1.3-4.3 0-2-1.4-3.4-3.4-3.4z" stroke-linejoin="round"/><path d="M6.6 12.8a1.5 1.5 0 002.8 0" stroke-linecap="round"/></svg>';
const ICON_BELL_OFF = '<svg viewBox="0 0 16 16"><path d="M8 2.3c-2 0-3.4 1.4-3.4 3.4 0 2.5-.7 3.6-1.3 4.3-.2.3 0 .7.4.7h8.6c.4 0 .6-.4.4-.7-.6-.7-1.3-1.8-1.3-4.3 0-2-1.4-3.4-3.4-3.4z" stroke-linejoin="round"/><path d="M6.6 12.8a1.5 1.5 0 002.8 0" stroke-linecap="round"/><path d="M3 3l10 10" stroke-linecap="round"/></svg>';

function updateSoundButton() {
  const on = soundOn();
  els.btnSound.innerHTML = on ? ICON_BELL : ICON_BELL_OFF;
  els.btnSound.classList.toggle("muted", !on);
  els.btnSound.title = on ? "完成提示音：开（点击关闭）" : "完成提示音：关（点击开启）";
}

function playDoneChime() {
  if (!soundOn()) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = audioCtx || new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t0 = audioCtx.currentTime + 0.02;
    // 两音上行「叮—咚」：A5 → D6
    [880, 1174.66].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = t0 + i * 0.13;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.22, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.5);
    });
  } catch {
    // 音频设备不可用时静默
  }
}

/** 任务完成提醒：提示音 + 窗口失焦时闪烁任务栏 */
function notifyDone() {
  playDoneChime();
  if (!document.hasFocus()) api.flashFrame();
}

els.btnSound.addEventListener("click", () => {
  localStorage.setItem("piDesktop.sound", soundOn() ? "off" : "on");
  updateSoundButton();
  if (soundOn()) playDoneChime(); // 开启时试听
});

// ---------------------------------------------------------------------------
// 流式 / 状态 UI
// ---------------------------------------------------------------------------

// --- 运行计时（pi CLI 的 Working... + 秒数） ---

const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function startRunTimer() {
  // 优先用该会话真实的运行开始时间：进程池重挂到正在运行的会话时，
  // 计时从原始起点继续，而不是重置为 0（消息耗时 runDuration 同理受益）
  state.runStartedAt = (state.activeFile && state.runStarts.get(state.activeFile)) || Date.now();
  updateRunIndicator();
  syncRunUiTimer(true);
}

function stopRunTimer() {
  syncRunUiTimer();
}

function updateRunIndicator() {
  if (!state.isStreaming || !state.runStartedAt) return;
  const secs = (Date.now() - state.runStartedAt) / 1000;
  const frame = BRAILLE[Math.floor(Date.now() / 120) % BRAILLE.length];
  els.streamingIndicator.innerHTML = `<span class="braille">${frame}</span><span>工作中 ${fmtDuration(secs)}</span>`;
}

function setStreaming(on) {
  state.isStreaming = on;
  els.streamingIndicator.classList.toggle("hidden", !on);
  els.btnStop.classList.toggle("hidden", !on);
  if (on) {
    runHadActivity = true; // 重挂到正在运行的会话，完成时同样提醒
    startRunTimer();
  } else stopRunTimer();
  renderQueueChips(); // 队列按钮文案随运行状态切换（插队/发送）
}

function setConnDot(status) {
  els.connDot.classList.toggle("connected", status === "connected");
  els.connDot.classList.toggle("disconnected", status === "disconnected");
  els.connDot.title = status === "connected" ? "已连接" : status === "disconnected" ? "已断开" : "连接中…";
}

function setStatusEntry(key, text) {
  if (text == null) state.statusEntries.delete(key);
  else state.statusEntries.set(key, text);
  els.statusText.textContent = [...state.statusEntries.values()].join("  ·  ");
}

function updateStatusRight() {
  const model = state.session && state.session.model;
  const modelLabel = model ? `${model.provider}/${model.id}` : "无模型";
  els.statusRight.textContent = `${state.cwd || ""}  ·  ${modelLabel}`;
  els.statusRight.title = els.statusRight.textContent;
}

// --- 本地发送队列 --------------------------------------------------------------
// 运行中发送的消息默认进入本地队列（不直接 steer 插队）：
// 当前回复完成后自动依序发出；chip 上可「插队」（立即中断当前回复并发送）
// 或「取回」（从队列移除并放回输入框）。队列按会话文件保存，切走再切回仍在。

let queueSeq = 0;
let jumpPending = null; // 已点「插队」、等待当前回复中断后立即发送的队列项

function queueState() {
  const key = state.activeFile || "__pending__";
  let qs = state.sendQueues.get(key);
  if (!qs) {
    qs = { items: [], paused: false };
    state.sendQueues.set(key, qs);
  }
  return qs;
}

function pruneEmptySendQueues() {
  const activeKey = state.activeFile || "__pending__";
  for (const [key, queue] of state.sendQueues) {
    if (key !== activeKey && !queue.items.length) state.sendQueues.delete(key);
  }
}

function chipLabel(item) {
  let label = item.rawText || "";
  if (item.atts && item.atts.length) {
    const names = item.atts.map((a) => a.name || "附件").join("、");
    label = label ? `${label}（附件：${names}）` : `附件：${names}`;
  }
  return label || "[消息]";
}

function renderQueueChips() {
  const chips = [];
  const qs = queueState();
  for (const item of qs.items) {
    const label = chipLabel(item);
    const jumpText = state.isStreaming ? "插队" : "发送";
    const jumpTitle = state.isStreaming ? "立即终止当前回复并发送此消息" : "立即发送";
    chips.push(
      `<div class="queue-chip local" data-qid="${item.id}">` +
        `<span class="tag${qs.paused ? " paused" : ""}">${qs.paused ? "已暂停" : "排队"}</span>` +
        `<span class="queue-text" title="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
        `<button class="queue-act jump" data-act="jump" title="${jumpTitle}">${jumpText}</button>` +
        `<button class="queue-act" data-act="recall" title="从队列移除并放回输入框">取回</button>` +
        `</div>`
    );
  }
  // pi 原生队列（扩展等 steer/followUp 进去的消息）：只读展示
  for (const text of state.queue.steering) {
    chips.push(
      `<div class="queue-chip"><span class="tag">插队</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  for (const text of state.queue.followUp) {
    chips.push(
      `<div class="queue-chip"><span class="tag">排队</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  els.queueChips.innerHTML = chips.join("");
}

/** 发送一个队列项；被拒时放回队首（不丢消息与附件） */
async function sendQueueItem(item) {
  const cmd = { type: "prompt", message: item.message };
  if (item.images && item.images.length) cmd.images = item.images;
  const res = await api.command(cmd);
  if (!res || res.success === false) {
    queueState().items.unshift(item);
    renderQueueChips();
    toast((res && res.error) || "消息被拒绝", "error");
    return false;
  }
  // 发送成功：当前会话立即置顶可见（新会话此时文件尚未落盘，先放占位条目）
  state.activeMsgCount++; // 不等 message_start 回传，避免「发完立刻切走」被误判为空会话
  upsertCurrentSessionEntry((item.rawText || "").split("\n")[0].slice(0, 120) || null);
  refreshSessionsDebounced(); // 会话文件落盘后尽快与磁盘扫描对齐（如扩展命令被即时处理），稍候自动续发队列下一条；
  // 正常触发运行时 isStreaming=true，此检查为空操作
  setTimeout(() => maybeDrainQueue(), 800);
  return true;
}

/** 空闲且队列未暂停时，发出队首消息 */
function maybeDrainQueue() {
  const qs = queueState();
  if (state.isStreaming || qs.paused || !qs.items.length) return;
  const item = qs.items.shift();
  renderQueueChips();
  sendQueueItem(item);
}

/** 一轮结束后的队列调度：插队待发 > 用户主动中断（暂停） > 自动发下一条 */
function handleQueueOnSettle(wasAborted, sf) {
  // 后台会话的结束不触发发送（主进程只把命令路由到前台频道）
  if (sf && sf !== state.activeFile) return;
  if (jumpPending) {
    const item = jumpPending;
    jumpPending = null;
    queueState().paused = false;
    sendQueueItem(item); // 插队：中断后立即发出
    return;
  }
  const qs = queueState();
  if (!qs.items.length) return;
  if (wasAborted) {
    // 用户主动中断（Esc/停止）：队列转为暂停，chip 保留，可手动发送/取回
    qs.paused = true;
    renderQueueChips();
    return;
  }
  maybeDrainQueue();
}

/** 插队：立即终止当前回复并插入发送（空闲时直接发送） */
function jumpQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  const [item] = qs.items.splice(idx, 1);
  // 已有待发的插队项（连点）→ 放回队首，只保留最新的一次插队
  if (jumpPending) {
    qs.items.unshift(jumpPending);
    jumpPending = null;
  }
  qs.paused = false;
  renderQueueChips();
  if (!state.isStreaming) {
    sendQueueItem(item);
    return;
  }
  jumpPending = item;
  abortRequested = true; // 主动中断不播放完成提示音
  api.command({ type: "abort" }).then((res) => {
    // 中断失败（如进程已死）→ 消息放回队列，不丢
    if (res && res.success === false && jumpPending === item) {
      jumpPending = null;
      queueState().items.unshift(item);
      renderQueueChips();
      toast(res.error || "中断失败", "error");
    }
  });
}

/** 取回：从队列移除，文本与附件放回输入区 */
function recallQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  const [item] = qs.items.splice(idx, 1);
  renderQueueChips();
  if (item.rawText) {
    els.input.value = item.rawText;
    autogrow();
  }
  if (item.atts && item.atts.length) {
    state.pendingAttachments = item.atts.concat(state.pendingAttachments);
    renderAttachTray();
  }
  els.input.focus();
}

els.queueChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const chip = btn.closest("[data-qid]");
  if (!chip) return;
  const qid = Number(chip.dataset.qid);
  if (btn.dataset.act === "jump") jumpQueuedItem(qid);
  else if (btn.dataset.act === "recall") recallQueuedItem(qid);
});

// ---------------------------------------------------------------------------
// 附件：图片（base64 直发）+ 文件（路径引用，pi 用工具读取）
// ---------------------------------------------------------------------------

let attachSeq = 0;

const IMAGE_MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
};

// 文件类型 → 中文标签 + 徽标配色（Excel/Word/PDF 等一目了然）
const FILE_KINDS = [
  { exts: ["xls", "xlsx", "xlsm", "csv", "tsv", "ods"], label: "表格", cls: "excel" },
  { exts: ["doc", "docx", "odt", "rtf", "pages"], label: "文档", cls: "word" },
  { exts: ["ppt", "pptx", "key"], label: "演示", cls: "ppt" },
  { exts: ["pdf"], label: "PDF", cls: "pdf" },
  { exts: ["zip", "rar", "7z", "tar", "gz", "bz2"], label: "压缩包", cls: "archive" },
  { exts: ["mp3", "wav", "flac", "aac", "ogg", "m4a"], label: "音频", cls: "media" },
  { exts: ["mp4", "mov", "avi", "mkv", "webm"], label: "视频", cls: "media" },
  { exts: ["txt", "md", "markdown", "log"], label: "文本", cls: "text" },
];

function extOf(name) {
  const i = String(name || "").lastIndexOf(".");
  return i >= 0 ? String(name).slice(i + 1).toLowerCase() : "";
}

function fileKind(ext) {
  for (const k of FILE_KINDS) if (k.exts.includes(ext)) return k;
  return { label: "文件", cls: "generic" };
}

function fmtSize(bytes) {
  if (bytes == null || isNaN(bytes)) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function baseName(p) {
  return String(p || "").split(/[\\/]/).pop() || p;
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function currentModelSupportsImages() {
  const m = state.session && state.session.model;
  if (!m || !Array.isArray(m.input)) return true; // 信息缺失时不阻止
  return m.input.includes("image");
}

const MAX_IMAGE_DIM = 1568; // 模型视觉输入推荐的最大边长
const MAX_IMAGE_B64 = 10 * 1024 * 1024; // base64 字符数上限（约 7.5MB 原始数据）

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 缩放过大图片；体积仍过大时转 JPEG。返回 { data, mimeType, dataUrl } */
async function normalizeImage(dataUrl) {
  try {
    const img = await loadImageEl(dataUrl);
    let mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
    let outUrl = dataUrl;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale < 1 || dataUrl.length > MAX_IMAGE_B64) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      outUrl = canvas.toDataURL("image/png");
      mime = "image/png";
      if (outUrl.length > MAX_IMAGE_B64) {
        outUrl = canvas.toDataURL("image/jpeg", 0.85);
        mime = "image/jpeg";
      }
    }
    return { data: outUrl.slice(outUrl.indexOf(",") + 1), mimeType: mime, dataUrl: outUrl };
  } catch {
    return null;
  }
}

async function addImageAttachment(dataUrl, name) {
  const norm = await normalizeImage(dataUrl);
  if (!norm) {
    toast("图片读取失败", "error");
    return;
  }
  if (norm.data.length > MAX_IMAGE_B64) {
    toast("图片过大，无法附加", "warning");
    return;
  }
  if (!currentModelSupportsImages()) toast("当前模型可能不支持图片输入", "warning", 3500);
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "image",
    name: name || `图片-${timestampName()}.png`,
    size: Math.round((norm.data.length * 3) / 4),
    data: norm.data,
    mimeType: norm.mimeType,
    previewUrl: norm.dataUrl,
  });
  renderAttachTray();
}

/** 按路径添加附件：图片文件转 base64（模型直接看图），其余文件以路径引用 */
async function addPathAttachment(p) {
  const name = baseName(p);
  const ext = extOf(name);
  const stat = await api.fileStat(p);
  if (!stat) {
    toast(`文件不存在：${name}`, "error");
    return;
  }
  if (IMAGE_MIME_BY_EXT[ext]) {
    const res = await api.readFileBase64(p);
    if (res && res.ok) {
      await addImageAttachment(`data:${IMAGE_MIME_BY_EXT[ext]};base64,${res.data}`, name);
      return;
    }
    // 读取失败（如超过 30MB）→ 退化为路径引用
  }
  if (state.pendingAttachments.some((a) => a.kind === "file" && a.path === p)) return;
  const kind = fileKind(ext);
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "file",
    name,
    path: p,
    size: stat.size,
    ext,
    typeLabel: kind.label,
    kindCls: kind.cls,
  });
  renderAttachTray();
}

const ICON_X_SM = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>';

function renderAttachTray() {
  const atts = state.pendingAttachments;
  els.attachTray.classList.toggle("hidden", !atts.length);
  els.attachTray.innerHTML = "";
  for (const att of atts) {
    const chip = document.createElement("div");
    chip.className = `attach-chip ${att.kind}`;
    if (att.kind === "image") {
      chip.innerHTML =
        `<span class="attach-thumb"><img src="${att.previewUrl}" alt=""></span>` +
        `<span class="attach-meta"><span class="attach-name" title="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(fmtSize(att.size))}</span></span>`;
    } else {
      const badge = (att.ext || "file").slice(0, 4).toUpperCase();
      chip.innerHTML =
        `<span class="attach-badge ${att.kindCls}">${escapeHtml(badge)}</span>` +
        `<span class="attach-meta"><span class="attach-name" title="${escapeHtml(att.path)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(att.typeLabel)} · ${escapeHtml(fmtSize(att.size))}</span></span>`;
    }
    const rm = document.createElement("button");
    rm.className = "attach-remove";
    rm.title = "移除附件";
    rm.innerHTML = ICON_X_SM;
    rm.addEventListener("click", () => {
      state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== att.id);
      renderAttachTray();
      els.input.focus();
    });
    chip.appendChild(rm);
    els.attachTray.appendChild(chip);
  }
}

function clearAttachments() {
  state.pendingAttachments = [];
  renderAttachTray();
}

// --- 粘贴：截图/复制的图片走 clipboardData；资源管理器复制的文件问主进程 ------

els.input.addEventListener("paste", (e) => {
  const cd = e.clipboardData;
  if (!cd) return;
  const fileItems = [...(cd.items || [])].filter((i) => i.kind === "file");
  if (fileItems.length) {
    e.preventDefault();
    for (const item of fileItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const osPath = api.getPathForFile(file);
      if (osPath) {
        addPathAttachment(osPath);
        continue;
      }
      if (item.type.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = () => addImageAttachment(reader.result, `截图-${timestampName()}.png`);
        reader.readAsDataURL(file);
      }
    }
    return;
  }
  // 剪贴板没有文本也没有文件项 → 可能是资源管理器里复制的文件（CF_HDROP）
  if (!cd.getData("text")) {
    e.preventDefault();
    (async () => {
      const paths = await api.readClipboardFiles();
      if (paths && paths.length) {
        for (const p of paths) await addPathAttachment(p);
        return;
      }
      // 兜底：某些截图工具只写图像数据，渲染进程 paste 事件拿不到
      const dataUrl = await api.readClipboardImage();
      if (dataUrl) addImageAttachment(dataUrl, `截图-${timestampName()}.png`);
    })();
  }
});

// --- 拖拽：全窗口放置，虚线遮罩提示 --------------------------------------------

let dragDepth = 0;

function eventHasFiles(e) {
  return e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
}

window.addEventListener("dragenter", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  els.dropOverlay.classList.remove("hidden");
});
window.addEventListener("dragover", (e) => {
  if (eventHasFiles(e)) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!eventHasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropOverlay.classList.add("hidden");
});
window.addEventListener("drop", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.classList.add("hidden");
  for (const file of [...(e.dataTransfer.files || [])]) {
    const osPath = api.getPathForFile(file);
    if (osPath) {
      addPathAttachment(osPath);
      continue;
    }
    if (file.type && file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onload = () => addImageAttachment(reader.result, file.name || `图片-${timestampName()}.png`);
      reader.readAsDataURL(file);
    } else {
      toast(`无法获取文件路径：${file.name}`, "warning");
    }
  }
  els.input.focus();
});

// --- 回形针：系统文件选择器 -----------------------------------------------------

els.btnAttach.addEventListener("click", async () => {
  const paths = await api.pickFiles();
  for (const p of paths || []) await addPathAttachment(p);
  els.input.focus();
});

// ---------------------------------------------------------------------------
// 输入区
// ---------------------------------------------------------------------------

function autogrow() {
  els.input.style.height = "auto";
  els.input.style.height = Math.min(els.input.scrollHeight, 220) + "px";
}

async function sendCurrentInput() {
  if (!els.input.value.trim() && !state.pendingAttachments.length) return;
  if (!(await ensureProjectReady())) return;
  const text = els.input.value.trim();
  const atts = state.pendingAttachments.slice();
  if (!text && !atts.length) return;
  els.input.value = "";
  autogrow();
  hideSlashPopup();

  // 图片走 RPC images 字段；文件以路径引用拼进消息文本（pi 用 read/bash 等工具读取）
  const images = atts
    .filter((a) => a.kind === "image")
    .map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
  const files = atts.filter((a) => a.kind === "file");
  clearAttachments();

  let message = text;
  if (files.length) {
    const lines = files.map((f) => `- "${f.path}"（${f.typeLabel}，${fmtSize(f.size)}）`);
    message += (message ? "\n\n" : "") + "我附加了以下文件（可用工具直接读取）：\n" + lines.join("\n");
  }
  if (!message && images.length) message = "[图片]";

  const item = { id: ++queueSeq, rawText: text, atts, message, images };

  // 运行中：默认进入本地队列等待（chip 上可「插队」立即中断插入，或「取回」回到输入框）
  if (state.isStreaming) {
    const qs = queueState();
    qs.items.push(item);
    qs.paused = false;
    renderQueueChips();
    toast("已加入队列，当前回复完成后自动发送", "info", 2600);
    return;
  }
  await sendQueueItem(item);
}

els.btnSend.addEventListener("click", sendCurrentInput);
els.btnStop.addEventListener("click", () => {
  abortRequested = true; // 主动中断不播放完成提示音
  api.command({ type: "abort" });
});

// --- 输入法（IME）组合保护 --------------------------------------------------
// 中文输入法里按 Enter 是「上屏候选」而不是「发送」：组合期间的按键要放给输入法。
let imeActive = false; // 组合进行中或刚结束（覆盖 compositionend 先于 Enter 的时序）
document.addEventListener("compositionstart", () => { imeActive = true; });
document.addEventListener("compositionend", () => {
  // 个别输入法 compositionend 先于 Enter 的 keydown 触发：延迟一个宏任务再解除，
  // 挡住紧随其后的那个 Enter
  setTimeout(() => { imeActive = false; }, 0);
});
function isImeKey(e) {
  return e.isComposing || e.keyCode === 229 || imeActive;
}

els.input.addEventListener("keydown", (e) => {
  if (isImeKey(e)) return; // 输入法组合中：Enter/方向键/Esc 均交给输入法处理
  if (slashVisible()) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveSlashSelection(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pickSlashSelection();
      return;
    }
    if (e.key === "Escape") {
      hideSlashPopup();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendCurrentInput();
  } else if (e.key === "Escape" && state.isStreaming) {
    abortRequested = true;
    api.command({ type: "abort" });
  }
});

els.input.addEventListener("input", () => {
  autogrow();
  updateSlashPopup();
});

// --- 斜杠命令 ----------------------------------------------------------------

let slashItems = [];
let slashIndex = 0;

function slashVisible() {
  return !els.slashPopup.classList.contains("hidden");
}

function updateSlashPopup() {
  const value = els.input.value;
  const match = value.match(/^\/([^\s]*)$/);
  if (!match) {
    hideSlashPopup();
    return;
  }
  const query = match[1].toLowerCase();
  slashItems = state.commands
    .filter((c) => c.name && c.name.toLowerCase().includes(query))
    .slice(0, 12);
  slashIndex = 0;
  if (!slashItems.length) {
    hideSlashPopup();
    return;
  }
  renderSlashPopup();
}

function renderSlashPopup() {
  els.slashPopup.innerHTML = slashItems
    .map(
      (c, i) =>
        `<div class="slash-item ${i === slashIndex ? "selected" : ""}" data-idx="${i}">` +
        `<span class="slash-name">/${escapeHtml(c.name)}</span>` +
        `<span class="slash-desc">${escapeHtml(c.description || c.source || "")}</span></div>`
    )
    .join("");
  els.slashPopup.classList.remove("hidden");
  els.slashPopup.querySelectorAll(".slash-item").forEach((el) => {
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      slashIndex = Number(el.dataset.idx);
      pickSlashSelection();
    });
  });
}

function moveSlashSelection(delta) {
  slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
  renderSlashPopup();
}

function pickSlashSelection() {
  const item = slashItems[slashIndex];
  if (!item) return;
  els.input.value = `/${item.name} `;
  autogrow();
  hideSlashPopup();
  els.input.focus();
}

function hideSlashPopup() {
  els.slashPopup.classList.add("hidden");
}

// ---------------------------------------------------------------------------
// 顶栏：模型 / 思考强度选择器（Codex 风格自定义下拉）
// ---------------------------------------------------------------------------

const LEVEL_LABELS = { off: "关闭", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
const LEVEL_DESCS = {
  off: "不思考，直接回答",
  minimal: "极少量推理",
  low: "适合简单任务",
  medium: "速度与质量平衡",
  high: "适合复杂任务",
  xhigh: "更深入的推理",
  max: "最深的推理强度",
};

let openPopoverEl = null;

function closeAllPopovers() {
  for (const pop of [els.modelPopover, els.thinkingPopover, els.themePopover, els.statsPopover]) {
    pop.classList.add("hidden");
  }
  for (const btn of [els.modelPicker, els.thinkingPicker, els.btnTheme, els.stats]) {
    btn.classList.remove("open");
  }
  openPopoverEl = null;
}

function togglePopover(pop, btn) {
  const willOpen = pop.classList.contains("hidden");
  closeAllPopovers();
  if (willOpen) {
    pop.classList.remove("hidden");
    btn.classList.add("open");
    openPopoverEl = pop;
    const search = pop.querySelector(".picker-search");
    if (search) setTimeout(() => search.focus(), 30);
  }
}

document.addEventListener("click", (e) => {
  if (openPopoverEl && !e.target.closest(".picker-anchor") && !e.target.closest(".theme-anchor")) {
    closeAllPopovers();
  }
});

function currentModelKey() {
  const m = state.session && state.session.model;
  return m ? `${m.provider}/${m.id}` : "";
}

/** 只刷新选择器标签（轻量）；弹层 DOM 在点击时才重建 */
function updatePickerLabels() {
  const key = currentModelKey();
  const current =
    state.models.find((m) => `${m.provider}/${m.id}` === key) ||
    (state.session && state.session.model);
  els.modelPickerLabel.textContent = current ? current.name || current.id : "无模型";
  const cur = (state.session && state.session.thinkingLevel) || "off";
  els.thinkingPickerLabel.textContent = `思考 · ${LEVEL_LABELS[cur] || cur}`;
}

function rebuildModelPicker() {
  updatePickerLabels();

  const key = currentModelKey();
  const byProvider = new Map();
  for (const model of state.models) {
    if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
    byProvider.get(model.provider).push(model);
  }
  let html = '<input class="picker-search" type="text" placeholder="搜索模型…">';
  for (const [provider, models] of byProvider) {
    html += `<div class="picker-group"><div class="picker-group-label">${escapeHtml(provider)}</div>`;
    for (const model of models) {
      const k = `${model.provider}/${model.id}`;
      const ctx = model.contextWindow ? fmtTokens(model.contextWindow) : "";
      html +=
        `<div class="picker-row ${k === key ? "active" : ""}" data-provider="${escapeHtml(model.provider)}" data-id="${escapeHtml(model.id)}" data-name="${escapeHtml((model.name || model.id).toLowerCase())}">` +
        `<div class="row-main"><div class="row-title">${escapeHtml(model.name || model.id)}${model.reasoning ? '<span class="reasoning-mark" title="支持思考"><svg viewBox="0 0 16 16"><path d="M8 2.2c-2.5 0-4.4 1.8-4.4 4.1 0 1.2.5 2.2 1.3 3 .5.5.8 1.2.9 1.9l.1.8h4.2l.1-.8c.1-.7.4-1.4.9-1.9.8-.8 1.3-1.8 1.3-3 0-2.3-1.9-4.1-4.4-4.1z" stroke-linejoin="round"/><path d="M6.3 13.8h3.4" stroke-linecap="round"/></svg></span>' : ""}</div></div>` +
        (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
        `<span class="check">✓</span></div>`;
    }
    html += "</div>";
  }
  html +=
    `<div class="picker-manage" id="picker-manage">` +
    `<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>` +
    `<span>管理自定义供应商与模型…</span></div>`;
  els.modelPopover.innerHTML = html;

  els.modelPopover.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () => chooseModel(row.dataset.provider, row.dataset.id));
  });
  els.modelPopover.querySelector("#picker-manage").addEventListener("click", () => {
    closeAllPopovers();
    openProviderManager();
  });
  const search = els.modelPopover.querySelector(".picker-search");
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    els.modelPopover.querySelectorAll(".picker-row").forEach((row) => {
      row.style.display = !q || row.dataset.name.includes(q) ? "" : "none";
    });
    els.modelPopover.querySelectorAll(".picker-group").forEach((group) => {
      const anyVisible = [...group.querySelectorAll(".picker-row")].some((r) => r.style.display !== "none");
      group.style.display = anyVisible ? "" : "none";
    });
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
}

async function chooseModel(provider, modelId) {
  closeAllPopovers();
  if (!(await ensureProjectReady())) return;
  setStatusEntry("model", "正在切换模型…");
  const res = await api.command({ type: "set_model", provider, modelId });
  setStatusEntry("model", null);
  if (res && res.success) {
    state.session = { ...state.session, model: res.data };
    const levels = await api.command({ type: "get_available_thinking_levels" });
    if (levels && levels.success) {
      state.thinkingLevels = levels.data.levels;
      rebuildThinkingPicker();
    }
    rebuildModelPicker();
    updateStatusRight();
    refreshStats();
    toast(`已切换模型：${res.data.name || res.data.id}`, "info", 2500);
  } else {
    toast((res && res.error) || "模型切换失败", "error");
  }
}

function rebuildThinkingPicker() {
  const cur = (state.session && state.session.thinkingLevel) || "off";
  els.thinkingPickerLabel.textContent = `思考 · ${LEVEL_LABELS[cur] || cur}`;
  els.thinkingPopover.innerHTML = state.thinkingLevels
    .map(
      (level) =>
        `<div class="picker-row ${level === cur ? "active" : ""}" data-level="${level}">` +
        `<div class="row-main"><div class="row-title">${LEVEL_LABELS[level] || level} <span class="row-meta">${level}</span></div>` +
        `<div class="row-desc">${LEVEL_DESCS[level] || ""}</div></div>` +
        `<span class="check">✓</span></div>`
    )
    .join("");
  els.thinkingPopover.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () => chooseThinkingLevel(row.dataset.level));
  });
}

async function chooseThinkingLevel(level) {
  closeAllPopovers();
  if (!(await ensureProjectReady())) return;
  const res = await api.command({ type: "set_thinking_level", level });
  if (res && res.success) {
    state.session = { ...state.session, thinkingLevel: level };
    rebuildThinkingPicker();
  } else {
    toast((res && res.error) || "思考强度设置失败", "error");
  }
}

els.modelPicker.addEventListener("click", (e) => {
  e.stopPropagation();
  rebuildModelPicker();
  togglePopover(els.modelPopover, els.modelPicker);
});
els.thinkingPicker.addEventListener("click", (e) => {
  e.stopPropagation();
  rebuildThinkingPicker();
  togglePopover(els.thinkingPopover, els.thinkingPicker);
});

let nameTimer = null;
els.sessionName.addEventListener("input", () => {
  clearTimeout(nameTimer);
  nameTimer = setTimeout(async () => {
    const name = els.sessionName.value.trim();
    if (!(await ensureProjectReady())) return;
    const res = await api.command({ type: "set_session_name", name });
    if (res && res.success) {
      refreshSessionsDebounced();
      if (window.WorkspaceTabs) WorkspaceTabs.render(); // 标签标题即时更新
    }
  }, 700);
});

els.btnExport.addEventListener("click", async () => {
  if (!(await ensureProjectReady())) return;
  const res = await api.command({ type: "export_html" });
  if (res && res.success && res.data && res.data.path) {
    toast("已导出 HTML 会话文件", "info", 4000);
    api.showItem(res.data.path);
  } else {
    toast((res && res.error) || "导出失败", "error");
  }
});

let statsRefreshPromise = null;
let statsRefreshQueued = false;

function refreshStats() {
  if (statsRefreshPromise) {
    statsRefreshQueued = true;
    return statsRefreshPromise;
  }
  const cwd = state.cwd;
  const file = state.activeFile;
  statsRefreshPromise = (async () => {
    const res = await api.command({ type: "get_session_stats" });
    if (!res || !res.success) return;
    if (cwd !== state.cwd || file !== state.activeFile) return;
    applyStats(res.data);
    if (!els.statsPopover.classList.contains("hidden")) renderStatsPopover();
  })().finally(() => {
    statsRefreshPromise = null;
    if (statsRefreshQueued) {
      statsRefreshQueued = false;
      refreshStats();
    }
  });
  return statsRefreshPromise;
}

// --- Token 使用统计弹层 -------------------------------------------------------

function statsRow(label, value, strong) {
  return `<div class="stats-row"><span class="stats-label">${escapeHtml(label)}</span>` +
    `<span class="stats-value${strong ? " strong" : ""}">${escapeHtml(value)}</span></div>`;
}

function renderStatsPopover() {
  const d = state.stats;
  if (!d) {
    els.statsPopover.innerHTML = '<div class="stats-empty">暂无统计数据</div>';
    return;
  }
  const t = d.tokens || {};
  const cu = d.contextUsage || {};
  const pct = cu.percent != null && isFinite(cu.percent) ? cu.percent : null;
  const barCls = pct != null && pct >= 90 ? "danger" : pct != null && pct >= 70 ? "warn" : "";

  let html = '<div class="popover-title">上下文占用</div>';
  if (pct != null) {
    html +=
      `<div class="usage-head"><span class="usage-pct">${fmtPercent(pct)}%</span>` +
      `<span class="usage-frac">${fmtTokens(cu.tokens)} / ${fmtTokens(cu.contextWindow)} tok</span></div>` +
      `<div class="usage-bar"><span class="usage-fill ${barCls}" style="width:${Math.min(100, pct)}%"></span></div>`;
  } else {
    html += '<div class="stats-empty">压缩后暂无占用数据</div>';
  }

  html += '<div class="popover-title">Token 明细</div><div class="stats-grid">';
  html += statsRow("输入", fmtTokens(t.input));
  html += statsRow("输出", fmtTokens(t.output));
  html += statsRow("缓存读取", fmtTokens(t.cacheRead));
  html += statsRow("缓存写入", fmtTokens(t.cacheWrite));
  html += statsRow("总计", fmtTokens(t.total), true);
  html += "</div>";

  html += '<div class="popover-title">会话</div><div class="stats-grid">';
  html += statsRow("用户消息", String(d.userMessages ?? 0));
  html += statsRow("助手消息", String(d.assistantMessages ?? 0));
  html += statsRow("工具调用", String(d.toolCalls ?? 0));
  html += statsRow("总消息数", String(d.totalMessages ?? 0));
  html += "</div>";

  if (typeof d.cost === "number") {
    html += '<div class="popover-title">成本</div>';
    html += `<div class="stats-cost">$${d.cost.toFixed(4)}</div>`;
  }
  els.statsPopover.innerHTML = html;
}

els.stats.addEventListener("click", (e) => {
  e.stopPropagation();
  renderStatsPopover();
  togglePopover(els.statsPopover, els.stats);
  if (!els.statsPopover.classList.contains("hidden")) refreshStats();
});

function applyStats(data) {
  state.stats = data;
  const parts = [];
  if (data.contextUsage && data.contextUsage.percent != null) {
    parts.push(`上下文 ${fmtPercent(data.contextUsage.percent)}%`);
  }
  if (data.tokens) parts.push(`${fmtTokens(data.tokens.total)} tok`);
  if (typeof data.cost === "number") parts.push(`$${data.cost.toFixed(4)}`);
  els.stats.textContent = parts.join(" · ");
}

// ---------------------------------------------------------------------------
// 侧边栏：项目 + 会话
// ---------------------------------------------------------------------------

let projectPrepareTimer = null;
let projectPrepareTarget = null;

function scheduleProjectPrepare(cwd) {
  clearTimeout(projectPrepareTimer);
  projectPrepareTarget = cwd;
  projectPrepareTimer = setTimeout(() => {
    projectPrepareTimer = null;
    api.prepareProject(cwd).catch(() => {});
  }, 80);
}

function cancelProjectPrepare(cwd) {
  if (projectPrepareTarget !== cwd || !projectPrepareTimer) return;
  clearTimeout(projectPrepareTimer);
  projectPrepareTimer = null;
  projectPrepareTarget = null;
}

function renderProjects() {
  const runningCwds = new Set(state.runningSessions.values());
  els.projectList.innerHTML = "";
  for (const p of state.projects) {
    const running = runningCwds.has(p);
    const el = document.createElement("div");
    el.className = "project-item" + (p === state.cwd ? " active" : "") + (running ? " running" : "");
    el.innerHTML =
      `<svg class="project-icon" viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>` +
      `<span class="project-name" title="${escapeHtml(p)}">${escapeHtml(projectName(p))}</span>` +
      (running ? `<span class="run-spin project-run" title="该项目有会话正在运行"></span>` : "") +
      `<button class="project-del" title="移除项目">${ICON_X_SM}</button>`;
    el.addEventListener("click", () => switchProject(p));
    el.addEventListener("pointerenter", () => scheduleProjectPrepare(p));
    el.addEventListener("pointerleave", () => cancelProjectPrepare(p));
    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest(".project-del")) {
        cancelProjectPrepare(p);
        return;
      }
      cancelProjectPrepare(p);
      api.prepareProject(p).catch(() => {});
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openProjectMenu(p, e.clientX, e.clientY);
    });
    el.querySelector(".project-del").addEventListener("click", async (e) => {
      e.stopPropagation();
      await removeProject(p);
    });
    els.projectList.appendChild(el);
  }
}

// --- 项目右键菜单：新建会话 / IDE / 终端 / 文件管理器 / 复制路径 / 移除 ---

const PROJ_MENU_SVGS = {
  chat:
    '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/></svg>',
  code:
    '<svg viewBox="0 0 16 16"><path d="M6 4.5L2.5 8 6 11.5M10 4.5L13.5 8 10 11.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  terminal:
    '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6.5l2 2-2 2M8.5 10.5H11" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  folder:
    '<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>',
  copy:
    '<svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.3a1.2 1.2 0 00-1.2-1.2H3.7a1.2 1.2 0 00-1.2 1.2v5.6a1.2 1.2 0 001.2 1.2h.3" stroke-linejoin="round"/></svg>',
  trash:
    '<svg viewBox="0 0 16 16"><path d="M2.5 4h11M6.5 4V2.8a.8.8 0 01.8-.8h1.4a.8.8 0 01.8.8V4M4 4l.6 8.2a1.5 1.5 0 001.5 1.3h3.8a1.5 1.5 0 001.5-1.3L12 4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

let projectMenuEl = null;
let projectMenuSeq = 0;
let openersCachePromise = null; // 预热：首次右键前已在后台拉取

function closeProjectMenu() {
  projectMenuSeq++; // 使正在 await 的打开流程失效
  if (projectMenuEl) {
    projectMenuEl.remove();
    projectMenuEl = null;
  }
}

function loadProjectOpeners(force) {
  if (force || !openersCachePromise) {
    openersCachePromise = api.listProjectOpeners(!!force).catch(() => []);
  }
  return openersCachePromise;
}

async function openProjectMenu(p, x, y) {
  closeProjectMenu();
  const seq = ++projectMenuSeq;
  const openers = await loadProjectOpeners(false);
  if (seq !== projectMenuSeq) return; // 等待期间菜单已被关闭/重开

  const ides = (openers || []).filter((o) => o.group === "ide");
  const terms = (openers || []).filter((o) => o.group === "terminal");
  const isActive = p === state.cwd;

  const items = [
    { act: "new-session", label: "新建会话", icon: PROJ_MENU_SVGS.chat },
    { sep: true },
    ...ides.map((o) => ({ act: "ide:" + o.id, label: `在 ${o.label} 中打开`, icon: PROJ_MENU_SVGS.code })),
    ...(ides.length ? [{ sep: true }] : []),
    ...terms.map((o) => ({ act: "term:" + o.id, label: `在 ${o.label} 中打开`, icon: PROJ_MENU_SVGS.terminal })),
    { act: "reveal", label: "在文件管理器中显示", icon: PROJ_MENU_SVGS.folder },
    { sep: true },
    { act: "copy-path", label: "复制绝对路径", icon: PROJ_MENU_SVGS.copy },
    { act: "copy-name", label: "复制项目名", icon: PROJ_MENU_SVGS.copy },
    { sep: true },
    { act: "remove", label: "从列表中移除", icon: PROJ_MENU_SVGS.trash, danger: true, disabled: isActive },
  ];

  const menu = document.createElement("div");
  menu.className = "wtab-menu project-ctx-menu";
  menu.innerHTML = TabsView.ctxMenuHtml(items);
  document.body.appendChild(menu);
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - mw - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - mh - 4)) + "px";
  projectMenuEl = menu;

  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    closeProjectMenu();

    if (act === "new-session") {
      if (!isActive) await switchProject(p);
      els.btnNewSession.click();
    } else if (act === "reveal") {
      api.showItem(p);
    } else if (act === "copy-path") {
      await api.writeClipboardText(p);
      toast("已复制绝对路径");
    } else if (act === "copy-name") {
      await api.writeClipboardText(projectName(p));
      toast("已复制项目名");
    } else if (act === "remove") {
      await removeProject(p);
    } else if (act.startsWith("ide:") || act.startsWith("term:")) {
      const id = act.slice(act.indexOf(":") + 1);
      const res = await api.openProjectWith(id, p);
      if (!res || !res.ok) toast((res && res.error) || "打开失败", "error");
    }
  });
}

document.addEventListener("click", (e) => {
  if (projectMenuEl && !e.target.closest(".project-ctx-menu")) closeProjectMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && projectMenuEl) closeProjectMenu();
});
window.addEventListener("blur", closeProjectMenu);
// 应用启动后后台预热 opener 探测，首次右键无需等待
setTimeout(() => loadProjectOpeners(false), 1500);

async function reloadProjects(render = true) {
  state.projects = await api.listProjects();
  if (render) renderProjects();
}

async function switchProject(p) {
  if (p === state.cwd && !state.projectConnecting) return true;
  // 项目导航先在本地立即生效；目标频道在后台连接，发送时会等待它就绪。
  return connectTo(p);
}

async function removeProject(p) {
  state.projects = await api.removeProject(p);
  if (p === state.cwd && state.projects.length) {
    await connectTo(state.projects[0]);
    return;
  }
  renderProjects();
}

els.btnAddProject.addEventListener("click", async () => {
  const folder = await api.pickFolder();
  if (!folder) return;
  state.projects = await api.addProject(folder);
  renderProjects();
  if (folder !== state.cwd) await connectTo(folder);
});

// --- 会话列表 ---

function sessionItemEl(session, opts) {
  const showProject = !!(opts && opts.showProject);
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const el = document.createElement("div");
  el.className = "session-item" + (session.file === currentFile ? " active" : "") + (pinned ? " pinned" : "");
  const projHtml =
    showProject && session.cwd
      ? `<span class="session-proj" title="${escapeHtml(session.cwd)}">${escapeHtml(projectName(session.cwd))}</span>`
      : "";
  const running = state.runningSessions.has(session.file);
  if (running) el.classList.add("running");
  el.innerHTML =
    `<div class="session-main">` +
    `<div class="session-title-row"><div class="session-title" title="${escapeHtml(session.title)}">${escapeHtml(session.title)}</div>` +
    (running ? `<span class="session-live" title="正在运行"></span>` : "") +
    `</div>` +
    `<div class="session-meta">${projHtml}<span>${fmtTime(session.mtime)}</span><span>${fmtTokens(Math.round(session.size / 1024))}KB</span></div>` +
    `</div><div class="session-actions">` +
    `<button class="session-pin" title="${pinned ? "取消置顶" : "置顶"}"><svg viewBox="0 0 16 16"><path d="M10.2 2.2l3.6 3.6-1.3.5-2 2-.2 2.4-1 1L6.6 9 3.9 11.7l-.7-.7L5.9 8.3 3.2 5.6l1-1 2.4-.2 2-2 .5-1.3z" stroke-linejoin="round"/></svg></button>` +
    `<button class="session-del" title="删除会话">${ICON_X_SM}</button>` +
    `</div>`;
  el.addEventListener("click", () => {
    // 标签页模式：打开/激活对应会话标签；无标签管理器时退化为单视图切换
    if (window.WorkspaceTabs) WorkspaceTabs.openSession(session.file);
    else switchToSession(session.file);
  });
  el.querySelector(".session-pin").addEventListener("click", async (e) => {
    e.stopPropagation();
    await togglePin(session);
  });
  el.querySelector(".session-del").addEventListener("click", async (e) => {
    e.stopPropagation();
    await deleteSession(session);
  });
  return el;
}

async function togglePin(session) {
  const pinned = !state.pinned.has(session.file);
  const list = await api.setSessionPinned(session.file, pinned);
  if (Array.isArray(list)) state.pinned = new Set(list);
  renderSessionList();
}

/** 置顶区：跨项目，固定位于侧边栏顶部（项目之上）。
 *  点击其他项目的置顶会话时，主进程会用会话自己的 cwd 起/重挂进程。 */
function renderPinnedList() {
  const pinnedItems = state.sessions.filter((s) => state.pinned.has(s.file));
  els.pinnedSection.hidden = !pinnedItems.length;
  els.pinnedList.innerHTML = "";
  if (!pinnedItems.length) return;
  const frag = document.createDocumentFragment();
  for (const s of pinnedItems.slice(0, 30)) {
    frag.appendChild(sessionItemEl(s, { showProject: true }));
  }
  els.pinnedList.appendChild(frag);
}

function renderSessionList() {
  renderPinnedList();
  const filter = state.sessionFilter.toLowerCase();
  const items = state.sessions.filter((s) => {
    if (state.pinned.has(s.file)) return false; // 置顶会话统一在顶部置顶区
    if (state.cwd && s.cwd && s.cwd !== state.cwd) return false;
    if (filter && !(s.title || "").toLowerCase().includes(filter)) return false;
    return true;
  });

  els.sessionList.innerHTML = "";
  const frag = document.createDocumentFragment();
  let lastGroup = null;
  for (const s of items.slice(0, 200)) {
    const g = sessionDayGroup(s.mtime);
    if (g !== lastGroup) {
      lastGroup = g;
      const head = document.createElement("div");
      head.className = "session-group-head";
      head.textContent = g;
      frag.appendChild(head);
    }
    frag.appendChild(sessionItemEl(s));
  }
  els.sessionList.appendChild(frag);

  if (!items.length) {
    els.sessionList.innerHTML = '<div class="notice" style="padding:14px 8px"><span class="pill">该项目还没有会话</span></div>';
  }
  const runningCount = state.runningSessions.size;
  els.sidebarFooter.textContent =
    `共 ${items.length} 个会话` + (runningCount ? ` · ${runningCount} 个运行中` : "");
  if (window.WorkspaceTabs) WorkspaceTabs.render(); // 标签标题 / 运行标记随列表刷新
}

function applyRunningSessions(running) {
  const next = new Map(running.map((item) => [item.file, item.cwd]));
  if (next.size === state.runningSessions.size) {
    let unchanged = true;
    for (const [file, cwd] of next) {
      if (state.runningSessions.get(file) !== cwd) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return false;
  }
  state.runningSessions = next;
  return true;
}

/** 启动/切换项目后拉取一次运行状态（之后由主进程推送增量更新） */
async function refreshPoolStatus(render = true) {
  const running = await api.poolStatus();
  if (!Array.isArray(running)) return;
  const changed = applyRunningSessions(running);
  if (render && changed) {
    renderSessionList();
    renderProjects();
  }
}

async function deleteSession(session) {
  if (state.session && state.session.sessionFile === session.file) {
    toast("不能删除当前正在进行的会话", "warning");
    return;
  }
  const ok = await confirmDialog({
    title: "删除会话",
    message: `确定删除「${session.title}」吗？会话文件将移入回收站。`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  const res = await api.deleteSession(session.file);
  if (res && res.ok) {
    state.sessions = state.sessions.filter((s) => s.file !== session.file);
    if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(session.file);
    renderSessionList();
    toast("会话已删除", "info", 2500);
  } else {
    toast((res && res.error) || "删除失败", "error");
  }
}

// --- 新会话即时可见 -----------------------------------------------------------
// pi 要等到首条助手消息才把会话文件写入磁盘，而会话列表来自磁盘扫描，
// 导致「新会话发完消息要等一轮回复结束才出现在左侧」。
// 这里在发送首条消息时先把会话以占位条目插入列表，磁盘上出现后再由扫描数据覆盖。
// （新建空会话不插占位条目：没发消息的会话不入列表，离开时自动清理。）
const pendingStubs = new Map(); // sessionFile -> { entry, addedAt }
const STUB_TTL = 10 * 60 * 1000;

function upsertCurrentSessionEntry(title) {
  const file = state.activeFile;
  if (!file || file.startsWith("ephemeral-")) return;
  const now = Date.now();
  const existing = state.sessions.find((s) => s.file === file);
  if (existing) {
    existing.mtime = now;
    if (title && !existing.name && (!existing.title || existing.title === "(empty session)")) {
      existing.title = title;
    }
    // 列表按最近使用排序：提到最前
    state.sessions = [existing, ...state.sessions.filter((s) => s !== existing)];
  } else {
    const entry = {
      file,
      id: null,
      cwd: state.cwd,
      timestamp: new Date(now).toISOString(),
      name: null,
      title: title || "(empty session)",
      mtime: now,
      size: 0,
    };
    pendingStubs.set(file, { entry, addedAt: now });
    state.sessions.unshift(entry);
  }
  renderSessionList();
}

/** 离开当前会话前快照：之后据此判断是否需要「空会话自动清理」 */
function snapshotActiveSession() {
  return {
    file: state.activeFile,
    empty:
      !state.isStreaming &&
      (state.activeMsgCount || 0) === 0 &&
      !state.runningSessions.has(state.activeFile),
  };
}

/** 空会话（没发过任何消息）离开后自动删除：清占位条目/列表项，磁盘文件由主进程复核后删除 */
async function cleanupEmptySession(prev) {
  try {
    if (!prev || !prev.empty || !prev.file || prev.file.startsWith("ephemeral-")) return;
    if (prev.file === state.activeFile) return; // 断线重连等场景：仍是当前会话
    pendingStubs.delete(prev.file);
    if (state.sessions.some((s) => s.file === prev.file)) {
      state.sessions = state.sessions.filter((s) => s.file !== prev.file);
      renderSessionList();
    }
    if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(prev.file); // 空会话的标签一并关闭
    if (state.pinned.has(prev.file)) {
      const list = await api.setSessionPinned(prev.file, false);
      if (Array.isArray(list)) state.pinned = new Set(list);
    }
    // 主进程复核：文件不存在 / 已有消息 / 仍是活动会话时不删
    await api.deleteSessionIfEmpty(prev.file);
  } catch {
    // 清理失败不影响主流程
  }
}

async function refreshSessions(render = true) {
  const res = await api.listSessions();
  if (res && res.ok) {
    const now = Date.now();
    // 占位条目：文件已在磁盘出现（用真实数据）或超时（从未落盘）则移除
    for (const [file, stub] of pendingStubs) {
      if (now - stub.addedAt > STUB_TTL || res.sessions.some((s) => s.file === file)) {
        pendingStubs.delete(file);
      }
    }
    const stubs = [...pendingStubs.values()].map((s) => s.entry);
    state.sessions = [...stubs, ...res.sessions];
    if (Array.isArray(res.pinned)) state.pinned = new Set(res.pinned);
    if (render) renderSessionList();
  }
}

let sessionsTimer = null;
function refreshSessionsDebounced() {
  clearTimeout(sessionsTimer);
  sessionsTimer = setTimeout(refreshSessions, 1200);
}

els.sessionFilter.addEventListener("input", () => {
  state.sessionFilter = els.sessionFilter.value;
  renderSessionList();
});

els.btnNewSession.addEventListener("click", async () => {
  if (!(await ensureProjectReady())) return;
  const prev = snapshotActiveSession();
  showChatLoading("正在新建会话…");
  const res = await api.newSession();
  hideChatLoading();
  if (res && res.ok) {
    if (res.cancelled) return;
    applyConnectData(res.bundle);
    cleanupEmptySession(prev); // 被替换掉的空会话自动删除
    refreshSessions();
  } else {
    toast((res && res.error) || "新建会话失败", "error");
  }
});

let sessionSwitching = false; // 防止快速连点造成并发切换
/** 切换到指定会话；返回是否成功（已在该会话也算成功） */
async function switchToSession(file) {
  if (state.activeFile === file && !state.projectConnecting) return true;
  if (sessionSwitching) return false;
  sessionSwitching = true;
  try {
    if (!(await ensureProjectReady())) return false;
    const prev = snapshotActiveSession();
    // 进程池：若该会话在后台运行中则直接重挂，不会打断它
    showChatLoading("正在加载会话…");
    const res = await api.switchSession(file);
    hideChatLoading();
    if (res && res.ok) {
      applyConnectData(res.data);
      cleanupEmptySession(prev); // 离开的空会话自动删除
      renderSessionList();
      return true;
    }
    if (!res || !res.cancelled) toast((res && res.error) || "会话加载失败", "error");
    return false;
  } finally {
    hideChatLoading();
    sessionSwitching = false;
  }
}

// ---------------------------------------------------------------------------
// 扩展 UI 弹窗
// ---------------------------------------------------------------------------

const modalQueue = [];
let modalOpen = false;

function handleExtensionUi(req) {
  switch (req.method) {
    case "select":
    case "confirm":
    case "input":
    case "editor":
      modalQueue.push(req);
      pumpModal();
      break;
    case "notify":
      toast(req.message || "", req.notifyType || "info");
      break;
    case "setStatus":
      setStatusEntry(req.statusKey, req.statusText == null ? null : req.statusText);
      break;
    case "setTitle":
      document.title = req.title || "pi desktop";
      break;
    case "setWidget": {
      if (req.widgetLines == null) state.widgets.delete(req.widgetKey);
      else state.widgets.set(req.widgetKey, req.widgetLines);
      const lines = [...state.widgets.values()].flat();
      els.widgetArea.classList.toggle("hidden", !lines.length);
      els.widgetArea.textContent = (lines || []).join("\n");
      break;
    }
    case "set_editor_text":
      els.input.value = req.text || "";
      autogrow();
      els.input.focus();
      break;
    default:
      break;
  }
}

function respondExtUi(id, payload) {
  api.command({ type: "extension_ui_response", id, ...payload });
}

function pumpModal() {
  if (modalOpen || !modalQueue.length) return;
  modalOpen = true;
  const req = modalQueue.shift();
  const m = els.modal;
  m.innerHTML = "";

  const close = (payload) => {
    respondExtUi(req.id, payload);
    els.modalOverlay.classList.add("hidden");
    modalOpen = false;
    els.input.focus();
    pumpModal();
  };

  const title = document.createElement("h3");
  title.textContent = req.title || "";
  m.appendChild(title);

  if (req.message) {
    const msg = document.createElement("div");
    msg.className = "modal-message";
    msg.textContent = req.message;
    m.appendChild(msg);
  }

  if (req.method === "select") {
    const list = document.createElement("div");
    list.className = "modal-options";
    for (const option of req.options || []) {
      const btn = document.createElement("button");
      btn.textContent = option;
      btn.addEventListener("click", () => close({ value: option }));
      list.appendChild(btn);
    }
    m.appendChild(list);
    const cancel = document.createElement("div");
    cancel.className = "modal-buttons";
    cancel.innerHTML = '<button class="btn">取消</button>';
    cancel.querySelector("button").addEventListener("click", () => close({ cancelled: true }));
    m.appendChild(cancel);
  } else if (req.method === "confirm") {
    const buttons = document.createElement("div");
    buttons.className = "modal-buttons";
    buttons.innerHTML = '<button class="btn" data-v="no">否</button><button class="btn btn-send" data-v="yes">是</button>';
    buttons.querySelector('[data-v="no"]').addEventListener("click", () => close({ confirmed: false }));
    buttons.querySelector('[data-v="yes"]').addEventListener("click", () => close({ confirmed: true }));
    m.appendChild(buttons);
  } else if (req.method === "input" || req.method === "editor") {
    let field;
    if (req.method === "input") {
      field = document.createElement("input");
      field.type = "text";
      field.placeholder = req.placeholder || "";
    } else {
      field = document.createElement("textarea");
      field.value = req.prefill || "";
    }
    m.appendChild(field);
    const buttons = document.createElement("div");
    buttons.className = "modal-buttons";
    buttons.innerHTML = '<button class="btn" data-v="cancel">取消</button><button class="btn btn-send" data-v="ok">确定</button>';
    buttons.querySelector('[data-v="cancel"]').addEventListener("click", () => close({ cancelled: true }));
    buttons.querySelector('[data-v="ok"]').addEventListener("click", () => close({ value: field.value }));
    field.addEventListener("keydown", (e) => {
      if (isImeKey(e)) return; // 输入法组合中不触发确定/取消
      if (e.key === "Enter" && req.method === "input") close({ value: field.value });
      if (e.key === "Escape") close({ cancelled: true });
    });
    m.appendChild(buttons);
    setTimeout(() => field.focus(), 30);
  }

  els.modalOverlay.classList.remove("hidden");
}

els.modalOverlay.addEventListener("click", (e) => {
  if (e.target === els.modalOverlay) {
    els.modalOverlay.classList.add("hidden");
    modalOpen = false;
    pumpModal();
  }
});

// ---------------------------------------------------------------------------
// 主题系统
// ---------------------------------------------------------------------------

const THEMES = [
  { id: "dark", name: "深色", dot: "#1a1a1f" },
  { id: "light", name: "浅色", dot: "#ffffff" },
  { id: "onyx", name: "墨黑", dot: "#000000" },
  { id: "ocean", name: "海洋", dot: "#13253a" },
  { id: "forest", name: "森林", dot: "#152218" },
  { id: "sand", name: "暖沙", dot: "#fbf9f4" },
];

const ACCENTS = [
  { id: "blue", color: "#4f8ef7" },
  { id: "green", color: "#3fb97f" },
  { id: "violet", color: "#9b72f0" },
  { id: "orange", color: "#e8833a" },
  { id: "pink", color: "#e5689c" },
  { id: "teal", color: "#2bbbad" },
];

function hexToRgba(hex, alpha) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function getTheme() {
  return localStorage.getItem("piDesktop.theme") || "dark";
}

function getAccent() {
  try {
    return JSON.parse(localStorage.getItem("piDesktop.accent") || "null");
  } catch {
    return null;
  }
}

function applyTheme(themeId) {
  document.documentElement.dataset.theme = themeId;
  localStorage.setItem("piDesktop.theme", themeId);
  renderThemePicker();
}

function applyAccent(accent) {
  const root = document.documentElement.style;
  if (accent && accent.color) {
    root.setProperty("--accent", accent.color);
    root.setProperty("--accent-soft", hexToRgba(accent.color, 0.14));
    root.setProperty("--accent-border", hexToRgba(accent.color, 0.35));
    root.setProperty("--accent-glow", hexToRgba(accent.color, 0.12));
    localStorage.setItem("piDesktop.accent", JSON.stringify(accent));
  } else {
    root.removeProperty("--accent");
    root.removeProperty("--accent-soft");
    root.removeProperty("--accent-border");
    root.removeProperty("--accent-glow");
    localStorage.removeItem("piDesktop.accent");
  }
  renderThemePicker();
}

function renderThemePicker() {
  const currentTheme = getTheme();
  const currentAccent = getAccent();
  els.themeList.innerHTML = THEMES.map(
    (t) =>
      `<div class="theme-row ${t.id === currentTheme ? "active" : ""}" data-theme-id="${t.id}">` +
      `<span class="theme-dot" style="background:${t.dot}"></span><span>${t.name}</span>` +
      `<span class="check">✓</span></div>`
  ).join("");
  els.themeList.querySelectorAll(".theme-row").forEach((el) => {
    el.addEventListener("click", () => applyTheme(el.dataset.themeId));
  });
  els.accentList.innerHTML = ACCENTS.map(
    (a) =>
      `<span class="accent-dot ${currentAccent && currentAccent.id === a.id ? "active" : ""}" ` +
      `data-accent-id="${a.id}" style="background:${a.color}" title="${a.id}"></span>`
  ).join("");
  els.accentList.querySelectorAll(".accent-dot").forEach((el) => {
    el.addEventListener("click", () => {
      const accent = ACCENTS.find((a) => a.id === el.dataset.accentId);
      applyAccent(accent);
    });
  });
}

els.btnTheme.addEventListener("click", (e) => {
  e.stopPropagation();
  renderThemePicker();
  togglePopover(els.themePopover, els.btnTheme);
});

// ---------------------------------------------------------------------------
// 自定义供应商与模型管理（~/.pi/agent/models.json）
// ---------------------------------------------------------------------------

const PROVIDER_APIS = [
  { id: "openai-completions", label: "OpenAI Completions（最兼容）" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
  { id: "google-generative-ai", label: "Google Generative AI" },
];

async function openProviderManager() {
  els.providersOverlay.classList.remove("hidden");
  await renderProviderList();
}

function closeProviderManager() {
  els.providersOverlay.classList.add("hidden");
  els.input.focus();
}

els.providersOverlay.addEventListener("click", (e) => {
  if (e.target === els.providersOverlay) closeProviderManager();
});

async function renderProviderList() {
  const m = els.providersModal;
  m.innerHTML = '<div class="pv-loading"><span class="spinner"></span><span>正在读取配置…</span></div>';
  const res = await api.readModelsConfig();
  if (!res || !res.ok) {
    m.innerHTML = `<h3>自定义供应商与模型</h3><div class="modal-message">读取失败：${escapeHtml((res && res.error) || "未知错误")}</div>`;
    return;
  }
  const providers = res.providers || {};
  const ids = Object.keys(providers);

  let html = `<h3>自定义供应商与模型</h3>`;
  html += `<div class="modal-message">保存在 <span class="mono">${escapeHtml(res.path)}</span>；保存后 pi 自动热重启，新供应商即刻可用。</div>`;
  if (res.error) {
    html += `<div class="pv-error">models.json 存在语法错误（保存任一供应商将修复重建）：${escapeHtml(res.error)}</div>`;
  }
  if (!ids.length) {
    html += `<div class="pv-empty">还没有自定义供应商。<br>可添加 Ollama、vLLM、LM Studio 或任何 OpenAI / Anthropic / Google 兼容端点。</div>`;
  } else {
    html += '<div class="pv-list">';
    for (const id of ids) {
      const p = providers[id] || {};
      const models = Array.isArray(p.models) ? p.models : [];
      html +=
        `<div class="pv-row">` +
        `<div class="pv-row-main">` +
        `<div class="pv-row-title">${escapeHtml(p.name || id)}<span class="pv-badge">${escapeHtml(p.api || "openai-completions")}</span></div>` +
        `<div class="pv-row-sub">${escapeHtml(id)} · ${escapeHtml(p.baseUrl || "（无 baseUrl）")} · ${models.length} 个模型</div>` +
        `</div>` +
        `<button class="btn pv-edit" data-id="${escapeHtml(id)}">编辑</button>` +
        `<button class="btn pv-del" data-id="${escapeHtml(id)}">删除</button>` +
        `</div>`;
    }
    html += "</div>";
  }
  html +=
    `<div class="modal-buttons pv-footer">` +
    `<button class="btn" id="pv-close">关闭</button>` +
    `<button class="btn btn-send" id="pv-add">添加供应商</button>` +
    `</div>`;
  m.innerHTML = html;

  m.querySelector("#pv-close").addEventListener("click", closeProviderManager);
  m.querySelector("#pv-add").addEventListener("click", () => renderProviderForm(null, {}));
  m.querySelectorAll(".pv-edit").forEach((btn) =>
    btn.addEventListener("click", () => renderProviderForm(btn.dataset.id, providers[btn.dataset.id] || {}))
  );
  m.querySelectorAll(".pv-del").forEach((btn) =>
    btn.addEventListener("click", () => deleteProvider(btn.dataset.id))
  );
}

function pvField(label, controlHtml) {
  return `<label class="pv-field"><span class="pv-label">${label}</span>${controlHtml}</label>`;
}

// ---------------------------------------------------------------------------
// 供应商表单草稿：表单字段与模型列表（含未暴露字段）全量保真编辑
// 模型用可视化子表单编辑（思考 / 图片 / 上下文 / 思考强度映射 / 价格）
// ---------------------------------------------------------------------------

/** @type {{editingId: string|null, existing: object|null, fields: object, models: object[]}|null} */
let pvDraft = null;

const PV_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PV_LEVEL_LABEL = {
  off: "off（关闭）",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** 大小简写解析：258k / 1m / 1.5m / 131072 → 数字；无效返回 null */
function parseSizeInput(s) {
  const m = /^([\d.]+)\s*([kKmMbB]?)$/.exec(String(s || "").trim());
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (!isFinite(n)) return null;
  const u = m[2].toLowerCase();
  if (u === "k") n *= 1e3;
  else if (u === "m") n *= 1e6;
  else if (u === "b") n *= 1e9;
  return Math.round(n);
}

/** 价格解析：非负小数；空 → null */
function parseCostInput(s) {
  const t = String(s || "").trim().replace(/^\$/, "");
  if (!t) return null;
  const n = Number(t);
  return isFinite(n) && n >= 0 ? n : undefined;
}

/** 价格展示：$20 / $2.5 / $0.0001（去尾零） */
function fmtCost(n) {
  if (n == null) return "";
  return "$" + String(Number(n.toFixed(6)));
}

/** 模型 meta 摘要：思考/图片徽标 + ctx/输出 + 价格 + 思考映射 */
function modelMetaSummary(md) {
  const bits = [];
  if (md.contextWindow) bits.push(`上下文 ${fmtTokens(md.contextWindow)}`);
  if (md.maxTokens) bits.push(`输出 ${fmtTokens(md.maxTokens)}`);
  if (md.cost) {
    const c = md.cost;
    bits.push(`价格 ${fmtCost(c.input)}/M 入 · ${fmtCost(c.output)}/M 出`);
    if (c.cacheRead || c.cacheWrite) bits.push(`缓存 ${fmtCost(c.cacheRead || 0)}/${fmtCost(c.cacheWrite || 0)}`);
  }
  return bits;
}

function modelBadges(md) {
  const badges = [];
  if (md.reasoning) badges.push('<span class="pv-badge">思考</span>');
  if (Array.isArray(md.input) && md.input.includes("image")) badges.push('<span class="pv-badge">图片</span>');
  if (md.thinkingLevelMap && Object.keys(md.thinkingLevelMap).length) {
    const lv = Object.keys(md.thinkingLevelMap).join("/");
    badges.push(`<span class="pv-badge" title="思考强度映射">映射 ${escapeHtml(lv)}</span>`);
  }
  return badges.join("");
}

function renderProviderForm(editingId, existing) {
  const p = existing || {};
  pvDraft = {
    editingId: editingId || null,
    existing: editingId ? p : null, // 保存时合并，保留 oauth / modelOverrides 等未暴露字段
    fields: {
      id: editingId || "",
      name: p.name || "",
      baseUrl: p.baseUrl || "",
      api: p.api || "openai-completions",
      apiKey: p.apiKey || "",
      headersText:
        p.headers && typeof p.headers === "object"
          ? Object.entries(p.headers).map(([k, v]) => `${k}: ${v}`).join("\n")
          : "",
      compatOff: !!(p.compat && p.compat.supportsDeveloperRole === false),
    },
    models: Array.isArray(p.models) ? JSON.parse(JSON.stringify(p.models)) : [], // 深拷贝保真
  };
  renderProviderFormUI();
}

function renderProviderFormUI() {
  const m = els.providersModal;
  const d = pvDraft;
  const f = d.fields;
  const isEdit = !!d.editingId;

  m.innerHTML =
    `<h3>${isEdit ? "编辑供应商" : "添加供应商"}</h3>` +
    `<div class="pv-form">` +
    `<div class="pv-grid-2">` +
    pvField("供应商 ID", `<input type="text" id="pv-id" placeholder="如 ollama / my-proxy" value="${escapeHtml(f.id)}" ${isEdit ? "disabled" : ""}>`) +
    pvField("显示名称（可选）", `<input type="text" id="pv-name" placeholder="如 本地 Ollama" value="${escapeHtml(f.name)}">`) +
    `</div>` +
    pvField("Base URL", `<input type="text" id="pv-baseurl" placeholder="如 http://localhost:11434/v1" value="${escapeHtml(f.baseUrl)}">`) +
    `<div class="pv-grid-2">` +
    pvField("API 类型", `<select id="pv-api">${PROVIDER_APIS.map((a) => `<option value="${a.id}" ${f.api === a.id ? "selected" : ""}>${a.label}</option>`).join("")}</select>`) +
    pvField("API Key（可选）", `<input type="text" id="pv-apikey" placeholder="sk-... 或 $ENV_VAR" value="${escapeHtml(f.apiKey)}">`) +
    `</div>` +
    pvField("自定义请求头（可选，每行一个 Key: Value）", `<textarea id="pv-headers" rows="2" placeholder="x-secret: $MY_SECRET">${escapeHtml(f.headersText)}</textarea>`) +
    `<div class="pm-head"><span class="pv-label">模型（${d.models.length}）</span><button class="btn" id="pm-add">+ 添加模型</button></div>` +
    `<div class="pm-list" id="pm-list"></div>` +
    `<label class="pv-check"><input type="checkbox" id="pv-compat" ${f.compatOff ? "checked" : ""}> 兼容模式：不使用 developer 角色与 reasoning_effort（Ollama / vLLM 常用）</label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="pv-back">返回</button>` +
    `<button class="btn btn-send" id="pv-save">${isEdit ? "保存" : "添加"}</button>` +
    `</div>`;

  // 字段双向绑定到 draft（切换模型子表单不丢输入）
  const bind = (id, key, isCheck) => {
    const el = m.querySelector(id);
    el.addEventListener(isCheck ? "change" : "input", () => {
      f[key] = isCheck ? el.checked : el.value;
    });
  };
  bind("#pv-id", "id");
  bind("#pv-name", "name");
  bind("#pv-baseurl", "baseUrl");
  bind("#pv-apikey", "apiKey");
  bind("#pv-headers", "headersText");
  bind("#pv-compat", "compatOff", true);
  m.querySelector("#pv-api").addEventListener("change", (e) => (f.api = e.target.value));

  renderPmList();
  m.querySelector("#pm-add").addEventListener("click", () => renderModelForm(null));
  m.querySelector("#pv-back").addEventListener("click", renderProviderList);
  m.querySelector("#pv-save").addEventListener("click", () => saveProvider());
}

/** 模型列表（供应商表单内） */
function renderPmList() {
  const list = els.providersModal.querySelector("#pm-list");
  if (!list) return;
  const models = pvDraft.models;
  if (!models.length) {
    list.innerHTML = '<div class="pm-empty">还没有模型，点击「+ 添加模型」。</div>';
    return;
  }
  list.innerHTML = models
    .map((md, i) => {
      const meta = modelMetaSummary(md);
      return (
        `<div class="pm-row">` +
        `<div class="pm-row-main">` +
        `<div class="pm-row-title">${escapeHtml(md.name || md.id || "（未命名）")}${modelBadges(md)}</div>` +
        `<div class="pm-row-sub">${escapeHtml(md.id || "")}${meta.length ? " · " + escapeHtml(meta.join(" · ")) : ""}</div>` +
        `</div>` +
        `<button class="btn pm-edit" data-i="${i}">编辑</button>` +
        `<button class="btn pm-del" data-i="${i}">删除</button>` +
        `</div>`
      );
    })
    .join("");
  list.querySelectorAll(".pm-edit").forEach((btn) =>
    btn.addEventListener("click", () => renderModelForm(Number(btn.dataset.i)))
  );
  list.querySelectorAll(".pm-del").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const md = pvDraft.models[Number(btn.dataset.i)];
      const ok = await confirmDialog({
        title: "删除模型",
        message: `确定从该供应商删除模型「${md.name || md.id}」吗？`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      pvDraft.models.splice(Number(btn.dataset.i), 1);
      renderProviderFormUI();
    })
  );
}

/** 模型编辑子表单：思考 / 图片 / 上下文 / 思考强度映射 / 价格，全部图形化 */
function renderModelForm(index) {
  const m = els.providersModal;
  const isEdit = index != null;
  // 以原模型为底（保留 api/baseUrl/headers/compat 等未暴露字段），编辑字段在提交时覆盖
  const md = isEdit ? JSON.parse(JSON.stringify(pvDraft.models[index])) : { id: "" };
  const tlm = md.thinkingLevelMap && typeof md.thinkingLevelMap === "object" ? md.thinkingLevelMap : {};
  const cost = md.cost && typeof md.cost === "object" ? md.cost : {};
  const hasImage = Array.isArray(md.input) && md.input.includes("image");

  m.innerHTML =
    `<h3>${isEdit ? "编辑模型" : "添加模型"}</h3>` +
    `<div class="pv-form">` +
    `<div class="pv-grid-2">` +
    pvField("模型 ID", `<input type="text" id="pm-id" placeholder="如 gpt-5.6-sol / llama3.1:8b" value="${escapeHtml(md.id || "")}">`) +
    pvField("显示名称（可选）", `<input type="text" id="pm-name" placeholder="默认与 ID 相同" value="${escapeHtml(md.name || "")}">`) +
    `</div>` +
    `<div class="pm-checks">` +
    `<label class="pv-check"><input type="checkbox" id="pm-reasoning" ${md.reasoning ? "checked" : ""}> 支持思考（reasoning）</label>` +
    `<label class="pv-check"><input type="checkbox" id="pm-image" ${hasImage ? "checked" : ""}> 支持图片输入</label>` +
    `</div>` +
    `<div class="pv-grid-2">` +
    pvField("上下文窗口（tokens，支持 258k / 1m 简写）", `<input type="text" id="pm-ctx" placeholder="如 258000 或 258k" value="${md.contextWindow || ""}">`) +
    pvField("最大输出（tokens）", `<input type="text" id="pm-maxout" placeholder="如 8192 或 100k" value="${md.maxTokens || ""}">`) +
    `</div>` +
    `<div class="pm-section">` +
    `<div class="pm-section-title">价格（USD / 百万 tokens）</div>` +
    `<div class="pm-section-hint">用于会话成本统计；全部留空则不记录价格。</div>` +
    `<div class="pm-cost-grid">` +
    `<label class="pm-cost-field"><span>输入</span><input type="text" id="pm-cost-input" placeholder="0" value="${cost.input ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>输出</span><input type="text" id="pm-cost-output" placeholder="0" value="${cost.output ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>缓存读取</span><input type="text" id="pm-cost-cacheread" placeholder="0" value="${cost.cacheRead ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>缓存写入</span><input type="text" id="pm-cost-cachewrite" placeholder="0" value="${cost.cacheWrite ?? ""}"></label>` +
    `</div></div>` +
    `<div class="pm-section" id="pm-tlm-section" ${md.reasoning ? "" : "style=\"opacity:0.45;pointer-events:none\""}>` +
    `<div class="pm-section-title">思考强度映射（thinkingLevelMap）</div>` +
    `<div class="pm-section-hint">把 pi 的思考级别映射为发送给该供应商的实际值（如供应商只认 <span class="mono">max</span>，就给 max 级填 <span class="mono">max</span>）。留空 = 不映射；填 <span class="mono">null</span> = 显式关闭该级别。</div>` +
    `<div class="pm-tlm-grid">` +
    PV_THINKING_LEVELS.map(
      (lv) =>
        `<label class="pm-tlm-field"><span>${PV_LEVEL_LABEL[lv]}</span>` +
        `<input type="text" class="pm-tlm-input" data-level="${lv}" placeholder="默认" value="${tlm[lv] === null ? "null" : escapeHtml(tlm[lv] ?? "")}"></label>`
    ).join("") +
    `</div></div>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="pm-cancel">取消</button>` +
    `<button class="btn btn-send" id="pm-done">${isEdit ? "保存模型" : "添加模型"}</button>` +
    `</div>`;

  // 勾选「支持思考」时才可编辑思考强度映射
  m.querySelector("#pm-reasoning").addEventListener("change", (e) => {
    const sec = m.querySelector("#pm-tlm-section");
    sec.style.opacity = e.target.checked ? "" : "0.45";
    sec.style.pointerEvents = e.target.checked ? "" : "none";
  });

  m.querySelector("#pm-cancel").addEventListener("click", renderProviderFormUI);
  m.querySelector("#pm-done").addEventListener("click", () => {
    const id = m.querySelector("#pm-id").value.trim();
    if (!id) {
      toast("模型 ID 必填", "warning");
      return;
    }
    const dup = pvDraft.models.findIndex((x, i) => x.id === id && i !== index);
    if (dup >= 0) {
      toast(`模型 ID 与第 ${dup + 1} 个模型重复：${id}`, "warning");
      return;
    }
    const ctxRaw = m.querySelector("#pm-ctx").value.trim();
    const outRaw = m.querySelector("#pm-maxout").value.trim();
    const ctx = ctxRaw ? parseSizeInput(ctxRaw) : null;
    const maxOut = outRaw ? parseSizeInput(outRaw) : null;
    if (ctxRaw && ctx == null) {
      toast("上下文窗口格式错误（支持 258k / 1m 简写）", "warning");
      return;
    }
    if (outRaw && maxOut == null) {
      toast("最大输出格式错误", "warning");
      return;
    }
    const costVals = ["pm-cost-input", "pm-cost-output", "pm-cost-cacheread", "pm-cost-cachewrite"].map(
      (cid) => parseCostInput(m.querySelector("#" + cid).value)
    );
    if (costVals.some((v) => v === undefined)) {
      toast("价格需为非负数字（可留空）", "warning");
      return;
    }

    md.id = id;
    const name = m.querySelector("#pm-name").value.trim();
    if (name) md.name = name;
    else delete md.name;
    md.reasoning = m.querySelector("#pm-reasoning").checked;
    if (!md.reasoning) delete md.reasoning; // false 与缺省等价，保持文件干净
    if (m.querySelector("#pm-image").checked) md.input = ["text", "image"];
    else delete md.input;
    if (ctx) md.contextWindow = ctx;
    else delete md.contextWindow;
    if (maxOut) md.maxTokens = maxOut;
    else delete md.maxTokens;

    // 价格：任一非空 → 写完整 cost（缺省 0）；全空 → 删除
    if (costVals.some((v) => v != null)) {
      md.cost = {
        input: costVals[0] ?? 0,
        output: costVals[1] ?? 0,
        cacheRead: costVals[2] ?? 0,
        cacheWrite: costVals[3] ?? 0,
      };
    } else {
      delete md.cost;
    }

    // 思考强度映射：仅保留有值级别；"null" → null（显式关闭）
    if (md.reasoning) {
      const map = {};
      m.querySelectorAll(".pm-tlm-input").forEach((input) => {
        const v = input.value.trim();
        if (!v) return;
        map[input.dataset.level] = /^null$/i.test(v) ? null : v;
      });
      if (Object.keys(map).length) md.thinkingLevelMap = map;
      else delete md.thinkingLevelMap;
    } else {
      delete md.thinkingLevelMap;
    }

    if (isEdit) pvDraft.models[index] = md;
    else pvDraft.models.push(md);
    renderProviderFormUI();
  });
}

async function saveProvider() {
  const m = els.providersModal;
  const d = pvDraft;
  const f = d.fields;
  const id = (d.editingId || f.id).trim();
  const baseUrl = f.baseUrl.trim();
  const name = f.name.trim();
  const apiKey = f.apiKey.trim();
  const models = d.models;

  if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    toast("供应商 ID 只能包含字母、数字与 . _ -", "warning");
    return;
  }
  if (!baseUrl) {
    toast("请填写 Base URL", "warning");
    return;
  }
  if (!models.length) {
    toast("至少添加一个模型", "warning");
    return;
  }
  const headers = {};
  for (const raw of f.headersText.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(":");
    if (i <= 0) {
      toast(`请求头格式错误：${line}`, "warning");
      return;
    }
    headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }

  // 编辑时以原配置为底，只覆盖表单暴露的字段，保留 oauth / modelOverrides 等
  const base = d.existing || {};
  const cfg = { ...base, baseUrl, api: f.api, models };
  if (name) cfg.name = name;
  else delete cfg.name;
  if (apiKey) cfg.apiKey = apiKey;
  else delete cfg.apiKey;
  if (Object.keys(headers).length) cfg.headers = headers;
  else delete cfg.headers;
  if (f.compatOff) {
    cfg.compat = { ...(base.compat || {}), supportsDeveloperRole: false, supportsReasoningEffort: false };
  } else if (base.compat) {
    // 取消兼容模式：清除我们设置的两个键，其余保留；空对象则删除
    const compat = { ...base.compat };
    delete compat.supportsDeveloperRole;
    delete compat.supportsReasoningEffort;
    if (Object.keys(compat).length) cfg.compat = compat;
    else delete cfg.compat;
  }

  m.querySelector("#pv-save").disabled = true;
  const res = await api.saveProvider(id, d.editingId, cfg);
  if (!res || !res.ok) {
    m.querySelector("#pv-save").disabled = false;
    showErrorToast((res && res.error) || "保存失败", res && res.detail);
    return;
  }
  pvDraft = null;
  applyModelsChangeResult(res, `已保存供应商「${name || id}」`);
}

async function deleteProvider(id) {
  const ok = await confirmDialog({
    title: "删除供应商",
    message: `确定从 models.json 删除「${id}」及其全部模型吗？`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  const res = await api.deleteProvider(id);
  if (!res || !res.ok) {
    toast((res && res.error) || "删除失败", "error");
    return;
  }
  applyModelsChangeResult(res, `已删除供应商「${id}」`);
}

/** 保存/删除后统一处理：热重启返回的 bundle 直接应用 + 刷新模型选择器 */
function applyModelsChangeResult(res, msg) {
  if (res.bundle) {
    applyConnectData(res.bundle);
    toast(`${msg}，pi 已热重启`, "info", 3500);
  } else {
    toast(`${msg}；运行中的会话结束后生效，新会话立即生效`, "info", 4500);
  }
  rebuildModelPicker();
  renderProviderList();
}

// ---------------------------------------------------------------------------
// 扩展与插件管理（extensions / skills / prompts / themes / packages）
// 管理除原始 pi 之外的一切附加内容；改动后主进程热重启空闲 pi 进程生效
// ---------------------------------------------------------------------------

const EM_TABS = [
  { id: "context", label: "上下文" },
  { id: "extensions", label: "扩展" },
  { id: "skills", label: "技能" },
  { id: "prompts", label: "提示词" },
  { id: "themes", label: "主题" },
  { id: "packages", label: "包" },
];

let emTab = "context";
let emData = null; // 最近一次扫描结果
let emPkgOp = null; // 进行中的包操作 { opId, label }
let emPkgOpSeq = 0;
let emDiagErrors = []; // 扩展加载错误诊断 [{ path, message }]
let emDiagRunning = false;
let emPkgLog = null; // 上一次包操作日志 { lines: [], error: {message, detail} | null }

async function openExtensionManager() {
  els.extensionsOverlay.classList.remove("hidden");
  await renderExtensionManager();
  runEmDiagnose(); // 异步诊断扩展加载错误，不阻塞界面
}

/** 起短命 RPC 进程诊断扩展加载错误（坏扩展会导致 pi 直接退出） */
async function runEmDiagnose() {
  if (emDiagRunning) return;
  emDiagRunning = true;
  try {
    const res = await api.extDiagnose();
    emDiagErrors = (res && res.errors) || [];
  } catch {
    emDiagErrors = [];
  } finally {
    emDiagRunning = false;
  }
  if (els.extensionsOverlay.classList.contains("hidden")) return;
  // 用户正在输入 / 包操作进行中 → 不整体重绘（会丢输入），只补 tab 红点与扩展页徽标
  const active = document.activeElement;
  const busy =
    !!emPkgOp ||
    (active &&
      (active.id === "em-pkg-source" ||
        active.id === "em-name" ||
        (active.id || "").startsWith("em-prompt-") ||
        (active.id || "").startsWith("em-context-")));
  if (busy) {
    const tabBtn = els.extensionsModal.querySelector('.em-tab[data-tab="extensions"]');
    if (tabBtn && emDiagErrors.length && !tabBtn.querySelector(".em-dot-err")) {
      const dot = document.createElement("span");
      dot.className = "em-dot-err";
      dot.title = "有扩展加载失败";
      tabBtn.insertBefore(dot, tabBtn.querySelector(".em-count"));
    }
    if (emTab === "extensions") renderEmContent();
    return;
  }
  renderExtensionManager();
}

function closeExtensionManager() {
  els.extensionsOverlay.classList.add("hidden");
  els.input.focus();
}

els.btnExtensions.addEventListener("click", () => openExtensionManager());
els.extensionsOverlay.addEventListener("click", (e) => {
  if (e.target === els.extensionsOverlay) closeExtensionManager();
});

api.onPkgOutput((msg) => {
  if (!emPkgOp || msg.opId !== emPkgOp.opId || !emPkgLog) return;
  emPkgLog.lines.push(msg.line);
  const log = els.extensionsModal.querySelector("#em-log");
  if (!log) return;
  log.classList.remove("hidden");
  const line = document.createElement("div");
  line.textContent = msg.line;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
});

/** 改动后统一处理：应用热重启返回的 bundle + 提示 + 重扫 */
function applyExtChangeResult(res, msg) {
  if (res && res.bundle) {
    applyConnectData(res.bundle);
    toast(`${msg}，pi 已热重启`, "info", 3500);
  } else {
    toast(`${msg}；运行中的会话结束后生效`, "info", 4000);
  }
  renderExtensionManager();
}

async function renderExtensionManager() {
  const m = els.extensionsModal;
  m.innerHTML = '<div class="pv-loading"><span class="spinner"></span><span>正在扫描扩展资源…</span></div>';
  const res = await api.extScan();
  if (!res || !res.ok) {
    m.innerHTML = `<h3>扩展与插件</h3><div class="modal-message">扫描失败：${escapeHtml((res && res.error) || "未知错误")}</div>` +
      `<div class="modal-buttons"><button class="btn" id="em-close">关闭</button></div>`;
    m.querySelector("#em-close").addEventListener("click", closeExtensionManager);
    return;
  }
  emData = res;

  const counts = {};
  for (const t of EM_TABS) {
    counts[t.id] =
      t.id === "packages"
        ? (res.packages || []).length
        : t.id === "context"
          ? ((res.context && res.context.files) || []).length
          : ((res.resources && res.resources[t.id]) || []).length;
  }

  let html = `<h3>扩展与插件</h3>`;
  html += `<div class="modal-message">管理 pi 本体之外的所有附加内容（<span class="mono">${escapeHtml(res.agentDir)}</span> 与 <span class="mono">settings.json</span>）。改动保存后 pi 自动热重启生效。</div>`;
  html += `<div class="em-body"><div class="em-tabs">`;
  for (const t of EM_TABS) {
    const errDot =
      t.id === "extensions" && emDiagErrors.length ? '<span class="em-dot-err" title="有扩展加载失败"></span>' : "";
    html += `<button class="em-tab ${t.id === emTab ? "active" : ""}" data-tab="${t.id}">${t.label}${errDot}<span class="em-count">${counts[t.id]}</span></button>`;
  }
  html += `</div><div class="em-content" id="em-content"></div></div>`;
  html +=
    `<div class="modal-buttons em-footer">` +
    `<button class="btn" id="em-refresh">刷新</button>` +
    `<button class="btn" id="em-open-dir">打开配置目录</button>` +
    (emTab === "extensions" ? `<button class="btn" id="em-new">新建扩展</button>` : "") +
    (emTab === "prompts" ? `<button class="btn" id="em-new-prompt">新建提示词</button>` : "") +
    `<button class="btn btn-send" id="em-close">关闭</button>` +
    `</div>`;
  m.innerHTML = html;

  m.querySelectorAll(".em-tab").forEach((btn) =>
    btn.addEventListener("click", () => {
      emTab = btn.dataset.tab;
      renderExtensionManager();
    })
  );
  m.querySelector("#em-close").addEventListener("click", closeExtensionManager);
  m.querySelector("#em-refresh").addEventListener("click", async () => {
    await renderExtensionManager();
    runEmDiagnose();
  });
  m.querySelector("#em-open-dir").addEventListener("click", () => api.extOpenDir(res.agentDir));
  const newBtn = m.querySelector("#em-new");
  if (newBtn) newBtn.addEventListener("click", renderCreateExtensionForm);
  const newPromptBtn = m.querySelector("#em-new-prompt");
  if (newPromptBtn) newPromptBtn.addEventListener("click", renderCreatePromptForm);

  renderEmContent();
}

function renderEmContent() {
  const container = els.extensionsModal.querySelector("#em-content");
  if (!container || !emData) return;
  if (emTab === "packages") renderEmPackages(container);
  else if (emTab === "context") renderEmContext(container);
  else renderEmResources(container, emTab);
}

const EM_TYPE_HINT = {
  extensions: "放置 .ts/.js 文件（或含 index.ts 的目录），可注册工具、命令与事件钩子",
  skills: "放置含 SKILL.md 的目录（或单个 .md），模型通过 /skill:名称 调用",
  prompts: "放置 .md 提示词模板，输入 /名称 快速展开；也可点下方「新建提示词」手动编写",
  themes: "放置 .json 主题文件，pi config 或 settings.json 中启用",
};

function renderEmResources(container, type) {
  const items = (emData.resources && emData.resources[type]) || [];
  const label = EM_TABS.find((t) => t.id === type).label;
  const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
  const errFor = (r) => emDiagErrors.find((e) => norm(e.path) === norm(r.path));
  let html = `<div class="em-hint">${EM_TYPE_HINT[type]}；目录：<span class="mono">${escapeHtml(emData.agentDir)}/${type}/</span></div>`;
  if (type === "extensions" && emDiagErrors.length) {
    html += `<div class="em-err-banner">有 ${emDiagErrors.length} 个扩展加载失败，pi 启动时会报错退出。点击行内「加载失败」徽标可展开具体错误，修复或禁用后重启生效。</div>`;
  }
  if (!items.length) {
    html += `<div class="pv-empty">还没有${label}。</div>`;
  } else {
    html += '<div class="em-list">';
    for (const r of items) {
      const loadErr = type === "extensions" ? errFor(r) : null;
      const badges = [];
      if (r.origin === "settings") badges.push('<span class="pv-badge" title="来自 settings.json 显式路径">settings</span>');
      if (r.isDir) badges.push('<span class="pv-badge" title="目录型资源">目录</span>');
      if (r.missing) badges.push('<span class="em-badge-warn">路径不存在</span>');
      if (!r.enabled) badges.push('<span class="em-badge-off">已禁用</span>');
      if (loadErr) {
        badges.push(`<button class="em-badge-err" data-errfor="${escapeHtml(r.id)}" title="点击展开 / 收起错误详情">加载失败</button>`);
      }
      html +=
        `<div class="em-row ${r.enabled ? "" : "off"}" data-id="${escapeHtml(r.id)}">` +
        (r.missing
          ? `<span class="em-switch-placeholder"></span>`
          : `<label class="em-switch" title="${r.enabled ? "点击禁用" : "点击启用"}"><input type="checkbox" class="em-toggle" data-path="${escapeHtml(r.path)}" ${r.enabled ? "checked" : ""}><span></span></label>`) +
        `<div class="em-row-main">` +
        `<div class="em-row-title">${escapeHtml(r.name)}${badges.join("")}</div>` +
        (r.desc ? `<div class="em-row-desc">${escapeHtml(r.desc)}</div>` : "") +
        `<div class="em-row-path" title="${escapeHtml(r.path)}">${escapeHtml(r.path)}</div>` +
        `</div>` +
        `<button class="icon-btn em-reveal" data-path="${escapeHtml(r.deletePath || r.path)}" title="打开所在文件夹">` +
        `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>` +
        (r.deletePath
          ? `<button class="icon-btn em-del" data-path="${escapeHtml(r.deletePath)}" data-name="${escapeHtml(r.name)}" title="删除（移入回收站）">` +
            `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 01.7-.7h1.6a.7.7 0 01.7.7v1.3M5 4.5l.5 8a1.2 1.2 0 001.2 1.1h2.6a1.2 1.2 0 001.2-1.1l.5-8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`
          : "") +
        `</div>` +
        (loadErr
          ? `<div class="em-err-box hidden" data-errbox="${escapeHtml(r.id)}">` +
            `<div class="em-err-box-title">pi 加载该扩展时报错：</div>` +
            `<pre>${escapeHtml(loadErr.message)}</pre>` +
            `</div>`
          : "");
    }
    html += "</div>";
  }
  container.innerHTML = html;

  container.querySelectorAll(".em-badge-err").forEach((btn) =>
    btn.addEventListener("click", () => {
      const box = container.querySelector(`[data-errbox="${CSS.escape(btn.dataset.errfor)}"]`);
      if (box) box.classList.toggle("hidden");
    })
  );
  container.querySelectorAll(".em-toggle").forEach((input) =>
    input.addEventListener("change", async () => {
      const filePath = input.dataset.path;
      const enabled = input.checked;
      input.disabled = true;
      const res = await api.extSetEnabled(type, filePath, enabled);
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "操作失败", res && res.detail);
        renderExtensionManager();
        return;
      }
      applyExtChangeResult(res, enabled ? "已启用" : "已禁用");
    })
  );
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => api.extReveal(btn.dataset.path))
  );
  container.querySelectorAll(".em-del").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "删除资源",
        message: `确定删除「${btn.dataset.name}」吗？文件将移入回收站。`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      const res = await api.extDelete(btn.dataset.path);
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "删除失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已删除「${btn.dataset.name}」`);
    })
  );
}

/** 「上下文」标签页：全局上下文文件（~/.pi/agent/AGENTS.md 等）的查看 / 编辑 / 创建 / 删除 */
function renderEmContext(container) {
  const ctxData = (emData && emData.context) || { files: [], creatable: ["AGENTS.md", "CLAUDE.md"] };
  const files = ctxData.files || [];
  let html =
    `<div class="em-hint">pi 启动时自动加载上下文文件并注入每次会话：全局为 <span class="mono">${escapeHtml(emData.agentDir)}/</span> 下的 <span class="mono">AGENTS.md</span>，另有项目级（会话目录及其上级）由 pi 自动发现。每个目录按 <span class="mono">AGENTS.md → AGENTS.MD → CLAUDE.md → CLAUDE.MD</span> 顺序只取第一个。保存后 pi 热重启生效。</div>`;
  html += '<div class="em-list">';
  for (const f of files) {
    const badge = f.active
      ? '<span class="pv-badge" title="pi 当前实际加载的全局上下文文件">生效中</span>'
      : `<span class="em-badge-warn" title="同目录下优先级更高的 ${escapeHtml(f.overriddenBy)} 存在，pi 不会加载本文件">未生效 · 被 ${escapeHtml(f.overriddenBy)} 覆盖</span>`;
    html +=
      `<div class="em-row" data-id="${escapeHtml(f.id)}">` +
      `<div class="em-row-main">` +
      `<div class="em-row-title">${escapeHtml(f.name)}${badge}</div>` +
      (f.desc ? `<div class="em-row-desc">${escapeHtml(f.desc)}</div>` : "") +
      `<div class="em-row-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</div>` +
      `</div>` +
      `<button class="btn em-edit-ctx" data-name="${escapeHtml(f.name)}">编辑</button>` +
      `<button class="icon-btn em-reveal" data-path="${escapeHtml(f.path)}" title="打开所在文件夹">` +
      `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>` +
      `<button class="icon-btn em-del-ctx" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}" title="删除（移入回收站）">` +
      `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 01.7-.7h1.6a.7.7 0 01.7.7v1.3M5 4.5l.5 8a1.2 1.2 0 001.2 1.1h2.6a1.2 1.2 0 001.2-1.1l.5-8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `</div>`;
  }
  for (const name of ctxData.creatable || []) {
    const tip =
      name === "AGENTS.md"
        ? "全局行为规则，每次会话自动注入（推荐）"
        : "备选文件名：仅当同目录没有 AGENTS.md 时才会被加载";
    html +=
      `<div class="em-row off">` +
      `<div class="em-row-main">` +
      `<div class="em-row-title">${name}<span class="em-badge-off">未创建</span></div>` +
      `<div class="em-row-desc">${tip}</div>` +
      `</div>` +
      `<button class="btn em-create-ctx" data-name="${name}">创建</button>` +
      `</div>`;
  }
  html += "</div>";
  container.innerHTML = html;

  container.querySelectorAll(".em-edit-ctx").forEach((btn) =>
    btn.addEventListener("click", () => {
      const f = files.find((x) => x.name === btn.dataset.name);
      if (f) renderContextEditor(f.name, f.content, false);
    })
  );
  container.querySelectorAll(".em-create-ctx").forEach((btn) =>
    btn.addEventListener("click", () => renderContextEditor(btn.dataset.name, contextTemplate(btn.dataset.name), true))
  );
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => api.extReveal(btn.dataset.path))
  );
  container.querySelectorAll(".em-del-ctx").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "删除上下文文件",
        message: `确定删除「${btn.dataset.name}」吗？文件将移入回收站，之后会话不再注入该全局规则。`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      const res = await api.extDelete(btn.dataset.path);
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "删除失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已删除「${btn.dataset.name}」`);
    })
  );
}

/** 新建上下文文件的初始骨架 */
function contextTemplate(name) {
  return (
    `# 全局规则（${name}）\n\n` +
    `pi 每次会话启动时自动注入本文件内容，适合写全局行为约定。\n\n` +
    `## 语言与风格\n\n` +
    `- 默认中文回复。\n\n` +
    `## 行为约定\n\n` +
    `- \n`
  );
}

/** 上下文文件编辑器（新建 / 编辑共用） */
function renderContextEditor(name, content, isNew) {
  const m = els.extensionsModal;
  m.innerHTML =
    `<h3>${isNew ? "新建" : "编辑"} ${escapeHtml(name)}</h3>` +
    `<div class="modal-message">路径：<span class="mono">${escapeHtml(emData.agentDir)}/${escapeHtml(name)}</span>。保存后 pi 热重启，新会话自动注入本文件。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">文件内容（Markdown）</span>` +
    `<textarea id="em-context-content" spellcheck="false"></textarea></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-save-ctx">保存</button>` +
    `</div>`;
  const ta = m.querySelector("#em-context-content");
  ta.value = typeof content === "string" ? content : "";
  ta.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  m.querySelector("#em-save-ctx").addEventListener("click", async () => {
    const saveBtn = m.querySelector("#em-save-ctx");
    saveBtn.disabled = true;
    const res = await api.extSaveContext(name, ta.value);
    if (!res || !res.ok) {
      saveBtn.disabled = false;
      showErrorToast((res && res.error) || "保存失败", res && res.detail);
      return;
    }
    applyExtChangeResult(res, `已保存 ${name}`);
  });
}

function renderCreateExtensionForm() {
  const m = els.extensionsModal;
  m.innerHTML =
    `<h3>新建扩展</h3>` +
    `<div class="modal-message">在 <span class="mono">${escapeHtml(emData.agentDir)}/extensions/</span> 下生成一个可运行的 .ts 扩展模板（注册示例命令，会话启动时提示）。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">扩展名称（小写字母 / 数字 / 连字符）</span>` +
    `<input type="text" id="em-name" placeholder="如 my-tools"></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-create">创建</button>` +
    `</div>`;
  const input = m.querySelector("#em-name");
  input.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  const submit = async () => {
    const name = input.value.trim();
    if (!name) {
      toast("请输入扩展名称", "warning");
      return;
    }
    m.querySelector("#em-create").disabled = true;
    const res = await api.extCreate(name);
    if (!res || !res.ok) {
      m.querySelector("#em-create").disabled = false;
      showErrorToast((res && res.error) || "创建失败", res && res.detail);
      return;
    }
    applyExtChangeResult(res, `已创建扩展「${name}」`);
    api.extReveal(res.file);
  };
  m.querySelector("#em-create").addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isImeKey(e)) submit();
    e.stopPropagation();
  });
}

function renderCreatePromptForm() {
  const m = els.extensionsModal;
  m.innerHTML =
    `<h3>新建提示词</h3>` +
    `<div class="modal-message">在 <span class="mono">${escapeHtml(emData.agentDir)}/prompts/</span> 下生成 .md 提示词模板，会话中输入 <span class="mono">/名称</span> 即可展开调用。内容支持 <span class="mono">$1</span>、<span class="mono">$@</span> 等参数占位。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">名称（作为 /命令 与文件名，不含空格）</span>` +
    `<input type="text" id="em-prompt-name" placeholder="如 review"></label>` +
    `<label class="pv-field"><span class="pv-label">描述（可选，补全列表中显示）</span>` +
    `<input type="text" id="em-prompt-desc" placeholder="如 审查暂存的 git 改动"></label>` +
    `<label class="pv-field"><span class="pv-label">提示词内容（需要 argument-hint 等高级字段时，可直接在内容顶部编写 frontmatter）</span>` +
    `<textarea id="em-prompt-content" placeholder="提示词正文，例如：\n审查暂存的改动（git diff --cached），重点关注：\n- Bug 与逻辑错误\n- 安全问题"></textarea></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-create">创建</button>` +
    `</div>`;
  const nameInput = m.querySelector("#em-prompt-name");
  const descInput = m.querySelector("#em-prompt-desc");
  const contentInput = m.querySelector("#em-prompt-content");
  nameInput.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  const submit = async () => {
    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    const content = contentInput.value;
    if (!name) {
      toast("请输入提示词名称", "warning");
      return;
    }
    if (!content.trim()) {
      toast("请输入提示词内容", "warning");
      return;
    }
    m.querySelector("#em-create").disabled = true;
    const res = await api.extCreatePrompt(name, { description, content });
    if (!res || !res.ok) {
      m.querySelector("#em-create").disabled = false;
      showErrorToast((res && res.error) || "创建失败", res && res.detail);
      return;
    }
    applyExtChangeResult(res, `已创建提示词「${name.replace(/\.md$/i, "")}」`);
  };
  m.querySelector("#em-create").addEventListener("click", submit);
  [nameInput, descInput, contentInput].forEach((el) =>
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && el !== contentInput && !isImeKey(e)) submit();
      e.stopPropagation();
    })
  );
}

const PKG_KIND_LABEL = { npm: "npm", git: "git", local: "本地", unknown: "未知" };

function renderEmPackages(container) {
  const pkgs = emData.packages || [];
  let html = `<div class="em-hint">pi 包可打包扩展 / 技能 / 提示词 / 主题，通过 npm、git 或本地路径分发。安装后自动加载。</div>`;
  if (!pkgs.length) {
    html += `<div class="pv-empty">还没有安装任何 pi 包。</div>`;
  } else {
    html += '<div class="em-list">';
    for (const p of pkgs) {
      const badges = [`<span class="pv-badge">${PKG_KIND_LABEL[p.kind] || p.kind}</span>`];
      if (p.ref) badges.push(`<span class="pv-badge" title="固定版本 / 引用">${escapeHtml(p.ref)}</span>`);
      if (p.filtered) badges.push(`<span class="pv-badge" title="仅加载部分资源：${escapeHtml(p.filters.join(", "))}">已过滤</span>`);
      if (!p.installed) badges.push('<span class="em-badge-warn">未安装</span>');
      html +=
        `<div class="em-row">` +
        `<div class="em-row-main">` +
        `<div class="em-row-title mono">${escapeHtml(p.source)}${badges.join("")}</div>` +
        (p.installPath ? `<div class="em-row-path" title="${escapeHtml(p.installPath)}">${escapeHtml(p.installPath)}</div>` : "") +
        `</div>` +
        (p.installed && p.installPath
          ? `<button class="icon-btn em-reveal" data-path="${escapeHtml(p.installPath)}" title="打开安装目录">` +
            `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>`
          : "") +
        `<button class="btn em-pkg-update" data-source="${escapeHtml(p.source)}" ${emPkgOp ? "disabled" : ""}>更新</button>` +
        `<button class="btn em-pkg-remove" data-source="${escapeHtml(p.source)}" ${emPkgOp ? "disabled" : ""}>移除</button>` +
        `</div>`;
    }
    html += "</div>";
  }
  html +=
    `<div class="em-install">` +
    `<input type="text" id="em-pkg-source" placeholder="npm:包名[@版本] · git:github.com/user/repo[@ref] · https://… · 本地路径" ${emPkgOp ? "disabled" : ""}>` +
    `<button class="btn btn-send" id="em-pkg-install" ${emPkgOp ? "disabled" : ""}>安装</button>` +
    `<button class="btn" id="em-pkg-update-all" ${emPkgOp || !pkgs.length ? "disabled" : ""}>全部更新</button>` +
    `</div>`;
  // 日志区：进行中实时追加；结束后保留（含失败详情展开），可手动清除
  if (emPkgOp || emPkgLog) {
    html += `<div class="em-log-head"><span>${emPkgOp ? "正在执行…" : "上次操作日志"}</span>`;
    if (!emPkgOp) html += `<button class="em-log-clear" id="em-log-clear" title="清除日志">✕</button>`;
    html += `</div><div class="em-log" id="em-log"></div>`;
  }
  container.innerHTML = html;

  // 恢复已有日志（重绘后保留），失败时末尾附可展开的完整错误
  const logEl = container.querySelector("#em-log");
  if (logEl && emPkgLog) {
    for (const line of emPkgLog.lines) {
      const div = document.createElement("div");
      div.textContent = line;
      logEl.appendChild(div);
    }
    if (emPkgLog.error) appendPkgError(logEl, emPkgLog.error);
    logEl.scrollTop = logEl.scrollHeight;
  }
  const clearBtn = container.querySelector("#em-log-clear");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      emPkgLog = null;
      renderEmContent();
    });
  }
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => api.extReveal(btn.dataset.path))
  );
  container.querySelector("#em-pkg-install").addEventListener("click", () => {
    const source = container.querySelector("#em-pkg-source").value.trim();
    if (!source) {
      toast("请输入包来源", "warning");
      return;
    }
    runPkgOp("install", source, `安装 ${source}`);
  });
  container.querySelector("#em-pkg-source").addEventListener("keydown", (e) => e.stopPropagation());
  const updateAllBtn = container.querySelector("#em-pkg-update-all");
  if (updateAllBtn) updateAllBtn.addEventListener("click", () => runPkgOp("update", null, "更新全部包"));
  container.querySelectorAll(".em-pkg-update").forEach((btn) =>
    btn.addEventListener("click", () => runPkgOp("update", btn.dataset.source, `更新 ${btn.dataset.source}`))
  );
  container.querySelectorAll(".em-pkg-remove").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "移除包",
        message: `确定移除「${btn.dataset.source}」吗？将从 settings.json 移除并删除其安装文件。`,
        okText: "移除",
        danger: true,
      });
      if (!ok) return;
      runPkgOp("remove", btn.dataset.source, `移除 ${btn.dataset.source}`);
    })
  );
}

/** 在日志区追加错误行 + 可展开的完整错误详情 */
function appendPkgError(logEl, error) {
  const errLine = document.createElement("div");
  errLine.className = "em-log-err";
  errLine.textContent = `✗ ${error.message}`;
  logEl.appendChild(errLine);
  if (error.detail) {
    const toggle = document.createElement("button");
    toggle.className = "em-log-expand";
    toggle.textContent = "▸ 展开完整错误";
    const pre = document.createElement("pre");
    pre.className = "em-log-detail hidden";
    pre.textContent = error.detail;
    toggle.addEventListener("click", () => {
      const open = pre.classList.toggle("hidden");
      toggle.textContent = open ? "▸ 展开完整错误" : "▾ 收起完整错误";
    });
    logEl.appendChild(toggle);
    logEl.appendChild(pre);
  }
}

/** 执行包操作：锁定 UI + 流式日志 + 结束后重扫（日志保留可回看） */
async function runPkgOp(action, source, label) {
  if (emPkgOp) return;
  emPkgOp = { opId: ++emPkgOpSeq, label };
  emPkgLog = { lines: [`$ pi ${action}${source ? " " + source : " --extensions"}`], error: null };
  renderEmContent(); // 重新渲染以禁用按钮、显示日志框
  const res = await api.pkgRun(action, source, emPkgOp.opId);
  const failed = !res || !res.ok;
  if (failed) {
    emPkgLog.error = {
      message: (res && res.error) || "操作失败",
      detail: (res && res.detail) || null,
    };
  } else {
    emPkgLog.lines.push("✓ 完成");
  }
  emPkgOp = null;
  if (failed) {
    renderExtensionManager(); // 重扫数据并恢复日志（含可展开错误）
    showErrorToast(`${label}失败`, emPkgLog.error.detail || emPkgLog.error.message);
    return;
  }
  applyExtChangeResult(res, `${label}完成`);
}

// ---------------------------------------------------------------------------
// 应用自更新：main 分支远端推送 → 顶栏 chip → 一键拉取并重启
// ---------------------------------------------------------------------------

let gitStatus = null; // { isRepo, behind, ahead, commits, branch, upstream, error, checkedAt }
let updateRunning = false;
let updateDone = null; // 成功后的步骤日志
let updateFailed = null; // { error, detail, steps }

function renderUpdateChip() {
  const behind = gitStatus && gitStatus.behind > 0 ? gitStatus.behind : 0;
  els.updateChip.classList.toggle("hidden", behind === 0);
  if (behind > 0) {
    els.updateChipLabel.textContent = behind > 99 ? "99+" : String(behind);
    els.updateChip.title =
      gitStatus.mode === "http"
        ? `有新版本 v${gitStatus.latestVersion || ""}，点击查看更新`
        : `main 分支有 ${behind} 个新提交，点击查看更新`;
  }
}

api.onGitStatus((status) => {
  gitStatus = status;
  renderUpdateChip();
  if (!els.updateOverlay.classList.contains("hidden") && !updateRunning && !updateDone) {
    renderUpdateDialog();
  }
});

api.onGitUpdateToast((status) => {
  const el = document.createElement("div");
  el.className = "toast info";
  el.textContent =
    status.mode === "http"
      ? `pi desktop 有新版本 v${status.latestVersion || ""} `
      : `pi desktop 有更新：main 分支新增 ${status.behind} 个提交 `;
  const link = document.createElement("button");
  link.className = "toast-detail-link";
  link.textContent = "查看并更新";
  link.addEventListener("click", () => {
    el.remove();
    openUpdateDialog();
  });
  el.appendChild(link);
  els.toasts.appendChild(el);
  setTimeout(() => el.remove(), 15000);
});

function openUpdateDialog() {
  els.updateOverlay.classList.remove("hidden");
  renderUpdateDialog();
  // 打开时静默刷新一次状态（手动检查不触发 toast）
  api.gitCheckUpdates().then((status) => {
    gitStatus = status;
    renderUpdateChip();
    if (!updateRunning && !updateDone && !updateFailed) renderUpdateDialog();
  });
}

function closeUpdateDialog() {
  if (updateRunning) return; // 更新中不允许关闭（避免状态错乱）
  els.updateOverlay.classList.add("hidden");
  if (!updateRunning && !updateDone) updateFailed = null;
  els.input.focus();
}

els.updateChip.addEventListener("click", openUpdateDialog);
els.updateOverlay.addEventListener("click", (e) => {
  if (e.target === els.updateOverlay) closeUpdateDialog();
});

function renderUpdateDialog() {
  const m = els.updateModal;
  const s = gitStatus;

  // ---- 更新完成：等待重启 ----
  if (updateDone) {
    m.innerHTML =
      `<h3>更新完成</h3>` +
      `<div class="modal-message">代码已更新到最新，应用即将重启。</div>` +
      `<div class="upd-steps">${updateDone.steps.map((t) => `<div>✓ ${escapeHtml(t)}</div>`).join("")}</div>` +
      (updateDone.stashed && updateDone.stashRestored === false
        ? `<div class="upd-warn">注意：本地改动恢复时发生冲突，已保留在 stash 中。重启后在终端执行 <span class="mono">git stash pop</span> 手动恢复。</div>`
        : "");
    return;
  }

  // ---- 更新中 ----
  if (updateRunning) {
    const busyText = gitStatus && gitStatus.mode === "http" ? "正在下载并安装更新包…" : "拉取最新代码中…";
    m.innerHTML =
      `<h3>正在更新</h3>` +
      `<div class="pv-loading"><span class="spinner"></span><span>${busyText}</span></div>`;
    return;
  }

  // ---- 更新失败 ----
  if (updateFailed) {
    m.innerHTML =
      `<h3>更新失败</h3>` +
      `<div class="modal-message">${escapeHtml(updateFailed.error)}</div>` +
      (updateFailed.steps && updateFailed.steps.length
        ? `<div class="upd-steps">${updateFailed.steps.map((t) => `<div>${escapeHtml(t)}</div>`).join("")}</div>`
        : "") +
      (updateFailed.detail
        ? `<pre class="err-detail-pre" style="max-height:24vh">${escapeHtml(updateFailed.detail)}</pre>`
        : "") +
      `<div class="modal-buttons">` +
      `<button class="btn" id="upd-close">关闭</button>` +
      `<button class="btn btn-send" id="upd-retry">重试</button>` +
      `</div>`;
    m.querySelector("#upd-close").addEventListener("click", closeUpdateDialog);
    m.querySelector("#upd-retry").addEventListener("click", () => {
      updateFailed = null;
      performUpdate();
    });
    return;
  }

  // ---- 正常状态展示 ----
  if (!s) {
    m.innerHTML = `<h3>应用更新</h3><div class="pv-loading"><span class="spinner"></span><span>正在检查更新…</span></div>`;
    return;
  }
  let html = `<h3>应用更新</h3>`;
  if (s.mode === "http") {
    // 绿色版（打包后）：latest.json 清单 + zip 增量包
    if (s.error) {
      html +=
        `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
        (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
    } else if (s.behind > 0) {
      html +=
        `<div class="upd-summary"><span class="upd-badge">新版本 v${escapeHtml(s.latestVersion)}</span>` +
        `<span class="upd-branch mono">当前 v${escapeHtml(s.currentVersion || "?")}</span></div>`;
      if (s.notes) html += `<div class="modal-message" style="white-space:pre-wrap">${escapeHtml(s.notes)}</div>`;
      html += `<div class="modal-message" style="margin:8px 0 0">更新将下载安装包并自动重启应用。</div>`;
    } else {
      html += `<div class="modal-message">已是最新版本（v${escapeHtml(s.currentVersion || "?")}）。</div>`;
    }
  } else if (!s.isRepo) {
    html += `<div class="modal-message">当前安装不是 git 仓库，无法自动更新。${escapeHtml(s.error || "")}</div>`;
  } else if (s.error) {
    html +=
      `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
      (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
  } else if (s.behind > 0) {
    html +=
      `<div class="upd-summary"><span class="upd-badge">${s.behind} 个新提交</span>` +
      `<span class="upd-branch mono">${escapeHtml(s.branch || "main")} → ${escapeHtml(s.upstream || "origin/main")}</span></div>`;
    html += `<div class="upd-commits">`;
    for (const c of s.commits) {
      html +=
        `<div class="upd-commit"><span class="upd-commit-hash mono">${escapeHtml(c.hash)}</span>` +
        `<span class="upd-commit-msg" title="${escapeHtml(c.subject)}">${escapeHtml(c.subject)}</span>` +
        `<span class="upd-commit-meta">${escapeHtml(c.author)} · ${escapeHtml(c.ago)}</span></div>`;
    }
    html += `</div>`;
    if (s.ahead > 0) {
      html += `<div class="upd-warn">本地有 ${s.ahead} 个未推送提交；更新为 fast-forward 合并，若有冲突会自动回退并恢复现场。</div>`;
    } else {
      html += `<div class="modal-message" style="margin:8px 0 0">更新将拉取最新代码并自动重启应用；未提交的本地改动会自动暂存并在更新后恢复。</div>`;
    }
  } else {
    html +=
      `<div class="modal-message">已是最新版本，main 分支没有新提交。</div>` +
      (s.ahead > 0 ? `<div class="modal-message">本地有 ${s.ahead} 个提交尚未推送。</div>` : "");
  }
  const canApply =
    !s.error && s.behind > 0 && (s.mode === "http" || s.isRepo);
  html += `<div class="modal-buttons">`;
  html += `<button class="btn" id="upd-refresh">检查更新</button>`;
  html += `<button class="btn" id="upd-close">关闭</button>`;
  if (canApply) {
    html += `<button class="btn btn-send" id="upd-apply">更新并重启</button>`;
  }
  html += `</div>`;
  m.innerHTML = html;

  m.querySelector("#upd-close").addEventListener("click", closeUpdateDialog);
  m.querySelector("#upd-refresh").addEventListener("click", async () => {
    const btn = m.querySelector("#upd-refresh");
    btn.disabled = true;
    btn.textContent = "检查中…";
    gitStatus = await api.gitCheckUpdates();
    renderUpdateChip();
    renderUpdateDialog();
  });
  const applyBtn = m.querySelector("#upd-apply");
  if (applyBtn) applyBtn.addEventListener("click", performUpdate);
}

/** 一键更新：确认（运行中会话会被中断）→ pull → 重启 */
async function performUpdate() {
  if (updateRunning) return;
  const running = state.runningSessions.size + (state.isStreaming ? 1 : 0);
  if (running > 0) {
    const ok = await confirmDialog({
      title: "更新并重启",
      message: `当前有 ${running} 个会话正在运行，重启应用将中断它们。确定继续吗？`,
      okText: "更新并重启",
    });
    if (!ok) return;
  }
  updateRunning = true;
  updateFailed = null;
  renderUpdateDialog();
  const res = await api.gitUpdate();
  updateRunning = false;
  if (!res || !res.ok) {
    updateFailed = {
      error: (res && res.error) || "更新失败",
      detail: (res && res.detail) || null,
      steps: (res && res.steps) || [],
    };
    renderUpdateDialog();
    return;
  }
  updateDone = res;
  renderUpdateDialog();
  requestAppRelaunch(900);
}

// ---------------------------------------------------------------------------
// 关于窗口：版本信息 + 主动检查更新（应用 git / pi 版本）
// ---------------------------------------------------------------------------

let aboutInfo = null; // versionInfo 缓存
let aboutChecking = false;
let aboutPiUpdating = false;
let aboutCheckResult = null; // { git: {...}|{error}, pi: {...}|{error}, at }

function openAboutDialog() {
  els.aboutOverlay.classList.remove("hidden");
  renderAboutDialog();
  if (!aboutInfo) {
    api.versionInfo().then((info) => {
      aboutInfo = info;
      if (!els.aboutOverlay.classList.contains("hidden")) renderAboutDialog();
    });
  }
}

function closeAboutDialog() {
  if (aboutPiUpdating) return;
  els.aboutOverlay.classList.add("hidden");
  els.input.focus();
}

els.btnAbout.addEventListener("click", openAboutDialog);
els.aboutOverlay.addEventListener("click", (e) => {
  if (e.target === els.aboutOverlay) closeAboutDialog();
});

function renderAboutDialog() {
  const m = els.aboutModal;
  const v = aboutInfo;
  let html =
    `<div class="about-head">` +
    `<div class="about-logo">π</div>` +
    `<div class="about-name">pi desktop</div>` +
    `<div class="about-version">${v ? "v" + escapeHtml(v.appVersion) : "…"}</div>` +
    `</div>`;

  if (v) {
    html += `<div class="about-rows">`;
    html += `<div class="about-row"><span>Electron</span><span class="mono">${escapeHtml(v.electron || "?")}</span></div>`;
    html += `<div class="about-row"><span>Node</span><span class="mono">${escapeHtml(v.node || "?")}</span></div>`;
    html += `<div class="about-row"><span>Chromium</span><span class="mono">${escapeHtml(v.chrome || "?")}</span></div>`;
    if (v.pi) {
      html +=
        `<div class="about-row"><span>pi CLI</span>` +
        `<span class="mono">${v.pi.version ? "v" + escapeHtml(v.pi.version) : "未知"}` +
        (v.pi.source ? `<span class="about-src">${escapeHtml(v.pi.source)}</span>` : "") +
        `</span></div>`;
    } else {
      html += `<div class="about-row"><span>pi CLI</span><span class="about-src-warn">未找到</span></div>`;
    }
    html += `</div>`;
  }

  // 检查更新区域
  html += `<div class="about-check">`;
  if (aboutPiUpdating) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在更新 pi…</span></div>`;
  } else if (aboutChecking) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在检查更新…</span></div>`;
  } else if (aboutCheckResult) {
    const r = aboutCheckResult;
    html += `<div class="about-check-results">`;
    // 应用（git / http 绿色版）
    if (r.git && r.git.behind > 0) {
      const appUpdateText =
        r.git.mode === "http"
          ? `⬆ 应用有新版本 <b>v${escapeHtml(r.git.latestVersion || "?")}</b>（当前 v${escapeHtml(r.git.currentVersion || "?")}）`
          : `⬆ 应用有 <b>${r.git.behind}</b> 个新提交（main）`;
      html +=
        `<div class="about-check-row has-update">` +
        `<span>${appUpdateText}</span>` +
        `<button class="btn" id="about-goto-update">去更新</button></div>`;
    } else if (r.git && r.git.error) {
      html += `<div class="about-check-row dim"><span>应用更新检查失败：${escapeHtml(r.git.error)}</span></div>`;
    } else {
      html += `<div class="about-check-row ok"><span>✓ 应用已是最新</span></div>`;
    }
    // pi
    if (r.pi && r.pi.error) {
      html += `<div class="about-check-row dim"><span>pi 更新检查失败：${escapeHtml(r.pi.error)}</span></div>`;
    } else if (r.pi && r.pi.hasUpdate) {
      html +=
        `<div class="about-check-row has-update">` +
        `<span>⬆ pi 有新版本 <b>v${escapeHtml(r.pi.latest)}</b>（当前 v${escapeHtml(r.pi.current || "?")}）</span>` +
        `<button class="btn" id="about-pi-update">立即更新</button></div>`;
    } else if (r.pi && r.pi.updated) {
      html +=
        `<div class="about-check-row has-update">` +
        `<span>✓ pi 已更新到 <b>v${escapeHtml(r.pi.version)}</b>，重启应用后完全生效</span>` +
        `<button class="btn" id="about-relaunch">立即重启</button></div>`;
    } else if (r.pi) {
      html += `<div class="about-check-row ok"><span>✓ pi 已是最新（v${escapeHtml(r.pi.current || r.pi.latest || "?")}）</span></div>`;
    }
    html += `</div>`;
    html += `<div class="about-check-at">检查时间：${new Date(r.at).toLocaleTimeString("zh-CN")}</div>`;
  }
  html += `</div>`;

  html +=
    `<div class="modal-buttons">` +
    `<button class="btn" id="about-close">关闭</button>` +
    `<button class="btn btn-send" id="about-check" ${aboutChecking || aboutPiUpdating ? "disabled" : ""}>检查更新</button>` +
    `</div>`;
  m.innerHTML = html;

  m.querySelector("#about-close").addEventListener("click", closeAboutDialog);
  m.querySelector("#about-check").addEventListener("click", runAboutCheck);
  const gotoBtn = m.querySelector("#about-goto-update");
  if (gotoBtn) {
    gotoBtn.addEventListener("click", () => {
      closeAboutDialog();
      openUpdateDialog();
    });
  }
  const piUpdateBtn = m.querySelector("#about-pi-update");
  if (piUpdateBtn) piUpdateBtn.addEventListener("click", runPiUpdate);
  const relaunchBtn = m.querySelector("#about-relaunch");
  if (relaunchBtn) {
    relaunchBtn.addEventListener("click", () => requestAppRelaunch(600));
  }
}

/** 主动检查更新：git（应用）+ pi 版本，并行 */
async function runAboutCheck() {
  if (aboutChecking) return;
  aboutChecking = true;
  aboutCheckResult = null;
  renderAboutDialog();
  const [gitRes, piRes] = await Promise.all([
    api.gitCheckUpdates().catch((e) => ({ error: String(e && e.message ? e.message : e) })),
    api.piCheckUpdate().then(
      (r) => (r && r.ok ? r : { error: (r && r.error) || "检查失败" }),
      (e) => ({ error: String(e && e.message ? e.message : e) })
    ),
  ]);
  gitStatus = gitRes;
  renderUpdateChip();
  aboutCheckResult = { git: gitRes, pi: piRes, at: Date.now() };
  aboutChecking = false;
  renderAboutDialog();
}

/** 立即更新 pi（装到 vendor/pi，主进程热重启空闲频道） */
async function runPiUpdate() {
  if (aboutPiUpdating) return;
  aboutPiUpdating = true;
  renderAboutDialog();
  const res = await api.piUpdate();
  aboutPiUpdating = false;
  if (!res || !res.ok) {
    showErrorToast((res && res.error) || "pi 更新失败", null);
    renderAboutDialog();
    return;
  }
  aboutCheckResult = {
    ...(aboutCheckResult || {}),
    pi: res.updated ? { updated: true, version: res.version } : { current: res.version, latest: res.version, hasUpdate: false },
    at: Date.now(),
  };
  if (res.updated) {
    aboutInfo = await api.versionInfo();
    toast(`pi 已更新到 v${res.version}`, "info", 4000);
  } else {
    toast("pi 已是最新版本", "info", 3000);
  }
  renderAboutDialog();
}

// ---------------------------------------------------------------------------
// 窗口控制 & 快捷键
// ---------------------------------------------------------------------------

let appRelaunchRequested = false;

function requestAppRelaunch(delay = 0) {
  if (appRelaunchRequested) return;
  appRelaunchRequested = true;
  els.btnRelaunch.disabled = true;
  els.relaunchOverlay.classList.remove("hidden");
  setTimeout(async () => {
    try {
      await api.relaunch();
    } catch (err) {
      appRelaunchRequested = false;
      els.btnRelaunch.disabled = false;
      els.relaunchOverlay.classList.add("hidden");
      toast(`重启失败：${err && err.message ? err.message : String(err)}`, "error", 5000);
    }
  }, Math.max(0, delay));
}

els.btnRelaunch.addEventListener("click", () => requestAppRelaunch());
els.winMin.addEventListener("click", () => api.minimize());
els.winMax.addEventListener("click", () => api.maximize());
els.winClose.addEventListener("click", () => api.closeWindow());
els.titlebarDrag.addEventListener("dblclick", () => api.maximize());

// ---------------------------------------------------------------------------
// 侧边栏：折叠 / 展开 + 自定义宽度拖拽
// ---------------------------------------------------------------------------

const SIDEBAR_DEFAULT_W = 280;
const SIDEBAR_MIN_W = 200;
const SIDEBAR_MAX_W = 480;
const SIDEBAR_SNAP_COLLAPSE = 140; // 拖到该宽度以下松手 → 自动折叠

function applySidebarWidth(w, save) {
  const width = Math.round(Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, w)));
  els.sidebar.style.width = width + "px";
  if (save) {
    try { localStorage.setItem("piDesktop.sidebarWidth", String(width)); } catch (e) { /* ignore */ }
  }
}

function setSidebarCollapsed(collapsed, save = true) {
  state.sidebarCollapsed = collapsed;
  els.sidebar.classList.toggle("collapsed", collapsed);
  els.btnSidebar.classList.toggle("active", collapsed);
  els.btnSidebar.title = collapsed ? "展开侧边栏（Ctrl+B）" : "折叠侧边栏（Ctrl+B）";
  if (save) {
    try { localStorage.setItem("piDesktop.sidebarCollapsed", collapsed ? "1" : "0"); } catch (e) { /* ignore */ }
  }
}

(function initSidebar() {
  let savedW = SIDEBAR_DEFAULT_W;
  let collapsed = false;
  try {
    savedW = parseInt(localStorage.getItem("piDesktop.sidebarWidth"), 10) || SIDEBAR_DEFAULT_W;
    collapsed = localStorage.getItem("piDesktop.sidebarCollapsed") === "1";
  } catch (e) { /* ignore */ }
  els.sidebar.classList.add("no-anim"); // 初始化时跳过过渡动画
  applySidebarWidth(savedW, false);
  setSidebarCollapsed(collapsed, false);
  requestAnimationFrame(() => requestAnimationFrame(() => els.sidebar.classList.remove("no-anim")));
})();

els.btnSidebar.addEventListener("click", () => setSidebarCollapsed(!state.sidebarCollapsed));

// 拖拽手柄：pointer capture 保证拖出窗口也不丢事件
els.sidebarResizer.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const startX = e.clientX;
  const resizer = els.sidebarResizer;
  els.sidebar.classList.add("no-anim"); // 先禁用过渡，保证下面量到真实宽度
  if (state.sidebarCollapsed) setSidebarCollapsed(false); // 折叠态拖开
  const startW = els.sidebar.getBoundingClientRect().width;
  resizer.setPointerCapture(e.pointerId);
  resizer.classList.add("dragging");
  document.body.classList.add("col-resizing");

  const onMove = (ev) => applySidebarWidth(startW + ev.clientX - startX, false);
  const onUp = (ev) => {
    resizer.removeEventListener("pointermove", onMove);
    resizer.removeEventListener("pointerup", onUp);
    resizer.removeEventListener("pointercancel", onUp);
    resizer.classList.remove("dragging");
    document.body.classList.remove("col-resizing");
    els.sidebar.classList.remove("no-anim");
    const w = startW + ev.clientX - startX;
    if (w < SIDEBAR_SNAP_COLLAPSE) setSidebarCollapsed(true);
    else applySidebarWidth(w, true);
  };
  resizer.addEventListener("pointermove", onMove);
  resizer.addEventListener("pointerup", onUp);
  resizer.addEventListener("pointercancel", onUp);
});

// 双击手柄恢复默认宽度
els.sidebarResizer.addEventListener("dblclick", () => {
  setSidebarCollapsed(false);
  applySidebarWidth(SIDEBAR_DEFAULT_W, true);
});

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "n") {
    e.preventDefault();
    els.btnNewSession.click();
  } else if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "b") {
    e.preventDefault();
    setSidebarCollapsed(!state.sidebarCollapsed);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    const dbHandled =
      window.DbPanel && typeof window.DbPanel.focusSearch === "function" && window.DbPanel.focusSearch();
    if (!dbHandled) els.sessionFilter.focus();
  } else if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "g") {
    e.preventDefault();
    if (window.WorkspaceTabs) WorkspaceTabs.togglePanel("git");
    else if (window.GitPanel) window.GitPanel.isOpen() ? window.GitPanel.close() : window.GitPanel.open();
  } else if (e.key === "Escape") {
    closeAllPopovers();
    if (!els.providersOverlay.classList.contains("hidden")) closeProviderManager();
    if (!els.extensionsOverlay.classList.contains("hidden")) closeExtensionManager();
    if (!els.updateOverlay.classList.contains("hidden")) closeUpdateDialog();
    if (!els.aboutOverlay.classList.contains("hidden")) closeAboutDialog();
  }
});

// ---------------------------------------------------------------------------
// Chat file references stay as inert inline code until the main process confirms
// one exact on-disk target. Missing or ambiguous references never get click behavior.
// ---------------------------------------------------------------------------

const FILE_REF_CACHE_LIMIT = 512;
const filePathCache = new PiMemoryCache.LruCache(FILE_REF_CACHE_LIMIT);
const unresolvedFileRefs = new PiMemoryCache.LruCache(FILE_REF_CACHE_LIMIT);
const FILE_MISS_TTL = 8000; // Missing results are short-lived because a file may be created later.

function setFileRefContext(ref, context) {
  ref.__fileContext = context || "";
  ref.__fileContextKey = PiMemoryCache.textFingerprint(ref.__fileContext);
}

function fileRefCacheKey(cwd, raw, contextKey) {
  return cwd + "\n" + raw + "\n" + contextKey;
}

function replaceFileRefElement(ref, tagName) {
  if (ref.tagName.toLowerCase() === tagName) return ref;
  const replacement = document.createElement(tagName);
  replacement.className = tagName === "a" ? "file-chip" : "file-ref-candidate";
  replacement.setAttribute("data-file-path", ref.getAttribute("data-file-path") || "");
  replacement.__fileContext = ref.__fileContext || "";
  replacement.__fileContextKey = ref.__fileContextKey || PiMemoryCache.textFingerprint(replacement.__fileContext);
  while (ref.firstChild) replacement.appendChild(ref.firstChild);
  ref.replaceWith(replacement);
  return replacement;
}

function applyFileRefInfo(ref, info) {
  unresolvedFileRefs.delete(ref);
  if (info.exists) {
    const chip = replaceFileRefElement(ref, "a");
    unresolvedFileRefs.delete(chip);
    chip.dataset.resolved = info.resolved || "";
    chip.classList.toggle("file-chip--dir", !!info.isDir);
    chip.title = (info.resolved || chip.getAttribute("data-file-path")) + "\n点击打开";
    return chip;
  }
  const candidate = replaceFileRefElement(ref, "code");
  candidate.removeAttribute("title");
  delete candidate.dataset.resolved;
  unresolvedFileRefs.set(candidate, true);
  return candidate;
}

function resolveFileRefs(refs, { recheck = false, sourceText } = {}) {
  if (!refs || !refs.length) return;
  const cwd = state.cwd || "";
  const pending = [];
  const sourceKey = typeof sourceText === "string" ? PiMemoryCache.textFingerprint(sourceText) : null;
  refs.forEach((ref) => {
    if (typeof sourceText === "string") {
      ref.__fileContext = sourceText;
      ref.__fileContextKey = sourceKey;
    }
    const raw = ref.getAttribute("data-file-path");
    const context = ref.__fileContext || "";
    const contextKey = ref.__fileContextKey || PiMemoryCache.textFingerprint(context);
    ref.__fileContextKey = contextKey;
    const key = fileRefCacheKey(cwd, raw, contextKey);
    const hit = filePathCache.get(key);
    if (hit && (hit.exists || (!recheck && Date.now() - hit.t < FILE_MISS_TTL))) {
      applyFileRefInfo(ref, hit);
      return;
    }
    pending.push({ ref, raw, context, key });
  });
  if (!pending.length) return;
  api
    .resolvePaths(
      pending.map((item) => ({ path: item.raw, context: item.context })),
      cwd
    )
    .then((results) => {
      if (!Array.isArray(results)) return;
      const now = Date.now();
      pending.forEach(({ ref, key }, index) => {
        const result = results[index];
        if (!result) return;
        const info = {
          t: now,
          exists: !!result.exists,
          resolved: result.resolved,
          isDir: !!result.isDir,
        };
        filePathCache.set(key, info);
        if (ref.isConnected) applyFileRefInfo(ref, info);
      });
    })
    .catch(() => {});
}

function processFileChips(root, options = {}) {
  if (!root || !root.querySelectorAll) return;
  const refs = [...root.querySelectorAll("[data-file-path].file-ref-candidate, a.file-chip[data-file-path]")];
  resolveFileRefs(refs, options);
}

function recheckUnresolvedFileChips() {
  const refs = [];
  for (const ref of unresolvedFileRefs.keys()) {
    if (ref.isConnected) refs.push(ref);
    else unresolvedFileRefs.delete(ref);
  }
  resolveFileRefs(refs, { recheck: true });
}

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链、文件 chip）
// ---------------------------------------------------------------------------

els.chat.addEventListener("click", (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const code = copyBtn.closest("pre").querySelector("code");
    navigator.clipboard.writeText(code ? code.textContent : "");
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
    return;
  }
  const chip = e.target.closest("a.file-chip");
  if (chip) {
    e.preventDefault();
    const raw = chip.getAttribute("data-file-path");
    const context = chip.__fileContext || "";
    const contextKey = chip.__fileContextKey || PiMemoryCache.textFingerprint(context);
    const key = fileRefCacheKey(state.cwd || "", raw, contextKey);
    api
      .openPath(raw, state.cwd, context)
      .then((res) => {
        if (res && res.ok) {
          const info = {
            t: Date.now(),
            exists: true,
            resolved: res.resolved,
            isDir: !!res.isDir,
          };
          filePathCache.set(key, info);
          applyFileRefInfo(chip, info);
          return;
        }
        if (res && res.exists === false) {
          const info = { t: Date.now(), exists: false, resolved: res.resolved, isDir: false };
          filePathCache.set(key, info);
          applyFileRefInfo(chip, info);
          return;
        }
        toast((res && res.error) || "打开文件失败", "error");
      })
      .catch(() => toast("打开文件失败", "error"));
    return;
  }
  const link = e.target.closest("a[href]");
  if (link) {
    e.preventDefault();
    api.openExternal(link.href);
  }
});

// ---------------------------------------------------------------------------
// 会话数据加载
// ---------------------------------------------------------------------------

function applyConnectData(data) {
  state.connected = true;
  state.projectConnecting = false;
  if (jumpPending) {
    // 切换前有点击「插队」待发的消息 → 放回原会话队列，不丢
    queueState().items.unshift(jumpPending);
    jumpPending = null;
  }
  // 跨项目加载会话（如点击其他项目的置顶会话）→ 跟随会话所属项目
  if (data.cwd && data.cwd !== state.cwd) {
    state.cwd = data.cwd;
    renderProjects();
    renderSessionList();
  }
  state.session = data.state;
  state.activeFile = (data.state && data.state.sessionFile) || null;
  const history = data.history || {
    cursor: 0,
    hasMore: false,
    total: (data.messages || []).length,
    remaining: 0,
  };
  state.activeMsgCount = history.total;
  state.history = { ...history, loading: false };
  state.models = data.models || [];
  state.thinkingLevels = data.thinkingLevels || ["off"];
  state.commands = data.commands || [];
  state.stats = null;
  els.stats.textContent = "";
  if (data.stats) applyStats(data.stats);
  const connectedStreaming = !!(data.state && data.state.isStreaming);
  setStreaming(connectedStreaming);
  setStatusEntry("agent", connectedStreaming ? "运行中…" : null);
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
  buildBlocksFromMessages(data.messages || [], history);
  rebuildChat();
  adoptLiveRunStats(); // 重挂到正在运行的会话：接管最后一轮的统计块继续实时跳动
  updatePickerLabels(); // 弹层点击时才重建，避免每次切换都构建整棵模型树
  els.sessionName.value = (data.state && data.state.sessionName) || "";
  updateStatusRight();
  for (const err of data.errors || []) toast(err, "error", 8000);
  // 重挂到空闲会话：其排队中的消息自动续发（用户中断暂停过的除外）
  maybeDrainQueue();
  // 项目 / 会话切换后同步 Git 面板（分支名按钮 + 面板开着时整体刷新）
  if (window.GitPanel) window.GitPanel.onProjectChanged();
  // 工作区标签栏：活动会话对齐标签（新建/切换/重命名落盘后都会走到这里）
  if (window.WorkspaceTabs) WorkspaceTabs.sync();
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
let projectPendingTimer = null;

function renderProjectPending(cwd, seq) {
  if (seq !== projectConnectSeq || cwd !== state.cwd || !state.projectConnecting) return;
  clearTimeout(nameTimer);
  state.session = null;
  state.activeFile = null;
  state.activeMsgCount = 0;
  state.history = { cursor: 0, hasMore: false, total: 0, remaining: 0, loading: false };
  state.models = [];
  state.thinkingLevels = ["off"];
  state.commands = [];
  state.queue = { steering: [], followUp: [] };
  state.stats = null;
  state.todo = null;
  els.stats.textContent = "";
  els.sessionName.value = "";
  setStreaming(false);
  setStatusEntry("agent", null);
  setStatusEntry("compaction", null);
  setStatusEntry("retry", null);
  buildBlocksFromMessages([], state.history);
  rebuildChat();
  renderQueueChips();
  updatePickerLabels();
  updateStatusRight();
}

/** 等待当前项目连接完成；输入内容保留，失败时不会误发给上一个项目。 */
function ensureProjectReady() {
  if (state.projectConnecting && projectConnectPromise) return projectConnectPromise;
  return Promise.resolve(!!state.connected);
}

async function connectTo(cwd) {
  const prev = snapshotActiveSession();
  const seq = ++projectConnectSeq;
  const isProjectSwitch = els.boot.classList.contains("hidden");
  clearTimeout(projectPendingTimer);
  hideChatLoading();
  state.cwd = cwd;
  state.connected = false;
  state.projectConnecting = true;
  updateStatusRight();
  renderProjects();
  renderSessionList();
  setConnDot("connecting");
  setStatusEntry("boot", isProjectSwitch ? "正在准备项目…" : "正在启动 pi…");

  // 热频道通常在一帧内返回，不清空聊天区；冷路径超过阈值后切到轻量项目空白页。
  if (isProjectSwitch) {
    projectPendingTimer = setTimeout(() => renderProjectPending(cwd, seq), 120);
  }

  const operation = (async () => {
    const res = await api.connect(cwd);
    if (seq !== projectConnectSeq || cwd !== state.cwd) return false;
    clearTimeout(projectPendingTimer);
    projectPendingTimer = null;
    setStatusEntry("boot", null);
    if (!res || !res.ok) {
      // 无论 120ms 占位计时器是否触发，都清掉上一项目的聊天，避免错误页残留旧内容。
      renderProjectPending(cwd, seq);
      state.projectConnecting = false;
      rebuildChat();
      setConnDot("disconnected");
      if (!(res && res.stale)) toast(`pi 启动失败：${res && res.error}`, "error", 12000);
      return false;
    }
    state.connected = true;
    state.projectConnecting = false;
    setConnDot("connected");
    applyConnectData(res.data);
    cleanupEmptySession(prev); // 切换项目后，原项目的空会话自动删除
    await Promise.all([refreshSessions(false), reloadProjects(false), refreshPoolStatus(false)]);
    if (seq !== projectConnectSeq || cwd !== state.cwd) return false;
    renderSessionList();
    renderProjects();
    return true;
  })();
  projectConnectPromise = operation;
  try {
    return await operation;
  } finally {
    if (projectConnectPromise === operation) projectConnectPromise = null;
  }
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

// Git 管理面板上下文注入（git-panel.js 于本脚本之后加载并自初始化）
window.__gitPanelCtx = { api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail };
// 数据库面板上下文注入（db-panel.js 于本脚本之后加载并自初始化）
window.__dbPanelCtx = { api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail };
// Token 用量看板上下文注入（usage-panel.js 于本脚本之后加载并自初始化）
window.__usagePanelCtx = { api, state, els, toast, confirmDialog, showErrorToast };
// 工作区标签栏上下文注入（tabs.js 于本脚本之后加载并自初始化）
window.__tabsCtx = { api, state, els, toast, switchToSession, newSession: () => els.btnNewSession.click(), openGitTabPicker, projectName };

// 冒烟测试钩子：以 #smoke[:<urlencoded prompt>] 打开时自动发送一条消息
const SMOKE = location.hash.startsWith("#smoke");
const SMOKE_PROMPT = location.hash.startsWith("#smoke:")
  ? decodeURIComponent(location.hash.slice("#smoke:".length))
  : "只回复一个词：ok";

async function boot() {
  api.onEvent(handleEvent);
  renderThemePicker();
  updateSoundButton();
  api.gitGetStatus().then((s) => {
    if (s && s.behind > 0) {
      gitStatus = s;
      renderUpdateChip();
    }
  });
  const info = await api.init();
  if (!info.piFound) {
    bootError(
      "找不到 pi CLI。\n\n请先全局安装：\n  npm i -g @earendil-works/pi-coding-agent\n\n然后重新打开 pi desktop。"
    );
    return;
  }
  state.projects = info.projects || [];
  renderProjects();
  await connectTo(info.cwd);
  // bootReady：标签页恢复的双重触发点之一（另一个在 tabs.js 解析时）。
  // connect 快于 tabs.js 解析时这里等不到 WorkspaceTabs，需两侧互补触发。
  state.bootReady = true;
  if (window.WorkspaceTabs) WorkspaceTabs.restore(); // 恢复上次打开的标签页
  els.boot.classList.add("hidden");
  els.input.focus();
  if (SMOKE) {
    window.__piSmoke = { switchTo: (f) => switchToSession(f), connectTo: (cwd) => connectTo(cwd) };
    console.log("[smoke] connected, sending prompt");
    els.input.value = SMOKE_PROMPT;
    sendCurrentInput();
  }
}

boot();
