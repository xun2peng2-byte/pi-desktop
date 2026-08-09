"use strict";

// Session review drawer. It is a second view over existing chat blocks and todo
// snapshots, so opening it never changes the persisted conversation format.

const SESSION_INSPECTOR_STORAGE_KEY = "piDesktop.sessionInspectorOpen";
let sessionInspectorRenderTimer = null;

function latestTurnFilesBlock() {
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    if (state.blocks[i].kind === "turnFiles") return state.blocks[i];
  }
  return null;
}

function inspectorTasks() {
  return state.todo && Array.isArray(state.todo.tasks)
    ? state.todo.tasks.filter((task) => task.status !== "deleted")
    : [];
}

function inspectorActivityItems() {
  const items = [];
  for (const block of state.blocks) {
    if (block.kind !== "activity") continue;
    for (const item of block.items || []) items.push(item);
  }
  return items.slice(-16).reverse();
}

function inspectorData() {
  const filesBlock = latestTurnFilesBlock();
  return {
    filesBlock,
    files: filesBlock && Array.isArray(filesBlock.files) ? filesBlock.files : [],
    tasks: inspectorTasks(),
    activity: inspectorActivityItems(),
  };
}

function inspectorTabHtml(id, label, count) {
  const selected = state.inspectorTab === id;
  return `<button type="button" class="session-inspector-tab${selected ? " active" : ""}" ` +
    `data-inspector-tab="${id}" role="tab" aria-selected="${selected ? "true" : "false"}">` +
    `<span>${label}</span><span class="session-inspector-tab-count">${count}</span></button>`;
}

function renderInspectorTabs(data) {
  els.sessionInspectorTabs.innerHTML =
    inspectorTabHtml("files", "变更", data.files.length) +
    inspectorTabHtml("todo", "任务", data.tasks.length) +
    inspectorTabHtml("activity", "活动", data.activity.length);
}

function inspectorEmptyHtml(title, detail) {
  return `<div class="session-inspector-empty"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3z"/><path d="M5.5 8h5"/></svg>` +
    `<div class="session-inspector-empty-title">${escapeHtml(title)}</div>` +
    `<div class="session-inspector-empty-detail">${escapeHtml(detail)}</div></div>`;
}

function renderInspectorFiles(data) {
  const files = data.files;
  if (!files.length) {
    return inspectorEmptyHtml("本轮没有文件变更", "完成一次代码修改后，变更会集中显示在这里。");
  }
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const rows = files.map((file, index) => {
    const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
    const expanded = state.inspectorExpandedFile === index;
    const detail = expanded ? `<div class="session-inspector-file-detail">${turnFileDetailHtml(file)}</div>` : "";
    return `<div class="session-inspector-file${expanded ? " expanded" : ""}">` +
      `<button type="button" class="session-inspector-file-row" data-inspector-file="${index}" aria-expanded="${expanded ? "true" : "false"}">` +
      `<span class="session-inspector-file-status ${escapeHtml(file.status || "modified")}" title="${status.label}">${status.glyph}</span>` +
      `<span class="session-inspector-file-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>` +
      `<span class="session-inspector-file-stats"><span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span></span>` +
      `<span class="session-inspector-file-chevron">${TOOL_DISCLOSURE_ICON}</span></button>` +
      detail + "</div>";
  }).join("");
  return `<div class="session-inspector-summary">` +
    `<span>${files.length} 个文件</span>` +
    `<span class="session-inspector-summary-stats"><span class="add">+${totals.add}</span><span class="del">-${totals.del}</span></span>` +
    `<button type="button" class="session-inspector-git" data-inspector-action="git">在 Git 中审阅</button></div>` +
    `<div class="session-inspector-files">${rows}</div>`;
}

function renderInspectorTodo(data) {
  if (!data.tasks.length) {
    return inspectorEmptyHtml("当前没有任务", "任务建立后会随着工具结果实时更新。");
  }
  const done = data.tasks.filter((task) => task.status === "completed").length;
  return `<div class="session-inspector-summary"><span>${done}/${data.tasks.length} 已完成</span>` +
    `<span class="session-inspector-progress"><i style="width:${Math.round(done / data.tasks.length * 100)}%"></i></span></div>` +
    `<div class="session-inspector-todo">${data.tasks.map(todoRowHtml).join("")}</div>`;
}

function inspectorActivityStatus(item) {
  if (item.status === "running" || item.status === "waiting") return { cls: "running", text: "进行中" };
  if (item.status === "error") return { cls: "error", text: "失败" };
  return { cls: "done", text: "完成" };
}

