"use strict";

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
  // 新会话已在前端建立时按正常空会话展示；项目后端仍可继续在后台初始化。
  const pending = state.projectConnecting && !state.sessionPreparing;
  const unavailable = !pending && !state.connected;
  const emptyProject = isEmptyProjectCwd(state.cwd);
  const location = projectLocationLabel(state.cwd);
  const suggestions = emptyProject
    ? `<button class="suggestion-chip" data-q="帮我分析这个技术问题，并给出可执行的解决思路">
          <span class="suggestion-title">分析技术问题</span><span class="suggestion-sub">定位 · 方案</span>
        </button>
        <button class="suggestion-chip" data-q="比较几种可行的实现方案，说明各自的取舍">
          <span class="suggestion-title">比较实现方案</span><span class="suggestion-sub">选型 · 取舍</span>
        </button>
        <button class="suggestion-chip" data-q="帮我把这个需求拆成清晰的实现步骤和验收标准">
          <span class="suggestion-title">拆解需求</span><span class="suggestion-sub">步骤 · 验收</span>
        </button>`
    : `<button class="suggestion-chip" data-q="介绍一下这个项目的整体结构、入口和核心模块">
          <span class="suggestion-title">项目结构概览</span><span class="suggestion-sub">入口 · 核心模块</span>
        </button>
        <button class="suggestion-chip" data-q="检查最近的改动，找出潜在问题并给出修复建议">
          <span class="suggestion-title">审查最近改动</span><span class="suggestion-sub">潜在问题 · 修复建议</span>
        </button>
        <button class="suggestion-chip" data-q="为核心逻辑补充单元测试，先分析现有测试覆盖情况">
          <span class="suggestion-title">补充单元测试</span><span class="suggestion-sub">先分析覆盖情况</span>
        </button>`;
  els.chat.innerHTML = `
    <div class="chat-empty">
      <span class="empty-logo">π</span>
      <h2>${pending || unavailable ? escapeHtml(projectName(state.cwd || "")) : "开始新的对话"}</h2>
      <p>${pending
        ? emptyProject
          ? `正在准备<b>空项目</b>对话…`
          : `正在准备 <b>${escapeHtml(location)}</b> 的项目环境…`
        : unavailable
          ? `暂时无法连接 <b>${escapeHtml(location)}</b>。`
          : emptyProject
            ? `pi 已就绪。<br>当前对话不绑定项目目录。`
            : `pi 已在 <b>${escapeHtml(location)}</b> 就绪。<br>可以让它读代码、修 bug、跑命令、做重构。`}</p>
      <div class="empty-suggestions" ${pending || unavailable ? "hidden" : ""}>
        ${suggestions}
      </div>
    </div>`;
  els.chat.querySelectorAll(".suggestion-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      els.input.value = chip.dataset.q;
      autogrow();
      els.input.focus();
    });
  });
  stickToBottom = true;
  updateChatScrollButton();
}

// 中文化动作标签（Codex 风格：动作 + 目标）
const TOOL_LABELS = {
  read: "读取",
  edit: "编辑",
  write: "写入",
  apply_patch: "应用补丁",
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

// 写入内容以实际文件行数计数，尾随换行不额外产生一行。
function textLineCount(text) {
  if (typeof text !== "string" || !text) return 0;
  const lines = text.split(/\r?\n/).length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function applyPatchKeyArg(patch) {
  if (typeof patch !== "string") return "";
  const paths = [];
  const seen = new Set();
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:(?:Add|Delete|Update) File:|Move to:)\s*(.+?)\s*$/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    paths.push(match[1]);
  }
  if (!paths.length) return "";
  if (paths.length === 1) return paths[0];
  return `${paths[0]} 等 ${paths.length} 个文件`;
}

function toolKeyArg(args, toolName = "") {
  if (!args || typeof args !== "object") return "";
  if (toolName === "apply_patch") return applyPatchKeyArg(args.patch);
  const preferred = ["path", "command", "pattern", "file_path", "filePath", "query", "url"];
  for (const key of preferred) {
    if (typeof args[key] === "string") return args[key];
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string") return value.length > 90 ? value.slice(0, 90) + "…" : value;
  }
  return "";
}

