"use strict";

// Session review drawer. Files come from the live Git worktree; tasks and
// activity reuse chat snapshots, so opening it never changes conversation data.

const SESSION_INSPECTOR_STORAGE_KEY = "piDesktop.sessionInspectorOpen";
const SESSION_INSPECTOR_POLL_MS = 1200;
let sessionInspectorRenderTimer = null;
let inspectorWorkspaceRefreshTimer = null;
let inspectorWorkspaceInFlight = false;
let inspectorWorkspacePending = false;
const inspectorWorkspace = {
  cwd: null,
  files: [],
  loading: false,
  error: "",
  notRepo: false,
};

function inspectorTasks() {
  return state.todo && Array.isArray(state.todo.tasks)
    ? state.todo.tasks.filter((task) => task.status !== "deleted")
    : [];
}

function inspectorActivityItems() {
  const items = [];
  for (let blockIndex = state.blocks.length - 1; blockIndex >= 0 && items.length < 16; blockIndex--) {
    const block = state.blocks[blockIndex];
    if (block.kind !== "activity") continue;
    for (let itemIndex = (block.items || []).length - 1; itemIndex >= 0 && items.length < 16; itemIndex--) {
      items.push(block.items[itemIndex]);
    }
  }
  return items;
}

function inspectorData() {
  const workspaceCurrent = inspectorWorkspace.cwd === state.cwd;
  return {
    files: workspaceCurrent ? inspectorWorkspace.files : [],
    filesLoading: !!state.cwd && (!workspaceCurrent || inspectorWorkspace.loading),
    filesError: workspaceCurrent ? inspectorWorkspace.error : "",
    notRepo: workspaceCurrent && inspectorWorkspace.notRepo,
    tasks: inspectorTasks(),
    activity: inspectorActivityItems(),
  };
}

function mergeInspectorWorkspaceFiles(files) {
  const previous = new Map(inspectorWorkspace.files.map((file) => [file.path, file]));
  return files.map((file) => {
    const old = previous.get(file.path);
    return {
      ...file,
      diffs: old && Array.isArray(old.diffs) ? old.diffs : [],
      diffLoading: !!(old && old.diffLoading),
      diffError: old && old.diffError || "",
    };
  });
}

function inspectorWorkspaceKey(files) {
  return JSON.stringify(files.map((file) => [
    file.path, file.status, !!file.untracked, file.add || 0, file.del || 0, !!file.statsKnown,
  ]));
}

async function refreshInspectorWorkspace() {
  if (inspectorWorkspaceInFlight) {
    inspectorWorkspacePending = true;
    return;
  }
  const cwd = state.cwd;
  if (!cwd) {
    Object.assign(inspectorWorkspace, { cwd: null, files: [], loading: false, error: "", notRepo: false });
    renderSessionInspector();
    return;
  }
  inspectorWorkspaceInFlight = true;
  if (inspectorWorkspace.cwd !== cwd) {
    Object.assign(inspectorWorkspace, { cwd, files: [], loading: true, error: "", notRepo: false });
    state.inspectorExpandedFile = null;
    renderSessionInspector();
  }
  try {
    const result = await api.gitWorkspaceChanges(cwd);
    if (cwd !== state.cwd) return;
    let shouldRender = true;
    if (!result || !result.ok) {
      Object.assign(inspectorWorkspace, {
        cwd,
        files: [],
        loading: false,
        error: result && result.error || "无法读取工作区变更",
        notRepo: !!(result && result.notRepo),
      });
    } else {
      const files = Array.isArray(result.files) ? result.files : [];
      const workspaceChanged = inspectorWorkspaceKey(files) !== inspectorWorkspaceKey(inspectorWorkspace.files);
      shouldRender = workspaceChanged || inspectorWorkspace.loading || !!inspectorWorkspace.error || inspectorWorkspace.notRepo;
      Object.assign(inspectorWorkspace, {
        cwd,
        files: workspaceChanged ? mergeInspectorWorkspaceFiles(files) : inspectorWorkspace.files,
        loading: false,
        error: "",
        notRepo: false,
      });
      if (state.inspectorExpandedFile) refreshInspectorFileDiff(state.inspectorExpandedFile);
    }
    if (shouldRender) renderSessionInspector();
  } catch (error) {
    if (cwd === state.cwd) {
      Object.assign(inspectorWorkspace, {
        cwd,
        files: [],
        loading: false,
        error: String(error && error.message ? error.message : error),
        notRepo: false,
      });
      renderSessionInspector();
    }
  } finally {
    inspectorWorkspaceInFlight = false;
    if (inspectorWorkspacePending) {
      inspectorWorkspacePending = false;
      scheduleInspectorWorkspaceRefresh(0);
    }
  }
}

function scheduleInspectorWorkspaceRefresh(delay = 80) {
  if (!state.inspectorOpen || document.visibilityState === "hidden") return;
  clearTimeout(inspectorWorkspaceRefreshTimer);
  inspectorWorkspaceRefreshTimer = setTimeout(() => {
    inspectorWorkspaceRefreshTimer = null;
    refreshInspectorWorkspace();
  }, delay);
}