function renderInspectorActivity(data) {
  if (!data.activity.length) {
    return inspectorEmptyHtml("还没有执行活动", "读取、搜索、编辑和命令执行会显示在这里。");
  }
  const rows = data.activity.map((item) => {
    const status = inspectorActivityStatus(item);
    const key = isTodoTool(item.name) ? todoKeyArg(item.args) : toolKeyArg(item.args, item.name);
    const label = TOOL_LABELS[item.name] || item.name || "工具";
    return `<div class="session-inspector-activity-row">` +
      `<span class="session-inspector-activity-status ${status.cls}" title="${status.text}"></span>` +
      `<span class="session-inspector-activity-copy"><b>${escapeHtml(label)}</b>` +
      (key ? `<span title="${escapeHtml(key)}">${escapeHtml(key)}</span>` : "") +
      `</span><span class="session-inspector-activity-state">${status.text}</span></div>`;
  }).join("");
  return `<div class="session-inspector-summary"><span>最近 ${data.activity.length} 项操作</span></div>` +
    `<div class="session-inspector-activity">${rows}</div>`;
}

function updateInspectorBadge(data) {
  const openTasks = data.tasks.filter((task) => task.status !== "completed").length;
  const value = data.files.length || openTasks;
  els.inspectorBadge.hidden = !value;
  els.inspectorBadge.textContent = value > 99 ? "99+" : String(value || "");
  els.btnInspector.title = state.inspectorOpen ? "关闭会话审阅栏" : "打开会话审阅栏";
  els.btnInspector.setAttribute("aria-label", els.btnInspector.title);
}

function renderSessionInspector() {
  if (!els.sessionInspector) return;
  const data = inspectorData();
  renderInspectorTabs(data);
  if (state.inspectorTab === "todo") els.sessionInspectorBody.innerHTML = renderInspectorTodo(data);
  else if (state.inspectorTab === "activity") els.sessionInspectorBody.innerHTML = renderInspectorActivity(data);
  else els.sessionInspectorBody.innerHTML = renderInspectorFiles(data);
  updateInspectorBadge(data);
}

function scheduleSessionInspectorRender() {
  if (sessionInspectorRenderTimer) return;
  sessionInspectorRenderTimer = setTimeout(() => {
    sessionInspectorRenderTimer = null;
    renderSessionInspector();
  }, 40);
}

function setSessionInspectorOpen(open, save = true) {
  state.inspectorOpen = !!open;
  els.sessionInspector.hidden = !state.inspectorOpen;
  els.sessionWorkspace.classList.toggle("inspector-open", state.inspectorOpen);
  els.btnInspector.classList.toggle("active", state.inspectorOpen);
  els.btnInspector.setAttribute("aria-expanded", state.inspectorOpen ? "true" : "false");
  document.documentElement.dataset.inspectorOpen = state.inspectorOpen ? "true" : "false";
  if (state.inspectorOpen && window.innerWidth <= 1050 && typeof setSidebarCollapsed === "function") {
    setSidebarCollapsed(true, false);
  }
  if (save) {
    try { localStorage.setItem(SESSION_INSPECTOR_STORAGE_KEY, state.inspectorOpen ? "1" : "0"); } catch { /* ignore */ }
  }
  renderSessionInspector();
}

els.btnInspector.addEventListener("click", () => setSessionInspectorOpen(!state.inspectorOpen));
els.sessionInspectorClose.addEventListener("click", () => setSessionInspectorOpen(false));
els.sessionInspectorTabs.addEventListener("click", (event) => {
  const button = event.target.closest("[data-inspector-tab]");
  if (!button) return;
  state.inspectorTab = button.dataset.inspectorTab;
  state.inspectorExpandedFile = null;
  renderSessionInspector();
});
els.sessionInspectorBody.addEventListener("click", async (event) => {
  const gitButton = event.target.closest('[data-inspector-action="git"]');
  if (gitButton) {
    if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(state.cwd || null);
    return;
  }
  const fileButton = event.target.closest("[data-inspector-file]");
  if (!fileButton) return;
  const index = Number(fileButton.dataset.inspectorFile);
  state.inspectorExpandedFile = state.inspectorExpandedFile === index ? null : index;
  renderSessionInspector();
});

let inspectorResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(inspectorResizeTimer);
  inspectorResizeTimer = setTimeout(() => {
    if (window.innerWidth <= 1050 && state.inspectorOpen && !state.sidebarCollapsed && typeof setSidebarCollapsed === "function") {
      setSidebarCollapsed(true, false);
    }
  }, 80);
});

(function initSessionInspector() {
  let saved = null;
  try { saved = localStorage.getItem(SESSION_INSPECTOR_STORAGE_KEY); } catch { /* ignore */ }
  const open = saved == null ? window.innerWidth >= 1280 : saved === "1";
  setSessionInspectorOpen(open, false);
})();