function toolPatch(block) {
  const detailsPatch = block?.details && typeof block.details.patch === "string" ? block.details.patch : "";
  if (detailsPatch) return detailsPatch;
  return block?.name === "apply_patch" && typeof block.args?.patch === "string" ? block.args.patch : null;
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
const AUTO_CONTINUE_PREFIXES = ["[[pi-desktop:auto-retry]]", "[[pi-desktop:restart-recovery]]", "（系统自动发送："];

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

/** 实时通道：todo 工具成功执行后记录最新任务快照并立即刷新面板。 */
function applyTodoDetails(details) {
  const snapshot = normalizeTodoDetails(details);
  if (!snapshot) return;
  state.todo = snapshot;
  renderTodoPanel();
  if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
}

/**
 * 重放通道：从一页历史消息中按顺序应用 todo 快照。
 * reset 用于会话整体加载（先清空再重放）；翻前页（更早的消息）时 state.todo 为 null
 * 说明首屏页没有任何快照，用更早页的最后一条做种子，否则不动（更早的快照必然更旧）。
 */
function replayTodoFromMessages(messages, { reset = false } = {}) {
  if (reset) {
    state.todo = null;
    state.todoCollapsed = true;
  }
  for (const message of messages || []) {
    if (!message || message.role !== "toolResult" || !isTodoTool(message.toolName)) continue;
    const snapshot = normalizeTodoDetails(message.details);
    if (snapshot) state.todo = snapshot;
  }
  renderTodoPanel();
  if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
}

/** 单条任务行 HTML（输入区任务面板与执行记录正文共用）。 */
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
    ? `<span class="todo-blocked" data-tip="被这些任务阻塞">⛔ ${task.blockedBy.map((id) => "#" + id).join(" ")}</span>`
    : "";
  return `<div class="todo-row ${cls}"><span class="todo-glyph">${glyph}</span><span class="todo-subject">${subject}</span>${blockedHtml}</div>`;
}

function renderTodoPanel() {
  const root = els.todoPanel;
  if (!root) return;
  const tasks = state.todo ? state.todo.tasks.filter((task) => task.status !== "deleted") : [];
  if (!tasks.length) {
    root.classList.add("hidden");
    root.replaceChildren();
    return;
  }

  const done = tasks.filter((task) => task.status === "completed").length;
  const collapsed = state.todoCollapsed !== false;
  root.classList.remove("hidden");
  root.classList.toggle("collapsed", collapsed);
  root.innerHTML =
    `<button type="button" class="todo-header" aria-expanded="${collapsed ? "false" : "true"}" data-tip="${collapsed ? "展开任务列表" : "收起任务列表"}">` +
    '<span class="todo-chevron" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M6 3.5L10.5 8 6 12.5"/></svg></span>' +
    '<span class="todo-title">任务</span>' +
    `<span class="todo-progress">${done}/${tasks.length}</span>` +
    '</button>' +
    (collapsed ? "" : `<div class="todo-rows">${tasks.map(todoRowHtml).join("")}</div>`);
}

els.todoPanel.addEventListener("click", (event) => {
  const header = event.target.closest(".todo-header");
  if (!header) return;
  const restoreFocus = document.activeElement === header;
  state.todoCollapsed = !state.todoCollapsed;
  renderTodoPanel();
  if (restoreFocus) els.todoPanel.querySelector(".todo-header").focus();
});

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

function finalizeBlockEl(block, el) {
  if (!block || !block.processOwner) return el;
  el.classList.add("turn-process-item");
  el.hidden = !block.processOwner.expanded;
  return el;
}