async function refreshInspectorFileDiff(filePath) {
  const cwd = state.cwd;
  const file = inspectorWorkspace.cwd === cwd
    ? inspectorWorkspace.files.find((item) => item.path === filePath)
    : null;
  if (!file || file.diffLoading) return;
  file.diffLoading = true;
  file.diffError = "";
  renderSessionInspector();
  try {
    const result = await api.gitWorkspaceDiff(cwd, { file: file.path, untracked: file.untracked });
    const current = inspectorWorkspace.cwd === cwd
      ? inspectorWorkspace.files.find((item) => item.path === filePath)
      : null;
    if (!current) return;
    current.diffLoading = false;
    current.diffs = result && result.ok && result.diff ? [result.diff] : [];
    current.diffError = result && !result.ok ? result.error || "无法读取差异" : "";
    renderSessionInspector();
  } catch (error) {
    const current = inspectorWorkspace.files.find((item) => item.path === filePath);
    if (!current || inspectorWorkspace.cwd !== cwd) return;
    current.diffLoading = false;
    current.diffError = String(error && error.message ? error.message : error);
    renderSessionInspector();
  }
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
  if (data.filesLoading) return inspectorEmptyHtml("正在读取变更", "");
  if (data.notRepo) return inspectorEmptyHtml("当前项目不是 Git 仓库", "");
  if (data.filesError) return inspectorEmptyHtml("无法读取工作区变更", data.filesError);
  if (!files.length) {
    return inspectorEmptyHtml("工作区没有未提交变更", "");
  }
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const hasStats = files.some((file) => file.statsKnown);
  const rows = files.map((file, index) => {
    const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
    const expanded = state.inspectorExpandedFile === file.path;
    const detailHtml = file.diffLoading && !file.diffs.length
      ? '<div class="turn-file-detail-empty">正在读取差异…</div>'
      : file.diffError
        ? `<div class="turn-file-detail-empty">${escapeHtml(file.diffError)}</div>`
        : turnFileDetailHtml(file);
    const detail = expanded ? `<div class="session-inspector-file-detail">${detailHtml}</div>` : "";
    const stats = file.statsKnown
      ? `<span class="session-inspector-file-stats"><span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span></span>`
      : "";
    return `<div class="session-inspector-file${expanded ? " expanded" : ""}">` +
      `<button type="button" class="session-inspector-file-row" data-inspector-file="${index}" aria-expanded="${expanded ? "true" : "false"}">` +
      `<span class="session-inspector-file-status ${escapeHtml(file.status || "modified")}" title="${status.label}">${status.glyph}</span>` +
      `<span class="session-inspector-file-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>` +
      stats +
      `<span class="session-inspector-file-chevron">${TOOL_DISCLOSURE_ICON}</span></button>` +
      detail + "</div>";
  }).join("");
  return `<div class="session-inspector-summary">` +
    `<span>${files.length} 个文件</span>` +
    (hasStats ? `<span class="session-inspector-summary-stats"><span class="add">+${totals.add}</span><span class="del">-${totals.del}</span></span>` : "") +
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
  if (!state.inspectorOpen) {
    const files = inspectorWorkspace.cwd === state.cwd ? inspectorWorkspace.files : [];
    updateInspectorBadge({ files, tasks: inspectorTasks() });
    return;
  }
  const data = inspectorData();
  renderInspectorTabs(data);
  if (state.inspectorTab === "todo") els.sessionInspectorBody.innerHTML = renderInspectorTodo(data);
  else if (state.inspectorTab === "activity") els.sessionInspectorBody.innerHTML = renderInspectorActivity(data);
  else els.sessionInspectorBody.innerHTML = renderInspectorFiles(data);
  updateInspectorBadge(data);
}

function scheduleSessionInspectorRender() {
  if (!sessionInspectorRenderTimer) {
    sessionInspectorRenderTimer = setTimeout(() => {
      sessionInspectorRenderTimer = null;
      renderSessionInspector();
    }, 40);
  }
  scheduleInspectorWorkspaceRefresh();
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
  if (!state.inspectorOpen && inspectorWorkspaceRefreshTimer) {
    clearTimeout(inspectorWorkspaceRefreshTimer);
    inspectorWorkspaceRefreshTimer = null;
  }
  renderSessionInspector();
  if (state.inspectorOpen) scheduleInspectorWorkspaceRefresh(0);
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
  const file = inspectorData().files[index];
  if (!file) return;
  state.inspectorExpandedFile = state.inspectorExpandedFile === file.path ? null : file.path;
  renderSessionInspector();
  if (state.inspectorExpandedFile) refreshInspectorFileDiff(file.path);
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
  setInterval(() => {
    if (state.inspectorOpen && document.visibilityState !== "hidden") refreshInspectorWorkspace();
  }, SESSION_INSPECTOR_POLL_MS);
})();

window.addEventListener("focus", () => scheduleInspectorWorkspaceRefresh(0));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") scheduleInspectorWorkspaceRefresh(0);
});
