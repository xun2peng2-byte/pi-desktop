// pi desktop 渲染进程 —— 基于 pi RPC 事件的聊天界面
"use strict";

/* global Markdown */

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
  btnSound: $("btn-sound"),
  btnExport: $("btn-export"),
  btnTheme: $("btn-theme"),
  themePopover: $("theme-popover"),
  themeList: $("theme-list"),
  accentList: $("accent-list"),
  sessionName: $("session-name"),
  projectList: $("project-list"),
  btnAddProject: $("btn-add-project"),
  sessionList: $("session-list"),
  sessionFilter: $("session-filter"),
  btnNewSession: $("btn-new-session"),
  connDot: $("conn-dot"),
  statusText: $("status-text"),
  statusRight: $("status-right"),
  sidebarFooter: $("sidebar-footer"),
  queueChips: $("queue-chips"),
  widgetArea: $("widget-area"),
  modalOverlay: $("modal-overlay"),
  modal: $("modal"),
  appModalOverlay: $("app-modal-overlay"),
  appModal: $("app-modal"),
  toasts: $("toasts"),
  btnAttach: $("btn-attach"),
  attachTray: $("attach-tray"),
  dropOverlay: $("drop-overlay"),
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

const state = {
  cwd: null,
  projects: [],
  connected: false,
  session: null, // get_state 数据
  activeFile: null, // 当前展示的会话文件（事件按此区分前台/后台）
  renderStart: 0, // 懒加载：DOM 中已渲染的起始块下标
  models: [],
  thinkingLevels: ["off"],
  commands: [],
  sessions: [],
  pinned: new Set(), // 置顶会话文件
  sessionFilter: "",
  blocks: [], // 聊天块（按展示顺序）
  toolBlocks: new Map(), // toolCallId -> block
  currentAssistant: null, // 正在流式的助手块
  isStreaming: false,
  queue: { steering: [], followUp: [] },
  sendQueues: new Map(), // sessionFile -> { items: [], paused }（本地发送队列，运行中发送的消息默认排队）
  statusEntries: new Map(),
  widgets: new Map(),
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
  els.chat.innerHTML = `
    <div class="chat-empty">
      <span class="empty-logo">π</span>
      <h2>开始新的对话</h2>
      <p>pi 已在 <b>${escapeHtml(state.cwd || "")}</b> 就绪。<br>
      可以让它读代码、修 bug、跑命令、做重构。</p>
      <div class="empty-suggestions">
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
  if (Array.isArray(result.content)) {
    return result.content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text || "")
      .join("\n");
  }
  return "";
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

    case "tool": {
      const el = document.createElement("div");
      renderToolCard(el, block);
      // 事件委托到卡片本身：renderToolCard 重建 innerHTML 后监听依然有效
      el.addEventListener("click", (e) => {
        if (e.target.closest(".tool-header")) {
          block.userToggled = true;
          el.classList.toggle("expanded");
        }
      });
      return el;
    }

    case "bash": {
      const el = document.createElement("div");
      el.className = "bash-card";
      const exit = block.cancelled
        ? "已取消"
        : block.exitCode != null
          ? `退出码 ${block.exitCode}`
          : "";
      el.innerHTML =
        `<div class="bash-command">${escapeHtml(block.command)}</div>` +
        (block.output ? `<div class="bash-output">${escapeHtml(block.output)}</div>` : "") +
        (exit ? `<div class="bash-exit ${block.exitCode ? "error" : ""}">${escapeHtml(exit)}${block.truncated ? " · 输出被截断" : ""}</div>` : "");
      return el;
    }

    case "notice": {
      const el = document.createElement("div");
      el.className = `notice ${block.level || ""}`;
      el.innerHTML = `<span class="pill">${escapeHtml(block.text)}</span>`;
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

function createTextEl() {
  const el = document.createElement("div");
  el.className = "md";
  return el;
}

function renderAssistantBody(bodyEl, block) {
  const content = (block.message && block.message.content) || [];
  const visible = content.filter((p) => p.type === "text");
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
    // 文本：仅内容变化时重渲染（Markdown 解析开销大）
    if (rec.rendered !== part.text) {
      rec.el.innerHTML = Markdown.render(part.text || "");
      rec.rendered = part.text;
    }
  }

  // 流式占位符：还没有文本输出时显示「思考中」动效（不展示思考内容）
  if (visible.length === 0 && block.streaming) {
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
  // 纯工具调用的消息不显示耗时（工具行自带耗时），避免悬浮的孤立数字
  if (block.runDuration != null && visible.length > 0) {
    meta.push(fmtDuration(block.runDuration));
  }
  if (block.stopReason === "error") meta.push('<span class="assistant-error">出错了</span>');
  if (block.stopReason === "aborted") meta.push("已中断");
  if (block.usage && block.usage.cost && block.usage.cost.total) {
    meta.push(`$${block.usage.cost.total.toFixed(4)}`);
  }
  const metaHtml = meta.join(" · ");
  if (block.metaEl.innerHTML !== metaHtml) block.metaEl.innerHTML = metaHtml;
  block.metaEl.style.display = meta.length ? "" : "none";
}

function renderToolCard(el, block) {
  el.className = `tool-card st-${block.status || "waiting"}`;
  const keyArg = toolKeyArg(block.args);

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

  const statusHtml =
    block.status === "running"
      ? '<span class="tool-status running"><span class="spinner"></span></span>'
      : block.status === "done"
        ? '<span class="tool-status done">✓</span>'
        : block.status === "error"
          ? '<span class="tool-status error">✗</span>'
          : '<span class="tool-status">…</span>';

  // pi CLI 风格标题：命令显示为 `$ command`，其余为「动作 + 目标」
  const nameHtml =
    block.name === "bash"
      ? '<span class="tool-name tool-cmd">$</span>'
      : `<span class="tool-name">${escapeHtml(TOOL_LABELS[block.name] || block.name)}</span>`;

  // 耗时与行数（pi CLI：`· N lines · 50.9s`）
  let metaHtml = "";
  if (block.status === "done" || block.status === "error") {
    const parts = [];
    if (block.output) parts.push(`${block.output.split("\n").length} 行`);
    if (block.duration != null) parts.push(fmtDuration(block.duration));
    if (parts.length) metaHtml = `<span class="tool-meta">· ${parts.join(" · ")}</span>`;
  }

  el.innerHTML =
    `<div class="tool-header">` +
    statusHtml +
    nameHtml +
    `<span class="tool-keyarg ${block.name === "bash" ? "mono" : ""}">${escapeHtml(keyArg)}</span>` +
    badgeHtml +
    metaHtml +
    `<span class="tool-chevron">▶</span>` +
    `</div><div class="tool-body"></div>`;

  const body = el.querySelector(".tool-body");

  // 正文规则：命令只留输出；编辑/新文件显示 diff（增绿删红）；
  // write 无 patch 时预览文件内容；其余工具显示参数 JSON + 输出
  let argsHtml = "";
  let outputHtml = "";
  if (patch) {
    outputHtml = `<div class="diff">${renderDiff(patch)}</div>`;
  } else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    outputHtml = `<div class="tool-output">${escapeHtml(block.args.content)}</div>`;
  } else {
    if (block.name !== "bash" && block.args && Object.keys(block.args).length) {
      argsHtml = escapeHtml(JSON.stringify(block.args, null, 2));
    }
    if (block.output) {
      outputHtml = `<div class="tool-output ${block.status === "error" ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
  }

  body.innerHTML =
    (argsHtml ? `<div class="tool-args">${argsHtml}</div>` : "") +
    (outputHtml || (block.status === "running" ? '<div class="tool-output">执行中…</div>' : ""));
}

