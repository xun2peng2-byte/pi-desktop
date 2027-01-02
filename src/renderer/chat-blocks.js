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
  if (state.acpPlanFile && state.activeFile && state.acpPlanFile !== state.activeFile) {
    state.acpPlan = [];
    state.acpPlanFile = "";
    renderTodoPanel();
  }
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

function buildSynthesizedUnifiedDiff(filePath, before, after, label = "change") {
  const target = filePath || "file";
  const oldLines = typeof before === "string" && before ? before.split(/\r?\n/) : [];
  const newLines = typeof after === "string" && after ? after.split(/\r?\n/) : [];
  if (oldLines.length && before.endsWith("\n")) oldLines.pop();
  if (newLines.length && after.endsWith("\n")) newLines.pop();
  return [
    `--- ${target}`,
    `+++ ${target}`,
    `@@ ${label} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
}

function toolPatch(block) {
  const detailsPatch = block?.details && typeof block.details.patch === "string" ? block.details.patch : "";
  if (detailsPatch) return detailsPatch;
  const diffs = Array.isArray(block?.details?.diffs) ? block.details.diffs : null;
  if (diffs && diffs.length) {
    const patches = diffs
      .map((entry, idx) => {
        if (!entry || typeof entry !== "object") return "";
        if (typeof entry.patch === "string" && entry.patch) return entry.patch;
        if (typeof entry.diff === "string" && entry.diff) return entry.diff;
        if (typeof entry.oldText === "string" || typeof entry.newText === "string") {
          return buildSynthesizedUnifiedDiff(entry.path || block.args?.path || "file", entry.oldText || "", entry.newText || "", `diff ${idx + 1}`);
        }
        return "";
      })
      .filter(Boolean);
    if (patches.length) return patches.join("\n");
  }
  if (block?.name === "apply_patch" && typeof block.args?.patch === "string") return block.args.patch;
  if (block?.name === "edit" && block.args && typeof block.args === "object") {
    const args = block.args;
    const filePath = args.path || args.file_path || args.filePath || args.Path || "file";
    const rawEdits = Array.isArray(args.edits) ? args.edits
      : Array.isArray(args.Edits) ? args.Edits
        : typeof args.oldText === "string" || typeof args.old_string === "string" || typeof args.Target === "string"
          ? [{
            oldText: args.oldText ?? args.old_string ?? args.Target,
            newText: args.newText ?? args.new_string ?? args.Replacement,
          }] : [];
    const chunks = rawEdits
      .filter((item) => item && typeof item === "object")
      .map((item, idx) => {
        const before = typeof item.oldText === "string" ? item.oldText
          : typeof item.old_string === "string" ? item.old_string
            : typeof item.Target === "string" ? item.Target : null;
        const after = typeof item.newText === "string" ? item.newText
          : typeof item.new_string === "string" ? item.new_string
            : typeof item.Replacement === "string" ? item.Replacement : null;
        if (before === null && after === null) return "";
        return buildSynthesizedUnifiedDiff(filePath, before || "", after || "", `edit ${idx + 1}`);
      })
      .filter(Boolean);
    if (chunks.length) return chunks.join("\n");
  }
  return null;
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

const ACP_PLAN_PRIORITIES = new Set(["high", "medium", "low"]);
const ACP_PLAN_PRIORITY_LABELS = { high: "高优先级", medium: "中优先级", low: "低优先级" };

/** 归一化 Antigravity ACP `sessionUpdate: "plan"` 条目为统一任务结构。 */
function normalizeAcpPlanEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry, idx) => {
      if (!entry || typeof entry !== "object") return null;
      const subject = typeof entry.content === "string" ? entry.content.trim()
        : typeof entry.subject === "string" ? entry.subject.trim() : "";
      if (!subject) return null;
      const rawStatus = String(entry.status || "pending").toLowerCase();
      const status = rawStatus === "completed" || rawStatus === "done" ? "completed"
        : rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "active" ? "in_progress"
          : "pending";
      const rawPriority = String(entry.priority || "").toLowerCase();
      const priority = ACP_PLAN_PRIORITIES.has(rawPriority) ? rawPriority : "";
      return { id: idx + 1, subject, status, priority, activeForm: "", blockedBy: [] };
    })
    .filter(Boolean);
}

/** 实时通道：ACP plan 更新到达时刷新停靠计划进度条与右侧栏任务页签。 */
function applyAcpPlanUpdate(entries) {
  const normalized = normalizeAcpPlanEntries(entries);
  state.acpPlan = normalized;
  state.acpPlanFile = normalized.length ? (state.activeFile || "") : "";
  if (normalized.length && typeof state.todoCollapsed !== "boolean") state.todoCollapsed = true;
  renderTodoPanel();
  scheduleSessionInspectorRender();
}
if (typeof window !== "undefined") window.applyAcpPlanUpdate = applyAcpPlanUpdate;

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
    state.acpPlan = [];
    state.acpPlanFile = "";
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

/** 单条任务行 HTML（输入区计划/任务条与执行记录正文共用）。 */
function todoRowHtml(task) {
  const terminal = task.status === "completed" || task.status === "deleted";
  const glyph = task.status === "completed" ? "✓" : task.status === "in_progress" ? "◐" : "○";
  const cls = task.status === "completed" ? "done" : task.status === "in_progress" ? "active" : "pending";
  let subject = escapeHtml(task.subject);
  if (task.status === "in_progress" && task.activeForm) {
    subject += ` <span class="todo-af">${escapeHtml(task.activeForm)}</span>`;
  }
  const priorityHtml = !terminal && task.priority && ACP_PLAN_PRIORITY_LABELS[task.priority]
    ? `<span class="todo-priority todo-priority--${escapeHtml(task.priority)}" data-tip="${ACP_PLAN_PRIORITY_LABELS[task.priority]}" aria-label="${ACP_PLAN_PRIORITY_LABELS[task.priority]}"></span>`
    : "";
  const blocked = !terminal && Array.isArray(task.blockedBy) && task.blockedBy.length > 0;
  const blockedHtml = blocked
    ? `<span class="todo-blocked" data-tip="被这些任务阻塞">⛔ ${task.blockedBy.map((id) => "#" + id).join(" ")}</span>`
    : "";
  return `<div class="todo-row ${cls}"><span class="todo-glyph">${glyph}</span>${priorityHtml}<span class="todo-subject">${subject}</span>${blockedHtml}</div>`;
}

function activePlanTasks() {
  const rawPlan = state.acpPlan;
  let acpTasks = [];
  if (Array.isArray(rawPlan) && rawPlan.length) {
    if (!state.acpPlanFile || !state.activeFile || state.acpPlanFile === state.activeFile) {
      acpTasks = normalizeAcpPlanEntries(rawPlan);
    }
  } else if (rawPlan && Array.isArray(rawPlan.tasks) && rawPlan.tasks.length) {
    if (!rawPlan.file || !state.activeFile || rawPlan.file === state.activeFile) {
      acpTasks = rawPlan.tasks;
    }
  }
  if (acpTasks.length) return { source: "acp", tasks: acpTasks };
  const todoTasks = state.todo ? state.todo.tasks.filter((task) => task.status !== "deleted") : [];
  return { source: "todo", tasks: todoTasks };
}

function renderTodoPanel() {
  const root = els.todoPanel;
  if (!root) return;
  const { source, tasks } = activePlanTasks();
  if (!tasks.length || (source === "todo" && tasks.every((task) => task.status === "completed"))) {
    root.classList.add("hidden");
    root.replaceChildren();
    return;
  }

  const done = tasks.filter((task) => task.status === "completed").length;
  const pct = Math.round((done / tasks.length) * 100);
  const activeTask = tasks.find((task) => task.status === "in_progress")
    || tasks.find((task) => task.status === "pending")
    || null;
  const allDone = done === tasks.length;
  const collapsed = state.todoCollapsed !== false;
  const titleLabel = source === "acp" ? "计划进度" : "任务";
  const peekText = allDone
    ? "已全部完成"
    : activeTask ? activeTask.subject : "";
  root.classList.remove("hidden");
  root.classList.toggle("collapsed", collapsed);
  root.classList.toggle("is-acp-plan", source === "acp");
  root.classList.toggle("is-complete", allDone);
  root.innerHTML =
    `<button type="button" class="todo-header" aria-expanded="${collapsed ? "false" : "true"}" data-tip="${collapsed ? "展开" : "收起"}${titleLabel}">` +
    '<span class="todo-chevron" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M6 3.5L10.5 8 6 12.5"/></svg></span>' +
    `<span class="todo-title">${titleLabel}</span>` +
    `<span class="todo-progress">${done}/${tasks.length}</span>` +
    (peekText && collapsed ? `<span class="todo-peek">${escapeHtml(peekText)}</span>` : "") +
    `<span class="todo-track" aria-hidden="true"><span class="todo-track-fill" style="width:${pct}%"></span></span>` +
    `<span class="todo-pct">${pct}%</span>` +
    "</button>" +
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
    if (review) {
      const action = cls !== "diff-ctx" ? reviewLineButton(line[0], number, index) : "";
      return `<div class="${cls}">${action}${text}</div>`;
    }
    const sign = line[0] === "+" || line[0] === "-" ? line[0] : " ";
    const body = line[0] === "+" || line[0] === "-" || line[0] === " " ? escapeHtml(line.slice(1)) || " " : text;
    const gutter = `<span class="diff-ln" aria-hidden="true">${number || ""}</span><span class="diff-sign" aria-hidden="true">${sign}</span>`;
    return `<div class="diff-line ${cls}">${gutter}<span class="diff-code">${body}</span></div>`;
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
      el.className = `msg-assistant${block.isTurnFinal ? " turn-final" : ""}${block.isCommentary ? " is-commentary" : ""}`;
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
      el.className = `assistant-actions${block.isLatestTurn ? " is-latest-turn" : ""}`;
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
      const telemetry = formatTurnActionsTelemetry(block);
      if (telemetry) {
        const tipAttr = telemetry.tip ? ` data-tip="${escapeHtml(telemetry.tip)}"` : "";
        el.insertAdjacentHTML("beforeend", `<span class="assistant-actions-meta"${tipAttr}>${escapeHtml(telemetry.text)}</span>`);
      }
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

const CODE_COLLAPSE_LINE_THRESHOLD = 28;
const CODE_COLLAPSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// 仅在检测到 GenUI / Widget 专用围栏开头时才进入对应解析器，普通代码块绝不触发流式全串扫描。
const SPECIAL_FENCE_RE = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:dil|genui|intelligent-ui|widget)\b/i;
const SPECIAL_FENCE_LOOKBACK = 40;

function hasSpecialFenceMarker(text, prevText, prevFlag, streaming) {
  if (!streaming) return SPECIAL_FENCE_RE.test(text);
  if (prevFlag) return true;
  const prevLen = typeof prevText === "string" ? prevText.length : 0;
  if (prevLen && text.startsWith(prevText)) {
    const scanFrom = Math.max(0, prevLen - SPECIAL_FENCE_LOOKBACK);
    const lineStart = scanFrom > 0 ? text.lastIndexOf("\n", scanFrom) : -1;
    return SPECIAL_FENCE_RE.test(lineStart >= 0 ? text.slice(lineStart) : text);
  }
  return SPECIAL_FENCE_RE.test(text);
}

/** 组合回答操作行右侧的紧凑遥测：耗时 · TTFT · tok/s · tokens（悬停看详细成本）。 */
function formatTurnActionsTelemetry(block) {
  if (!block) return null;
  const statsBlock = block.statsBlock && runStatsFolded(block.statsBlock) ? block.statsBlock : null;
  const runMetrics = typeof window !== "undefined" && window.PiRunMetrics ? window.PiRunMetrics : null;
  const hasRunMetrics = !!(runMetrics && typeof runMetrics.getTurnTelemetry === "function");
  const fromMetrics = hasRunMetrics ? runMetrics.getTurnTelemetry(block) : null;
  const answers = Array.isArray(block.answers) ? block.answers : [];
  const lastAnswer = answers.at(-1);
  const lastMetrics = hasRunMetrics && lastAnswer ? runMetrics.getTurnTelemetry(lastAnswer) : null;
  const acpTiming = lastAnswer?.message?.acpTiming || null;

  let durationMs = fromMetrics?.durationMs ?? block.runStats?.durationMs ?? statsBlock?.durationMs ?? lastMetrics?.durationMs ?? lastAnswer?.runStats?.durationMs ?? null;
  if (durationMs == null && statsBlock && statsBlock.startedAt) {
    durationMs = Math.max(0, (statsBlock.endedAt || Date.now()) - statsBlock.startedAt);
  }
  if (durationMs == null && acpTiming?.totalDurationMs > 0) durationMs = acpTiming.totalDurationMs;

  const firstTokenMs = fromMetrics?.firstTokenMs ?? block.runStats?.firstTokenMs ?? statsBlock?.firstTokenMs ?? lastMetrics?.firstTokenMs ?? lastAnswer?.runStats?.firstTokenMs ?? acpTiming?.firstTokenMs ?? null;
  let totalTokens = fromMetrics?.totalTokens ?? block.runStats?.totalTokens ?? statsBlock?.totalTokens ?? lastMetrics?.totalTokens ?? lastAnswer?.runStats?.totalTokens ?? 0;
  let outputTokens = fromMetrics?.outputTokens ?? lastMetrics?.outputTokens ?? 0;
  let inputTokens = fromMetrics?.inputTokens ?? lastMetrics?.inputTokens ?? 0;
  if (!totalTokens) {
    for (const ans of answers) {
      const u = ans?.usage || ans?.message?.usage;
      if (!u || typeof u !== "object") continue;
      inputTokens += Number(u.input) || 0;
      outputTokens += Number(u.output) || 0;
      totalTokens += Number(u.totalTokens ?? u.total) || ((Number(u.input) || 0) + (Number(u.output) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0));
    }
  }
  let tokPerSec = fromMetrics?.tokPerSec ?? block.runStats?.tokPerSec ?? statsBlock?.tokPerSec ?? lastMetrics?.tokPerSec ?? lastAnswer?.runStats?.tokPerSec ?? null;
  if (tokPerSec == null && outputTokens > 0 && durationMs > 250) {
    const decodeMs = firstTokenMs != null && durationMs > firstTokenMs + 150 ? durationMs - firstTokenMs : durationMs;
    if (decodeMs >= 250) tokPerSec = (outputTokens * 1000) / decodeMs;
  }

  const fmtTok = (n) => (runMetrics && typeof runMetrics.formatTokens === "function" ? runMetrics.formatTokens(n) : fmtTokens(n));
  const fmtSpd = (v) => (runMetrics && typeof runMetrics.formatSpeed === "function" ? runMetrics.formatSpeed(v) : String(Math.round(v)));

  const parts = [];
  if (durationMs != null && durationMs > 0) parts.push(fmtDuration(durationMs / 1000));
  if (firstTokenMs != null && firstTokenMs > 0) parts.push(`TTFT ${fmtDuration(firstTokenMs / 1000)}`);
  if (tokPerSec != null && tokPerSec > 0) parts.push(`${fmtSpd(tokPerSec)} tok/s`);
  if (totalTokens > 0) parts.push(`${fmtTok(totalTokens)} tok`);
  const cost = statsBlock?.cost || 0;
  if (cost > 0 && parts.length < 3) parts.push(`$${cost.toFixed(4)}`);
  if (!parts.length) return null;

  const tipParts = [];
  if (inputTokens > 0 || outputTokens > 0) tipParts.push(`输入 ${fmtTok(inputTokens)} · 输出 ${fmtTok(outputTokens)}`);
  if (cost > 0) tipParts.push(`估算费用 $${cost.toFixed(4)}`);
  return { text: parts.join(" · "), tip: tipParts.join(" · ") };
}

/** 只给聊天正文加操作按钮，导出、编辑器和文件预览不受影响。 */
function decorateMarkdown(el, streaming) {
  el.querySelectorAll("pre.code-block:not(.code-block-file)").forEach((pre) => {
    const attrLines = pre.dataset.codeLines || "";
    if (!streaming && pre.dataset.mdDecorated === "done" && pre.dataset.badgeLines === attrLines) return;
    if (streaming && pre.dataset.wrapChecked === "1" && attrLines && pre.dataset.badgeLines === attrLines) return;
    const header = pre.querySelector(":scope > .code-header");
    if (pre.dataset.wrapChecked !== "1") {
      const actions = header?.querySelector(".code-actions");
      if (actions && !actions.querySelector("[data-wrap-code]")) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.wrapCode = "";
        button.dataset.tip = "自动换行";
        button.setAttribute("aria-label", "自动换行");
        button.setAttribute("aria-pressed", "false");
        button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 11h13a3.5 3.5 0 0 1 0 7h-5m3-3-3 3 3 3M4 17h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        actions.insertBefore(button, actions.querySelector("[data-copy]"));
      }
      pre.dataset.wrapChecked = "1";
    }
    const lineCount = Number(attrLines) || (!streaming ? textLineCount(pre.querySelector(":scope > code")?.textContent || "") : 0);
    if (header && lineCount > 0 && !pre.classList.contains("code-block-plain") && pre.dataset.badgeLines !== String(lineCount)) {
      let badge = header.querySelector(".code-lines-badge");
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "code-lines-badge";
        const lang = header.querySelector(".code-language");
        if (lang) lang.after(badge);
        else header.prepend(badge);
      }
      const label = `${lineCount} 行`;
      if (badge.textContent !== label) badge.textContent = label;
      badge.classList.toggle("is-short", lineCount < 20);
      pre.dataset.badgeLines = String(lineCount);
    }
    if (!streaming) {
      if (lineCount > CODE_COLLAPSE_LINE_THRESHOLD && !pre.dataset.collapseBound) {
        pre.dataset.collapseBound = "1";
        pre.classList.add("is-collapsible", "is-collapsed");
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "code-collapse-bar";
        toggle.dataset.collapseCode = "";
        toggle.dataset.lineCount = String(lineCount);
        toggle.setAttribute("aria-expanded", "false");
        toggle.innerHTML = `${CODE_COLLAPSE_ICON}<span>展开全部 ${lineCount} 行</span>`;
        pre.appendChild(toggle);
      }
      pre.dataset.mdDecorated = "done";
    }
  });
  if (!streaming) {
    el.querySelectorAll("a[href][title]").forEach((link) => {
      PiTooltip.setText(link, link.href);
      link.removeAttribute("title");
    });
    window.VisualAnswers?.enhance(el);
  }
  el.querySelectorAll("blockquote").forEach((quote) => {
    if (quote.dataset.quoteCopyBound === "1" || quote.querySelector(":scope > .quote-copy")) {
      quote.dataset.quoteCopyBound = "1";
      return;
    }
    quote.dataset.quoteCopyBound = "1";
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

// --- Codex 风格无边框思考标题与可展开左轨推理抽屉 ---------------------------
// 运行中仅显示单行无边框柔光文字（「思考中 · <提取标题>」或「思考中」+ ≥2s 耗时）；
// 结束后纯问答折成「已思考 Xs ›」，含工具轮次吸收进「已工作 Xs ›」绝不并列重复。
const REASONING_TITLE = "已思考";
const REASONING_SCAN_LIMIT = 4000;
const REASONING_HEADLINE_MAX = 60;

function isAcpThinkingSuppressed() {
  if (typeof isAcpSession === "function") return isAcpSession();
  return state.session?.backend === "antigravity-acp" || state.session?.model?.provider === "antigravity-acp";
}

function formatCodexThinkingDuration(secs) {
  if (typeof formatCodexDuration === "function") return formatCodexDuration(secs);
  if (secs == null || !isFinite(secs) || secs < 0) return "";
  if (secs < 1) return "<1 秒";
  const total = Math.round(secs);
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

function clipReasoningHeadline(raw) {
  const cleaned = String(raw || "")
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= REASONING_HEADLINE_MAX) return cleaned;
  return `${cleaned.slice(0, REASONING_HEADLINE_MAX - 1)}…`;
}

/** Codex 思考标题提取：优先抽取独立的 **加粗标题行**（不误命中行内加粗词），否则退回清洗后的简洁短句（≤60 字）。 */
function extractReasoningHeadline(text, running) {
  const source = String(text == null ? "" : text);
  if (!source.trim()) return "";
  const slice = running ? source.slice(-REASONING_SCAN_LIMIT) : source.slice(0, REASONING_SCAN_LIMIT);
  const boldMatches = [];
  const boldLineRe = /^\s*\*\*([^*\n]{2,120}?)\*\*\s*$/gm;
  let match;
  while ((match = boldLineRe.exec(slice)) !== null) {
    const candidate = clipReasoningHeadline(match[1]);
    if (candidate) boldMatches.push(candidate);
  }
  if (boldMatches.length) {
    return running ? boldMatches[boldMatches.length - 1] : boldMatches[0];
  }
  const lines = slice.split(/\r?\n/);
  if (!running) {
    for (let i = 0; i < lines.length; i++) {
      const cleaned = clipReasoningHeadline(lines[i]);
      if (cleaned) return cleaned;
    }
    return "";
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = clipReasoningHeadline(lines[i]);
    if (cleaned) return cleaned;
  }
  return "";
}

function reasoningSummary(text, running) {
  return extractReasoningHeadline(text, running);
}

function reasoningElapsedSeconds(rec, running) {
  if (!rec || !rec.startedAt) return null;
  const end = running ? Date.now() : (rec.endedAt || Date.now());
  return Math.max(0, (end - rec.startedAt) / 1000);
}

function syncReasoningHeaderTiming(el, rec, running) {
  const titleEl = el.querySelector(".reasoning-title");
  const elapsedEl = el.querySelector(".reasoning-elapsed");
  const sepEl = el.querySelector(".tool-sep");
  const summaryWrap = el.querySelector(".reasoning-summary");
  const summaryEl = el.querySelector(".reasoning-summary-text");
  const secs = reasoningElapsedSeconds(rec, running);
  const headline = rec.headline || "";

  if (running) {
    const title = "思考中";
    if (titleEl) {
      if (titleEl.textContent !== title) titleEl.textContent = title;
      titleEl.classList.add("codex-shimmer");
    }
    const showElapsed = !headline && secs != null && secs >= 2;
    const elapsedText = showElapsed ? formatCodexThinkingDuration(secs) : "";
    if (elapsedEl) {
      elapsedEl.hidden = !showElapsed;
      if (showElapsed && elapsedEl.textContent !== elapsedText) elapsedEl.textContent = elapsedText;
    }
    if (sepEl) sepEl.hidden = !headline && !showElapsed;
    if (summaryWrap) {
      summaryWrap.hidden = !headline;
      summaryWrap.toggleAttribute("data-follow-end", !!headline);
    }
    if (summaryEl) {
      if (summaryEl.textContent !== headline) summaryEl.textContent = headline;
      summaryEl.classList.toggle("codex-shimmer", !!headline);
    }
    return;
  }

  const settledElapsed = secs != null && secs >= 0.05 ? formatCodexThinkingDuration(secs) : "";
  const settledTitle = settledElapsed ? `已思考 ${settledElapsed}` : REASONING_TITLE;
  if (titleEl) {
    if (titleEl.textContent !== settledTitle) titleEl.textContent = settledTitle;
    titleEl.classList.remove("codex-shimmer");
  }
  if (elapsedEl) elapsedEl.hidden = true;
  if (sepEl) sepEl.hidden = true;
  if (summaryWrap) {
    summaryWrap.hidden = true;
    summaryWrap.removeAttribute("data-follow-end");
  }
  if (summaryEl) summaryEl.classList.remove("codex-shimmer");
}

/** 供 tool-activity 的统一计时器调用：仅更新运行中思考行的耗时数字，零 DOM 重建。 */
function tickLiveReasoningTimers() {
  for (const block of state.blocks || []) {
    if (!block || block.kind !== "assistant" || !block.streaming || !Array.isArray(block.partEls)) continue;
    for (const rec of block.partEls) {
      if (rec && rec.type === "thinking" && rec.running && rec.el) {
        syncReasoningHeaderTiming(rec.el, rec, true);
      }
    }
  }
}

function renderReasoningBodyContent(body, rec, running) {
  const text = String(rec.text || "");
  if (running) {
    body.classList.remove("md");
    let streamEl = rec.streamTextEl;
    if (!streamEl || streamEl.parentNode !== body) {
      body.replaceChildren();
      streamEl = document.createElement("div");
      streamEl.className = "reasoning-stream-text";
      rec.streamTextNode = document.createTextNode("");
      streamEl.appendChild(rec.streamTextNode);
      body.appendChild(streamEl);
      rec.streamTextEl = streamEl;
      rec.streamedText = "";
    }
    if (rec.streamedText && text.startsWith(rec.streamedText)) {
      const delta = text.slice(rec.streamedText.length);
      if (delta) rec.streamTextNode.appendData(delta);
    } else if (rec.streamTextNode.data !== text) {
      rec.streamTextNode.data = text;
    }
    rec.streamedText = text;
    rec.renderedMarkdown = null;
    if (!rec.scrollRaf) {
      rec.scrollRaf = requestAnimationFrame(() => {
        rec.scrollRaf = 0;
        if (body.isConnected && !body.hidden) {
          const dist = body.scrollHeight - body.scrollTop - body.clientHeight;
          if (dist < 48) body.scrollTop = body.scrollHeight;
        }
      });
    }
    return;
  }
  rec.streamTextEl = null;
  rec.streamTextNode = null;
  rec.streamedText = "";
  if (rec.renderedMarkdown !== text) {
    body.classList.add("md");
    body.innerHTML = text.trim() ? Markdown.renderCached(text) : "";
    rec.renderedMarkdown = text;
  }
}

function applyReasoningExpanded(el, rec) {
  const expanded = rec.expanded === true;
  const header = el.querySelector(".reasoning-header");
  const body = el.querySelector(".reasoning-body");
  header.setAttribute("aria-expanded", expanded ? "true" : "false");
  el.classList.toggle("expanded", expanded);
  body.hidden = !expanded;
  if (expanded) {
    renderReasoningBodyContent(body, rec, !!rec.running);
  } else {
    body.replaceChildren();
    rec.streamTextEl = null;
    rec.streamTextNode = null;
    rec.streamedText = "";
    rec.renderedMarkdown = null;
  }
}

function updateReasoningRow(el, rec, text, running, block = null) {
  const wasRunning = rec.running === true;
  const isRunning = running === true;
  if (isRunning && !rec.startedAt) rec.startedAt = Date.now();
  if (wasRunning && !isRunning && !rec.endedAt) rec.endedAt = Date.now();
  if (isRunning) rec.endedAt = null;
  rec.text = text;
  rec.headline = extractReasoningHeadline(text, isRunning);
  if (block) block.reasoningHeadline = rec.headline;
  el.classList.toggle("st-running", isRunning);
  syncReasoningHeaderTiming(el, rec, isRunning);
  if (rec.expanded) {
    const body = el.querySelector(".reasoning-body");
    if (body) renderReasoningBodyContent(body, rec, isRunning);
  }
}

function createReasoningRow(rec) {
  const el = document.createElement("div");
  el.className = "reasoning-row";
  el.innerHTML =
    '<button type="button" class="reasoning-header tool-item-header" aria-expanded="false">' +
      `<span class="reasoning-title">${REASONING_TITLE}</span>` +
      '<span class="tool-sep" hidden aria-hidden="true"></span>' +
      '<span class="reasoning-elapsed" hidden></span>' +
      '<span class="reasoning-summary" hidden><span class="reasoning-summary-text"></span></span>' +
      `<span class="reasoning-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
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
  if (isAcpThinkingSuppressed() && (!state.runPhase || state.runPhase === "thinking")) {
    return "处理中";
  }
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

  // 收集本消息自带的结构化 source part 与轮次登记来源（流式期按计数/引用缓存，避免每帧重复合并注册）
  const rawSourceKey = `${content.length}|${block.message?.sources?.length || 0}|${block.sources?.length || 0}|${block.streaming ? 1 : 0}`;
  let effectiveSources = block._cachedEffectiveSources || [];
  let sourceSig = block._cachedSourceSig || "";
  if (!block.streaming || block._cachedSourceKey !== rawSourceKey) {
    const messageSources = [];
    for (const part of content) {
      if (part && part.type === "source") messageSources.push(part);
    }
    if (Array.isArray(block.message?.sources)) messageSources.push(...block.message.sources);
    if (Array.isArray(block.sources)) messageSources.push(...block.sources);
    effectiveSources = window.PiChatSources
      ? PiChatSources.mergeSourceList(messageSources)
      : messageSources;
    if (window.PiChatSources && effectiveSources.length) {
      PiChatSources.sessionRegistry.register(effectiveSources);
    }
    sourceSig = effectiveSources.map((s) => s.sourceId).join(",");
    block._cachedEffectiveSources = effectiveSources;
    block._cachedSourceSig = sourceSig;
    block._cachedSourceKey = rawSourceKey;
  }

  const visible = content.filter((p) =>
    p && (
      p.type === "text" ||
      (p.type === "image" && chatImagePayload(p)) ||
      p.type === "widget" ||
      (p.type === "thinking" && !p.redacted && String(p.thinking || "").trim())
    )
  );
  const visibleTexts = assistantPartTexts(visible);
  const fileContext = visible.length === 1 && visible[0].type === "text"
    ? visibleTexts[0]
    : visibleTexts.filter((_, i) => visible[i].type === "text").join("\n");
  bodyEl.classList.remove("short-reply");
  const hasMedia = visible.some((p) => p.type === "widget" || p.type === "image");
  const hasThinking = visible.some((p) => p.type === "thinking");
  bodyEl.parentElement.classList.toggle("assistant-without-prose", !fileContext.trim() && !hasMedia && !["error", "aborted"].includes(block.stopReason));
  bodyEl.parentElement.classList.toggle("assistant-has-thinking", hasThinking);
  bodyEl.parentElement.classList.toggle("is-streaming", !!block.streaming);
  bodyEl.parentElement.classList.toggle("is-commentary", !!block.isCommentary);
  if (fileContext.trim() || hasThinking || hasMedia) {
    bodyEl.parentElement.classList.remove("is-pending-turn");
  }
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
    // 思考：只更新单行无边框标题（运行中柔光摘要），正文按需展开；
    // 若该轮已折叠进「已工作 Xs」或被吸收进活动批次，终态不再重复堆叠「已思考」。
    if (part.type === "thinking") {
      const text = visibleTexts[i];
      const running = !!block.streaming && i === visible.length - 1;
      rec.empty = !text.trim();
      const showDetails = typeof transcriptPolicy === "function" ? transcriptPolicy().showToolDetails : false;
      const absorbedIntoWork = !running && (!!block.absorbedIntoActivity || (!!block.absorbReasoning && !showDetails)) && !rec.expanded;
      rec.el.hidden = rec.empty || absorbedIntoWork;
      if (rec.rendered !== text || rec.running !== running) {
        rec.rendered = text;
        rec.running = running;
        updateReasoningRow(rec.el, rec, text, running, block);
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
    // 流式期间采用 O(Δ) 专用围栏检查，仅检测到 dil/genui/intelligent-ui/widget 时才进入对应解析器，普通代码块零额外全串扫描。
    const text = visibleTexts[i];
    const streaming = !!block.streaming;
    const changed = rec.rendered !== text;
    const sourcesChanged = rec.sourceSig !== sourceSig;
    if (changed || rec.renderedStreaming !== streaming || sourcesChanged) {
      rec.empty = !text.trim();
      rec.hasSpecialFence = hasSpecialFenceMarker(text, rec.rendered, !!rec.hasSpecialFence, streaming);
      const decorateWithSources = (container) => {
        decorateMarkdown(container, streaming);
        if (window.PiChatSources && effectiveSources.length) {
          PiChatSources.decorateCitations(container, effectiveSources);
        }
      };
      const maybeSpecialFence = !!rec.hasSpecialFence;
      const liveGenui = maybeSpecialFence && window.GenUI && GenUI.renderPart(rec, text, { streaming, message: block.message, partIndex: i, decorate: decorateWithSources });
      const liveWidget = !liveGenui && maybeSpecialFence && window.PiChatWidgets && PiChatWidgets.renderPart(rec, text, { streaming, decorate: decorateWithSources });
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
    // 流式尾段还可能变为代码、链接等富文本，回复结束后只解析一次文件引用（优先走批量 IPC 合并）。
    if (!block.streaming && !rec.chipsResolved) {
      if (typeof window.scheduleBatchedFileChips === "function") {
        window.scheduleBatchedFileChips(rec.el, fileContext);
      } else {
        processFileChips(rec.el, { sourceText: fileContext });
      }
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

  // 流式占位符：还没有可见内容（文本或思考行）时显示单行无边框柔光状态
  const anyContent = visible.some((p, i) => block.partEls[i] && block.partEls[i].empty === false);
  if (!anyContent && block.streaming) {
    if (!block.phEl) {
      block.phEl = document.createElement("span");
      block.phEl.className = "streaming-thought codex-shimmer";
      block.phEl.innerHTML = '<span class="streaming-thought-label"></span>';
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
