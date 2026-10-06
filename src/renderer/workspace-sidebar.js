"use strict";

// ---------------------------------------------------------------------------
// 侧边栏：项目 + 会话
// ---------------------------------------------------------------------------

let projectPrepareTimer = null;
let projectPrepareTarget = null;
let projectDragCwd = null;
const expandedProjectCwds = new Set();
const expandedProjectSessionCwds = new Set();
const RECENT_SESSION_LIMIT = 20;
const PROJECT_SESSION_LIMIT = 5;

const PROJECT_PIN_ICON =
  '<svg viewBox="0 0 16 16"><path d="M9.6 2.2l4.2 4.2-1.1 1.1-1.7-.4-2.3 2.3.4 1.7-1.1 1.1-4.2-4.2 1.1-1.1 1.7.4 2.3-2.3-.4-1.7z" stroke-linejoin="round"/><path d="M5.2 10.8L2.4 13.6" stroke-linecap="round"/></svg>';

const PROJECT_CHAT_ICON =
  '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/><path d="M8 5v3M6.5 6.5h3" stroke-linecap="round"/></svg>';
const PROJECT_EXPAND_ICON =
  '<svg class="project-expand-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function scheduleProjectPrepare(cwd) {
  clearTimeout(projectPrepareTimer);
  projectPrepareTarget = cwd;
  projectPrepareTimer = setTimeout(() => {
    projectPrepareTimer = null;
    api.prepareProject(cwd).catch(() => {});
  }, 80);
}

function cancelProjectPrepare(cwd) {
  if (projectPrepareTarget !== cwd) return;
  if (projectPrepareTimer) {
    clearTimeout(projectPrepareTimer);
    projectPrepareTimer = null;
  } else {
    api.cancelPrepareProject(cwd).catch(() => {});
  }
  projectPrepareTarget = null;
}

function projectItemEl(p, { running = false, phase = null, pinned = false, expanded = false } = {}) {
  const el = document.createElement("div");
  el.className =
    "project-item" +
    (pinned ? " pinned" : "") +
    (p === state.cwd || (window.Worktrees && Worktrees.projectOf(state.cwd) === p) ? " active" : "") +
    (running ? " running" : "") +
    (expanded ? " expanded" : "");
  el.dataset.cwd = p;
  el.dataset.expanded = expanded ? "true" : "false";
  el.setAttribute("aria-expanded", expanded ? "true" : "false");
  el.dataset.pinned = pinned ? "true" : "false";
  el.draggable = true;
  el.innerHTML =
    PROJECT_EXPAND_ICON +
    `<svg class="project-icon" viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>` +
    `<span class="project-name" data-tip="${escapeHtml(p)}">${escapeHtml(projectName(p))}</span>` +
    (running ? `<span class="project-run-phase" data-tip="${escapeHtml(runPhaseLabel(phase))}">${escapeHtml(runPhaseLabel(phase))}</span><span class="run-spin project-run" data-tip="${escapeHtml(runPhaseLabel(phase))}"></span>` : "") +
    `<div class="project-actions">` +
      `<button class="project-new-session" data-tip="在此项目中新建会话" aria-label="在此项目中新建会话">${PROJECT_CHAT_ICON}</button>` +
      `<button class="project-pin" data-tip="${pinned ? "取消固定" : "固定项目"}">${PROJECT_PIN_ICON}</button>` +
      `<button class="project-del" data-tip="移除项目">${ICON_X_SM}</button>` +
      `</div>`;
  el.addEventListener("click", () => {
    if (expandedProjectCwds.has(p)) expandedProjectCwds.delete(p);
    else expandedProjectCwds.add(p);
    renderProjects();
    if (p !== state.cwd || state.projectConnecting) switchProject(p);
  });
  el.addEventListener("pointerenter", () => scheduleProjectPrepare(p));
  el.addEventListener("pointerleave", () => cancelProjectPrepare(p));
  el.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest(".project-actions")) {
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
  el.querySelector(".project-new-session").addEventListener("click", async (e) => {
    e.stopPropagation();
    await createProjectSession(p);
  });
  el.querySelector(".project-pin").addEventListener("click", async (e) => {
    e.stopPropagation();
    await toggleProjectPinned(p);
  });
  el.querySelector(".project-del").addEventListener("click", async (e) => {
    e.stopPropagation();
    await removeProject(p);
  });
  return el;
}

function sessionMatchesFilter(session, filter) {
  if (!filter) return true;
  return [session.title, session.name]
    .some((value) => String(value || "").toLowerCase().includes(filter));
}

// Project sessions live below their project; Recent is reserved for sessions
// that do not have a default project location.
function isRecentUnscopedSession(session) {
  return !session || !session.cwd || isEmptyProjectCwd(session.cwd);
}

function sessionsForProject(cwd) {
  const filter = state.sessionFilter.toLowerCase();
  // 工作树里的会话挂在原项目下面
  return state.sessions.filter((session) =>
    (session.cwd === cwd || (window.Worktrees && Worktrees.projectOf(session.cwd) === cwd)) &&
    !state.pinned.has(session.file) &&
    sessionMatchesFilter(session, filter)
  );
}

function renderProjectSessions(cwd) {
  const container = document.createElement("div");
  container.className = "project-sessions";
  container.dataset.cwd = cwd;
  const sessions = sessionsForProject(cwd);
  if (!sessions.length) {
    container.innerHTML = '<div class="project-session-empty">暂无会话</div>';
    return container;
  }
  const expanded = expandedProjectSessionCwds.has(cwd);
  const visibleSessions = expanded ? sessions : sessions.slice(0, PROJECT_SESSION_LIMIT);
  for (const session of visibleSessions) {
    container.appendChild(sessionItemEl(session, { placement: `project:${cwd}` }));
  }
  if (sessions.length > PROJECT_SESSION_LIMIT) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "project-session-more" + (expanded ? " expanded" : "");
    more.setAttribute("aria-expanded", expanded ? "true" : "false");
    more.innerHTML =
      `<span>${expanded ? "收起" : `展开显示（${sessions.length - PROJECT_SESSION_LIMIT}）`}</span>` +
      PROJECT_EXPAND_ICON;
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      if (expanded) expandedProjectSessionCwds.delete(cwd);
      else expandedProjectSessionCwds.add(cwd);
      renderProjects();
    });
    container.appendChild(more);
  }
  return container;
}

