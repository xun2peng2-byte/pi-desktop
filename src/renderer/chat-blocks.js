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
  // 后台连接或新建会话期间保持正常空会话展示（无感加载），仅真实连接失败时才展示错误态。
  const unavailable = !state.projectConnecting && !state.sessionPreparing && !state.connected;
  const emptyProject = isEmptyProjectCwd(state.cwd);
  const cwd = state.cwd || "";
  // 只显示项目名，完整路径放进悬停提示，避免长路径折成多行
  const location = emptyProject
    ? `<b>${escapeHtml(projectLocationLabel(cwd))}</b>`
    : `<b data-tip="${escapeHtml(cwd)}">${escapeHtml(projectName(cwd))}</b>`;
  const statusKind = unavailable ? "error" : "ready";
  const headingText = unavailable ? projectName(cwd) : "开始新的对话";
  const statusHtml = unavailable ? `暂时无法连接 ${location}。` : "";
  const existing = els.chat.children && els.chat.children.length === 1 ? els.chat.firstElementChild : null;
  const reuseEmpty = !!(existing && existing.classList && existing.classList.contains("chat-empty"));
  if (reuseEmpty) {
    const sameState = existing.dataset.emptyCwd === cwd
      && existing.dataset.emptyKind === statusKind
      && existing.dataset.emptyProject === String(emptyProject);
    if (!sameState) {
      existing.dataset.emptyCwd = cwd;
      existing.dataset.emptyKind = statusKind;
      existing.dataset.emptyProject = String(emptyProject);
      const headingEl = existing.querySelector("h2");
      if (headingEl) headingEl.textContent = headingText;
      let statusEl = existing.querySelector(".empty-status");
      if (statusHtml) {
        if (!statusEl) {
          statusEl = document.createElement("p");
          statusEl.innerHTML = '<span class="empty-status-dot" aria-hidden="true"></span><span></span>';
          existing.appendChild(statusEl);
        }
        statusEl.className = `empty-status empty-status--${statusKind}`;
        const statusTextSpan = statusEl.querySelector("span:last-child");
        if (statusTextSpan) statusTextSpan.innerHTML = statusHtml;
      } else if (statusEl) {
        statusEl.remove?.();
      }
    }
  } else {
    const statusMarkup = statusHtml
      ? `\n        <p class="empty-status empty-status--${statusKind}"><span class="empty-status-dot" aria-hidden="true"></span><span>${statusHtml}</span></p>`
      : "";
    els.chat.innerHTML = `
      <div class="chat-empty" data-empty-cwd="${escapeHtml(cwd)}" data-empty-kind="${statusKind}" data-empty-project="${emptyProject}">
        <h2>${escapeHtml(headingText)}</h2>${statusMarkup}
      </div>`;
  }
  const surface = els.chat && els.chat.closest ? els.chat.closest(".chat-surface") : null;
  if (surface) surface.classList.add("is-empty");
  syncModelSetup();
  stickToBottom = true;
  updateChatScrollButton();
}

/** 空会话按连接状态提供重试或首次模型配置，准备好后自动隐藏。 */
function syncModelSetup() {
  const empty = els.chat.firstElementChild;
  if (!empty || !empty.classList.contains("chat-empty")) return;
  const existing = empty.querySelector(".empty-model-setup");
  const failed = !state.connected && !state.projectConnecting && !state.sessionPreparing;
  const needed = failed || (state.connected && state.models?.length === 0);
  if (!needed) {
    if (existing) existing.remove();
    return;
  }
  if (existing?.dataset.mode === (failed ? "retry" : "setup")) return;
  existing?.remove();
  const setup = document.createElement("div");
  setup.className = "empty-model-setup";
  setup.dataset.mode = failed ? "retry" : "setup";
  if (failed) {
    setup.innerHTML = '<p>请确认项目文件夹仍可打开，然后重试。如果内置组件损坏，请用安装包覆盖安装。</p><button type="button" class="btn btn-send">重新连接</button>';
    setup.querySelector("button").addEventListener("click", () => connectTo(state.cwd));
  } else {
    setup.innerHTML = '<p>连接模型后就能聊天，无需安装开发工具或添加项目。</p>' +
      '<div class="empty-model-actions"><button type="button" class="btn btn-send" data-setup="accounts">登录订阅账号</button>' +
      '<button type="button" class="btn" data-setup="providers">使用 API Key</button></div>' +
      '<small>已有 ChatGPT 或 Google 订阅可选择登录。API Key 由模型服务商提供。</small>';
    setup.addEventListener("click", event => {
      const page = event.target.closest("[data-setup]")?.dataset.setup;
      if (page) window.openProviderManager({ page, addProvider: page === "providers" });
    });
  }
  empty.appendChild(setup);
}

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