// --- 块列表操作 -------------------------------------------------------------

function clearChat() {
  state.blocks = [];
  state.toolBlocks.clear();
  state.currentAssistant = null;
  state.renderStart = 0;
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
      if (en.isIntersecting && state.renderStart > 0) insertEarlierBlocks();
    }
  },
  { root: els.chat, rootMargin: "400px" }
);

function updateSentinel() {
  if (!sentinelEl) return;
  if (state.renderStart <= 0) {
    sentinelEl.classList.add("hidden");
    return;
  }
  sentinelEl.classList.remove("hidden");
  sentinelEl.querySelector(".pill").textContent = `↑ 加载更早的消息（还有 ${state.renderStart} 条）`;
}

function ensureSentinel(inner) {
  sentinelEl = document.createElement("div");
  sentinelEl.className = "chat-sentinel";
  sentinelEl.innerHTML = '<span class="pill"></span>';
  sentinelEl.querySelector(".pill").addEventListener("click", insertEarlierBlocks);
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
  if (!block.el) return;
  if (block.kind === "assistant") {
    renderAssistantBody(block.el.querySelector(".assistant-body"), block);
  } else if (block.kind === "tool") {
    const expanded = block.el.classList.contains("expanded");
    renderToolCard(block.el, block);
    block.el.classList.toggle("expanded", expanded);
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
  };
}