function renderProjectGroup(cwd, options) {
  const group = document.createElement("div");
  group.className = "project-group";
  group.dataset.cwd = cwd;
  group.appendChild(projectItemEl(cwd, options));
  if (options.expanded) group.appendChild(renderProjectSessions(cwd));
  return group;
}

function renderProjects() {
  // 工作树里运行的会话算在原项目头上
  const ownerOf = (cwd) => (window.Worktrees && Worktrees.projectOf(cwd)) || cwd;
  const runningCwds = new Set([...state.runningSessions.values()].map(ownerOf));
  const latestRuns = new Map();
  for (const run of state.runDetails.values()) {
    const owner = ownerOf(run.cwd);
    const current = latestRuns.get(owner);
    if (!current || (run.startedAt || 0) > (current.startedAt || 0)) latestRuns.set(owner, run);
  }
  const filter = state.projectFilter.trim().toLowerCase();
  const matches = (cwd) => {
    const value = String(cwd || "").toLowerCase();
    return !filter || projectName(cwd).toLowerCase().includes(filter) || value.includes(filter);
  };
  const phaseForCwd = (cwd) => latestRuns.get(cwd)?.phase;
  els.projectList.innerHTML = "";
  for (const p of state.projects.filter(matches)) {
    els.projectList.appendChild(renderProjectGroup(p, {
      running: runningCwds.has(p),
      phase: phaseForCwd(p),
      pinned: state.pinnedProjects.has(p),
      expanded: expandedProjectCwds.has(p),
    }));
  }
  // 一个项目都没有时，搜索框没有意义：隐藏它并直接给出添加入口。
  const noProjects = !state.projects.length;
  els.projectFilter.closest(".session-filter-wrap").hidden = noProjects && !filter;
  if (noProjects && !filter) {
    els.projectList.innerHTML =
      '<div class="side-empty side-empty-cta">' +
      '<span>添加一个项目文件夹，会话与 Git、终端都会以它为工作目录。</span>' +
      '<button class="btn side-empty-action" type="button" data-action="add-project">' +
      '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>添加项目</button></div>';
  } else if (!els.projectList.children.length) {
    els.projectList.innerHTML = `<div class="side-empty">没有匹配的项目</div>`;
  }
  if (typeof refreshContextReferencePopup === "function") refreshContextReferencePopup();
}

// --- 项目右键菜单：新建会话 / Git / IDE / 终端 / 文件管理器 / 复制路径 / 移除 ---