function toolPatch(block) {
  const detailsPatch = block?.details && typeof block.details.patch === "string" ? block.details.patch : "";
  if (detailsPatch) return detailsPatch;
  return block?.name === "apply_patch" && typeof block.args?.patch === "string" ? block.args.patch : null;
}

function resultText(result) {
  let text = "";
  if (!result) text = "";
  else if (typeof result === "string") text = result;
  else if (typeof result.output === "string") text = result.output;
  else if (Array.isArray(result.content)) {
    text = result.content
      .filter((c) => c && c.type === "text")
      .map((c) => c.text || "")
      .join("\n");
  }
  return PiThinkingFilter.stripDcpTags(text);
}

// 工具结果里的图片（Pi 1.0 codemode 的 models.generateImages() 只返回 image block、不落盘）。
// 只接受常见位图与合法 base64，避免把任意文本拼进 src；数量有上限，防止大结果撑爆渲染。
const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"];
const TOOL_IMAGE_LIMIT = 4;

function chatImagePayload(part) {
  const mimeType = part?.source?.mediaType || part?.mimeType;
  const data = part?.source?.data || part?.data;
  return CHAT_IMAGE_TYPES.includes(mimeType) && typeof data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(data)
    ? { mimeType, data } : null;
}

function resultImages(result) {
  if (!result || !Array.isArray(result.content)) return [];
  return result.content
    .filter((c) => c?.type === "image")
    .map(chatImagePayload).filter(Boolean)
    .slice(0, TOOL_IMAGE_LIMIT);
}

function replyImage(src, alt) {
  const image = document.createElement("pi-chat-image");
  image.dataset.src = src;
  image.dataset.alt = alt;
  return image;
}

function appendGeneratedImages(block) {
  if (!block.sourcesEl) return;
  for (const path of block.generatedImages || []) {
    block.sourcesEl.before(replyImage(path, path.split(/[\\/]/).pop() || "生成图片"));
  }
}

// --- todo 面板（rpiv-todo 扩展支持） --------------------------------------------
//
// rpiv-todo 的 TUI 面板用组件工厂注册 setWidget，RPC 模式会丢弃工厂（仅支持字符串
// 数组），因此桌面端收不到任何面板数据。但每次 todo 工具调用的 result.details 都带
// 完整任务快照 { tasks, nextId }，历史消息中也持久化了 details —— 这里直接解析快照，
// 自己渲染面板。与扩展本体一致的规则：
//   - 错误结果（details.error / isError）不改状态；
//   - 重放 = 取最后一条合法快照（last-write-wins）；
//   - status === "deleted" 不显示；空列表或全部完成 → 面板隐藏，历史快照保留。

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
  scheduleSessionInspectorRender();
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
  scheduleSessionInspectorRender();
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
  if (tasks.every((task) => task.status === "completed")) {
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

function renderDiff(patch, review = false) {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return patch.split("\n").map((line, index) => {
    const text = escapeHtml(line) || " ";
    if (line.startsWith("@@")) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = range ? Number(range[1]) : 0;
      newLine = range ? Number(range[2]) : line === "@@ new file @@" ? 1 : 0;
      inHunk = true;
      return `<div class="diff-hunk">${text}</div>`;
    }
    if (line.startsWith("diff ")) inHunk = false;
    if (!inHunk && /^(?:\+\+\+|---|diff |index )/.test(line)) {
      if (line === "--- /dev/null") newLine = 1;
      if (line.startsWith("+++")) inHunk = true;
      return `<div class="diff-meta">${text}</div>`;
    }
    const cls = line[0] === "+" ? "diff-add" : line[0] === "-" ? "diff-del" : "diff-ctx";
    const number = line[0] === "-" ? oldLine : newLine;
    if (oldLine && (line[0] === " " || line[0] === "-")) oldLine++;
    if (newLine && (line[0] === " " || line[0] === "+")) newLine++;
    const action = review && cls !== "diff-ctx" ? reviewLineButton(line[0], number, index) : "";
    return `<div class="${cls}">${action}${text}</div>`;
  }).join("");
}