function buildBlockEl(block) {
  switch (block.kind) {
    case "user": {
      // pi CLI 风格：❯ 前缀 + 纯文本，不用气泡
      const el = document.createElement("div");
      el.className = "msg-user-line";
      el.__chatBlock = block;
      const imgs = (block.images || [])
        .map((img) => {
          const src = img.source ? `data:${img.source.mediaType};base64,${img.source.data}` : `data:${img.mimeType};base64,${img.data}`;
          return `<button type="button" class="message-image-trigger" data-image-preview aria-label="放大查看图片"><img src="${src}" alt="会话附件"></button>`;
        })
        .join("");
      const refs = (block.databaseRefs || [])
        .map((ref) => {
          const label = ref.scopeLabel && ref.scopeLabel !== "当前可见结构"
            ? `${ref.label} · ${ref.scopeLabel}`
            : ref.label;
          return `<span class="user-db-ref" data-tip="${escapeHtml((ref.type || "数据库") + " · 不含凭据和数据行")}">` +
            '<svg viewBox="0 0 16 16"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.2"/><path d="M2.6 3.6v8.8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V3.6"/><path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2"/></svg>' +
            `<span>${escapeHtml(label)}</span></span>`;
        })
        .join("");
      const contextRefs = (block.contextRefs || [])
        .map((ref) => {
          const project = ref.kind === "project";
          const skill = ref.kind === "skill";
          const kind = project ? "project" : skill ? "skill" : "session";
          const title = project
            ? ref.cwd
            : skill
              ? `Skill · ${ref.cwd || ref.target}`
              : `对话 · ${projectLocationLabel(ref.cwd) || "未知项目"}`;
          const icon = project ? PROJECT_REF_ICON : skill ? SKILL_REF_ICON : CHAT_REF_ICON;
          return `<span class="user-context-ref ${kind}" data-tip="${escapeHtml(title)}">` +
            icon + `<span>${escapeHtml(ref.label)}</span></span>`;
        })
        .join("");
      const refTray = refs || contextRefs ? `<div class="user-db-refs">${refs}${contextRefs}</div>` : "";
      const userCopy = block.text ? `<span class="user-copy">${escapeHtml(block.text)}</span>` : "";
      const visionText = block.visionText ? `：${escapeHtml(block.visionText.slice(-200))}` : "";
      const visionPending = block.visionPending
        ? `<div class="vision-pending"><span class="spinner"></span>正在用 opencode/MiMo-V2.5 识别图片${visionText}…</div>`
        : "";
      // 本地预渲染的过渡块（识图回退）不提供编辑/撤回：它不是历史消息
      const actions = block.__local
        ? ""
        : '<div class="user-message-actions" aria-label="消息操作">' +
          '<button type="button" data-user-message-action="edit" data-tip="编辑并重新发送" aria-label="编辑并重新发送">' +
          '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg></button>' +
          '<button type="button" data-user-message-action="recall" data-tip="撤回消息" aria-label="撤回消息">' +
          '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg></button>' +
          '</div>';
      el.innerHTML = `<span class="user-chevron">❯</span><div class="user-text">${userCopy}${imgs}${refTray}</div>${actions}${visionPending}`;
      return finalizeBlockEl(block, el);
    }

    case "assistant": {
      // 无头像，全宽纯文本
      const el = document.createElement("div");
      el.className = `msg-assistant${block.isTurnFinal ? " turn-final" : ""}`;
      el.innerHTML = `<div class="assistant-body"></div>`;
      renderAssistantBody(el.querySelector(".assistant-body"), block);
      return finalizeBlockEl(block, el);
    }

    case "summary": {
      const el = document.createElement("div");
      const label = block.summaryType === "branch" ? "分支摘要" : "会话摘要";
      el.className = "chat-summary";
      el.__chatBlock = block;
      const expanded = block.expanded === true;
      el.innerHTML =
        `<button type="button" class="chat-summary-header" aria-expanded="${expanded}" data-tip="${expanded ? "收起" : "展开"}${label}">` +
          '<span class="chat-summary-chevron" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M6 3.5L10.5 8 6 12.5"/></svg></span>' +
          `<span>${label}</span>` +
        "</button>" +
        `<div class="chat-summary-body"${expanded ? "" : " hidden"}></div>`;
      el.classList.toggle("expanded", expanded);
      if (expanded) el.querySelector(".chat-summary-body").innerHTML = Markdown.renderCached(block.text);
      el.querySelector(".chat-summary-header").addEventListener("click", () => {
        block.expanded = !block.expanded;
        const header = el.querySelector(".chat-summary-header");
        const body = el.querySelector(".chat-summary-body");
        header.setAttribute("aria-expanded", block.expanded ? "true" : "false");
        PiTooltip.setText(header, `${block.expanded ? "收起" : "展开"}${label}`);
        el.classList.toggle("expanded", block.expanded);
        body.hidden = !block.expanded;
        if (block.expanded && !body.hasChildNodes()) body.innerHTML = Markdown.renderCached(block.text);
      });
      return el;
    }

    case "activity": {
      const el = document.createElement("div");
      renderActivityGroup(el, block);
      return finalizeBlockEl(block, el);
    }

    case "tool": {
      const el = document.createElement("div");
      renderToolCard(el, block);
      if (block.name === "subagent") {
        el.addEventListener("click", (e) => {
          if (e.target.closest(".tool-header")) openSubagentBlock(block);
        });
      }
      return finalizeBlockEl(block, el);
    }

    case "notice": {
      const el = document.createElement("div");
      el.className = `notice ${block.level || ""}`;
      const action = block.action
        ? `<button class="notice-action" type="button">${escapeHtml(block.action.label)}</button>`
        : "";
      el.innerHTML = `<span class="pill">${escapeHtml(block.text)}</span>${action}`;
      if (block.action) {
        el.querySelector(".notice-action").addEventListener("click", () => {
          window.piDesktop.command(block.action.command);
        });
      }
      return finalizeBlockEl(block, el);
    }

    case "runStats": {
      const el = document.createElement("div");
      el.className = "run-stats";
      renderRunStatsEl(el, block);
      return finalizeBlockEl(block, el);
    }

    case "turnProcess": {
      const el = document.createElement("div");
      renderTurnProcess(el, block);
      return el;
    }

    case "turnFiles": {
      const el = document.createElement("div");
      renderTurnFiles(el, block);
      return el;
    }

    case "turnActions": {
      const el = document.createElement("div");
      el.className = "assistant-actions";
      el.__chatBlock = block;
      el.setAttribute("role", "toolbar");
      el.setAttribute("aria-label", "回答操作");
      el.innerHTML =
        '<button type="button" data-assistant-action="copy" data-tip="复制回答" aria-label="复制回答">' +
        ASSISTANT_COPY_ICON +
        "</button>";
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
const ASSISTANT_COPY_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/>' +
  '<path d="M15 9V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7a2 2 0 002 2h3"/></svg>';
const ASSISTANT_COPY_DONE_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
const COMPLETION_REVIEW_PATTERN = /^\s*\[\s*completion review\s*\/\s*completion-review\s*\]/i;
const COMPLETION_REVIEW_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';

function createTextEl() {
  const el = document.createElement("div");
  el.className = "md";
  return el;
}

function isCompletionReview(text) {
  return COMPLETION_REVIEW_PATTERN.test(text);
}

function renderCompletionReview(bodyEl, block, text) {
  const expanded = block.completionReviewExpanded === true;
  bodyEl.classList.add("completion-review");
  bodyEl.innerHTML =
    `<button type="button" class="completion-review-header" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起 Completion review" : "展开 Completion review"}">` +
      `<span class="completion-review-chevron" aria-hidden="true">${COMPLETION_REVIEW_ICON}</span>` +
      '<span>Completion review</span>' +
    '</button>' +
    (expanded ? '<div class="completion-review-body md"></div>' : "");
  const header = bodyEl.querySelector(".completion-review-header");
  header.addEventListener("click", () => {
    block.completionReviewExpanded = !block.completionReviewExpanded;
    renderCompletionReview(bodyEl, block, text);
    scrollToBottom();
  });
  if (expanded) bodyEl.querySelector(".completion-review-body").innerHTML = Markdown.renderCached(text);
}

function streamingThoughtLabel() {
  return state.runPhase && typeof runPhaseLabel === "function" ? runPhaseLabel(state.runPhase) : "思考中";
}

function refreshStreamingThought() {
  const label = streamingThoughtLabel();
  for (const block of state.blocks) {
    const labelEl = block.phEl && block.phEl.querySelector(".streaming-thought-label");
    if (labelEl) labelEl.textContent = label;
  }
}

function renderAssistantBody(bodyEl, block) {
  const rawContent = block.message && block.message.content;
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  const visible = content.filter((p) => p.type === "text");
  const visibleTexts = stripThinkParts(visible.map((p) => p.text));
  const fileContext = visibleTexts.join("\n");
  if (!block.streaming && isCompletionReview(fileContext)) {
    for (const rec of block.partEls || []) {
      if (rec.el && rec.el.parentNode) rec.el.parentNode.removeChild(rec.el);
    }
    block.partEls = [];
    renderCompletionReview(bodyEl, block, fileContext);
    return;
  }
  bodyEl.classList.remove("completion-review");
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
      rec.el.innerHTML = block.streaming ? Markdown.render(text) : Markdown.renderCached(text);
      rec.el.style.display = rec.empty ? "none" : "";
      rec.rendered = text;
      processFileChips(rec.el, { sourceText: fileContext });
    } else {
      rec.el
        .querySelectorAll("[data-file-path].file-ref-candidate, .file-chip[data-file-path]")
        .forEach((ref) => setFileRefContext(ref, fileContext));
    }
  }

  // 流式占位符：还没有可见文本输出时显示当前运行阶段（不展示思考内容）
  const anyText = visible.some((p, i) => block.partEls[i] && block.partEls[i].empty === false);
  if (!anyText && block.streaming) {
    if (!block.phEl) {
      block.phEl = document.createElement("span");
      block.phEl.className = "streaming-thought";
      block.phEl.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="streaming-thought-label"></span>';
    }
    block.phEl.querySelector(".streaming-thought-label").textContent = streamingThoughtLabel();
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