function buildBlocksFromMessages(messages) {
  clearChat();
  for (const message of messages || []) {
    if (!message || !message.role) continue;

    if (message.role === "user") {
      const text = messageText(message).trim();
      const images = messageImages(message);
      if (!text && !images.length) continue;
      state.blocks.push({ id: nextBlockId(), kind: "user", text, images });
      continue;
    }

    if (message.role === "assistant") {
      const block = {
        id: nextBlockId(),
        kind: "assistant",
        message,
        streaming: false,
        stopReason: message.stopReason,
        usage: message.usage,
      };
      state.blocks.push(block);
      for (const part of message.content || []) {
        if (part.type === "toolCall") {
          const toolBlock = toolBlockFromCall(part);
          state.blocks.push(toolBlock);
          if (toolBlock.toolCallId) state.toolBlocks.set(toolBlock.toolCallId, toolBlock);
        }
      }
      continue;
    }

    if (message.role === "toolResult") {
      let toolBlock = state.toolBlocks.get(message.toolCallId);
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
        };
        state.blocks.push(toolBlock);
        if (message.toolCallId) state.toolBlocks.set(message.toolCallId, toolBlock);
      }
      toolBlock.status = message.isError ? "error" : "done";
      toolBlock.output = resultText(message);
      toolBlock.details = message.details || null;
      continue;
    }

    if (message.role === "bashExecution") {
      state.blocks.push({
        id: nextBlockId(),
        kind: "bash",
        command: message.command,
        output: message.output || "",
        exitCode: message.exitCode,
        cancelled: message.cancelled,
        truncated: message.truncated,
      });
      continue;
    }

    // 扩展 / 自定义消息
    const text = messageText(message).trim();
    if (text) state.blocks.push({ id: nextBlockId(), kind: "notice", text, level: "" });
  }
}

// ---------------------------------------------------------------------------
// RPC 事件处理
// ---------------------------------------------------------------------------