function reviewLineButton(sign, number, index) {
  // edit 和 apply_patch 可能只给出片段，不能把片段索引当成文件行号。
  const side = sign === "-" ? "原文" : "新版";
  const location = number ? `${side}第 ${number} 行` : `差异第 ${index + 1} 行`;
  return `<button type="button" class="review-line" data-review-line="${location}" data-number="${number || ""}" ` +
    `aria-label="对${location}添加意见" data-tip="引用${location}到输入框，补充审阅意见"></button>`;
}

function finalizeBlockEl(block, el) {
  if (!block || !block.processOwner) return el;
  syncTurnProcessItem(block, el, turnProcessExpanded(block.processOwner));
  return el;
}

function userMessageActionsHtml(block) {
  // 本地预渲染的过渡块（识图回退 / 乐观发送中）不提供编辑/撤回：尚未落盘为历史条目
  return block.__local || block.__optimistic
    ? ""
    : '<div class="user-message-actions" aria-label="消息操作">' +
      (block.text || block.images?.length
        ? '<button type="button" data-user-message-action="copy" data-tip="复制消息" aria-label="复制消息">' +
          ASSISTANT_COPY_ICON +
          '</button>'
        : "") +
      '<button type="button" data-user-message-action="edit" data-tip="编辑并重新发送" aria-label="编辑并重新发送">' +
      '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg></button>' +
      '<button type="button" data-user-message-action="retry" data-tip="重新生成回答（原会话移入回收站）" aria-label="重新生成回答">' +
      '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 11-2.64-6.36" stroke-linecap="round"/><path d="M21 3v6h-6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '<button type="button" data-user-message-action="recall" data-tip="撤回消息" aria-label="撤回消息">' +
      '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg></button>' +
      '</div>';
}