const PROJ_MENU_SVGS = {
  chat: PROJECT_CHAT_ICON,
  git:
    '<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>',
  code:
    '<svg viewBox="0 0 16 16"><path d="M6 4.5L2.5 8 6 11.5M10 4.5L13.5 8 10 11.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  terminal:
    '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6.5l2 2-2 2M8.5 10.5H11" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  folder:
    '<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>',
  copy:
    '<svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.3a1.2 1.2 0 00-1.2-1.2H3.7a1.2 1.2 0 00-1.2 1.2v5.6a1.2 1.2 0 001.2 1.2h.3" stroke-linejoin="round"/></svg>',
  pin: PROJECT_PIN_ICON,
  trash:
    '<svg viewBox="0 0 16 16"><path d="M2.5 4h11M6.5 4V2.8a.8.8 0 01.8-.8h1.4a.8.8 0 01.8.8V4M4 4l.6 8.2a1.5 1.5 0 001.5 1.3h3.8a1.5 1.5 0 001.5-1.3L12 4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

let projectMenuEl = null;
let projectMenuSeq = 0;
let openersCachePromise = null;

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
  const isPinned = state.pinnedProjects.has(p);

  const items = [
    { act: "new-session", label: "新建会话", icon: PROJ_MENU_SVGS.chat },
    { act: "new-worktree-session", label: "在新工作树中新建会话", icon: PROJ_MENU_SVGS.git },
    { act: "open-git", label: "打开 Git 窗口", icon: PROJ_MENU_SVGS.git },
    { act: "pin", label: isPinned ? "取消固定" : "固定项目", icon: PROJ_MENU_SVGS.pin },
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
      await createProjectSession(p);
    } else if (act === "new-worktree-session") {
      if (window.Worktrees) await Worktrees.createSession(p);
    } else if (act === "open-git") {
      if (window.WorkspaceTabs) window.WorkspaceTabs.openGitTab(p);
      else if (window.GitPanel) window.GitPanel.openContext(p);
    } else if (act === "pin") {
      await toggleProjectPinned(p);
    } else if (act === "reveal") {
      api.showItem(p);
    } else if (act === "copy-path") {
      await copyText(p, "已复制绝对路径");
    } else if (act === "copy-name") {
      await copyText(projectName(p), "已复制项目名");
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

async function reloadProjects(render = true) {
  const next = await api.getProjectState();
  applyProjectState(next);
  if (render) renderProjects();
}

function applyProjectState(next) {
  if (!next || !Array.isArray(next.projects) || !Array.isArray(next.pinnedProjects)) return false;
  state.projects = next.projects;
  state.pinnedProjects = new Set(next.pinnedProjects);
  for (const cwd of expandedProjectCwds) {
    if (!state.projects.includes(cwd)) expandedProjectCwds.delete(cwd);
  }
  for (const cwd of expandedProjectSessionCwds) {
    if (!state.projects.includes(cwd)) expandedProjectSessionCwds.delete(cwd);
  }
  return true;
}

async function toggleProjectPinned(p) {
  const next = await api.setProjectPinned(p, !state.pinnedProjects.has(p));
  if (applyProjectState(next)) renderProjects();
}

async function moveProject(srcCwd, targetCwd, before) {
  const previous = state.projects.slice();
  const projects = state.projects.filter((project) => project !== srcCwd);
  let index = targetCwd ? projects.indexOf(targetCwd) : projects.length;
  if (index < 0) index = projects.length;
  else if (!before) index += 1;
  projects.splice(index, 0, srcCwd);
  const pinned = projects.filter((project) => state.pinnedProjects.has(project));
  state.projects = [...pinned, ...projects.filter((project) => !state.pinnedProjects.has(project))];
  renderProjects();
  try {
    const next = await api.reorderProjects(state.projects);
    if (!applyProjectState(next)) throw new Error("项目排序响应无效");
    renderProjects();
  } catch (error) {
    state.projects = previous;
    renderProjects();
    toast(`项目排序失败：${String(error && error.message ? error.message : error)}`, "error");
  }
}

function clearProjectDropMarks() {
  els.projectList.classList.remove("drop-end");
  els.projectList
    .querySelectorAll(".project-item.drop-before,.project-item.drop-after")
    .forEach((item) => item.classList.remove("drop-before", "drop-after"));
}

function endProjectDrag() {
  projectDragCwd = null;
  clearProjectDropMarks();
  els.projectList.querySelectorAll(".project-item.dragging").forEach((item) => item.classList.remove("dragging"));
}

function projectItemForTarget(target) {
  const direct = target.closest(".project-item");
  if (direct) return direct;
  const group = target.closest(".project-group");
  return group ? group.querySelector(":scope > .project-item") : null;
}

els.projectList.addEventListener("dragstart", (event) => {
  const item = event.target.closest(".project-item");
  if (!item || event.target.closest(".project-actions")) {
    event.preventDefault();
    return;
  }
  projectDragCwd = item.dataset.cwd;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", projectDragCwd);
  }
  requestAnimationFrame(() => item.classList.add("dragging"));
});

els.projectList.addEventListener("dragover", (event) => {
  if (!projectDragCwd) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  clearProjectDropMarks();
  const over = projectItemForTarget(event.target);
  if (!over || over.dataset.cwd === projectDragCwd) {
    if (!over) els.projectList.classList.add("drop-end");
    return;
  }
  const rect = over.getBoundingClientRect();
  over.classList.add(event.clientY < rect.top + rect.height / 2 ? "drop-before" : "drop-after");
});

els.projectList.addEventListener("drop", (event) => {
  if (!projectDragCwd) return;
  event.preventDefault();
  const srcCwd = projectDragCwd;
  const over = projectItemForTarget(event.target);
  if (over && over.dataset.cwd === srcCwd) {
    endProjectDrag();
    return;
  }
  let targetCwd = null;
  let before = false;
  if (over) {
    const rect = over.getBoundingClientRect();
    targetCwd = over.dataset.cwd;
    before = event.clientY < rect.top + rect.height / 2;
  }
  endProjectDrag();
  moveProject(srcCwd, targetCwd, before);
});

els.projectList.addEventListener("dragend", endProjectDrag);

async function switchProject(p) {
  if (p === state.cwd && !state.projectConnecting) return true;
  // 项目导航先在本地立即生效；目标频道在后台连接，发送时会等待它就绪。
  return connectTo(p);
}

async function createProjectSession(p) {
  if (!(await switchProject(p))) return false;
  return beginNewSession();
}

async function removeProject(p) {
  state.projects = await api.removeProject(p);
  state.pinnedProjects.delete(p);
  expandedProjectCwds.delete(p);
  expandedProjectSessionCwds.delete(p);
  if (p === state.cwd && state.projects.length) {
    await connectTo(state.projects[0]);
    return;
  }
  renderProjects();
}

async function pickAndAddProject(switchTo = switchProject) {
  const folder = await api.pickFolder();
  if (!folder) return;
  state.projects = await api.addProject(folder);
  renderProjects();
  await switchTo(folder);
}

els.btnAddProject.addEventListener("click", () => {
  pickAndAddProject().catch((error) => toast(`打开项目失败：${error.message}`, "error"));
});
els.projectList.addEventListener("click", (event) => {
  if (event.target.closest('[data-action="add-project"]')) els.btnAddProject.click();
});

// --- 会话列表 ---

let sessionHistoryPrepareTimer = null;
function scheduleSessionHistoryPrepare(file) {
  clearTimeout(sessionHistoryPrepareTimer);
  sessionHistoryPrepareTimer = setTimeout(() => {
    api.prepareSessionHistory(file).catch(() => {});
  }, 80);
}

function formatSessionFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (!size) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function sessionNeedsAttention(file) {
  return !!(window.WorkspaceTabs && WorkspaceTabs.isDone && WorkspaceTabs.isDone(file));
}

// --- Keyed 复用：签名不变的会话直接复用 DOM，避免 __pool_status__ 每次阶段变化全量重建 ---
const sessionItemCache = new Map(); // placement + file -> { file, el, sig }

function sessionItemSig(session, { showProject, currentFile, pinned, running, phase, needsAttention }) {
  return [
    session.file === currentFile,
    pinned,
    running,
    phase || null,
    needsAttention,
    !!showProject,
    session.title || "",
    session.kernel || "",
    session.mtime || 0,
    session.size || 0,
  ].join("\u0001");
}

const SESSION_KERNEL_LABELS = Object.freeze({ codex: "Codex", dsh: "DSH" });

/** 外部内核会话的徽标：pi 是默认内核，不加噪声。 */
function sessionKernelBadge(kernel) {
  const label = SESSION_KERNEL_LABELS[kernel];
  return label
    ? `<span class="session-kernel" data-tip="该会话由 ${label} 内核运行">${label}</span>`
    : "";
}

function buildSessionItemEl(session, opts) {
  const showProject = !!(opts && opts.showProject);
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const running = state.runningSessions.has(session.file);
  const run = state.runDetails.get(session.file);
  const phase = run && runPhaseLabel(run.phase);
  const waiting = running && run && run.phase === "waiting";
  const needsAttention = !running && sessionNeedsAttention(session.file);
  const el = document.createElement("div");
  el.className = "session-item" + (session.file === currentFile ? " active" : "") + (pinned ? " pinned" : "") +
    (needsAttention ? " needs-attention" : "");
  const projHtml =
    showProject && session.cwd
      ? `<span class="session-proj" data-tip="${escapeHtml(projectLocationLabel(session.cwd))}">${escapeHtml(projectName(session.cwd))}</span>`
      : "";
  if (running) el.classList.add(waiting ? "waiting" : "running");
  const size = formatSessionFileSize(session.size);
  const kernelBadge = sessionKernelBadge(session.kernel);
  const worktree = !showProject && window.Worktrees ? Worktrees.forCwd(session.cwd) : null;
  const worktreeBadge = worktree
    ? `<span class="session-kernel session-worktree" data-tip="${escapeHtml(`在工作树 ${worktree.branch} 中`)}">⎇ ${escapeHtml(worktree.name)}</span>`
    : "";
  const absTime = session.mtime ? new Date(session.mtime).toLocaleString("zh-CN", { hour12: false }) : "";
  const timeHtml = `<span data-mtime="${session.mtime || 0}"${absTime ? ` data-tip="${escapeHtml(absTime)}"` : ""}>${fmtTime(session.mtime)}</span>`;
  const stateMeta = running
    ? `<span class="session-state ${waiting ? "waiting" : "running"}">${waiting ? "待你确认" : escapeHtml(phase || "运行中")}</span>`
    : needsAttention
      ? '<span class="session-state attention">待查看</span>'
      : "";
  el.innerHTML =
    `<div class="session-main">` +
    `<div class="session-title-row"><div class="session-title" data-tip="${escapeHtml(session.title)}">${escapeHtml(session.title)}</div>` +
    (waiting ? `<span class="session-attention waiting" data-tip="等待你确认"></span>` : running ? `<span class="session-live" data-tip="正在运行"></span>` : "") +
    (needsAttention ? `<span class="session-attention" data-tip="已完成，待查看"></span>` : "") +
    `</div>` +
    `<div class="session-meta">${kernelBadge}${worktreeBadge}${projHtml}${stateMeta}${timeHtml}${size ? `<span>${size}</span>` : ""}</div>` +
    `</div><div class="session-actions">` +
    `<button class="session-pin" data-tip="${pinned ? "取消置顶" : "置顶"}"><svg viewBox="0 0 16 16"><path d="M10.2 2.2l3.6 3.6-1.3.5-2 2-.2 2.4-1 1L6.6 9 3.9 11.7l-.7-.7L5.9 8.3 3.2 5.6l1-1 2.4-.2 2-2 .5-1.3z" stroke-linejoin="round"/></svg></button>` +
    `<button class="session-del" data-tip="删除会话">${ICON_X_SM}</button>` +
    `</div>`;
  el.addEventListener("click", () => {
    // 标签页模式：打开/激活对应会话标签；无标签管理器时退化为单视图切换
    if (window.WorkspaceTabs) WorkspaceTabs.openSession(session.file);
    else switchToSession(session.file);
  });
  el.addEventListener("pointerenter", () => scheduleSessionHistoryPrepare(session.file));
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

/** keyed 入口：签名（选中/置顶/运行阶段/标题等）未变时复用旧元素，监听器随之保留 */
function sessionItemEl(session, opts) {
  const showProject = !!(opts && opts.showProject);
  const placement = (opts && opts.placement) || (showProject ? "pinned" : "recent");
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const running = state.runningSessions.has(session.file);
  const run = state.runDetails.get(session.file);
  const phase = run && runPhaseLabel(run.phase);
  const needsAttention = !running && sessionNeedsAttention(session.file);
  const sig = sessionItemSig(session, { showProject, currentFile, pinned, running, phase, needsAttention });
  const cacheKey = `${placement}\u0000${session.file}`;
  const cached = sessionItemCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.el;
  const el = buildSessionItemEl(session, opts);
  sessionItemCache.set(cacheKey, { file: session.file, el, sig });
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
  // 会话已不在数据集中：缓存条目一并清理，防泄漏
  const liveFiles = new Set(state.sessions.map((s) => s.file));
  for (const [key, cached] of sessionItemCache) {
    if (!liveFiles.has(cached.file)) sessionItemCache.delete(key);
  }
  const filter = state.sessionFilter.toLowerCase();
  const allItems = state.sessions.filter((s) => {
    if (state.pinned.has(s.file)) return false; // 置顶会话统一在顶部置顶区
    return isRecentUnscopedSession(s) && sessionMatchesFilter(s, filter);
  });

  els.sessionList.innerHTML = "";
  const frag = document.createDocumentFragment();
  const appendStatusGroup = (label, sessions, cls, opts) => {
    if (!sessions.length) return;
    const head = document.createElement("div");
    head.className = `session-group-head session-status-group ${cls}`;
    head.innerHTML = `<span>${label}</span><span class="session-group-count">${sessions.length}</span>`;
    frag.appendChild(head);
    for (const session of sessions) frag.appendChild(sessionItemEl(session, opts));
  };
  // 运行中分组跨项目展示：运行会话必须随时可达，不受「最近=无项目」限制
  const runningItems = state.sessions.filter((s) =>
    !state.pinned.has(s.file) && state.runningSessions.has(s.file) && sessionMatchesFilter(s, filter)
  );
  const attentionItems = allItems.filter((session) => !state.runningSessions.has(session.file) && sessionNeedsAttention(session.file));
  // 只看运行中 / 待查看：隐藏按日期分组的普通会话
  const recentVisible = state.sessionActiveOnly
    ? []
    : allItems
        .filter((session) => !state.runningSessions.has(session.file) && !sessionNeedsAttention(session.file))
        .slice(0, RECENT_SESSION_LIMIT);
  appendStatusGroup("运行中", runningItems, "running", { showProject: true, placement: "running" });
  appendStatusGroup("待查看", attentionItems, "attention");
  let lastGroup = null;
  for (const s of recentVisible) {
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
  if (state.sessionFilter.trim()) {
    const excludeFiles = new Set([...runningItems, ...attentionItems, ...recentVisible].map((s) => s.file));
    for (const s of state.sessions.filter((s) => state.pinned.has(s.file))) excludeFiles.add(s.file);
    renderContentMatchGroup(frag, excludeFiles);
  }
  els.sessionList.appendChild(frag);

  const visibleCount = new Set([...runningItems, ...attentionItems, ...recentVisible].map((session) => session.file)).size;
  if (!visibleCount) {
    const label = state.sessionActiveOnly ? "暂无运行中或待查看会话" : "暂无最近会话";
    els.sessionList.innerHTML = `<div class="side-empty">${label}</div>`;
  }
  els.sessionFilter.closest(".session-filter-wrap").hidden = !state.sessions.length && !state.sessionFilter.trim();
  const projectRunningCount = [...state.runningSessions.values()].filter((cwd) => cwd === state.cwd).length;
  const totalRunningCount = state.runningSessions.size;
  const attentionCount = attentionItems.length;
  els.sidebarFooter.textContent =
    `共 ${visibleCount} 个会话` + (attentionCount ? ` · ${attentionCount} 个待查看` : "") +
    `\n运行中：当前项目 ${projectRunningCount} · 全部 ${totalRunningCount}`;
  renderProjects();
  if (window.WorkspaceTabs) WorkspaceTabs.render(); // 标签标题 / 运行标记随列表刷新
}

function applyRunningSessions(running) {
  const items = running
    .filter((item) => item && item.file)
    .map((item) => ({
      file: item.file,
      cwd: item.cwd || "",
      phase: item.phase || null,
      startedAt: Number.isFinite(item.startedAt) ? item.startedAt : null,
    }));
  const next = new Map(items.map((item) => [item.file, item.cwd]));
  const details = new Map(items.map((item) => [item.file, item]));
  if (next.size === state.runningSessions.size && details.size === state.runDetails.size) {
    let unchanged = true;
    for (const [file, cwd] of next) {
      const old = state.runDetails.get(file);
      const current = details.get(file);
      if (state.runningSessions.get(file) !== cwd || !old || old.phase !== current.phase || old.startedAt !== current.startedAt) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return false;
  }
  state.runningSessions = next;
  state.runDetails = details;
  for (const file of state.runStarts.keys()) {
    if (!next.has(file)) state.runStarts.delete(file);
  }
  for (const item of items) {
    if (item.startedAt) state.runStarts.set(item.file, item.startedAt);
  }
  const activeRun = state.activeFile && details.get(state.activeFile);
  if (activeRun && typeof setRunPhase === "function") setRunPhase(activeRun.phase, { startedAt: activeRun.startedAt });
  else if (state.activeFile && typeof setRunPhase === "function" && !next.has(state.activeFile)) setRunPhase(null);
  return true;
}

/** 启动/切换项目后拉取一次运行状态（之后由主进程推送增量更新） */
async function refreshPoolStatus(render = true) {
  const running = await api.poolStatus();
  if (!Array.isArray(running)) return;
  const changed = applyRunningSessions(running);
  if (render && changed) {
    renderSessionList();
  }
}

function pickSessionAfterDelete(sessions, deletedFile, cwd) {
  const remaining = sessions.filter((session) => session.file !== deletedFile);
  return remaining.find((session) => session.cwd === cwd) || remaining[0] || null;
}

async function deleteSession(session) {
  if (!session || !session.file || String(session.file).startsWith("ephemeral-")) {
    toast("会话还未保存", "warning");
    return;
  }
  const file = session.file;
  const isCurrent = state.activeFile === file || (state.session && state.session.sessionFile === file);
  const running = state.runningSessions.has(file);
  const title = session.title || "未命名会话";
  const ok = await confirmDialog({
    title: "删除会话",
    message: running
      ? `「${title}」正在运行，确定停止并删除吗？会话文件将移入回收站。`
      : `确定删除「${title}」吗？会话文件将移入回收站。`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  const res = await api.deleteSession(file);
  if (!res || !res.ok) {
    toast((res && res.error) || "删除失败", "error");
    return;
  }
  pendingStubs.delete(file);
  state.sessions = state.sessions.filter((item) => item.file !== file);
  state.runningSessions.delete(file);
  state.runDetails.delete(file);
  state.runStarts.delete(file);
  if (state.pinned.has(file)) {
    const list = await api.setSessionPinned(file, false);
    if (Array.isArray(list)) state.pinned = new Set(list);
  }
  if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(file, { activateNext: !isCurrent, force: true });
  renderSessionList();
  toast("会话已删除", "info", 2500);
  if (!isCurrent) return;
  const next = pickSessionAfterDelete(state.sessions, file, state.cwd);
  if (next) {
    if (window.WorkspaceTabs) WorkspaceTabs.openSession(next.file);
    else await switchToSession(next.file);
    return;
  }
  await beginNewSession();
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

/** 离开当前会话前快照：之后据此判断是否需要「空会话自动清理」
 *  ignorePending=true 时忽略未发送附件/识图等待（用户主动关闭标签 = 放弃会话）。 */
function snapshotActiveSession({ ignorePending = false } = {}) {
  return {
    file: state.activeFile,
    empty:
      !state.isStreaming &&
      (state.activeMsgCount || 0) === 0 &&
      !state.runningSessions.has(state.activeFile) &&
      // 识图等待中消息尚未发出：切走不能当空会话清理，否则会话连同队列消息一起消失
      (ignorePending || !(state.pendingVisionBlocks || []).length) &&
      // 已附加图片/文件但尚未发送：切走不能当空会话清理，否则新会话连同附件一起消失
      (ignorePending || !(state.pendingAttachments || []).length),
  };
}

let forceCleanupFile = null; // 用户主动关闭标签的会话：切换落地后按「无 pending」判定空会话

/** 关闭会话标签后记录：该会话若未发过消息，切换落地时强制清理（附件/识图等待不算内容）。 */
function onSessionTabClosed(file) {
  forceCleanupFile = typeof file === "string" && file ? file : null;
}

/** 关闭最后一个会话标签（工作区已空，无切换目标）：立即按空会话清理（附件/识图等待不算内容）。 */
async function cleanupSessionNow(file) {
  if (typeof file !== "string" || !file || file.startsWith("ephemeral-")) return;
  if (file !== state.activeFile) return;
  const prev = snapshotActiveSession({ ignorePending: true });
  if (prev.file !== file || !prev.empty) return;
  await cleanupEmptySession(prev, { force: true });
}

/** 空会话（没发过任何消息）离开后自动删除：清占位条目/列表项，磁盘文件由主进程复核后删除
 *  force=true 用于用户主动关闭标签且无切换目标：允许清理当前活动会话。 */
async function cleanupEmptySession(prev, { force = false } = {}) {
  try {
    if (!prev || !prev.empty || !prev.file || prev.file.startsWith("ephemeral-")) return;
    if (!force && prev.file === state.activeFile) return; // 断线重连等场景：仍是当前会话
    pendingStubs.delete(prev.file);
    if (state.sessions.some((s) => s.file === prev.file)) {
      state.sessions = state.sessions.filter((s) => s.file !== prev.file);
      renderSessionList();
    }
    // 会话已清理：属于它的识图预渲染块一并丢弃（识别完成后的回调会因 stillPending=false 跳过）
    if (state.pendingVisionBlocks) {
      state.pendingVisionBlocks = state.pendingVisionBlocks.filter((b) => b.__file !== prev.file);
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

async function fetchSessionSnapshot() {
  const res = await api.listSessions();
  if (!res || !res.ok) return false;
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
  if (typeof refreshContextReferencePopup === "function") refreshContextReferencePopup();
  return true;
}

let sessionsRefreshPromise = null;
async function refreshSessions(render = true) {
  if (!sessionsRefreshPromise) {
    const operation = fetchSessionSnapshot();
    const tracked = operation.finally(() => {
      if (sessionsRefreshPromise === tracked) sessionsRefreshPromise = null;
    });
    sessionsRefreshPromise = tracked;
  }
  const changed = await sessionsRefreshPromise;
  if (changed && render) renderSessionList();
}

let sessionsTimer = null;
function refreshSessionsDebounced() {
  clearTimeout(sessionsTimer);
  sessionsTimer = setTimeout(refreshSessions, 1200);
}

// --- 项目栏折叠 / 只看运行中·待查看 ---

function setProjectsCollapsed(collapsed) {
  state.projectsCollapsed = !!collapsed;
  const section = els.projectList.closest(".projects-section");
  if (section) section.classList.toggle("collapsed", state.projectsCollapsed);
  if (els.btnToggleProjects) {
    els.btnToggleProjects.classList.toggle("active", state.projectsCollapsed);
    els.btnToggleProjects.dataset.tip = state.projectsCollapsed ? "展开项目栏" : "折叠项目栏";
  }
  try {
    localStorage.setItem("pi.projectsCollapsed", state.projectsCollapsed ? "1" : "0");
  } catch { /* 忽略持久化失败 */ }
}

function setSessionActiveOnly(on) {
  state.sessionActiveOnly = !!on;
  if (els.btnActiveSessions) {
    els.btnActiveSessions.classList.toggle("active", state.sessionActiveOnly);
    els.btnActiveSessions.dataset.tip = state.sessionActiveOnly ? "显示全部会话" : "只看运行中 / 待查看";
  }
  renderSessionList();
}

if (els.btnToggleProjects) {
  els.btnToggleProjects.addEventListener("click", () => setProjectsCollapsed(!state.projectsCollapsed));
}
if (els.btnActiveSessions) {
  els.btnActiveSessions.addEventListener("click", () => setSessionActiveOnly(!state.sessionActiveOnly));
}
try {
  if (localStorage.getItem("pi.projectsCollapsed") === "1") setProjectsCollapsed(true);
} catch { /* 忽略持久化失败 */ }

els.sessionFilter.addEventListener("input", () => {
  state.sessionFilter = els.sessionFilter.value;
  scheduleSessionContentSearch();
  renderSessionList();
});

// --- 全文搜索：过滤词 >= 2 个字符时搜会话正文，结果追加在标题匹配下方 ----------

let contentSearchSeq = 0;
let contentSearchTimer = null;

function scheduleSessionContentSearch() {
  clearTimeout(contentSearchTimer);
  const query = state.sessionFilter.trim();
  if (query.length < 2) {
    contentSearchSeq++;
    state.sessionSearchMatches = [];
    return;
  }
  contentSearchTimer = setTimeout(async () => {
    const seq = ++contentSearchSeq;
    const res = await api.searchSessions(query).catch(() => null);
    if (seq !== contentSearchSeq || query !== state.sessionFilter.trim()) return;
    state.sessionSearchMatches = res && res.ok ? res.matches || [] : [];
    renderSessionList();
  }, 350);
}

function highlightQueryInSnippet(snippet, query) {
  const escaped = escapeHtml(snippet);
  const q = escapeHtml(query.trim());
  if (!q) return escaped;
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return escaped.replace(re, (m) => `<mark>${m}</mark>`);
}

function renderContentMatchGroup(frag, excludeFiles) {
  const matches = (state.sessionSearchMatches || []).filter((m) => !excludeFiles.has(m.file));
  if (!matches.length) return;
  const head = document.createElement("div");
  head.className = "session-group-head session-search-group";
  head.innerHTML = `<span>内容匹配</span><span class="session-group-count">${matches.length}</span>`;
  frag.appendChild(head);
  const query = state.sessionFilter.trim();
  for (const match of matches) {
    const el = document.createElement("div");
    el.className = "session-item session-search-hit";
    const absTime = match.mtime ? new Date(match.mtime).toLocaleString("zh-CN", { hour12: false }) : "";
    el.innerHTML =
      `<div class="session-main">` +
      `<div class="session-title-row"><div class="session-title" data-tip="${escapeHtml(match.title || "")}">${escapeHtml(match.title || "未命名会话")}</div></div>` +
      `<div class="session-search-snippet">${highlightQueryInSnippet(match.snippet || "", query)}</div>` +
      `<div class="session-meta">${match.cwd ? `<span class="session-proj">${escapeHtml(projectName(match.cwd))}</span>` : ""}` +
      `<span${absTime ? ` data-tip="${escapeHtml(absTime)}"` : ""}>${fmtTime(match.mtime)}</span>` +
      `${match.count > 1 ? `<span>${match.count >= 99 ? "99+" : match.count} 处</span>` : ""}</div>` +
      `</div>`;
    el.addEventListener("click", () => {
      if (window.WorkspaceTabs) WorkspaceTabs.openSession(match.file);
      else switchToSession(match.file);
      // 等会话切换落地后打开会话内查找并带入搜索词
      let waited = 0;
      const timer = setInterval(() => {
        waited += 200;
        if (state.activeFile === match.file && !state.sessionPreparing && !state.projectConnecting) {
          clearInterval(timer);
          if (window.ChatFind) ChatFind.open({ query });
        } else if (waited >= 8000) clearInterval(timer);
      }, 200);
    });
    frag.appendChild(el);
  }
}

els.projectFilter.addEventListener("input", () => {
  state.projectFilter = els.projectFilter.value;
  renderProjects();
});

let sessionPrepareSeq = 0;
let sessionPreparePromise = null;
let pendingNewSessionFile = null;
let pendingNewSessionPrev = null;

/** 项目/会话导航取代了乐观新会话；返回新建前的真实会话快照供调用方清理。 */
function invalidatePendingNewSession() {
  if (!state.sessionPreparing && !pendingNewSessionFile) return null;
  sessionPrepareSeq++;
  const file = pendingNewSessionFile;
  const prev = pendingNewSessionPrev;
  state.sessionPreparing = false;
  pendingNewSessionFile = null;
  pendingNewSessionPrev = null;
  sessionPreparePromise = null;
  if (file && window.WorkspaceTabs) WorkspaceTabs.cancelPendingSession(file);
  return prev;
}

function beginNewSession() {
  if (sessionPreparePromise) {
    els.input.focus();
    return sessionPreparePromise;
  }
  const operation = (async () => {
    // 断连残留态（某次连接失败后 connected=false）下点击新建不得静默吞掉：
    // 先重连当前项目再建乐观态（connectTo 会作废旧乐观态，所以重连必须在 seq 分配之前）。
    if (!(await ensureProjectReady())) {
      if (state.projectConnecting) return false;
      const target = state.cwd;
      if (!target || !(await connectTo(target))) return false; // connectTo 失败已 toast
    }
    const seq = ++sessionPrepareSeq;
    const cwd = state.cwd;
    const file = `ephemeral-ui-new-${seq}`;
    const prev = snapshotActiveSession();
    pendingNewSessionFile = file;
    pendingNewSessionPrev = prev;
    renderPendingNewSession(file);

    const failPending = (message) => {
      if (seq === sessionPrepareSeq && pendingNewSessionFile === file) {
        state.sessionPreparing = false;
        pendingNewSessionFile = null;
        pendingNewSessionPrev = null;
        if (window.WorkspaceTabs) WorkspaceTabs.cancelPendingSession(file);
      }
      if (message) toast(message, "error");
      return false;
    };
    if (seq !== sessionPrepareSeq || cwd !== state.cwd) return failPending();
    let res;
    try {
      res = await api.newSession();
    } catch (error) {
      res = { ok: false, error: String(error && error.message ? error.message : error) };
    }
    if (seq !== sessionPrepareSeq || cwd !== state.cwd || pendingNewSessionFile !== file) return false;
    if (!res || !res.ok || res.cancelled) {
      failPending(!res || !res.cancelled ? (res && res.error) || "新建会话失败" : null);
      // 主进程可能已经完成了部分切换，后台重新聚合一次当前项目以恢复一致状态。
      connectTo(cwd);
      return false;
    }
    try {
      state.sessionPreparing = false;
      pendingNewSessionFile = null;
      pendingNewSessionPrev = null;
      applyConnectData(res.bundle);
    } catch (error) {
      failPending(String(error && error.message ? error.message : error));
      connectTo(cwd);
      return false;
    }
    cleanupEmptySession(prev); // 被替换掉的空会话自动删除
    refreshSessions();
    return true;
  })();
  sessionPreparePromise = operation;
  operation.finally(() => {
    if (sessionPreparePromise === operation) sessionPreparePromise = null;
  });
  return operation;
}

/** 从工作区操作创建指定项目的独立 AI 会话，并通过正常输入链路自动发送任务。 */
async function startAgentTask({ cwd, prompt } = {}) {
  const targetCwd = String(cwd || "").trim();
  const task = String(prompt || "").trim();
  if (!targetCwd) throw new Error("AI 任务缺少项目目录");
  if (!task) throw new Error("AI 任务内容为空");
  if (targetCwd !== state.cwd && !(await switchProject(targetCwd))) {
    throw new Error(`无法切换到项目：${targetCwd}`);
  }
  if (!(await beginNewSession())) throw new Error("无法创建 AI 处理会话");
  els.input.value = task;
  els.input.dispatchEvent(new Event("input", { bubbles: true }));
  const sent = await sendCurrentInput();
  if (sent === false) throw new Error("AI 任务发送失败，任务已保留在发送队列中");
  return true;
}

function createUnscopedSession() {
  if (!state.emptyProjectCwd) return Promise.resolve(false);
  if (state.cwd === state.emptyProjectCwd && !state.projectConnecting) return beginNewSession();
  return createProjectSession(state.emptyProjectCwd);
}

els.btnNewSession.addEventListener("click", () => {
  // 兜底：新建链路任何未预期拒绝都必须落 toast，不能静默（Ctrl+N / 空态按钮都经此入口）。
  createUnscopedSession().catch((error) => toast(String(error && error.message ? error.message : error), "error"));
});

let sessionSwitching = false;
let sessionSwitchPromise = null;

/** 索引页的历史元数据（去掉 messages，与 bundle history 同形）。 */
function pageHistoryMeta(page) {
  return {
    cursor: page.cursor || 0,
    hasMore: !!page.hasMore,
    total: page.total || 0,
    remaining: page.remaining || 0,
    partialStart: !!page.partialStart,
    partialEnd: !!page.partialEnd,
  };
}

/**
 * 后到达的索引首屏比当前视图更新（条目更多）时，原地升级会话内容。
 * 覆盖场景：switchSession 命中了运行完成前的旧 bundle 快照并先落地，
 * 索引页随后才到。仅在同会话、已 settled 时升级；流式中的会话由实时事件接管。
 */
function adoptFreshHistoryPage(file, page) {
  if (!page || state.activeFile !== file || state.isStreaming || state.projectConnecting) return false;
  const currentTotal = state.history && Number.isFinite(state.history.total) ? state.history.total : 0;
  if (!Number.isFinite(page.total) || page.total <= currentTotal) return false;
  state.activeMsgCount = page.total;
  state.history = { ...pageHistoryMeta(page), loading: false };
  resetTurnNavigator();
  buildBlocksFromMessages(page.messages || [], { ...state.history, isStreaming: false });
  rebuildChat();
  scrollToBottom(true);
  if (typeof finalizeSettledTurnPresentation === "function") finalizeSettledTurnPresentation();
  return true;
}

/** 通知中心「一键跳转」：后台会话可能属于另一个项目，先切项目再打开标签。 */
async function openSessionFromNotification(file) {
  if (!file) return false;
  const listed = state.sessions.find((session) => session.file === file);
  if (listed && listed.cwd && listed.cwd !== state.cwd) {
    try {
      await connectTo(listed.cwd);
    } catch {
      return false; // 项目切换失败已 toast，跳转放弃
    }
  }
  if (window.WorkspaceTabs) {
    WorkspaceTabs.openSession(file);
    return true;
  }
  return switchToSession(file);
}

/** 切换到指定会话；返回是否成功（已在该会话也算成功） */
async function switchToSession(file) {
  if (state.activeFile === file && !state.projectConnecting) return true;
  // 连续点击标签时排队到当前切换完成；返回失败会被标签层当作失效会话并删除。
  if (sessionSwitching && sessionSwitchPromise) {
    return sessionSwitchPromise.then(() => switchToSession(file));
  }
  sessionSwitching = true;
  let resolveSessionSwitch;
  const switchDone = new Promise((resolve) => { resolveSessionSwitch = resolve; });
  sessionSwitchPromise = switchDone;
  let operation = null;
  let completed = false;
  let renderedHistoryPage = null;
  let latestHistoryPage = null; // 本次切换收到的最新索引首屏（可能晚于 bundle 到达）
  try {
    const interruptedPrev = invalidatePendingNewSession();
    if (!(await ensureProjectReady())) return false;
    // 用户刚关闭了当前活动会话的标签 → 该会话即使有未发送附件/识图等待也算空会话
    const closeForced = forceCleanupFile != null && forceCleanupFile === state.activeFile;
    forceCleanupFile = null;
    const prev = interruptedPrev || snapshotActiveSession(closeForced ? { ignorePending: true } : {});
    // 索引首屏先显示；Pi 频道继续在后台恢复，发送动作由 sessionPreparing 等待就绪。
    state.sessionPreparing = true;
    showChatLoading("正在加载会话…");
    const listed = state.sessions.find((session) => session.file === file);
    api.loadInitialHistory(file).then((response) => {
      if (!response || !response.ok) return;
      latestHistoryPage = response.page;
      if (completed) {
        // switchSession 已先返回并落地：索引页更新则直接升级视图，
        // 旧 bundle 快照不得覆盖刚完成的回答（是否接管由 adopt 内的状态守卫判定）。
        adoptFreshHistoryPage(file, response.page);
        return;
      }
      if (sessionPreparePromise !== operation) return;
      const optimisticSession = {
        ...(state.session || {}),
        sessionFile: file,
        sessionName: (listed && listed.name) || null,
        kernel: (listed && listed.kernel) || null,
        isStreaming: state.runningSessions.has(file),
      };
      resetConversationView(file, {
        retainCapabilities: true,
        session: optimisticSession,
        historyPage: response.page,
      });
      renderedHistoryPage = response.page;
      hideChatLoading();
    }).catch(() => {});

    operation = (async () => {
      let res;
      try {
        res = await api.switchSession(file);
      } catch (error) {
        res = { ok: false, error: String(error && error.message ? error.message : error) };
      }
      completed = true;
      if (res && res.ok) {
        const freshPage = latestHistoryPage;
        const bundleTotal = res.data && res.data.history ? res.data.history.total : NaN;
        const pageTotal = freshPage ? freshPage.total : NaN;
        // bundle 是运行完成前的旧快照（条目更少）：只采用它的会话元数据，
        // 聊天内容保留更新的索引页，避免旧快照覆盖刚完成的长回答。
        // 仅在仍停留在本会话时接管，防止覆盖更新的导航流程。
        const bundleOlder = state.activeFile === file
          && Number.isFinite(bundleTotal) && Number.isFinite(pageTotal) && pageTotal > bundleTotal;
        if (bundleOlder) {
          applyConnectData(
            { ...res.data, messages: freshPage.messages, history: pageHistoryMeta(freshPage) },
            { retainConversation: true }
          );
        } else {
          const retainConversation =
            state.activeFile === file &&
            !!state.isStreaming === !!(res.data.state && res.data.state.isStreaming) &&
            historyPageMatchesBundle(renderedHistoryPage, res.data);
          applyConnectData(res.data, { retainConversation });
        }
        if (state.activeFile === file) scrollToBottom(true);
        cleanupEmptySession(prev); // 离开的空会话自动删除
        renderSessionList();
        return true;
      }
      if (!res || (!res.cancelled && !res.stale)) toast((res && res.error) || "会话加载失败", "error");
      return false;
    })();
    sessionPreparePromise = operation;
    return await operation;
  } finally {
    completed = true;
    if (sessionPreparePromise === operation) {
      sessionPreparePromise = null;
      state.sessionPreparing = false;
    }
    hideChatLoading();
    sessionSwitching = false;
    if (sessionSwitchPromise === switchDone) {
      sessionSwitchPromise = null;
      resolveSessionSwitch();
    }
  }
}

// --- 相对时间过期刷新：keyed 复用后条目不再重建，悬挂期间统一刷新时间 span ---
const SESSION_TIME_REFRESH_MS = 60 * 1000;
setInterval(() => {
  if (!document.body) return;
  const spans = document.querySelectorAll("#session-list [data-mtime], #pinned-list [data-mtime]");
  for (const span of spans) {
    const mtime = Number(span.dataset.mtime);
    if (mtime) span.textContent = fmtTime(mtime);
  }
}, SESSION_TIME_REFRESH_MS);