function handleEvent(raw) {
  if (!raw || typeof raw !== "object") return;
  const { __sf, ...event } = raw;

  // 后台会话事件：不干扰当前视图；完成时提醒并刷新会话列表
  if (__sf && state.activeFile && __sf !== state.activeFile) {
    if (event.type === "agent_settled") {
      const s = state.sessions.find((x) => x.file === __sf);
      toast(`后台会话${s ? `「${s.title}」` : ""}已完成`, "info", 4000);
      notifyDone();
      refreshSessions();
    }
    return;
  }

  switch (event.type) {
    case "__rpc_exit__": {
      // 只有当前活动会话的意外退出才提示（主动停止已被主进程过滤）
      if (!state.connected) return;
      state.connected = false;
      setConnDot("disconnected");
      setStreaming(false);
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
      return;

    case "agent_end":
    case "agent_settled":
      setStreaming(false);
      setStatusEntry("agent", null);
      if (event.type === "agent_settled") {
        if (runHadActivity && !abortRequested) notifyDone();
        runHadActivity = false;
        const wasAborted = abortRequested;
        abortRequested = false;
        refreshStats();
        refreshSessionsDebounced();
        handleQueueOnSettle(wasAborted, __sf);
        if (SMOKE) {
          const assistant = state.blocks.find((b) => b.kind === "assistant");
          console.log(`[smoke] settled, blocks=${state.blocks.length}, streamed=${JSON.stringify(messageText((assistant || {}).message || {}))}`);
        }
      }
      return;

    case "message_start": {
      const message = event.message;
      if (!message) return;
      if (message.role === "user") {
        const text = messageText(message).trim();
        const images = messageImages(message);
        if (text || images.length) {
          appendBlock({ kind: "user", text, images });
        }
      } else if (message.role === "assistant") {
        const block = { kind: "assistant", message, streaming: true };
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
        block = { kind: "assistant", message, streaming: true };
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
        if (block) {
          block.message = message;
          block.streaming = false;
          block.stopReason = message.stopReason;
          block.usage = message.usage;
          // 本条回复耗时
          if (state.runStartedAt) block.runDuration = (Date.now() - state.runStartedAt) / 1000;
          rerenderBlock(block);
          state.currentAssistant = null;
          // 迟连接时补齐未收到 start 事件的工具卡片
          for (const part of message.content || []) {
            if (part.type === "toolCall" && part.id && !state.toolBlocks.has(part.id)) {
              const toolBlock = toolBlockFromCall(part);
              state.toolBlocks.set(part.id, toolBlock);
              appendBlock(toolBlock);
            }
          }
        }
      }
      return;
    }

    case "tool_execution_start": {
      let block = state.toolBlocks.get(event.toolCallId);
      if (!block) {
        block = { kind: "tool", toolCallId: event.toolCallId };
        state.toolBlocks.set(event.toolCallId, block);
      }
      block.name = event.toolName;
      block.args = event.args || {};
      block.status = "running";
      block.startedAt = Date.now(); // 计时
      block.duration = null;
      block.output = "";
      block.details = null;
      if (!block.el) appendBlock(block);
      else rerenderBlock(block);
      if (!block.userToggled && block.el) block.el.classList.add("expanded");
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
      block.status = event.isError ? "error" : "done";
      if (block.startedAt) block.duration = (Date.now() - block.startedAt) / 1000;
      block.output = resultText(event.result);
      block.details = (event.result && event.result.details) || null;
      rerenderBlock(block);
      if (!block.userToggled && block.el) {
        block.el.classList.toggle("expanded", !!event.isError);
      }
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
let runTimer = null;

function startRunTimer() {
  state.runStartedAt = Date.now();
  stopRunTimer();
  runTimer = setInterval(updateRunIndicator, 120);
  updateRunIndicator();
}

function stopRunTimer() {
  if (runTimer) {
    clearInterval(runTimer);
    runTimer = null;
  }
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
  // 若该消息未触发运行（如扩展命令被即时处理），稍候自动续发队列下一条；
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

els.input.addEventListener("keydown", (e) => {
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
  for (const pop of [els.modelPopover, els.thinkingPopover, els.themePopover]) {
    pop.classList.add("hidden");
  }
  for (const btn of [els.modelPicker, els.thinkingPicker, els.btnTheme]) {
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
  els.modelPopover.innerHTML = html;

  els.modelPopover.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () => chooseModel(row.dataset.provider, row.dataset.id));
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
    const res = await api.command({ type: "set_session_name", name });
    if (res && res.success) refreshSessionsDebounced();
  }, 700);
});

els.btnExport.addEventListener("click", async () => {
  const res = await api.command({ type: "export_html" });
  if (res && res.success && res.data && res.data.path) {
    toast("已导出 HTML 会话文件", "info", 4000);
    api.showItem(res.data.path);
  } else {
    toast((res && res.error) || "导出失败", "error");
  }
});

async function refreshStats() {
  const res = await api.command({ type: "get_session_stats" });
  if (!res || !res.success) return;
  applyStats(res.data);
}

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

function renderProjects() {
  els.projectList.innerHTML = "";
  for (const p of state.projects) {
    const el = document.createElement("div");
    el.className = "project-item" + (p === state.cwd ? " active" : "");
    el.innerHTML =
      `<svg class="project-icon" viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>` +
      `<span class="project-name" title="${escapeHtml(p)}">${escapeHtml(projectName(p))}</span>` +
      `<button class="project-del" title="移除项目">${ICON_X_SM}</button>`;
    el.addEventListener("click", () => switchProject(p));
    el.querySelector(".project-del").addEventListener("click", async (e) => {
      e.stopPropagation();
      await removeProject(p);
    });
    els.projectList.appendChild(el);
  }
}

async function reloadProjects() {
  state.projects = await api.listProjects();
  renderProjects();
}

async function switchProject(p) {
  if (p === state.cwd) return;
  // 进程池保留各项目频道：切换不再中断后台运行中的会话，切回时直接重挂
  await connectTo(p);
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

function sessionItemEl(session) {
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const el = document.createElement("div");
  el.className = "session-item" + (session.file === currentFile ? " active" : "") + (pinned ? " pinned" : "");
  el.innerHTML =
    `<div class="session-main">` +
    `<div class="session-title">${escapeHtml(session.title)}</div>` +
    `<div class="session-meta"><span>${fmtTime(session.mtime)}</span><span>${fmtTokens(Math.round(session.size / 1024))}KB</span></div>` +
    `</div><div class="session-actions">` +
    `<button class="session-pin" title="${pinned ? "取消置顶" : "置顶"}"><svg viewBox="0 0 16 16"><path d="M10.2 2.2l3.6 3.6-1.3.5-2 2-.2 2.4-1 1L6.6 9 3.9 11.7l-.7-.7L5.9 8.3 3.2 5.6l1-1 2.4-.2 2-2 .5-1.3z" stroke-linejoin="round"/></svg></button>` +
    `<button class="session-del" title="删除会话">${ICON_X_SM}</button>` +
    `</div>`;
  el.addEventListener("click", () => switchToSession(session.file));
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

function sectionLabel(text) {
  const el = document.createElement("div");
  el.className = "session-section";
  el.textContent = text;
  return el;
}

async function togglePin(session) {
  const pinned = !state.pinned.has(session.file);
  const list = await api.setSessionPinned(session.file, pinned);
  if (Array.isArray(list)) state.pinned = new Set(list);
  renderSessionList();
}

function renderSessionList() {
  const filter = state.sessionFilter.toLowerCase();
  const items = state.sessions.filter((s) => {
    if (state.cwd && s.cwd && s.cwd !== state.cwd) return false;
    if (filter && !(s.title || "").toLowerCase().includes(filter)) return false;
    return true;
  });
  const pinnedItems = items.filter((s) => state.pinned.has(s.file));
  const restItems = items.filter((s) => !state.pinned.has(s.file));

  els.sessionList.innerHTML = "";
  const frag = document.createDocumentFragment();
  if (pinnedItems.length) {
    frag.appendChild(sectionLabel("已置顶"));
    for (const s of pinnedItems.slice(0, 50)) frag.appendChild(sessionItemEl(s));
    if (restItems.length) frag.appendChild(sectionLabel("最近"));
  }
  for (const s of restItems.slice(0, 200)) frag.appendChild(sessionItemEl(s));
  els.sessionList.appendChild(frag);

  if (!items.length) {
    els.sessionList.innerHTML = '<div class="notice" style="padding:14px 8px"><span class="pill">该项目还没有会话</span></div>';
  }
  els.sidebarFooter.textContent = `共 ${items.length} 个会话`;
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
    renderSessionList();
    toast("会话已删除", "info", 2500);
  } else {
    toast((res && res.error) || "删除失败", "error");
  }
}

async function refreshSessions() {
  const res = await api.listSessions();
  if (res && res.ok) {
    state.sessions = res.sessions;
    if (Array.isArray(res.pinned)) state.pinned = new Set(res.pinned);
    renderSessionList();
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
  showChatLoading("正在新建会话…");
  const res = await api.newSession();
  hideChatLoading();
  if (res && res.ok) {
    if (res.cancelled) return;
    applyConnectData(res.bundle);
    refreshSessions();
  } else {
    toast((res && res.error) || "新建会话失败", "error");
  }
});

let sessionSwitching = false; // 防止快速连点造成并发切换
async function switchToSession(file) {
  if (state.activeFile === file || sessionSwitching) return;
  sessionSwitching = true;
  try {
    // 进程池：若该会话在后台运行中则直接重挂，不会打断它
    showChatLoading("正在加载会话…");
    const res = await api.switchSession(file);
    hideChatLoading();
    if (res && res.ok) {
      applyConnectData(res.data);
      renderSessionList();
    } else if (res && res.cancelled) {
      return; // 扩展取消了切换
    } else {
      toast((res && res.error) || "会话加载失败", "error");
    }
  } finally {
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
// 窗口控制 & 快捷键
// ---------------------------------------------------------------------------

els.winMin.addEventListener("click", () => api.minimize());
els.winMax.addEventListener("click", () => api.maximize());
els.winClose.addEventListener("click", () => api.closeWindow());
els.titlebarDrag.addEventListener("dblclick", () => api.maximize());

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "n") {
    e.preventDefault();
    els.btnNewSession.click();
  } else if (e.ctrlKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    els.sessionFilter.focus();
  } else if (e.key === "Escape") {
    closeAllPopovers();
  }
});

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链）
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
  if (jumpPending) {
    // 切换前有点击「插队」待发的消息 → 放回原会话队列，不丢
    queueState().items.unshift(jumpPending);
    jumpPending = null;
  }
  state.session = data.state;
  state.activeFile = (data.state && data.state.sessionFile) || null;
  state.models = data.models || [];
  state.thinkingLevels = data.thinkingLevels || ["off"];
  state.commands = data.commands || [];
  if (data.stats) applyStats(data.stats);
  setStreaming(!!(data.state && data.state.isStreaming));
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
  renderQueueChips();
  buildBlocksFromMessages(data.messages || []);
  rebuildChat();
  updatePickerLabels(); // 弹层点击时才重建，避免每次切换都构建整棵模型树
  els.sessionName.value = (data.state && data.state.sessionName) || "";
  updateStatusRight();
  for (const err of data.errors || []) toast(err, "error", 8000);
  // 重挂到空闲会话：其排队中的消息自动续发（用户中断暂停过的除外）
  maybeDrainQueue();
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function bootError(message) {
  els.bootCard.classList.add("error");
  els.bootMessage.textContent = message;
}

async function connectTo(cwd) {
  state.cwd = cwd;
  updateStatusRight();
  setConnDot("connecting");
  setStatusEntry("boot", "正在启动 pi…");
  // 非首次启动（切换项目）时显示加载遮罩
  if (els.boot.classList.contains("hidden")) showChatLoading("正在连接项目…");
  const res = await api.connect(cwd);
  hideChatLoading();
  setStatusEntry("boot", null);
  if (!res || !res.ok) {
    setConnDot("disconnected");
    toast(`pi 启动失败：${res && res.error}`, "error", 12000);
    return false;
  }
  state.connected = true;
  setConnDot("connected");
  applyConnectData(res.data);
  await Promise.all([refreshSessions(), reloadProjects()]);
  renderSessionList();
  renderProjects();
  return true;
}

// 冒烟测试钩子：以 #smoke[:<urlencoded prompt>] 打开时自动发送一条消息
const SMOKE = location.hash.startsWith("#smoke");
const SMOKE_PROMPT = location.hash.startsWith("#smoke:")
  ? decodeURIComponent(location.hash.slice("#smoke:".length))
  : "只回复一个词：ok";

async function boot() {
  api.onEvent(handleEvent);
  renderThemePicker();
  updateSoundButton();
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