function buildBlockEl(block) {
  switch (block.kind) {
    case "user": {
      // 用户消息保持轻量气泡，避免和工具、文件结果混成同一种卡片。
      const el = document.createElement("div");
      el.className = `msg-user-line${block.__optimistic ? " is-optimistic" : ""}`;
      el.__chatBlock = block;
      const imgs = (block.images || [])
        .map(chatImagePayload).filter(Boolean)
        .map((img) => {
          const src = `data:${img.mimeType};base64,${img.data}`;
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
          const file = ref.kind === "file";
          const directory = ref.kind === "directory";
          const kind = project ? "project" : skill ? "skill" : file ? "file" : directory ? "directory" : "session";
          const title = project
            ? ref.cwd
            : skill
              ? `Skill · ${ref.cwd || ref.target}`
              : file || directory
                ? `${file ? "文件" : "目录"} · ${ref.target}`
                : `对话 · ${projectLocationLabel(ref.cwd) || "未知项目"}`;
          const icon = project || directory ? PROJECT_REF_ICON : skill ? SKILL_REF_ICON : file ? FILE_REF_ICON : CHAT_REF_ICON;
          return `<span class="user-context-ref ${kind}" data-tip="${escapeHtml(title)}">` +
            icon + `<span>${escapeHtml(ref.label)}</span></span>`;
        })
        .join("");
      const refTray = refs || contextRefs ? `<div class="user-db-refs">${refs}${contextRefs}</div>` : "";
      const userCopy = block.text ? `<div class="user-copy md">${Markdown.renderCached(block.text)}</div>` : "";
      const visionText = block.visionText ? `：${escapeHtml(block.visionText.slice(-200))}` : "";
      const visionPending = block.visionPending
        ? `<div class="vision-pending"><span class="spinner"></span>正在识别图片${visionText}…</div>`
        : "";
      const actions = userMessageActionsHtml(block);
      el.innerHTML = `<div class="user-text">${userCopy}${imgs}${refTray}</div>${actions}${visionPending}`;
      return finalizeBlockEl(block, el);
    }

    case "assistant": {
      // 无头像，全宽纯文本
      const el = document.createElement("div");
      el.className = `msg-assistant${block.isTurnFinal ? " turn-final" : ""}`;
      const bodyEl = document.createElement("div");
      bodyEl.className = "assistant-body";
      el.appendChild(bodyEl);
      block.bodyEl = bodyEl;
      renderAssistantBody(bodyEl, block);
      if (block.generatedImages) appendGeneratedImages(block);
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
        preserveChatScroll(el, () => {
          block.expanded = !block.expanded;
          const header = el.querySelector(".chat-summary-header");
          const body = el.querySelector(".chat-summary-body");
          header.setAttribute("aria-expanded", block.expanded ? "true" : "false");
          PiTooltip.setText(header, `${block.expanded ? "收起" : "展开"}${label}`);
          el.classList.toggle("expanded", block.expanded);
          body.hidden = !block.expanded;
          if (block.expanded && !body.hasChildNodes()) body.innerHTML = Markdown.renderCached(block.text);
        });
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
      } else if (typeof isPiWorkerCardTool === "function" && isPiWorkerCardTool(block.name)) {
        el.addEventListener("click", (e) => {
          if (e.target.closest(".tool-header")) openPiWorkerBlock(block);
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
      el.innerHTML = `<span class="pill">${escapeHtml(block.text)}${errorDetailsHtml(block.errorDetails)}</span>${action}`;
      bindErrorCopy(el, block.errorDetails);
      if (block.action) {
        el.querySelector(".notice-action").addEventListener("click", (event) => {
          if (block.action.kind) runErrorAction(block.action.kind, event.currentTarget);
          else window.piDesktop.command(block.action.command);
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

    case "turnArtifacts": {
      const el = document.createElement("div");
      renderTurnArtifacts(el, block);
      return el;
    }

    case "interactive": {
      const el = document.createElement("div");
      if (window.IntelligentUI) IntelligentUI.render(el, block);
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
        "</button>" +
        '<button type="button" data-assistant-action="regenerate" data-tip="重新生成本轮回答" aria-label="重新生成本轮回答">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 10-2.64 6.36"/><path d="M21 3v6h-6"/></svg>' +
        "</button>";
      const stats = block.statsBlock && runStatsFolded(block.statsBlock) ? runStatsText(block.statsBlock) : "";
      if (stats) el.insertAdjacentHTML("beforeend", `<span class="assistant-actions-meta">${escapeHtml(stats)}</span>`);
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

/** 只给聊天正文加操作按钮，导出、编辑器和文件预览不受影响。 */
function decorateMarkdown(el, streaming) {
  if (!streaming) {
    el.querySelectorAll("a[href][title]").forEach((link) => {
      PiTooltip.setText(link, link.href);
      link.removeAttribute("title");
    });
    window.VisualAnswers?.enhance(el);
    el.querySelectorAll("pre.code-block:not(.code-block-file) .code-actions").forEach((actions) => {
      if (actions.querySelector("[data-wrap-code]")) return;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.wrapCode = "";
      button.dataset.tip = "自动换行";
      button.setAttribute("aria-label", "自动换行");
      button.setAttribute("aria-pressed", "false");
      button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 11h13a3.5 3.5 0 0 1 0 7h-5m3-3-3 3 3 3M4 17h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      actions.insertBefore(button, actions.querySelector("[data-copy]"));
    });
  }
  el.querySelectorAll("blockquote").forEach((quote) => {
    if (quote.querySelector(":scope > .quote-copy")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quote-copy";
    button.setAttribute("data-quote-copy", "");
    button.setAttribute("data-tip", "复制引用");
    button.setAttribute("aria-label", "复制引用");
    button.innerHTML = ASSISTANT_COPY_ICON;
    quote.appendChild(button);
  });
}

function createTextEl() {
  const el = document.createElement("div");
  el.className = "md";
  return el;
}

// --- 思考行（DSH 的 ReasoningRow） ------------------------------------------
// 折叠态固定一行：图标 + 「思考」 + 摘要；运行中摘要跟随最新一行，结束后取第一行。
// 正文只在展开时进入 DOM，支持从历史搜索结果跳转。
const REASONING_TITLE = "思考";
const REASONING_SCAN_LIMIT = 4000;

/** 折叠行摘要：去掉 Markdown 强调符号，运行中取最后一行、结束后取第一行。 */
function reasoningSummary(text, running) {
  const source = String(text == null ? "" : text);
  // 只需要一行：流式期间只看尾部、结束后只看开头，避免超长思考每帧做全量替换与排版。
  const slice = running ? source.slice(-REASONING_SCAN_LIMIT) : source.slice(0, REASONING_SCAN_LIMIT);
  const line = slice.replaceAll("**", "");
  if (!line.trim()) return "";
  if (!running) {
    const newline = line.indexOf("\n");
    return newline === -1 ? line : line.slice(0, newline);
  }
  const visible = line.trimEnd();
  const newline = visible.lastIndexOf("\n");
  return newline === -1 ? visible : visible.slice(newline + 1);
}

function applyReasoningExpanded(el, rec) {
  const expanded = rec.expanded === true;
  const header = el.querySelector(".reasoning-header");
  const body = el.querySelector(".reasoning-body");
  header.setAttribute("aria-expanded", expanded ? "true" : "false");
  el.classList.toggle("expanded", expanded);
  body.hidden = !expanded;
  body.textContent = expanded ? rec.text || "" : "";
}

function updateReasoningRow(el, rec, text, running) {
  rec.text = text;
  el.classList.toggle("st-running", running === true);
  const summary = el.querySelector(".reasoning-summary-text");
  const next = reasoningSummary(text, running);
  if (summary.textContent !== next) summary.textContent = next;
  el.querySelector(".reasoning-summary").toggleAttribute("data-follow-end", running === true);
  if (rec.expanded) el.querySelector(".reasoning-body").textContent = text;
}

function createReasoningRow(rec) {
  const el = document.createElement("div");
  el.className = "reasoning-row";
  el.innerHTML =
    '<button type="button" class="reasoning-header tool-item-header" aria-expanded="false">' +
      '<span class="tool-leading" aria-hidden="true">' +
        `<span class="tool-leading-icon">${toolIconSvg("think")}</span>` +
        `<span class="tool-leading-chevron">${TOOL_DISCLOSURE_ICON}</span>` +
      "</span>" +
      `<span class="reasoning-title">${REASONING_TITLE}</span>` +
      '<span class="tool-sep" aria-hidden="true"></span>' +
      '<span class="reasoning-summary"><span class="reasoning-summary-text"></span></span>' +
    "</button>" +
    '<div class="reasoning-body" hidden></div>';
  el.querySelector(".reasoning-header").addEventListener("click", () => {
    preserveChatScroll(el, () => {
      rec.expanded = rec.expanded !== true;
      applyReasoningExpanded(el, rec);
    });
  });
  return el;
}

/** 助手消息的渲染文本：text part 先过滤内联思考标签，thinking part 原样给出行。 */
function assistantPartTexts(parts) {
  const stripped = stripThinkParts(parts.filter((part) => part.type === "text").map((part) => part.text));
  let textIndex = 0;
  return parts.map((part) => {
    if (part.type === "thinking") return String(part.thinking || "");
    if (part.type === "text") return stripped[textIndex++];
    return "";
  });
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
    preserveChatScroll(bodyEl, () => {
      block.completionReviewExpanded = !block.completionReviewExpanded;
      renderCompletionReview(bodyEl, block, text);
    });
  });
  if (expanded) bodyEl.querySelector(".completion-review-body").innerHTML = Markdown.renderCached(text);
}

function streamingThoughtLabel() {
  return state.runPhase ? runPhaseLabel(state.runPhase) : "思考中";
}

function refreshStreamingThought() {
  const label = streamingThoughtLabel();
  for (const block of state.blocks) {
    const labelEl = block.phEl && block.phEl.querySelector(".streaming-thought-label");
    if (labelEl) labelEl.textContent = label;
  }
}

// 工具自动登记的本地路径、查阅文件时偶然扫到的网址不作为回答的来源清单。
// 登记表与正文引用保持完整，用户仍可直接打开明确引用的文件和链接。
function showAnswerSource(source) {
  if (!source.toolName) return true;
  const tool = state.toolBlocks.get(source.toolCallId) || { name: source.toolName };
  return source.kind !== "file" && !isLocalLookup(tool);
}

function renderAssistantBody(bodyEl, block) {
  const rawContent = block.message && block.message.content;
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];

  // 收集本消息自带的结构化 source part 与轮次登记来源（仅已登记来源允许渲染引用徽标）
  const messageSources = [];
  for (const part of content) {
    if (part && part.type === "source") messageSources.push(part);
  }
  if (Array.isArray(block.message?.sources)) messageSources.push(...block.message.sources);
  if (Array.isArray(block.sources)) messageSources.push(...block.sources);
  const effectiveSources = window.PiChatSources
    ? PiChatSources.mergeSourceList(messageSources)
    : messageSources;
  if (window.PiChatSources && effectiveSources.length) {
    PiChatSources.sessionRegistry.register(effectiveSources);
  }
  const sourceSig = effectiveSources.map((s) => s.sourceId).join(",");

  const visible = content.filter((p) =>
    p && (
      p.type === "text" ||
      (p.type === "image" && chatImagePayload(p)) ||
      p.type === "widget" ||
      (p.type === "thinking" && !p.redacted && String(p.thinking || "").trim())
    )
  );
  const visibleTexts = assistantPartTexts(visible);
  const fileContext = visibleTexts.filter((_, i) => visible[i].type === "text").join("\n");
  bodyEl.classList.toggle("short-reply", !!fileContext && fileContext.length <= 420);
  const hasMedia = visible.some((p) => p.type === "widget" || p.type === "image");
  bodyEl.parentElement.classList.toggle("assistant-without-prose", !fileContext.trim() && !hasMedia && !["error", "aborted"].includes(block.stopReason));
  bodyEl.parentElement.classList.toggle("is-streaming", !!block.streaming);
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

  // sources 容器与 meta 元素始终在最后（bodyEl 重建后需重新挂载）
  if (!block.sourcesEl) {
    block.sourcesEl = document.createElement("div");
    block.sourcesEl.className = "assistant-sources-host";
    block.sourcesEl.style.display = "none";
  }
  if (block.sourcesEl.parentNode !== bodyEl) bodyEl.appendChild(block.sourcesEl);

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
      rec.expanded = false;
    }
    if (!rec.el || rec.el.parentNode !== bodyEl) {
      // 元素不存在或挂在旧 bodyEl 上（rebuildChat 后），重新创建
      rec.el = part.type === "thinking"
        ? createReasoningRow(rec)
        : part.type === "widget" || part.type === "image"
          ? document.createElement("div")
          : createTextEl();
      rec.rendered = undefined;
      bodyEl.insertBefore(rec.el, block.sourcesEl);
      // 重建后恢复用户之前的展开状态
      if (part.type === "thinking" && rec.expanded) applyReasoningExpanded(rec.el, rec);
    }
    // 思考：只更新单行摘要（运行中跟随最新一行），正文按需展开。
    if (part.type === "thinking") {
      const text = visibleTexts[i];
      const running = !!block.streaming && i === visible.length - 1;
      rec.empty = !text.trim();
      if (rec.rendered !== text || rec.running !== running) {
        rec.rendered = text;
        rec.running = running;
        updateReasoningRow(rec.el, rec, text, running);
      }
      continue;
    }
    if (part.type === "image") {
      const { mimeType, data } = chatImagePayload(part);
      rec.empty = false;
      if (rec.rendered !== data || rec.mimeType !== mimeType) {
        rec.el.replaceChildren(replyImage("data:" + mimeType + ";base64," + data, part.alt || "回复图片"));
        rec.rendered = data;
        rec.mimeType = mimeType;
      }
      continue;
    }
    // 结构化 widget 内容块：严格注册表校验，异常时自动回退为可读文本，不影响其余正文。
    if (part.type === "widget") {
      const sig = JSON.stringify({ widgetType: part.widgetType || part.typeName, params: part.params, partId: part.partId });
      rec.empty = false;
      if (rec.rendered !== sig && window.PiChatWidgets) {
        const renderedEl = PiChatWidgets.renderWidgetPayload(
          { type: part.widgetType || part.typeName, params: part.params },
          { streaming: !!block.streaming, closed: true }
        );
        rec.el.replaceChildren(renderedEl);
        rec.rendered = sig;
      }
      continue;
    }
    // 文本：仅可见内容、流式态或来源集合变化时重渲染；内联 reasoning 段已在上面统一过滤。
    // 支持 ```dil 智能界面、```widget 注册组件与普通 Markdown；组件失败不影响其余文字。
    const text = visibleTexts[i];
    const streaming = !!block.streaming;
    const changed = rec.rendered !== text;
    const sourcesChanged = rec.sourceSig !== sourceSig;
    if (changed || rec.renderedStreaming !== streaming || sourcesChanged) {
      rec.empty = !text.trim();
      const decorateWithSources = (container) => {
        decorateMarkdown(container, streaming);
        if (window.PiChatSources && effectiveSources.length) {
          PiChatSources.decorateCitations(container, effectiveSources);
        }
      };
      const liveGenui = window.GenUI && GenUI.renderPart(rec, text, { streaming, message: block.message, partIndex: i, decorate: decorateWithSources });
      const liveWidget = !liveGenui && window.PiChatWidgets && PiChatWidgets.renderPart(rec, text, { streaming, decorate: decorateWithSources });
      if (!liveGenui && !liveWidget) {
        Markdown.renderInto(rec.el, text, { streaming, decorate: decorateWithSources });
      }
      rec.el.style.display = rec.empty ? "none" : "";
      rec.rendered = text;
      rec.renderedStreaming = streaming;
      rec.sourceSig = sourceSig;
      rec.chipsResolved = false;
      if (!rec.empty && !block.firstVisibleRendered) {
        block.firstVisibleRendered = true;
        if (window.__piChatPerf) window.__piChatPerf.markBrowserFirstVisible();
      }
    }
    // 流式尾段还可能变为代码、链接等富文本，回复结束后只解析一次文件引用。
    if (!block.streaming && !rec.chipsResolved) {
      processFileChips(rec.el, { sourceText: fileContext });
      rec.chipsResolved = true;
      rec.lastChipContext = fileContext;
    } else if (!block.streaming && !changed && rec.chipsResolved && rec.lastChipContext !== fileContext) {
      rec.lastChipContext = fileContext;
      rec.el
        .querySelectorAll("[data-file-path].file-ref-candidate, .file-chip[data-file-path]")
        .forEach((ref) => setFileRefContext(ref, fileContext));
    }
  }

  // 正文已经直接链接的网页不再重复列到来源条中。保持原始列表的编号和引用弹层。
  if (effectiveSources.length && fileContext.trim() && window.PiChatSources) {
    const barSig = sourceSig + (block.streaming ? ":stream" : ":done");
    if (block.renderedSourcesSig !== barSig) {
      const linked = new Set(block.streaming ? [] : [...bodyEl.querySelectorAll(".md a[href]")].map((a) => a.href));
      const bar = PiChatSources.buildSourcesBar(effectiveSources, (source) =>
        showAnswerSource(source) && !(source.kind === "web" && linked.has(source.url)));
      block.sourcesEl.replaceChildren();
      if (bar) {
        block.sourcesEl.appendChild(bar);
        block.sourcesEl.style.display = "";
      } else {
        block.sourcesEl.style.display = "none";
      }
      block.renderedSourcesSig = barSig;
    }
  } else if (block.renderedSourcesSig) {
    block.sourcesEl.replaceChildren();
    block.sourcesEl.style.display = "none";
    block.renderedSourcesSig = "";
  }

  // 流式占位符：还没有可见内容（文本或思考行）时显示当前运行阶段
  const anyContent = visible.some((p, i) => block.partEls[i] && block.partEls[i].empty === false);
  if (!anyContent && block.streaming) {
    if (!block.phEl) {
      block.phEl = document.createElement("span");
      block.phEl.className = "streaming-thought";
      block.phEl.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="streaming-thought-label"></span>';
    }
    block.phEl.querySelector(".streaming-thought-label").textContent = streamingThoughtLabel();
    if (!block.phEl.parentNode) bodyEl.insertBefore(block.phEl, block.sourcesEl);
  } else if (block.phEl && block.phEl.parentNode) {
    block.phEl.parentNode.removeChild(block.phEl);
  }

  const meta = [];
  if (block.stopReason === "error") {
    let isLatestAssistant = true;
    const list = state.blocks || [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && (list[i].kind === "assistant" || list[i].kind === "user")) {
        isLatestAssistant = list[i] === block;
        break;
      }
    }
    const error = PiMessageErrors.presentation(block.message?.errorMessage);
    const hasPartialText = !!messageText(block.message).trim();
    const actionLabel = error.action === "continue" && !hasPartialText ? "重试" : error.label;
    meta.push(
      '<span class="assistant-error" role="alert">' +
        '<span class="assistant-error-label">请求失败</span>' +
        `<span class="assistant-error-message">${escapeHtml(error.text)}${errorDetailsHtml(error.details)}</span>` +
        (isLatestAssistant ? `<button class="notice-action assistant-error-action" type="button">${escapeHtml(actionLabel)}</button>` : "") +
      "</span>"
    );
  }
  if (block.stopReason === "aborted") {
    meta.push('<span class="assistant-stopped-badge">已停止生成</span>');
  }
  const metaHtml = meta.join(" · ");
  if (block.metaEl.innerHTML !== metaHtml) {
    block.metaEl.innerHTML = metaHtml;
    bindErrorCopy(block.metaEl, PiMessageErrors.getAssistantErrorText(block.message));
    const action = block.metaEl.querySelector(".assistant-error-action");
    if (action) {
      action.addEventListener("click", () => {
        const explained = PiMessageErrors.explain(PiMessageErrors.getAssistantErrorText(block.message));
        const hasPartialText = !!messageText(block.message).trim();
        runErrorAction(explained.action === "continue" && !hasPartialText ? "retry" : explained.action, action, block);
      });
    }
  }
  block.metaEl.style.display = meta.length ? "" : "none";
}

async function runErrorAction(kind, button, block) {
  if (kind === "settings") return window.openProviderManager();
  if (kind === "general-settings") {
    if (typeof openGeneralSettings === "function") return openGeneralSettings();
    return typeof GeneralSettings !== "undefined" && GeneralSettings.open();
  }
  if (kind === "model") return els.modelPicker?.click();
  if (state.isStreaming || button.disabled) return;
  if (kind === "retry" && typeof regenerateUserMessage === "function") {
    const list = state.blocks || [];
    const idx = block ? list.indexOf(block) : list.length;
    for (let i = (idx >= 0 ? idx - 1 : list.length - 1); i >= 0; i--) {
      if (list[i] && list[i].kind === "user") return regenerateUserMessage(list[i]);
    }
  }
  const origLabel = button.textContent;
  button.disabled = true;
  button.textContent = kind === "compact" ? "正在压缩…" : "正在继续…";
  try {
    const file = state.activeFile;
    if (kind === "compact") {
      const compacted = await api.command({ type: "compact", __sessionFile: file });
      if (!compacted || compacted.success === false) throw new Error((compacted && compacted.error) || "压缩失败");
    }
    const response = await api.command({ type: "prompt", message: "请从刚才中断的地方继续。", __sessionFile: file });
    if (!response || response.success === false) throw new Error((response && response.error) || "续跑失败");
  } catch (error) {
    toast(`继续失败：${error && error.message || error}`, "error");
  } finally {
    button.disabled = false;
    button.textContent = origLabel;
  }
}

// --- 本轮运行状态（挂在用户消息下的实时耗时/成本行） ---------------------------
// 一次用户提问 → agent 完成回答 算「一轮」。runStats 块从 message_start(user) 起
// 就挂在该轮问题下方并持续跳动（脉动圆点 + 递增耗时 + 随步骤累加的成本）；
// 轮次结束时定格为最终值（中断/出错带标签），保持原位不消失——
// Codex 风格：完成信息作为该轮提问的状态头留在原地，不打断阅读流。
// steer 插队提问会先定格上一段再另起一段；自动重试（willRetry）不算轮次结束。

function errorDetailsHtml(raw) {
  if (!raw) return "";
  return '<details class="request-error-details"><summary>错误详情</summary><pre>' + escapeHtml(raw) +
    '</pre><button class="copy-request-error" type="button">复制原始错误</button></details>';
}

function bindErrorCopy(el, raw) {
  if (!raw) return;
  const button = el.querySelector(".copy-request-error");
  button?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(raw);
      button.textContent = "已复制";
    } catch { toast("复制失败，请选中错误详情手动复制", "error"); }
  });
}
