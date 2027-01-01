"use strict";

// ---------------------------------------------------------------------------
// 侧边栏（DSH ui-sidebar）：工作区树 —— 工作区（项目）下挂会话，「未分组」收纳无项目会话
// ---------------------------------------------------------------------------

let projectPrepareTimer = null;
let projectPrepareTarget = null;
let projectDragCwd = null;
const PROJECT_EXPANDED_KEY = "piDesktop.sidebarExpandedProjects";
const PROJECT_COLLAPSED_KEY = "piDesktop.sidebarCollapsedProjects";
const PROJECTS_SECTION_KEY = "piDesktop.sidebarProjectsCollapsed";
const UNSCOPED_COLLAPSED_KEY = "piDesktop.sidebarUnscopedCollapsed";
const GROUP_BY_PROJECT_KEY = "piDesktop.sidebarGroupByProject";
const expandedProjectCwds = new Set(loadProjectCwds(PROJECT_EXPANDED_KEY));
const collapsedProjectCwds = new Set(loadProjectCwds(PROJECT_COLLAPSED_KEY));
// 搜索期间临时展开命中项，开合操作只对本次搜索生效。
const searchProjectExpansion = new Map();
let searchProjectsCollapsed = false;
const sidebarPageLimits = new Map();
const SESSION_PAGE_STEP = 60;
const PROJECT_SESSION_LIMIT = 5;
const UNSCOPED_SESSION_LIMIT = 20;
let unscopedCollapsed = loadSidebarCollapse(UNSCOPED_COLLAPSED_KEY);
if (typeof state !== "undefined") {
  state.sidebarGroupByProject = loadGroupByProject();
  state.projectsCollapsed = loadSidebarCollapse(PROJECTS_SECTION_KEY);
}

const PROJECT_PIN_ICON =
  '<svg viewBox="0 0 16 16"><path d="M9.6 2.2l4.2 4.2-1.1 1.1-1.7-.4-2.3 2.3.4 1.7-1.1 1.1-4.2-4.2 1.1-1.1 1.7.4 2.3-2.3-.4-1.7z" stroke-linejoin="round"/><path d="M5.2 10.8L2.4 13.6" stroke-linecap="round"/></svg>';
const SESSION_UNPIN_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.6 2.2l4.2 4.2-1.1 1.1-1.7-.4-1.4 1.4M6.8 6.8l-1.5 1.5-1.7-.4-1.1 1.1 4.2 4.2 1.1-1.1-.4-1.7 1.4-1.4" stroke-linejoin="round"/><path d="M5.2 10.8L2.4 13.6M2.4 2.4l11.2 11.2" stroke-linecap="round"/></svg>';
const SESSION_ARCHIVE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="3" rx="1" stroke-linejoin="round"/><path d="M3.2 5.6v6.8a1.2 1.2 0 001.2 1.2h7.2a1.2 1.2 0 001.2-1.2V5.6" stroke-linejoin="round"/><path d="M6.4 8.8h3.2" stroke-linecap="round"/></svg>';
const SESSION_UNARCHIVE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="3" rx="1" stroke-linejoin="round"/><path d="M3.2 5.6v6.8a1.2 1.2 0 001.2 1.2h7.2a1.2 1.2 0 001.2-1.2V5.6" stroke-linejoin="round"/><path d="M8 11.4V7.6M6.3 9.2L8 7.5l1.7 1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SESSION_PROJ_FOLDER_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z"/></svg>';
const SIDEBAR_MORE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.6" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="12.4" cy="8" r=".9" fill="currentColor" stroke="none"/></svg>';
const PROJECT_FOLDER_ICON =
  '<svg class="project-icon project-icon-closed" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>' +
  '<svg class="project-icon project-icon-open" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 11.8V4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h4.1a1 1 0 011 1v1.1" stroke-linejoin="round"/><path d="M2.6 12.2l1.6-4.3a1 1 0 01.9-.6h8.6a.8.8 0 01.8 1.1l-1.4 3.6a1 1 0 01-.9.6H3.4a.8.8 0 01-.8-.4z" stroke-linejoin="round"/></svg>';

function loadProjectCwds(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(saved) ? saved.filter((cwd) => typeof cwd === "string") : [];
  } catch {
    return [];
  }
}

function loadSidebarCollapse(key) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function loadGroupByProject() {
  try {
    return localStorage.getItem(GROUP_BY_PROJECT_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveGroupByProject(enabled) {
  try {
    localStorage.setItem(GROUP_BY_PROJECT_KEY, enabled ? "1" : "0");
  } catch { /* 忽略持久化失败 */ }
}

function saveExpandedProjects() {
  try {
    localStorage.setItem(PROJECT_EXPANDED_KEY, JSON.stringify([...expandedProjectCwds]));
    localStorage.setItem(PROJECT_COLLAPSED_KEY, JSON.stringify([...collapsedProjectCwds]));
  } catch { /* 忽略持久化失败 */ }
}

function setProjectsCollapsed(collapsed) {
  if (sessionFilterText()) {
    searchProjectsCollapsed = collapsed;
    return;
  }
  state.projectsCollapsed = collapsed;
  try {
    localStorage.setItem(PROJECTS_SECTION_KEY, collapsed ? "1" : "0");
  } catch { /* 忽略持久化失败 */ }
}

function setProjectExpanded(cwd, expanded) {
  if (sessionFilterText()) {
    searchProjectExpansion.set(cwd, expanded);
    return;
  }
  if (expanded) {
    collapsedProjectCwds.delete(cwd);
    expandedProjectCwds.add(cwd);
  } else {
    expandedProjectCwds.delete(cwd);
    collapsedProjectCwds.add(cwd);
  }
  saveExpandedProjects();
}

const PROJECT_CHAT_ICON =
  '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/><path d="M8 5v3M6.5 6.5h3" stroke-linecap="round"/></svg>';
const PROJECT_EXPAND_ICON =
  '<svg class="project-expand-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SESSION_TIME_FMT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatAbsSessionTime(mtime) {
  return mtime ? SESSION_TIME_FMT.format(mtime) : "";
}

/** 原地对齐子节点列表：先移除不再需要的节点，再补齐/调整顺序，确保未变节点不触发额外移动。 */
function reconcileChildren(container, desired) {
  if (container.children.length === desired.length && desired.every((item, i) => item === container.children[i])) return;
  const keep = new Set(desired);
  for (let i = container.children.length - 1; i >= 0; i--) {
    const child = container.children[i];
    if (!keep.has(child)) child.remove();
  }
  for (let i = 0; i < desired.length; i++) {
    const want = desired[i];
    const cur = container.children[i];
    if (cur === want) continue;
    container.insertBefore(want, cur || null);
  }
}

function normalizePathKey(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isWindowsUnc = trimmed.startsWith("\\\\");
  let normalized = trimmed.replace(/\\/g, "/");
  if (isWindowsUnc) {
    normalized = "//" + normalized.slice(2).replace(/\/+/g, "/");
  } else {
    normalized = normalized.replace(/\/+/g, "/");
  }
  if (normalized.length > 1 && normalized.endsWith("/") && !(isWindowsDrive && normalized.length === 3)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return (isWindowsDrive || isWindowsUnc) ? normalized.toLowerCase() : normalized;
}

function canonicalProjectCwd(cwd) {
  if (!cwd) return cwd || "";
  const key = normalizePathKey(cwd);
  if (!key || !Array.isArray(state.projects)) return cwd;
  const matched = state.projects.find((p) => normalizePathKey(p) === key);
  return matched || cwd;
}

function findRunDetail(file) {
  if (!file || !state.runDetails) return null;
  const direct = state.runDetails.get(file);
  if (direct) return direct;
  const targetKey = normalizePathKey(file);
  if (!targetKey) return null;
  for (const [key, value] of state.runDetails) {
    if (normalizePathKey(key) === targetKey) return value;
  }
  return null;
}

function isSessionRunning(file) {
  if (!file || !state.runningSessions) return false;
  if (state.runningSessions.has(file)) return true;
  return !!findRunDetail(file);
}

function hasPendingStub(file) {
  return !!file && pendingStubs.has(normalizePathKey(file));
}

const sessionByFile = new Map();
let indexedSessions = null;

// 列表增删时替换数组；搜索输入、展开收起、运行状态变化只复用索引。
function syncSessionIndex() {
  if (indexedSessions === state.sessions) return;
  indexedSessions = state.sessions;
  sessionByFile.clear();
  for (const session of state.sessions) {
    const key = normalizePathKey(session.file);
    if (key) sessionByFile.set(key, session);
  }
  for (const [key, cached] of sessionItemCache) {
    if (!sessionByFile.has(normalizePathKey(cached.file)) || !cached.el.deref()) sessionItemCache.delete(key);
  }
}

function findSessionByFile(file) {
  if (!file) return null;
  syncSessionIndex();
  return sessionByFile.get(normalizePathKey(file)) || null;
}

function scheduleProjectPrepare(cwd) {
  if (!cwd || cwd === state.cwd || projectPrepareTarget === cwd) return;
  clearTimeout(projectPrepareTimer);
  projectPrepareTarget = cwd;
  projectPrepareTimer = setTimeout(() => {
    projectPrepareTimer = null;
    api.prepareProject(cwd).catch(() => {});
  }, 150);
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

function projectItemSig(p, { active = false, running = false, phase = null, attention = false, pinned = false, expanded = false } = {}) {
  return [active ? 1 : 0, pinned ? 1 : 0, running ? 1 : 0, phase || "", attention ? 1 : 0, expanded ? 1 : 0].join("\u0001");
}

function projectItemEl(p, { running = false, phase = null, attention = false, pinned = false, expanded = false } = {}) {
  const el = document.createElement("div");
  el.className =
    "project-item" +
    (pinned ? " pinned" : "") +
    (p === state.cwd || (window.Worktrees && Worktrees.projectOf(state.cwd) === p) ? " active" : "") +
    (running ? " running" : "") +
    (attention && !running ? " attention" : "") +
    (expanded ? " expanded" : "");
  el.dataset.cwd = p;
  el.dataset.expanded = expanded ? "true" : "false";
  el.dataset.pinned = pinned ? "true" : "false";
  el.draggable = true;
  const name = escapeHtml(projectName(p));
  const action = expanded ? "收起" : "展开";
  el.innerHTML =
    `<button type="button" class="project-toggle" aria-expanded="${expanded}" aria-label="${action}“${name}”的会话" data-tip="${action}会话">` +
      PROJECT_FOLDER_ICON + PROJECT_EXPAND_ICON + "</button>" +
    `<button type="button" class="project-name" data-tip="${escapeHtml(p)}">${name}</button>` +
    (pinned ? `<span class="project-pinned-mark" data-tip="已固定">${PROJECT_PIN_ICON}</span>` : "") +
    (running
      ? `<span class="run-spin project-run" data-tip="${escapeHtml(runPhaseLabel(phase))}"></span>`
      : attention ? `<span class="session-done-dot project-attention-dot" data-tip="有已完成待查看的会话"></span>` : "") +
    `<div class="project-actions">` +
      `<button class="project-more" type="button" data-tip="项目操作" aria-label="项目“${name}”的操作">${SIDEBAR_MORE_ICON}</button>` +
      `<button class="project-new-session" type="button" data-tip="在此项目中新建会话" aria-label="在“${name}”中新建会话">${PROJECT_CHAT_ICON}</button>` +
      `</div>`;
  return el;
}

function matchingSessions(filter) {
  const archivedOnly = !!state.sessionArchivedOnly;
  const scoped = state.sessions.filter((session) => (
    archivedOnly ? state.archived.has(session.file) : !state.archived.has(session.file)
  ));
  if (!filter) return scoped;
  return scoped.filter(({ title, name, cwd }) => String(title || "").toLowerCase().includes(filter)
    || (name && name !== title && String(name).toLowerCase().includes(filter))
    || (cwd && !isEmptyProjectCwd(cwd) && projectName(cwd).toLowerCase().includes(filter)));
}

// Project sessions live below their project; Recent is reserved for sessions
// that do not have a default project location.
function isRecentUnscopedSession(session) {
  return !session || !session.cwd || isEmptyProjectCwd(session.cwd);
}

/** 搜索词统一去掉首尾空格：只输入空格时不应把会话全部筛掉。 */
function sessionFilterText() {
  return state.sessionFilter.trim().toLowerCase();
}

/** 一次遍历按工作区分组未置顶且命中搜索的会话（工作树里的会话同时挂在原项目下面），渲染时按 cwd 查表。 */
function groupProjectSessions(sessions) {
  const groups = new Map();
  const add = (cwd, session) => {
    if (!cwd) return;
    const list = groups.get(cwd);
    if (list) {
      if (!list.includes(session)) list.push(session);
    } else {
      groups.set(cwd, [session]);
    }
  };
  for (const session of sessions) {
    if (state.pinned.has(session.file) || state.archived?.has(session.file)) continue;
    const canonicalCwd = canonicalProjectCwd(session.cwd);
    add(canonicalCwd, session);
    const owner = projectOwner(session.cwd);
    if (owner && owner !== canonicalCwd) add(owner, session);
  }
  return groups;
}

const NO_SESSIONS = Object.freeze([]);

function projectOwner(cwd) {
  const raw = (window.Worktrees && Worktrees.projectOf(cwd)) || cwd;
  return canonicalProjectCwd(raw);
}

const projectGroupCache = new Map(); // cwd -> 工作区标题及当前展开的会话列表

// 项目、置顶、归档和平铺列表共用同一套分页。展开长历史时每次只创建一批 DOM。
const moreButtons = new WeakMap();
function sessionPageRows(container, key, sessions, initial, options) {
  const limit = sidebarPageLimits.get(key) || initial;
  const rows = sessions.slice(0, limit).map(session => sessionItemEl(session, options));
  if (sessions.length <= initial) return rows;
  let button = moreButtons.get(container);
  if (!button) {
    button = document.createElement("button");
    button.type = "button";
    button.className = "project-session-more";
    button.innerHTML = `<span></span>${PROJECT_EXPAND_ICON}`;
    moreButtons.set(container, button);
  }
  const remaining = sessions.length - rows.length;
  const next = Math.min(remaining, SESSION_PAGE_STEP);
  button.dataset.pageKey = key;
  button.dataset.pageLimit = String(next ? limit + next : 0);
  button.classList.toggle("expanded", !remaining);
  button.setAttribute("aria-expanded", String(limit > initial));
  const label = !remaining ? "收起" : remaining > next
    ? `再显示 ${next} 条（剩余 ${remaining}）` : `展开显示（${remaining}）`;
  if (button.firstElementChild.textContent !== label) button.firstElementChild.textContent = label;
  rows.push(button);
  return rows;
}

function updateProjectSessions(cached, cwd, sessionsByProject) {
  let container = cached.sessionsEl;
  if (!container) {
    container = document.createElement("div");
    container.className = "project-sessions";
    container.dataset.cwd = cwd;
    container.setAttribute("role", "listbox");
    container.setAttribute("aria-label", `${projectName(cwd)} 的会话`);
    cached.sessionsEl = container;
  }
  const sessions = sessionsByProject.get(cwd) || NO_SESSIONS;
  if (!sessions.length) {
    if (!cached.emptyEl) {
      cached.emptyEl = document.createElement("div");
      cached.emptyEl.className = "project-session-empty";
    }
    const text = state.sessionFilter.trim() ? "没有匹配的会话" : "暂无会话";
    if (cached.emptyEl.textContent !== text) cached.emptyEl.textContent = text;
    reconcileChildren(container, [cached.emptyEl]);
    return container;
  }
  const desired = sessionPageRows(container, cwd, sessions, PROJECT_SESSION_LIMIT, { placement: `project:${cwd}` });
  reconcileChildren(container, desired);
  return container;
}

function renderProjectGroup(cwd, options) {
  const active = cwd === state.cwd || (window.Worktrees && Worktrees.projectOf(state.cwd) === cwd);
  const sig = projectItemSig(cwd, { ...options, active });
  let cached = projectGroupCache.get(cwd);
  if (!cached) {
    const groupEl = document.createElement("div");
    groupEl.className = "project-group";
    groupEl.dataset.cwd = cwd;
    const itemEl = projectItemEl(cwd, options);
    groupEl.appendChild(itemEl);
    cached = { groupEl, itemEl, itemSig: sig, sessionsEl: null, emptyEl: null };
    projectGroupCache.set(cwd, cached);
  } else if (cached.itemSig !== sig) {
    const focused = document.activeElement;
    const focusSelector = cached.itemEl.contains(focused)
      ? [".project-toggle", ".project-name", ".project-more", ".project-new-session"].find((selector) => focused.matches(selector))
      : null;
    const nextItem = projectItemEl(cwd, options);
    cached.itemEl.replaceWith(nextItem);
    cached.itemEl = nextItem;
    cached.itemSig = sig;
    if (focusSelector) nextItem.querySelector(focusSelector)?.focus({ preventScroll: true });
  }
  if (options.expanded) {
    const sessionsEl = updateProjectSessions(cached, cwd, options.sessionsByProject);
    if (sessionsEl.parentNode !== cached.groupEl) cached.groupEl.appendChild(sessionsEl);
  } else if (cached.sessionsEl && cached.sessionsEl.parentNode === cached.groupEl) {
    cached.sessionsEl.remove();
    cached.sessionsEl.replaceChildren();
  }
  return cached.groupEl;
}

/** 当前工作区（含它的工作树）默认展开，除非用户亲手收起过 */
function projectIsExpanded(cwd, filter, sessionsByProject) {
  if (filter) return searchProjectExpansion.get(cwd) ?? sessionsByProject.has(cwd);
  const current = (window.Worktrees && Worktrees.projectOf(state.cwd)) || state.cwd;
  if (cwd === current && !collapsedProjectCwds.has(cwd) && !expandedProjectCwds.has(cwd)) {
    expandedProjectCwds.add(cwd);
    saveExpandedProjects();
  }
  return expandedProjectCwds.has(cwd);
}

function latestProjectRuns() {
  const latestRuns = new Map();
  for (const run of state.runDetails.values()) {
    const owner = projectOwner(run.cwd);
    const current = latestRuns.get(owner);
    if (!current || (run.startedAt || 0) > (current.startedAt || 0)) latestRuns.set(owner, run);
  }
  return latestRuns;
}

function renderProjects({ syncTabstop = true, matched } = {}) {
  const filter = sessionFilterText();
  const collapsed = filter ? searchProjectsCollapsed : state.projectsCollapsed;
  els.projectList.hidden = collapsed;
  if (els.btnToggleProjects.getAttribute("aria-expanded") !== String(!collapsed)) {
    els.btnToggleProjects.setAttribute("aria-expanded", String(!collapsed));
    PiTooltip.setText(els.btnToggleProjects, collapsed ? "展开项目列表" : "收起项目列表");
  }
  if (collapsed || state.sessionActiveOnly || state.sessionArchivedOnly || state.sidebarGroupByProject === false) {
    reconcileChildren(els.projectList, []);
    projectGroupCache.clear();
    refreshContextReferencePopup();
    if (syncTabstop) ensureSessionRowTabstop();
    return;
  }
  // 工作树里运行的会话算在原项目头上
  const latestRuns = latestProjectRuns();
  const attentionCwds = new Set(
    state.sessions
      .filter((s) => !isSessionRunning(s.file) && sessionNeedsAttention(s.file) && s.cwd)
      .map((s) => projectOwner(s.cwd))
  );
  // 一个搜索框同时筛选工作区与会话：工作区名命中或其下有命中的会话都保留
  const sessionsByProject = groupProjectSessions(matched || matchingSessions(filter));
  const matches = (cwd) => {
    const value = String(cwd || "").toLowerCase();
    return !filter || projectName(cwd).toLowerCase().includes(filter) || value.includes(filter) || sessionsByProject.has(cwd);
  };
  const phaseForCwd = (cwd) => latestRuns.get(cwd)?.phase;
  const liveProjects = new Set(state.projects);
  for (const cwd of projectGroupCache.keys()) {
    if (!liveProjects.has(cwd)) projectGroupCache.delete(cwd);
  }
  if (!state.projects.length && !filter) {
    if (!els.projectList.querySelector(".side-empty-cta")) {
      els.projectList.innerHTML =
        '<div class="side-empty side-empty-cta">' +
        '<span>添加一个项目文件夹，会话与 Git、终端都会以它为工作目录。</span>' +
        '<button class="btn side-empty-action" type="button" data-action="add-project">' +
        '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>添加项目</button></div>';
    }
  } else {
    const desired = [];
    for (const p of state.projects) {
      if (!matches(p)) continue;
      desired.push(renderProjectGroup(p, {
        running: latestRuns.has(p),
        phase: phaseForCwd(p),
        attention: attentionCwds.has(p),
        pinned: state.pinnedProjects.has(p),
        expanded: projectIsExpanded(p, filter, sessionsByProject),
        sessionsByProject,
      }));
    }
    reconcileChildren(els.projectList, desired);
  }
  refreshContextReferencePopup();
  if (syncTabstop) ensureSessionRowTabstop();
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
  document.querySelectorAll(".project-item.menu-open").forEach((row) => row.classList.remove("menu-open"));
}

function loadProjectOpeners(force) {
  if (force || !openersCachePromise) {
    openersCachePromise = api.listProjectOpeners(!!force).catch(() => []);
  }
  return openersCachePromise;
}

async function openProjectMenu(p, x, y, row) {
  closeProjectMenu();
  const seq = ++projectMenuSeq;
  const openers = await loadProjectOpeners(false);
  if (seq !== projectMenuSeq) return; // 等待期间菜单已被关闭/重开
  row?.classList.add("menu-open");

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
  if (e.key === "Escape" && projectMenuEl) {
    e.preventDefault();
    e.stopPropagation();
    closeProjectMenu();
  }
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
  const live = new Set([...state.projects, "", "__pinned__", "__flat__", "__archived__"]);
  for (const set of [expandedProjectCwds, collapsedProjectCwds, sidebarPageLimits]) {
    for (const cwd of set.keys()) {
      if (!live.has(cwd)) set.delete(cwd);
    }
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
    toast(`项目排序失败：${errorText(error)}`, "error");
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
  return beginNewSession(p);
}

async function removeProject(p) {
  state.projects = await api.removeProject(p);
  state.pinnedProjects.delete(p);
  expandedProjectCwds.delete(p);
  collapsedProjectCwds.delete(p);
  sidebarPageLimits.delete(p);
  saveExpandedProjects();
  if (p === state.cwd && state.projects.length) {
    await connectTo(state.projects[0]);
    return;
  }
  renderProjects();
}

async function pickAndAddProject(switchTo = switchProject) {
  const folder = await api.pickFolder();
  if (!folder) return;
  const projects = await api.addProject(folder);
  if (!projects) return;
  state.projects = projects;
  if (els.projectList.hidden && !els.btnToggleProjects.hidden) setProjectsCollapsed(false);
  renderProjects();
  await switchTo(folder);
}

els.btnToggleProjects.addEventListener("click", () => {
  setProjectsCollapsed(!els.projectList.hidden);
  renderProjects();
});
els.btnAddProject.addEventListener("click", () => {
  pickAndAddProject().catch((error) => toast(`打开项目失败：${error.message}`, "error"));
});
// 工作区列表事件委托：取代每个 project-item 上挂载的 8 个闭包监听。
els.projectList.addEventListener("click", (event) => {
  if (event.target.closest('[data-action="add-project"]')) {
    els.btnAddProject.click();
    return;
  }
  const projMore = event.target.closest(".project-more");
  if (projMore) {
    event.stopPropagation();
    const item = projMore.closest(".project-item");
    if (!item) return;
    const rect = projMore.getBoundingClientRect();
    openProjectMenu(item.dataset.cwd, rect.left, rect.bottom + 4, item);
    return;
  }
  const projNew = event.target.closest(".project-new-session");
  if (projNew) {
    event.stopPropagation();
    const item = projNew.closest(".project-item");
    if (item) createProjectSession(item.dataset.cwd);
    return;
  }
  const item = event.target.closest(".project-item");
  if (!item || event.target.closest(".project-sessions")) return;
  const cwd = item.dataset.cwd;
  // 点文件夹只整理列表，点名称仍可切换工作区；切换时保留已展开的会话。
  const navigate = !event.target.closest(".project-toggle") && (cwd !== state.cwd || state.projectConnecting);
  if (!navigate || item.dataset.expanded !== "true") {
    setProjectExpanded(cwd, item.dataset.expanded !== "true");
    renderProjects();
  }
  if (navigate) switchProject(cwd);
});
els.projectList.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  if (!event.target.matches(".project-toggle, .project-name")) return;
  event.preventDefault();
  const item = event.target.closest(".project-item");
  const expand = event.key === "ArrowRight";
  if (item.dataset.expanded === String(expand)) return;
  setProjectExpanded(item.dataset.cwd, expand);
  renderProjects();
});
els.projectList.addEventListener("pointerover", (event) => {
  const item = event.target.closest(".project-item");
  if (!item || event.pointerType === "touch" || event.target.closest(".project-toggle, .project-more, .project-sessions")) return;
  scheduleProjectPrepare(item.dataset.cwd);
});
els.projectList.addEventListener("pointerout", (event) => {
  const item = event.target.closest(".project-item");
  if (!item || (item.contains(event.relatedTarget) && !event.relatedTarget.closest(".project-toggle, .project-more, .project-sessions"))) return;
  cancelProjectPrepare(item.dataset.cwd);
});
els.projectList.addEventListener("pointerdown", (event) => {
  const item = event.target.closest(".project-item");
  if (!item) return;
  const cwd = item.dataset.cwd;
  // 展开会话或打开菜单都无需连接项目。
  if (event.button !== 0 || event.target.closest(".project-toggle, .project-more, .project-sessions")) {
    cancelProjectPrepare(cwd);
    return;
  }
  if (cwd === state.cwd || (projectPrepareTarget === cwd && !projectPrepareTimer)) return;
  if (projectPrepareTimer) {
    clearTimeout(projectPrepareTimer);
    projectPrepareTimer = null;
  }
  projectPrepareTarget = cwd;
  api.prepareProject(cwd).catch(() => { /* ignore prewarm error */ });
});
els.projectList.addEventListener("contextmenu", (event) => {
  const item = event.target.closest(".project-item");
  if (!item) return;
  event.preventDefault();
  openProjectMenu(item.dataset.cwd, event.clientX, event.clientY, item);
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

// --- 复用内容未变化的会话行 ---
const sessionItemCache = new Map(); // placement + file -> { file, el, sig }

function sessionProjectInfo(session) {
  if (!session || !session.cwd || isEmptyProjectCwd(session.cwd)) {
    return { label: "无项目", path: "", worktree: null, unscoped: true };
  }
  const worktree = window.Worktrees ? Worktrees.forCwd(session.cwd) : null;
  const ownerCwd = (worktree && window.Worktrees.projectOf(session.cwd)) || session.cwd;
  return {
    label: projectName(ownerCwd),
    path: session.cwd,
    worktree,
    unscoped: false,
  };
}

function sessionItemSig(session, { showProject, currentFile, pinned, archived, running, needsAttention }) {
  return [
    session.file === currentFile,
    pinned,
    archived,
    running,
    needsAttention,
    !!showProject,
    session.cwd || "",
    session.title || "",
    session.mtime || 0,
    session.size || 0,
  ].join("\u0001");
}

function buildSessionItemEl(session, opts) {
  const showProject = !!(opts && opts.showProject);
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const archived = state.archived.has(session.file);
  const running = isSessionRunning(session.file);
  const run = findRunDetail(session.file);
  const phase = run && runPhaseLabel(run.phase);
  const waiting = running && run && run.phase === "waiting";
  const needsAttention = !running && sessionNeedsAttention(session.file);
  const el = document.createElement("div");
  el.className = "session-item"
    + (session.file === currentFile ? " active" : "")
    + (pinned ? " pinned" : "")
    + (archived ? " archived" : "")
    + (showProject ? " has-project-badge" : "")
    + (needsAttention ? " needs-attention" : "");
  el.dataset.file = session.file;
  el.setAttribute("role", "option");
  el.setAttribute("aria-selected", session.file === currentFile ? "true" : "false");
  el.tabIndex = session.file === currentFile ? 0 : -1; // roving tabindex：列表整体只占一个 Tab 站位
  if (running) el.classList.add(waiting ? "waiting" : "running");
  const proj = showProject ? sessionProjectInfo(session) : null;
  const worktree = showProject ? proj.worktree : (window.Worktrees ? Worktrees.forCwd(session.cwd) : null);
  const worktreeBadge = worktree
    ? `<span class="session-badge session-worktree" data-tip="${escapeHtml(`在工作树 ${worktree.branch} 中`)}">⎇ ${escapeHtml(worktree.name)}</span>`
    : "";
  // DSH 会话行：一行标题，右侧是状态或相对时间；跨项目列表（置顶 / 运行中 / 已归档）在第二行显示清晰的项目徽章
  const status = waiting ? "待你确认" : running ? phase || "运行中" : needsAttention ? "已完成，待查看" : archived ? "已归档" : "空闲";
  const size = formatSessionFileSize(session.size);
  const absTime = formatAbsSessionTime(session.mtime);
  const tipProject = proj ? proj.label : (session.cwd && !isEmptyProjectCwd(session.cwd) ? projectName(session.cwd) : "");
  el.dataset.tip = [
    session.title,
    [absTime, size, tipProject].filter(Boolean).join(" · "),
    `● ${status}`,
  ].filter(Boolean).join("\n");
  const stateHtml = waiting
    ? '<span class="session-attention waiting" aria-label="等待你确认"></span>'
    : running
      ? '<span class="run-spin session-run" aria-label="正在运行"></span>'
      : needsAttention
        ? '<span class="session-attention" aria-label="已完成，待查看"></span>'
        : "";
  const saved = !!(session.file && !String(session.file).startsWith("ephemeral-"));
  const pinBtnHtml = !archived && saved
    ? (pinned
      ? `<button class="session-action-btn session-unpin" type="button" data-tip="取消置顶（Ctrl+Alt+P）" aria-label="取消置顶“${escapeHtml(session.title)}”">${SESSION_UNPIN_ICON}</button>`
      : `<button class="session-action-btn session-pin" type="button" data-tip="置顶（Ctrl+Alt+P）" aria-label="置顶“${escapeHtml(session.title)}”">${PROJECT_PIN_ICON}</button>`)
    : "";
  const archiveBtnHtml = saved
    ? (archived
      ? `<button class="session-action-btn session-unarchive" type="button" data-tip="取消归档（Ctrl+Alt+A）" aria-label="取消归档“${escapeHtml(session.title)}”">${SESSION_UNARCHIVE_ICON}</button>`
      : `<button class="session-action-btn session-archive" type="button" data-tip="归档（Ctrl+Alt+A）" aria-label="归档“${escapeHtml(session.title)}”">${SESSION_ARCHIVE_ICON}</button>`)
    : "";
  const markHtml = archived
    ? `<span class="session-archive-mark" aria-label="已归档">${SESSION_ARCHIVE_ICON}</span>`
    : pinned
      ? `<span class="session-pin-mark" aria-label="已置顶">${PROJECT_PIN_ICON}</span>`
      : "";
  const moreHtml = `<button class="session-action-btn session-more" type="button" data-tip="更多操作" aria-label="会话“${escapeHtml(session.title)}”的操作">${SIDEBAR_MORE_ICON}</button>`;
  const actionsHtml = `<span class="session-row-actions">${pinned ? archiveBtnHtml + pinBtnHtml : pinBtnHtml + archiveBtnHtml}${moreHtml}</span>`;
  if (showProject) {
    const projBadgeHtml =
      `<span class="session-proj-badge${proj.unscoped ? " unscoped" : ""}"${proj.path ? ` data-tip="${escapeHtml(proj.path)}"` : ""}>` +
      `${SESSION_PROJ_FOLDER_ICON}<span>${escapeHtml(proj.label)}</span></span>`;
    el.innerHTML =
      markHtml +
      `<div class="session-row-main">` +
        `<span class="session-title">${escapeHtml(session.title)}</span>` +
        `<span class="session-meta">${stateHtml}<span class="session-time" data-mtime="${session.mtime || 0}">${fmtTime(session.mtime)}</span></span>` +
        actionsHtml +
      `</div>` +
      `<div class="session-row-sub">${projBadgeHtml}${worktreeBadge}</div>`;
  } else {
    el.innerHTML =
      markHtml +
      `<span class="session-title">${escapeHtml(session.title)}</span>` +
      `<span class="session-meta">${worktreeBadge}${stateHtml}` +
      `<span class="session-time" data-mtime="${session.mtime || 0}">${fmtTime(session.mtime)}</span></span>` +
      actionsHtml;
  }
  return el;
}

// --- 会话「⋯」菜单 / 右键菜单：置顶 / 小窗 / 定位 / 删除 ---

let sessionMenuEl = null;
let sessionMenuRow = null;

function closeSessionMenu() {
  if (sessionMenuEl) {
    sessionMenuEl.remove();
    sessionMenuEl = null;
  }
  sessionMenuRow?.classList.remove("menu-open");
  sessionMenuRow = null;
}

/** row：触发菜单的会话行，菜单打开期间保持悬停态（DSH 的 menuOpen） */
function openSessionMenu(session, x, y, row) {
  closeSidebarOptionsMenu();
  closeSessionMenu();
  sessionMenuRow = row || null;
  sessionMenuRow?.classList.add("menu-open");
  const saved = session.file && !String(session.file).startsWith("ephemeral-");
  const pinned = state.pinned.has(session.file);
  const archived = state.archived.has(session.file);
  const items = [
    { act: "rename", label: "重命名会话…", icon: PROJECT_CHAT_ICON, disabled: !saved },
    { act: "pin", label: pinned ? "取消置顶" : "置顶", icon: PROJECT_PIN_ICON, hint: PiPlatform.shortcut("Ctrl+Alt+P"), disabled: !saved },
    { act: "archive", label: archived ? "取消归档" : "归档", icon: archived ? SESSION_UNARCHIVE_ICON : SESSION_ARCHIVE_ICON, hint: PiPlatform.shortcut("Ctrl+Alt+A"), disabled: !saved },
    { act: "popout", label: "在小窗中打开", icon: TabsView.SVGS.popout, disabled: !saved },
    { act: "reveal", label: "在文件管理器中显示会话文件", icon: PROJ_MENU_SVGS.folder, disabled: !saved },
    { act: "copy-path", label: "复制会话文件路径", icon: PROJ_MENU_SVGS.copy, disabled: !saved },
    { sep: true },
    { act: "delete", label: "删除会话", icon: PROJ_MENU_SVGS.trash, danger: true, disabled: !saved },
  ];
  const menu = document.createElement("div");
  menu.className = "wtab-menu session-ctx-menu";
  menu.innerHTML = TabsView.ctxMenuHtml(items);
  document.body.appendChild(menu);
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + "px";
  sessionMenuEl = menu;
  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled) return;
    e.stopPropagation();
    closeSessionMenu();
    const act = btn.dataset.act;
    if (act === "rename") await renameSession(session);
    else if (act === "pin") await togglePin(session);
    else if (act === "archive") await setSessionArchived(session, !archived);
    else if (act === "popout" && window.WorkspaceTabs) await WorkspaceTabs.detachSession(session.file);
    else if (act === "reveal") api.showItem(session.file);
    else if (act === "copy-path") await copyText(session.file, "已复制会话文件路径");
    else if (act === "delete") await deleteSession(session);
  });
}

async function renameSession(session) {
  const next = await confirmDialog({
    title: "重命名会话",
    okText: "保存",
    input: { value: session.title || "", placeholder: "输入会话名称", label: "会话名称" },
  });
  if (next === false) return;
  if (session.file !== state.activeFile) {
    const switched = await switchToSession(session.file);
    if (!switched) return;
  }
  els.sessionName.value = next;
  if (!(await ensureProjectReady())) return;
  const res = await api.command({ type: "set_session_name", name: next, __sessionFile: session.file });
  if (res && res.success) {
    session.title = next || session.title;
    renderSessionList();
    refreshSessionsDebounced();
    if (window.WorkspaceTabs) WorkspaceTabs.render();
    toast("会话名称已更新", "info", 1800);
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "重命名失败", "error");
  }
}

document.addEventListener("click", (e) => {
  if (sessionMenuEl && !e.target.closest(".session-ctx-menu")) closeSessionMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && sessionMenuEl) {
    e.preventDefault();
    e.stopPropagation();
    closeSessionMenu();
  }
});
window.addEventListener("blur", closeSessionMenu);

// --- 会话行键盘导航：↑/↓/Home/End 移动焦点，Enter/空格打开，Shift+F10 / 菜单键打开行菜单 ---
let pendingSessionRowFocus = null; // { file, at }：打开会话后列表重建，把焦点还给同一行

function visibleSessionRows() {
  if (els.sidebar && els.sidebar.classList && els.sidebar.classList.contains("collapsed")) return [];
  const rows = document.querySelectorAll("#sidebar-scroll .session-item");
  const visible = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.hidden && !row.closest("[hidden], .hidden")) visible.push(row);
  }
  return visible;
}

function focusSessionRow(row) {
  for (const other of sidebarScrollEl.querySelectorAll('.session-item[tabindex="0"]')) {
    if (other !== row) other.tabIndex = -1;
  }
  row.tabIndex = 0;
  row.focus();
}

/** 每次重渲染后调用：保证列表里有一个 Tab 站位；刚用键盘打开过会话就把焦点还回去。 */
function ensureSessionRowTabstop() {
  const pending = pendingSessionRowFocus;
  pendingSessionRowFocus = null;
  if (pending && Date.now() - pending.at < 1500) {
    const rows = visibleSessionRows();
    const target = rows.find((row) => row.dataset.file === pending.file);
    if (target) {
      focusSessionRow(target);
      return;
    }
    if (rows.length && !rows.some((row) => row.tabIndex === 0)) rows[0].tabIndex = 0;
    return;
  }
  if (els.sidebar && els.sidebar.classList && els.sidebar.classList.contains("collapsed")) return;
  // 快路径：已存在可见的 tabindex=0 会话行时，无需遍历全部 100+ 会话节点。
  const current = document.querySelector('#sidebar-scroll .session-item[tabindex="0"]');
  if (current && !current.hidden && !current.closest("[hidden], .hidden")) return;
  const rows = visibleSessionRows();
  if (rows.length) rows[0].tabIndex = 0;
}

const sidebarScrollEl = document.getElementById("sidebar-scroll");
// 会话行事件委托：统一覆盖置顶区、工作区下挂会话、未分组与内容匹配命中项。
sidebarScrollEl.addEventListener("click", async (event) => {
  const more = event.target.closest(".project-session-more[data-page-key]");
  if (more) {
    event.stopPropagation();
    const { pageKey, pageLimit } = more.dataset;
    if (Number(pageLimit)) sidebarPageLimits.set(pageKey, Number(pageLimit));
    else sidebarPageLimits.delete(pageKey);
    renderSessionList();
    return;
  }
  const exitArchivedBtn = event.target.closest('[data-exit-archived="1"]');
  if (exitArchivedBtn) {
    event.stopPropagation();
    setSessionArchivedOnly(false);
    return;
  }
  const archiveBtn = event.target.closest(".session-archive, .session-unarchive");
  if (archiveBtn) {
    event.stopPropagation();
    const row = archiveBtn.closest(".session-item");
    const session = row && findSessionByFile(row.dataset.file);
    if (session) setSessionArchived(session, archiveBtn.classList.contains("session-archive"));
    return;
  }
  const pinBtn = event.target.closest(".session-pin, .session-unpin");
  if (pinBtn) {
    event.stopPropagation();
    const row = pinBtn.closest(".session-item");
    const session = row && findSessionByFile(row.dataset.file);
    if (session) togglePin(session);
    return;
  }
  const moreBtn = event.target.closest(".session-more");
  if (moreBtn) {
    event.stopPropagation();
    const row = moreBtn.closest(".session-item");
    const session = row && findSessionByFile(row.dataset.file);
    if (!session) return;
    const rect = moreBtn.getBoundingClientRect();
    openSessionMenu(session, rect.left, rect.bottom + 4, row);
    return;
  }
  const row = event.target.closest(".session-item");
  if (!row) return;
  const file = row.dataset.file;
  if (!file) return;
  const query = row.dataset.searchQuery;
  const opened = await WorkspaceTabs.openSession(file);
  if (opened && query && file === state.activeFile && query === state.sessionFilter.trim()) {
    if (row.dataset.searchKind) {
      await revealSearchField(file, query, row.dataset.searchKind, row.dataset.toolId);
      if (file !== state.activeFile || query !== state.sessionFilter.trim()) return;
    }
    ChatFind.open({ query, keepPosition: !!row.dataset.searchKind });
  }
});
sidebarScrollEl.addEventListener("pointerover", (event) => {
  const row = event.target.closest(".session-item");
  if (!row || row.classList.contains("session-search-hit")) return;
  if (event.relatedTarget && row.contains(event.relatedTarget)) return;
  if (row.dataset.file && row.dataset.file !== state.activeFile) scheduleSessionHistoryPrepare(row.dataset.file);
});
sidebarScrollEl.addEventListener("pointerout", (event) => {
  const row = event.target.closest(".session-item");
  if (row && !row.contains(event.relatedTarget)) clearTimeout(sessionHistoryPrepareTimer);
});
sidebarScrollEl.addEventListener("contextmenu", (event) => {
  const row = event.target.closest(".session-item");
  if (!row || row.classList.contains("session-search-hit")) return;
  const session = findSessionByFile(row.dataset.file);
  if (!session) return;
  event.preventDefault();
  openSessionMenu(session, event.clientX, event.clientY, row);
});
sidebarScrollEl.addEventListener("keydown", (event) => {
  const row = event.target.closest(".session-item");
  if (!row || event.target !== row) return; // 行内的「⋯」按钮走自己的焦点顺序
  if (event.key === "Escape" && !els.sidebarSearch.hidden) {
    event.preventDefault();
    event.stopPropagation();
    els.sessionFilter.focus();
    return;
  }
  const rows = visibleSessionRows();
  const index = rows.indexOf(row);
  const move = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 }[event.key];
  if (move !== undefined) {
    const next = rows[Math.max(0, Math.min(rows.length - 1, move))];
    if (next) {
      event.preventDefault();
      focusSessionRow(next);
    }
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    pendingSessionRowFocus = { file: row.dataset.file, at: Date.now() };
    row.click();
    return;
  }
  if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
  const session = findSessionByFile(row.dataset.file);
  if (!session || !row.querySelector(".session-more")) return;
  event.preventDefault();
  const rect = row.getBoundingClientRect();
  openSessionMenu(session, rect.left + 8, rect.bottom, row);
});

/** 选中、置顶、运行状态和标题等未变时复用会话行。 */
function sessionItemEl(session, opts) {
  const showProject = !!(opts && opts.showProject);
  const placement = (opts && opts.placement) || (showProject ? "pinned" : "recent");
  const currentFile = state.session && state.session.sessionFile;
  const pinned = state.pinned.has(session.file);
  const archived = state.archived.has(session.file);
  const running = isSessionRunning(session.file);
  const needsAttention = !running && sessionNeedsAttention(session.file);
  const sig = sessionItemSig(session, { showProject, currentFile, pinned, archived, running, needsAttention });
  const cacheKey = `${placement}\u0000${session.file}`;
  const cached = sessionItemCache.get(cacheKey);
  const previous = cached?.el.deref();
  if (previous && cached.sig === sig) {
    if (running) updateSessionRunPhase(previous, findRunDetail(session.file)?.phase);
    return previous;
  }
  const el = buildSessionItemEl(session, opts);
  sessionItemCache.set(cacheKey, { file: session.file, el: new WeakRef(el), sig });
  return el;
}

async function togglePin(session) {
  const pinned = !state.pinned.has(session.file);
  const list = await api.setSessionPinned(session.file, pinned);
  if (Array.isArray(list)) state.pinned = new Set(list);
  if (pinned && state.archived.has(session.file)) state.archived.delete(session.file);
  renderSidebarOptionsState();
  renderSessionList();
  return pinned;
}

function applyPinStateUpdate(update) {
  if (!update || typeof update !== "object") return;
  let listChanged = false;
  let optionsChanged = false;
  let missingPinned = false;
  if (Array.isArray(update.pinned)) {
    const next = new Set(update.pinned.filter(Boolean));
    if (next.size !== state.pinned.size || [...next].some((file) => !state.pinned.has(file))) listChanged = true;
    state.pinned = next;
    for (const file of next) {
      if (!findSessionByFile(file)) {
        missingPinned = true;
        break;
      }
    }
  }
  if (Array.isArray(update.archived)) {
    const next = new Set(update.archived.filter(Boolean));
    if (next.size !== state.archived.size || [...next].some((file) => !state.archived.has(file))) {
      listChanged = true;
      optionsChanged = true;
    }
    state.archived = next;
  }
  if (typeof update.autoPin === "boolean" && update.autoPin !== state.autoPin) {
    state.autoPin = update.autoPin;
    optionsChanged = true;
  }
  if (optionsChanged) renderSidebarOptionsState();
  if (listChanged) renderSessionList();
  if (missingPinned) refreshSessionsDebounced();
}

function showArchiveUndoToast(title, onUndo) {
  const shortTitle = title.length > 26 ? `${title.slice(0, 26)}…` : title;
  const el = document.createElement("div");
  el.className = "toast info";
  el.textContent = `已归档「${shortTitle}」 `;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "toast-detail-link toast-action-link";
  undo.textContent = "撤销";
  undo.addEventListener("click", async (event) => {
    event.stopPropagation();
    undo.disabled = true;
    try {
      if (await onUndo()) NotificationCenter.dismiss(el);
    } finally {
      undo.disabled = false;
    }
  });
  el.appendChild(undo);
  NotificationCenter.mount(el, { ms: 6000 });
}

async function setSessionArchived(session, archived, { showUndo = true } = {}) {
  if (!session || !session.file || String(session.file).startsWith("ephemeral-")) {
    toast("当前会话尚未保存，无法归档", "warning", 2600);
    return false;
  }
  const file = session.file;
  const isCurrent = state.activeFile === file || (state.session && state.session.sessionFile === file);
  if (archived && isCurrent && (state.activeMsgCount || 0) === 0 && !state.sessions.some((item) => item.file === file)) {
    toast("当前会话尚未发送消息，无需归档", "info", 2400);
    return false;
  }
  const wasPinned = state.pinned.has(file);
  const title = session.title || (els.sessionName && els.sessionName.value.trim()) || "未命名会话";
  let result;
  try {
    result = await api.setSessionArchived(file, archived === true);
  } catch (error) {
    toast(`${archived ? "归档" : "取消归档"}失败：${errorText(error)}`, "error");
    return false;
  }
  applyPinStateUpdate(result || {
    archived: archived ? [...new Set([...state.archived, file])] : [...state.archived].filter((item) => item !== file),
    pinned: archived ? [...state.pinned].filter((item) => item !== file) : [...state.pinned],
  });
  if (archived) {
    if (isCurrent && !state.sessionArchivedOnly) {
      if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(file, { activateNext: false, force: true });
      const next = pickSessionAfterDelete(state.sessions, file, state.cwd, state.archived);
      if (next) {
        if (window.WorkspaceTabs) WorkspaceTabs.openSession(next.file);
        else await switchToSession(next.file);
      } else {
        await beginNewSession();
      }
    }
    if (showUndo) {
      showArchiveUndoToast(title, async () => {
        const restored = await setSessionArchived({ ...session, file, title }, false, { showUndo: false });
        if (!restored) return false;
        if (wasPinned) {
          const list = await api.setSessionPinned(file, true);
          if (Array.isArray(list)) applyPinStateUpdate({ pinned: list });
        }
        if (isCurrent) {
          if (window.WorkspaceTabs) WorkspaceTabs.openSession(file);
          else await switchToSession(file);
        }
        return true;
      });
    }
  } else {
    const shortTitle = title.length > 26 ? `${title.slice(0, 26)}…` : title;
    toast(`已取消归档「${shortTitle}」`, "info", 2200);
  }
  return true;
}

function activeSessionRecord() {
  const file = state.activeFile || (state.session && state.session.sessionFile);
  if (!file || String(file).startsWith("ephemeral-")) return null;
  const listed = findSessionByFile(file);
  if (listed) return listed;
  if ((state.activeMsgCount || 0) <= 0) return null;
  return { file, cwd: state.cwd, title: (els.sessionName && els.sessionName.value.trim()) || "当前会话" };
}

async function archiveActiveSession() {
  const session = activeSessionRecord();
  if (!session) {
    toast("当前会话尚未发送消息，无需归档", "info", 2400);
    return false;
  }
  const archived = !state.archived.has(session.file);
  return setSessionArchived(session, archived);
}

async function togglePinActiveSession() {
  const session = activeSessionRecord();
  if (!session) {
    toast("当前会话尚未发送消息，无法置顶", "info", 2400);
    return false;
  }
  const pinned = await togglePin(session);
  toast(pinned ? "已置顶当前会话" : "已取消置顶", "info", 1800);
  return pinned;
}

async function setAutoPin(enabled) {
  const next = enabled === true;
  const previous = state.autoPin;
  state.autoPin = next;
  renderSidebarOptionsState();
  try {
    const saved = await api.setAutoPin(next);
    state.autoPin = saved === true;
    renderSidebarOptionsState();
    return state.autoPin;
  } catch (error) {
    state.autoPin = previous;
    renderSidebarOptionsState();
    toast(`自动置顶设置保存失败：${errorText(error)}`, "error");
    return previous;
  }
}

/** 发送消息或加入发送队列时，自动解档并在开启「自动置顶」时立即加入置顶区。 */
function ensureSessionAutoPinned(file, { persist = true } = {}) {
  if (typeof file !== "string" || !file || file.startsWith("ephemeral-")) return false;
  let changed = false;
  if (state.archived && state.archived.has(file)) {
    state.archived.delete(file);
    changed = true;
    if (persist && typeof api.setSessionArchived === "function") {
      api.setSessionArchived(file, false).then((res) => {
        if (res) applyPinStateUpdate(res);
      }).catch(() => {});
    }
  }
  if (state.autoPin && !state.pinned.has(file)) {
    state.pinned.add(file);
    changed = true;
    if (persist && typeof api.setSessionPinned === "function") {
      api.setSessionPinned(file, true).then((list) => {
        if (Array.isArray(list)) applyPinStateUpdate({ pinned: list });
      }).catch(() => {});
    }
  }
  if (changed) {
    if (typeof renderSidebarOptionsState === "function") renderSidebarOptionsState();
    renderSessionList();
  }
  return changed;
}

/** 置顶区：跨项目，固定位于侧边栏顶部（项目之上）。
 *  点击其他项目的置顶会话时，主进程会用会话自己的 cwd 起/重挂进程。 */
function renderPinnedList(matched) {
  const pinnedItems = (state.sessionActiveOnly || state.sessionArchivedOnly)
    ? []
    : matched.filter((s) => state.pinned.has(s.file) && !state.archived.has(s.file));
  els.pinnedSection.hidden = !pinnedItems.length;
  if (els.pinnedSectionCount) {
    els.pinnedSectionCount.textContent = pinnedItems.length ? String(pinnedItems.length) : "";
  }
  if (els.btnUnpinAll) {
    els.btnUnpinAll.hidden = pinnedItems.length < 2;
  }
  if (!pinnedItems.length) {
    reconcileChildren(els.pinnedList, []);
    return;
  }
  const desired = sessionPageRows(els.pinnedList, "__pinned__", pinnedItems, 30, { showProject: true });
  reconcileChildren(els.pinnedList, desired);
}

async function unpinAllSessions() {
  const previous = [...state.pinned].filter((file) => !state.archived.has(file));
  if (!previous.length) return false;
  for (const file of previous) {
    const list = await api.setSessionPinned(file, false).catch(() => null);
    if (Array.isArray(list)) state.pinned = new Set(list);
    else state.pinned.delete(file);
  }
  renderSessionList();
  const el = document.createElement("div");
  el.className = "toast info";
  el.textContent = `已取消全部 ${previous.length} 个置顶会话 `;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "toast-detail-link toast-action-link";
  undo.textContent = "撤销";
  undo.addEventListener("click", async (event) => {
    event.stopPropagation();
    undo.disabled = true;
    try {
      for (const file of previous) {
        const list = await api.setSessionPinned(file, true).catch(() => null);
        if (Array.isArray(list)) state.pinned = new Set(list);
      }
      renderSessionList();
      NotificationCenter.dismiss(el);
    } finally {
      undo.disabled = false;
    }
  });
  el.appendChild(undo);
  NotificationCenter.mount(el, { ms: 6000 });
  return true;
}

if (els.btnUnpinAll) {
  els.btnUnpinAll.addEventListener("click", (event) => {
    event.stopPropagation();
    unpinAllSessions();
  });
}

let lastArchivedBarActive = null;
function renderArchivedSessionBar() {
  const bar = els.archivedSessionBar;
  const activeFile = state.activeFile || (state.session && state.session.sessionFile);
  const archived = !!(activeFile && state.archived && state.archived.has(activeFile));
  if (bar) {
    bar.hidden = !archived;
    if (els.btnUnarchiveActiveKbd) {
      els.btnUnarchiveActiveKbd.textContent = PiPlatform.shortcut("Ctrl+Alt+A");
    }
  }
  if (lastArchivedBarActive !== archived) {
    lastArchivedBarActive = archived;
    if (typeof updateSendButtonTip === "function") updateSendButtonTip();
  }
}

if (els.btnUnarchiveActive) {
  els.btnUnarchiveActive.addEventListener("click", () => { archiveActiveSession(); });
}

let unscopedEmptyEl = null;

const sessionUpdates = document.getElementById("session-updates");
const updateGroups = [...sessionUpdates.querySelectorAll(".session-update")];

function groupSessionUpdates(sessions) {
  const groups = { waiting: [], running: [], attention: [] };
  for (const session of sessions) {
    const file = session.file;
    if (isSessionRunning(file)) {
      const key = findRunDetail(file)?.phase === "waiting" ? "waiting" : "running";
      groups[key].push(session);
    } else if (sessionNeedsAttention(file)) groups.attention.push(session);
  }
  return groups;
}

function renderSessionUpdates(groups) {
  sessionUpdates.hidden = state.sessionArchivedOnly || state.sessionActiveOnly || !!state.sessionFilter.trim()
    || !Object.values(groups).some((items) => items.length);
  if (sessionUpdates.hidden) return;
  for (const row of updateGroups) {
    const items = groups[row.dataset.group];
    row.hidden = !items.length;
    if (row.hidden) continue;
    const session = items[0];
    const title = session.title || "未命名会话";
    const project = sessionProjectInfo(session).label;
    row.dataset.file = session.file;
    row.querySelector("b").textContent = title;
    row.querySelector("small").textContent = items.length > 1 ? `+${items.length - 1}` : project;
    PiTooltip.setText(row, `${project} · ${title}`);
    row.setAttribute("aria-label", `${row.firstElementChild.textContent}，${project}，${title}`);
  }
}

sessionUpdates.addEventListener("click", (event) => {
  const row = event.target.closest(".session-update");
  if (row) WorkspaceTabs.openSession(row.dataset.file);
  else if (event.target.closest("#show-session-updates")) {
    setSessionActiveOnly(true);
    els.btnClearSidebarFilter.focus();
  }
});

function renderSessionList() {
  syncSessionIndex();
  const filter = sessionFilterText();
  const matched = matchingSessions(filter);
  const groups = groupSessionUpdates(matched);
  renderSessionUpdates(groups);
  renderPinnedList(matched);

  const desired = [];
  const appendStatusGroup = (label, sessions, cls, opts) => {
    if (!sessions.length) return;
    const head = document.createElement("div");
    head.className = `session-group-head session-status-group ${cls}`;
    head.innerHTML = `<span>${label}</span><span class="session-group-count">${sessions.length}</span>`;
    desired.push(head);
    for (const session of sessions) desired.push(sessionItemEl(session, opts));
  };
  let visible = [];
  if (state.sessionArchivedOnly) {
    // 只看已归档：跨工作区平铺，保留清晰的项目徽章（顶部状态条显示计数与返回全部）
    visible = matched;
    desired.push(...sessionPageRows(els.sessionList, "__archived__", visible, SESSION_PAGE_STEP,
      { showProject: true, placement: "archived" }));
  } else if (state.sessionActiveOnly) {
    for (const row of updateGroups) {
      const key = row.dataset.group;
      appendStatusGroup(row.firstElementChild.textContent, groups[key], key, { showProject: true, placement: key });
    }
    visible = Object.values(groups).flat();
  } else if (state.sidebarGroupByProject === false || !unscopedCollapsed || filter) {
    const flat = state.sidebarGroupByProject === false;
    visible = matched.filter(s => !state.pinned.has(s.file) && (flat || isRecentUnscopedSession(s)));
    desired.push(...sessionPageRows(els.sessionList, flat ? "__flat__" : "", visible, UNSCOPED_SESSION_LIMIT,
      { showProject: flat, placement: flat ? "flat" : "recent" }));
  }
  let contentMatchCount = 0;
  if (filter && state.sessionSearchMatches?.length) {
    // 置顶会话也可能只命中正文，不能把所有置顶项都排除。
    contentMatchCount = renderContentMatchGroup(desired, new Set(matched.map((s) => s.file)));
  }
  const help = els.sidebarSearch.querySelector(".session-search-help");
  help.hidden = !filter;
  if (filter) {
    const total = (state.sessionActiveOnly ? visible.length : matched.length) + contentMatchCount;
    const message = contentSearchPending ? "正在搜索正文…" : total ? `${total} 条匹配` : "没有匹配项";
    if (help.firstElementChild.textContent !== message) help.firstElementChild.textContent = message;
  }

  if (!filter && !visible.length && (state.sessionArchivedOnly || state.sessionActiveOnly
    || state.sidebarGroupByProject === false || !unscopedCollapsed)) {
    const label = state.sessionArchivedOnly ? "暂无已归档会话" : state.sessionActiveOnly ? "暂无会话动态" : "暂无会话";
    if (!unscopedEmptyEl) {
      unscopedEmptyEl = document.createElement("div");
      unscopedEmptyEl.className = "project-session-empty";
    }
    if (unscopedEmptyEl.textContent !== label) unscopedEmptyEl.textContent = label;
    reconcileChildren(els.sessionList, [unscopedEmptyEl]);
  } else {
    reconcileChildren(els.sessionList, desired);
  }
  const flatMode = state.sessionActiveOnly || state.sessionArchivedOnly || state.sidebarGroupByProject === false;
  const showUnscoped = flatMode || !unscopedCollapsed || !!state.sessionFilter.trim();
  els.unscopedGroup.classList.toggle("active-only", flatMode);
  els.unscopedHead.hidden = flatMode || (!!filter && !visible.length);
  els.unscopedHead.setAttribute("aria-expanded", String(showUnscoped));
  els.unscopedHead.classList.toggle("expanded", showUnscoped);
  els.unscopedHead.classList.toggle("active", !!state.cwd && isEmptyProjectCwd(state.cwd));
  els.sessionList.hidden = !showUnscoped;
  renderProjects({ syncTabstop: false, matched });
  renderSidebarOptionsState();
  renderArchivedSessionBar();
  ensureSessionRowTabstop();
  if (isSidebarOptionsMenuOpen()) positionSidebarOptionsMenu();
  if (window.WorkspaceTabs) WorkspaceTabs.render();
}

function updateSessionRunPhase(row, phase) {
  const waiting = phase === "waiting";
  if (row.classList.contains("waiting") !== waiting) {
    row.classList.toggle("waiting", waiting);
    row.classList.toggle("running", !waiting);
    const marker = row.querySelector(".session-run, .session-attention.waiting");
    marker.className = waiting ? "session-attention waiting" : "run-spin session-run";
    marker.setAttribute("aria-label", waiting ? "等待你确认" : "正在运行");
  }
  const previousTip = row.dataset.tip;
  const statusLine = `● ${waiting ? "待你确认" : runPhaseLabel(phase)}`;
  const tip = previousTip.slice(0, previousTip.lastIndexOf("\n") + 1) + statusLine;
  if (tip !== previousTip) PiTooltip.setText(row, tip);
}

function updateSidebarRunPhases() {
  const rows = document.querySelectorAll(".session-item.running[data-file], .session-item.waiting[data-file]");
  for (const row of rows) {
    updateSessionRunPhase(row, findRunDetail(row.dataset.file)?.phase);
  }
  const latestRuns = latestProjectRuns();
  for (const row of els.projectList.querySelectorAll(".project-item.running")) {
    const marker = row.querySelector(".project-run");
    const tip = runPhaseLabel(latestRuns.get(row.dataset.cwd)?.phase);
    if (tip !== marker.dataset.tip) PiTooltip.setText(marker, tip);
  }
}

function applyRunningSessions(running, render = true) {
  const rawItems = (Array.isArray(running) ? running : [])
    .filter((item) => item && item.file)
    .map((item) => {
      const existing = findSessionByFile(item.file);
      const canonicalFile = existing ? existing.file : item.file;
      return {
        file: canonicalFile,
        fileKey: normalizePathKey(canonicalFile),
        cwd: canonicalProjectCwd(item.cwd || existing?.cwd || ""),
        phase: item.phase || null,
        startedAt: Number.isFinite(item.startedAt) ? item.startedAt : null,
        title: typeof item.title === "string" ? item.title.trim() : "",
        backend: typeof item.backend === "string" ? item.backend : "",
      };
    });
  const items = [];
  const seenItemKeys = new Set();
  for (const item of rawItems) {
    if (!item.fileKey || seenItemKeys.has(item.fileKey)) continue;
    seenItemKeys.add(item.fileKey);
    items.push(item);
  }
  const prevRunning = state.runningSessions;
  const prevRunningByKey = new Map();
  for (const [f, c] of prevRunning) prevRunningByKey.set(normalizePathKey(f), c);
  const prevDetailsByKey = new Map();
  for (const [f, d] of state.runDetails) prevDetailsByKey.set(normalizePathKey(f), d);

  const next = new Map(items.map((item) => [item.file, item.cwd]));
  const details = new Map(items.map((item) => [item.file, item]));
  const nextKeys = new Set(items.map((item) => item.fileKey));
  const membershipChanged = next.size !== prevRunning.size ||
    items.some(({ fileKey, cwd, phase }) => normalizePathKey(prevRunningByKey.get(fileKey) || "") !== normalizePathKey(cwd) ||
      !prevRunningByKey.has(fileKey) ||
      (phase === "waiting") !== (prevDetailsByKey.get(fileKey)?.phase === "waiting"));
  const detailsChanged = details.size !== state.runDetails.size || items.some(({ fileKey, phase, startedAt, title, backend }) => {
    const old = prevDetailsByKey.get(fileKey);
    return !old || old.phase !== phase || old.startedAt !== startedAt || (old.title || "") !== title || (old.backend || "") !== backend;
  });
  let sessionsChanged = false;
  let needsRefresh = false;
  for (const item of items) {
    if (String(item.file).startsWith("ephemeral-")) continue;
    const existing = findSessionByFile(item.file);
    const becameRunning = !prevRunningByKey.has(item.fileKey);
    if (!existing) {
      if (upsertSessionEntry({
        file: item.file,
        cwd: item.cwd,
        title: item.title,
        backend: item.backend,
        mtime: item.startedAt || Date.now(),
        touch: true,
        render: false,
      })) sessionsChanged = true;
      needsRefresh = true;
    } else {
      const targetMtime = item.startedAt || (becameRunning ? Date.now() : 0);
      const shouldTouch = becameRunning || (targetMtime > (existing.mtime || 0));
      const shouldUpdateTitle = !!(item.title && !isGenericSessionTitle(item.title) && !existing.name && isGenericSessionTitle(existing.title));
      const shouldUpdateBackend = !!(item.backend && !existing.backend);
      const shouldUpdateCwd = !!(item.cwd && !existing.cwd);
      if (shouldTouch || shouldUpdateTitle || shouldUpdateBackend || shouldUpdateCwd) {
        if (upsertSessionEntry({
          file: existing.file,
          cwd: item.cwd,
          title: item.title,
          backend: item.backend,
          mtime: targetMtime || Date.now(),
          touch: shouldTouch,
          render: false,
        })) sessionsChanged = true;
      }
    }
  }
  if (!membershipChanged && !detailsChanged && !sessionsChanged) return;
  state.runningSessions = next;
  state.runDetails = details;
  for (const file of state.runStarts.keys()) {
    if (!nextKeys.has(normalizePathKey(file))) state.runStarts.delete(file);
  }
  for (const item of items) {
    if (item.startedAt) state.runStarts.set(item.file, item.startedAt);
  }
  const activeRun = state.activeFile && findRunDetail(state.activeFile);
  if (activeRun) setRunPhase(activeRun.phase, { startedAt: activeRun.startedAt });
  else if (state.activeFile && !isSessionRunning(state.activeFile)) setRunPhase(null);
  if (render && (membershipChanged || sessionsChanged)) renderSessionList();
  else if (render) updateSidebarRunPhases();
  if (needsRefresh) refreshSessionsDebounced();
}

/** 启动/切换项目后拉取一次运行状态（之后由主进程推送增量更新） */
async function refreshPoolStatus(render = true) {
  const running = await api.poolStatus();
  if (!Array.isArray(running)) return;
  applyRunningSessions(running, render);
}

function pickSessionAfterDelete(sessions, deletedFile, cwd, archivedSet = null) {
  const remaining = sessions.filter((session) => session.file !== deletedFile && !(archivedSet && archivedSet.has(session.file)));
  return remaining.find((session) => session.cwd === cwd) || remaining[0] || null;
}

async function deleteSession(session) {
  if (!session || !session.file || String(session.file).startsWith("ephemeral-")) {
    toast("会话还未保存", "warning");
    return;
  }
  const file = session.file;
  const isCurrent = state.activeFile === file || (state.session && state.session.sessionFile === file);
  const running = isSessionRunning(file);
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
  const fileKey = normalizePathKey(file);
  pendingStubs.delete(fileKey);
  state.sessions = state.sessions.filter((item) => normalizePathKey(item.file) !== fileKey);
  for (const map of [state.runningSessions, state.runDetails, state.runStarts]) {
    if (!map) continue;
    for (const key of [...map.keys()]) {
      if (normalizePathKey(key) === fileKey) map.delete(key);
    }
  }
  state.lastEventSeqByFile?.delete(file);
  if (typeof pruneSessionRunMetrics === "function") pruneSessionRunMetrics(file);
  if (state.pinned.has(file)) {
    const list = await api.setSessionPinned(file, false);
    if (Array.isArray(list)) state.pinned = new Set(list);
  }
  if (state.archived.has(file)) {
    const resArchive = await api.setSessionArchived(file, false);
    if (resArchive && Array.isArray(resArchive.archived)) state.archived = new Set(resArchive.archived);
  }
  renderSidebarOptionsState();
  if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(file, { activateNext: !isCurrent, force: true });
  renderSessionList();
  toast("会话已删除", "info", 2500);
  if (!isCurrent) return;
  const next = pickSessionAfterDelete(state.sessions, file, state.cwd, state.archived);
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
const GENERIC_SESSION_TITLES = new Set(["", "会话", "未命名会话", "新会话", "(empty session)"]);

function isGenericSessionTitle(title) {
  return GENERIC_SESSION_TITLES.has(typeof title === "string" ? title.trim() : "");
}

function upsertSessionEntry({
  file,
  cwd = "",
  title = "",
  name = "",
  backend = "",
  mtime = null,
  touch = true,
  forceTitle = false,
  render = true,
} = {}) {
  if (typeof file !== "string" || !file || file.startsWith("ephemeral-")) return false;
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  const cleanName = typeof name === "string" ? name.trim() : "";
  const resolvedCwd = canonicalProjectCwd(cwd || "");
  const resolvedMtime = Number.isFinite(mtime) && mtime > 0 ? mtime : Date.now();
  const fileKey = normalizePathKey(file);
  if (!fileKey) return false;
  const existing = findSessionByFile(file);
  if (existing) {
    let changed = false;
    let needSort = false;
    if (resolvedCwd && !existing.cwd) {
      existing.cwd = resolvedCwd;
      changed = true;
    }
    if (backend && !existing.backend) {
      existing.backend = backend;
      changed = true;
    }
    if (cleanName) {
      if (existing.name !== cleanName || existing.title !== cleanName) {
        existing.name = cleanName;
        existing.title = cleanName;
        changed = true;
      }
    } else if (cleanTitle && !isGenericSessionTitle(cleanTitle)) {
      if (forceTitle) {
        if (existing.name !== cleanTitle || existing.title !== cleanTitle) {
          existing.name = cleanTitle;
          existing.title = cleanTitle;
          changed = true;
        }
      } else if (!existing.name && isGenericSessionTitle(existing.title)) {
        existing.title = cleanTitle;
        changed = true;
      }
    }
    if (touch) {
      const nextMtime = Math.max(existing.mtime || 0, resolvedMtime);
      if (nextMtime > (existing.mtime || 0)) {
        existing.mtime = nextMtime;
        changed = true;
        needSort = true;
      }
    }
    const stub = pendingStubs.get(fileKey);
    if (stub && stub.entry !== existing) stub.entry = existing;
    if (needSort) {
      state.sessions = [...state.sessions].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    }
    if (changed && render) renderSessionList();
    return changed;
  }
  const resolvedTitle = cleanName || cleanTitle || "(empty session)";
  const entry = {
    file,
    id: null,
    cwd: resolvedCwd,
    timestamp: new Date(resolvedMtime).toISOString(),
    ...(backend ? { backend } : {}),
    name: cleanName || (forceTitle && cleanTitle && !isGenericSessionTitle(cleanTitle) ? cleanTitle : null),
    title: resolvedTitle,
    mtime: resolvedMtime,
    size: 0,
  };
  pendingStubs.set(fileKey, { file, entry, addedAt: Date.now() });
  state.sessions = [entry, ...state.sessions].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  if (render) renderSessionList();
  return true;
}

function upsertCurrentSessionEntry(title) {
  const file = state.activeFile;
  if (!file || file.startsWith("ephemeral-")) return;
  upsertSessionEntry({
    file,
    cwd: state.cwd || "",
    title: title || "",
    backend: state.session?.backend || "",
    mtime: Date.now(),
    touch: true,
    render: true,
  });
}

/** 离开当前会话前快照：之后据此判断是否需要「空会话自动清理」
 *  ignorePending=true 时忽略未发送附件/识图等待（用户主动关闭标签 = 放弃会话）。 */
function snapshotActiveSession({ ignorePending = false } = {}) {
  return {
    file: state.activeFile,
    empty:
      !state.isStreaming &&
      (state.activeMsgCount || 0) === 0 &&
      !isSessionRunning(state.activeFile) &&
      // 识图等待中消息尚未发出：切走不能当空会话清理，否则会话连同队列消息一起消失
      (ignorePending || !(state.pendingVisionBlocks || []).some(block => block.__file === state.activeFile)) &&
      // 首条请求可能已被拒绝并退回队列，仍须保留会话供用户取回附件和重试。
      (ignorePending || !state.sendQueues.get(state.activeFile || "__pending__")?.items.length) &&
      // 已附加图片/文件但尚未发送：切走不能当空会话清理，否则新会话连同附件一起消失
      (ignorePending || !composerHasPendingContent()),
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
    // 主进程复核后再移除列表和置顶，避免误隐藏已收到消息或已切回的会话。
    const result = await api.deleteSessionIfEmpty(prev.file, force);
    if (!result?.ok) throw new Error(result?.error || "空会话清理失败");
    if ((!result.deleted && !result.missing) || (!force && prev.file === state.activeFile)) return;
    if (isSessionRunning(prev.file)) return;
    const prevKey = normalizePathKey(prev.file);
    pendingStubs.delete(prevKey);
    state.lastEventSeqByFile?.delete(prev.file);
    if (typeof pruneSessionRunMetrics === "function") pruneSessionRunMetrics(prev.file);
    if (state.sessions.some((s) => normalizePathKey(s.file) === prevKey)) {
      state.sessions = state.sessions.filter((s) => normalizePathKey(s.file) !== prevKey);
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
  } catch (error) {
    console.warn("空会话清理失败", error);
  }
}

async function fetchSessionSnapshot() {
  const res = await api.listSessions();
  if (!res || !res.ok) return false;
  const now = Date.now();
  const incoming = [];
  const byFile = new Map();
  for (const raw of Array.isArray(res.sessions) ? res.sessions : []) {
    if (!raw || !raw.file) continue;
    const session = { ...raw, ...(raw.cwd ? { cwd: canonicalProjectCwd(raw.cwd) } : {}) };
    const key = normalizePathKey(session.file);
    if (!key || byFile.has(key)) continue;
    byFile.set(key, session);
    incoming.push(session);
  }
  // 占位条目：文件已在磁盘出现（用真实数据，保留已知非空标题和较新活跃时间）或超时（从未落盘）则移除
  if (pendingStubs.size) {
    for (const [fileKey, stub] of pendingStubs) {
      const disk = byFile.get(fileKey);
      if (disk) {
        if (stub.entry) {
          if (stub.entry.name && !disk.name) {
            disk.name = stub.entry.name;
            disk.title = stub.entry.title || stub.entry.name;
          } else if (stub.entry.title && !isGenericSessionTitle(stub.entry.title) && !disk.name && isGenericSessionTitle(disk.title)) {
            disk.title = stub.entry.title;
          }
          if (stub.entry.mtime && stub.entry.mtime > (disk.mtime || 0)) disk.mtime = stub.entry.mtime;
          if (stub.entry.backend && !disk.backend) disk.backend = stub.entry.backend;
        }
        pendingStubs.delete(fileKey);
      } else if (now - stub.addedAt > STUB_TTL && !isSessionRunning(stub.file || stub.entry?.file || fileKey)) {
        pendingStubs.delete(fileKey);
      }
    }
  }
  const merged = pendingStubs.size ? [...pendingStubs.values()].map((s) => s.entry).concat(incoming) : incoming;
  for (const session of merged) {
    const run = findRunDetail(session.file);
    if (!run) continue;
    if (run.startedAt && run.startedAt > (session.mtime || 0)) session.mtime = run.startedAt;
    if (run.title && !isGenericSessionTitle(run.title) && !session.name && isGenericSessionTitle(session.title)) {
      session.title = run.title;
    }
    if (run.backend && !session.backend) session.backend = run.backend;
  }
  merged.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  state.sessions = merged;
  if (Array.isArray(res.pinned)) state.pinned = new Set(res.pinned);
  if (Array.isArray(res.archived)) state.archived = new Set(res.archived);
  if (typeof res.autoPin === "boolean") state.autoPin = res.autoPin;
  updateSessionIdentity();
  return true;
}

let sessionsRefresh = null;
function refreshSessions(render = true) {
  if (sessionsRefresh) {
    sessionsRefresh.render ||= render;
    return sessionsRefresh.promise;
  }
  const request = { render };
  sessionsRefresh = request;
  request.promise = fetchSessionSnapshot()
    .finally(() => { sessionsRefresh = null; })
    .then(changed => { if (changed && request.render) renderSessionList(); });
  return request.promise;
}

let sessionsTimer = null;
function refreshSessionsDebounced() {
  clearTimeout(sessionsTimer);
  sessionsTimer = setTimeout(refreshSessions, 1200);
}

// --- 侧边栏显示与筛选选项弹层（分段筛选 / 按项目分组 / 自动置顶） / 搜索 / 未分组开合 ---

const SIDEBAR_ACTIVE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.1 1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderSidebarOptionsState() {
  const activeOnly = !!state.sessionActiveOnly;
  const archivedOnly = !!state.sessionArchivedOnly;
  const groupByProject = state.sidebarGroupByProject !== false;
  const autoPin = state.autoPin === true;
  const archivedCount = state.sessions.reduce((count, s) => count + (state.archived.has(s.file) ? 1 : 0), 0);
  const activeCount = activeOnly ? state.sessions.reduce((count, s) => count +
    (!state.archived.has(s.file) && (isSessionRunning(s.file) || sessionNeedsAttention(s.file)) ? 1 : 0), 0) : 0;
  if (els.projectsSectionTitle) {
    const showProjects = groupByProject && !archivedOnly && !activeOnly;
    els.btnToggleProjects.hidden = !showProjects;
    els.projectsSectionTitle.hidden = showProjects;
    const base = groupByProject ? "项目" : "最近会话";
    els.projectsSectionTitle.textContent = archivedOnly
      ? `${base}（已归档）`
      : activeOnly
        ? "跨项目动态"
        : base;
  }
  if (els.btnArchivedSessions) {
    els.btnArchivedSessions.classList.toggle("active", archivedOnly);
    els.btnArchivedSessions.setAttribute("aria-pressed", String(archivedOnly));
    PiTooltip.setText(
      els.btnArchivedSessions,
      archivedOnly
        ? "返回全部会话"
        : archivedCount > 0 ? `查看已归档会话（${archivedCount}）` : "查看已归档会话",
    );
  }
  if (els.archivedSessionsBadge) {
    els.archivedSessionsBadge.hidden = archivedCount === 0;
    els.archivedSessionsBadge.textContent = archivedCount > 99 ? "99+" : String(archivedCount);
  }
  if (els.sidebarFilterBanner) {
    const showBanner = archivedOnly || activeOnly;
    els.sidebarFilterBanner.hidden = !showBanner;
    if (showBanner) {
      if (els.sidebarFilterBannerIcon) {
        els.sidebarFilterBannerIcon.innerHTML = archivedOnly ? SESSION_ARCHIVE_ICON : SIDEBAR_ACTIVE_ICON;
      }
      if (els.sidebarFilterBannerLabel) {
        els.sidebarFilterBannerLabel.textContent = archivedOnly
          ? `已归档 · ${archivedCount}`
          : `全部动态 · ${activeCount}`;
      }
    }
  }
  if (els.btnActiveSessions) {
    els.btnActiveSessions.classList.toggle("active", activeOnly || !groupByProject);
    const tip = archivedOnly
      ? "显示与筛选选项（仅看已归档）"
      : activeOnly
        ? "显示与筛选选项（仅看会话动态）"
        : "显示与筛选选项";
    PiTooltip.setText(els.btnActiveSessions, tip);
  }
  if (els.sidebarFilterAll) els.sidebarFilterAll.setAttribute("aria-pressed", String(!activeOnly && !archivedOnly));
  if (els.sidebarFilterActive) els.sidebarFilterActive.setAttribute("aria-pressed", String(activeOnly));
  if (els.sidebarFilterArchived) els.sidebarFilterArchived.setAttribute("aria-pressed", String(archivedOnly));
  if (els.sidebarArchivedCount) {
    els.sidebarArchivedCount.hidden = archivedCount === 0;
    els.sidebarArchivedCount.textContent = String(archivedCount);
  }
  if (els.sidebarOptionGroupByProject) els.sidebarOptionGroupByProject.setAttribute("aria-checked", String(groupByProject));
  if (els.sidebarOptionAutoPin) els.sidebarOptionAutoPin.setAttribute("aria-checked", String(autoPin));
  if (els.btnAutoPin) {
    els.btnAutoPin.classList.toggle("active", autoPin);
    els.btnAutoPin.setAttribute("aria-pressed", String(autoPin));
    els.btnAutoPin.textContent = autoPin ? "已开启" : "已关闭";
    els.btnAutoPin.setAttribute("aria-label", autoPin ? "发送消息时自动置顶会话：已开启" : "发送消息时自动置顶会话：已关闭");
  }
}

function setSidebarFilterMode(mode) {
  state.sessionActiveOnly = mode === "active";
  state.sessionArchivedOnly = mode === "archived";
  renderSidebarOptionsState();
  renderSessionList();
}

function setSessionActiveOnly(on) {
  setSidebarFilterMode(on ? "active" : "all");
}

function setSessionArchivedOnly(on) {
  setSidebarFilterMode(on ? "archived" : "all");
}

function setSidebarGroupByProject(enabled) {
  state.sidebarGroupByProject = enabled !== false;
  saveGroupByProject(state.sidebarGroupByProject);
  renderSidebarOptionsState();
  renderSessionList();
}

function isSidebarOptionsMenuOpen() {
  return !!(els.sidebarOptionsMenu && !els.sidebarOptionsMenu.classList.contains("hidden"));
}

function positionSidebarOptionsMenu() {
  const menu = els.sidebarOptionsMenu;
  const trigger = els.btnActiveSessions;
  if (!menu || !trigger) return;
  const rect = trigger.getBoundingClientRect();
  const edge = 8;
  const width = menu.offsetWidth || 268;
  const height = menu.offsetHeight || 132;
  let left = rect.left;
  if (left + width > window.innerWidth - edge) left = rect.right - width;
  left = Math.max(edge, Math.min(left, window.innerWidth - width - edge));
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - edge) top = Math.max(edge, rect.top - height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.classList.toggle("tip-below", top < 110);
}

function closeSidebarOptionsMenu({ restoreFocus = false } = {}) {
  if (!isSidebarOptionsMenuOpen()) return;
  els.sidebarOptionsMenu.classList.add("hidden");
  els.sidebarOptionsMenu.classList.remove("show-auto-pin-tip");
  if (els.btnActiveSessions) {
    els.btnActiveSessions.classList.remove("open");
    els.btnActiveSessions.setAttribute("aria-expanded", "false");
    if (restoreFocus) els.btnActiveSessions.focus();
  }
}

function openSidebarOptionsMenu() {
  const menu = els.sidebarOptionsMenu;
  const trigger = els.btnActiveSessions;
  if (!menu || !trigger) return;
  closeSessionMenu();
  renderSidebarOptionsState();
  menu.classList.remove("hidden", "show-auto-pin-tip");
  trigger.classList.add("open");
  trigger.setAttribute("aria-expanded", "true");
  positionSidebarOptionsMenu();
}

function sidebarOptionRows() {
  return [els.sidebarOptionGroupByProject, els.sidebarOptionAutoPin].filter(Boolean);
}

if (els.btnArchivedSessions) {
  els.btnArchivedSessions.addEventListener("click", (event) => {
    event.stopPropagation();
    closeSidebarOptionsMenu();
    setSessionArchivedOnly(!state.sessionArchivedOnly);
  });
}

if (els.btnClearSidebarFilter) {
  els.btnClearSidebarFilter.addEventListener("click", (event) => {
    event.stopPropagation();
    setSidebarFilterMode("all");
  });
}

if (els.btnActiveSessions && els.sidebarOptionsMenu) {
  els.btnActiveSessions.addEventListener("click", (event) => {
    event.stopPropagation();
    if (isSidebarOptionsMenuOpen()) closeSidebarOptionsMenu();
    else {
      openSidebarOptionsMenu();
      els.sidebarOptionGroupByProject?.focus({ preventScroll: true });
    }
  });
  els.sidebarOptionsMenu.addEventListener("click", (event) => {
    const filterBtn = event.target.closest("[data-sidebar-filter]");
    if (!filterBtn) return;
    event.stopPropagation();
    setSidebarFilterMode(filterBtn.dataset.sidebarFilter);
  });
  els.sidebarOptionGroupByProject?.addEventListener("click", (event) => {
    event.stopPropagation();
    setSidebarGroupByProject(state.sidebarGroupByProject === false);
  });
  els.sidebarOptionAutoPin?.addEventListener("click", (event) => {
    if (event.target.closest("#sidebar-auto-pin-info")) return;
    event.stopPropagation();
    setAutoPin(!state.autoPin);
  });
  els.sidebarAutoPinInfo?.addEventListener("click", (event) => {
    event.stopPropagation();
    els.sidebarAutoPinInfo.focus({ preventScroll: true });
    els.sidebarOptionsMenu.classList.add("show-auto-pin-tip");
  });
  els.sidebarAutoPinInfo?.addEventListener("pointerenter", () => {
    els.sidebarOptionsMenu.classList.add("show-auto-pin-tip");
  });
  els.sidebarAutoPinInfo?.addEventListener("pointerleave", () => {
    if (document.activeElement !== els.sidebarAutoPinInfo) {
      els.sidebarOptionsMenu.classList.remove("show-auto-pin-tip");
    }
  });
  els.sidebarAutoPinInfo?.addEventListener("focus", () => {
    els.sidebarOptionsMenu.classList.add("show-auto-pin-tip");
  });
  els.sidebarAutoPinInfo?.addEventListener("blur", () => {
    els.sidebarOptionsMenu.classList.remove("show-auto-pin-tip");
  });
  els.sidebarOptionsMenu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSidebarOptionsMenu({ restoreFocus: true });
      return;
    }
    if (event.key === "Tab") {
      closeSidebarOptionsMenu();
      return;
    }
    const rows = sidebarOptionRows();
    const index = rows.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      let next = 0;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = rows.length - 1;
      else if (index < 0) next = event.key === "ArrowUp" ? rows.length - 1 : 0;
      else next = (index + (event.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length;
      rows[next]?.focus();
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && index >= 0) {
      event.preventDefault();
      rows[index].click();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!isSidebarOptionsMenuOpen()) return;
    if (els.sidebarOptionsMenu.contains(event.target) || els.btnActiveSessions.contains(event.target)) return;
    closeSidebarOptionsMenu();
  }, true);
  window.addEventListener("blur", () => closeSidebarOptionsMenu());
  window.addEventListener("resize", () => {
    if (isSidebarOptionsMenuOpen()) positionSidebarOptionsMenu();
  });
  sidebarScrollEl?.addEventListener("scroll", () => closeSidebarOptionsMenu(), { passive: true });
} else if (els.btnActiveSessions) {
  els.btnActiveSessions.addEventListener("click", () => setSessionActiveOnly(!state.sessionActiveOnly));
}

if (els.btnAutoPin) {
  els.btnAutoPin.addEventListener("click", () => { setAutoPin(!state.autoPin); });
}
renderSidebarOptionsState();

// 与反重力（Antigravity）一致的一键归档与置顶快捷键：
// macOS: ⌥⌘A 归档 / ⌥⌘P 置顶；Windows & Linux: Ctrl+Alt+A 归档 / Ctrl+Alt+P（及 Alt+Shift+P）置顶。
if (typeof Shortcuts !== "undefined" && typeof Shortcuts.register === "function") {
  Shortcuts.register({
    keys: "Ctrl+Alt+A",
    group: "会话与导航",
    desc: "归档 / 取消归档当前会话",
    when: () => !Shortcuts.dialogOpen(),
    run: () => { archiveActiveSession(); },
  });
  Shortcuts.register({
    keys: "Ctrl+Alt+P",
    group: "会话与导航",
    desc: "置顶 / 取消置顶当前会话",
    when: () => !Shortcuts.dialogOpen(),
    run: () => { togglePinActiveSession(); },
  });
  if (typeof PiPlatform !== "undefined" && !PiPlatform.isMac) {
    Shortcuts.register({
      keys: "Alt+Shift+P",
      when: () => !Shortcuts.dialogOpen(),
      run: () => { togglePinActiveSession(); },
    });
  }
}

/** 搜索框平时收起（DSH 工作区标题行的放大镜），快捷键与命令面板通过这里展开并聚焦 */
function setSidebarSearchOpen(open) {
  els.sidebarSearch.hidden = !open;
  els.btnSidebarSearch.classList.toggle("active", open);
  els.btnSidebarSearch.setAttribute("aria-expanded", String(open));
}

function focusSessionSearch() {
  if (state.sidebarCollapsed) setSidebarCollapsed(false);
  setSidebarSearchOpen(true);
  els.sessionFilter.focus();
  els.sessionFilter.select();
}

function updateSessionFilter() {
  if (state.sessionFilter === els.sessionFilter.value) return;
  state.sessionFilter = els.sessionFilter.value;
  searchProjectExpansion.clear();
  searchProjectsCollapsed = false;
  scheduleSessionContentSearch();
  renderSessionList();
}

function clearSessionSearch() {
  if (!els.sessionFilter.value) return;
  els.sessionFilter.value = "";
  updateSessionFilter();
}

els.btnSidebarSearch.addEventListener("click", () => {
  if (els.sidebarSearch.hidden) return focusSessionSearch();
  clearSessionSearch();
  setSidebarSearchOpen(false);
});
els.sessionFilter.addEventListener("keydown", (e) => {
  if (PiPlatform.isImeKey(e)) return;
  if (["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) {
    const rows = visibleSessionRows();
    const target = e.key === "ArrowUp" ? rows.at(-1) : rows[0];
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Enter") target.click();
    else focusSessionRow(target);
    return;
  }
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  clearSessionSearch();
  setSidebarSearchOpen(false);
  els.btnSidebarSearch.focus();
});
els.sessionFilter.addEventListener("blur", () => {
  if (!els.sessionFilter.value.trim()) setSidebarSearchOpen(false);
});

function toggleUnscopedGroup() {
  unscopedCollapsed = !unscopedCollapsed;
  try {
    localStorage.setItem(UNSCOPED_COLLAPSED_KEY, unscopedCollapsed ? "1" : "0");
  } catch { /* 忽略持久化失败 */ }
  renderSessionList();
}

els.unscopedHead.addEventListener("click", (e) => {
  if (e.target.closest(".project-actions")) return;
  toggleUnscopedGroup();
});
els.unscopedHead.addEventListener("keydown", (e) => {
  if (e.target !== els.unscopedHead || (e.key !== "Enter" && e.key !== " ")) return;
  e.preventDefault();
  toggleUnscopedGroup();
});

els.sessionFilter.addEventListener("input", event => {
  if (!event.isComposing) updateSessionFilter();
});
els.sessionFilter.addEventListener("compositionend", updateSessionFilter);

// --- 全文搜索：过滤词 >= 2 个字符时搜会话正文，结果追加在标题匹配下方 ----------

let contentSearchSeq = 0;
let contentSearchTimer = null;
let contentSearchPending = false;

function scheduleSessionContentSearch() {
  if (contentSearchPending && !contentSearchTimer) api.searchSessions("").catch((error) => console.warn(error));
  clearTimeout(contentSearchTimer);
  const seq = ++contentSearchSeq;
  const query = state.sessionFilter.trim();
  state.sessionSearchMatches = [];
  contentSearchPending = query.length >= 2;
  if (!contentSearchPending) return;
  contentSearchTimer = setTimeout(async () => {
    contentSearchTimer = null;
    const res = await api.searchSessions(query).catch((error) => ({ ok: false, error: errorText(error) }));
    if (seq !== contentSearchSeq || query !== state.sessionFilter.trim()) return;
    contentSearchPending = false;
    if (res?.ok) state.sessionSearchMatches = res.matches || [];
    else toast(res?.error || "会话搜索失败", "error");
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

function renderContentMatchGroup(target, excludeFiles) {
  const matches = state.sessionSearchMatches.filter(({ file }) => !excludeFiles.has(file)
    && (state.sessionArchivedOnly ? state.archived.has(file) : !state.archived.has(file))
    && (!state.sessionActiveOnly || isSessionRunning(file) || sessionNeedsAttention(file)));
  if (!matches.length) return 0;
  const head = document.createElement("div");
  head.className = "session-group-head session-search-group";
  head.innerHTML = `<span>内容匹配</span><span class="session-group-count">${matches.length}</span>`;
  target.push(head);
  const query = state.sessionFilter.trim();
  for (const match of matches) {
    const el = document.createElement("div");
    el.className = "session-item session-search-hit";
    el.dataset.file = match.file;
    el.dataset.searchQuery = query;
    el.dataset.searchKind = match.kind || "";
    el.dataset.toolId = match.toolCallId || "";
    el.setAttribute("role", "option");
    el.tabIndex = -1;
    const absTime = formatAbsSessionTime(match.mtime);
    el.innerHTML =
      `<div class="session-main">` +
      `<div class="session-title-row"><div class="session-title" data-tip="${escapeHtml(match.title || "")}">${escapeHtml(match.title || "未命名会话")}</div></div>` +
      `<div class="session-search-snippet">${match.kind === "tool" ? "工具 · " : match.kind === "thinking" ? "思考 · " : ""}${highlightQueryInSnippet(match.snippet || "", query)}</div>` +
      `<div class="session-meta">${match.cwd ? `<span class="session-proj">${escapeHtml(projectName(match.cwd))}</span>` : ""}` +
      `<span${absTime ? ` data-tip="${escapeHtml(absTime)}"` : ""}>${fmtTime(match.mtime)}</span>` +
      `${match.count > 1 ? `<span>${match.count >= 99 ? "99+" : match.count} 处</span>` : ""}</div>` +
      `</div>`;
    target.push(el);
  }
  return matches.length;
}

let sessionPrepareSeq = 0;
let sessionPreparePromise = null;
let pendingNewSessionFile = null;
let pendingNewSessionPrev = null;

/** 项目/会话导航取代了乐观新会话；返回新建前的真实会话快照供调用方清理。 */
function invalidatePendingNewSession() {
  if (typeof sessionSwitchSeq === "number") sessionSwitchSeq++;
  queuedSwitchFile = null;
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

function beginNewSession(targetCwd = null) {
  const cwd = (typeof targetCwd === "string" && targetCwd) || state.cwd;
  if (!cwd) return Promise.resolve(false);
  const switchingProject = cwd !== state.cwd;
  if (!switchingProject && sessionPreparePromise && pendingNewSessionFile) {
    els.input.focus();
    return sessionPreparePromise;
  }
  // 当前已是同一工作区的空闲空会话且没有未发草稿/附件时，直接留在原会话即可，无需重建或刷新。
  if (
    !switchingProject
    && state.connected
    && !state.projectConnecting
    && !state.sessionPreparing
    && !state.isStreaming
    && !state.blocks.length
    && (state.activeMsgCount || 0) === 0
    && state.activeFile
    && !String(state.activeFile).startsWith("ephemeral-")
    && !composerHasPendingContent()
  ) {
    if (window.WorkspaceTabs && WorkspaceTabs.activeKind() !== "session") WorkspaceTabs.activateCurrentSession();
    els.input.focus();
    return Promise.resolve(true);
  }
  const operation = (async () => {
    // 直接接管当前视图并取消任何进行中的项目连接，避免先加载旧会话再闪回空白。
    invalidatePendingNewSession();
    cancelPendingProjectConnect();
    hideChatLoading();

    const seq = ++sessionPrepareSeq;
    const file = `ephemeral-ui-new-${seq}`;
    const prev = snapshotActiveSession();
    pendingNewSessionFile = file;
    pendingNewSessionPrev = prev;
    if (switchingProject) state.cwd = cwd;
    renderPendingNewSession(file);
    renderSessionList();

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
      res = await api.newSession(cwd);
    } catch (error) {
      res = { ok: false, error: errorText(error) };
    }
    if (seq !== sessionPrepareSeq || cwd !== state.cwd || pendingNewSessionFile !== file) return false;
    if (!res || !res.ok || res.cancelled) {
      failPending(!res || !res.cancelled ? (res && res.error) || "新建会话失败" : null);
      // 主进程可能已经完成了部分切换，后台重新聚合一次当前项目以恢复一致状态。
      connectTo(cwd);
      return false;
    }
    try {
      pendingNewSessionFile = null;
      pendingNewSessionPrev = null;
      const keepEmptyView = state.activeFile === file
        && !state.blocks.length
        && !(res.bundle && Array.isArray(res.bundle.messages) && res.bundle.messages.length);
      applyConnectData(res.bundle, { retainConversation: keepEmptyView, adoptDraft: true });
      setConnDot("connected");
    } catch (error) {
      failPending(errorText(error));
      connectTo(cwd);
      return false;
    }
    cleanupEmptySession(prev); // 被替换掉的空会话自动删除
    if (switchingProject && !isEmptyProjectCwd(cwd) && !state.projects.includes(cwd)) {
      reloadProjects(false).then(() => {
        if (cwd === state.cwd) renderProjects();
      }).catch(() => {});
    }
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
  if (!(await beginNewSession(targetCwd))) throw new Error("无法创建 AI 处理会话");
  els.input.value = task;
  els.input.dispatchEvent(new Event("input", { bubbles: true }));
  const sent = await sendCurrentInput();
  if (sent === false) throw new Error("AI 任务发送失败，任务已保留在发送队列中");
  return true;
}

function createUnscopedSession() {
  if (!state.emptyProjectCwd) return Promise.resolve(false);
  return beginNewSession(state.emptyProjectCwd);
}

// 仅在用户准备使用“未分组”入口时预热，普通新建快捷键始终在当前项目内执行。
els.btnNewSession.addEventListener("pointerenter", event => {
  if (event.pointerType !== "touch") scheduleProjectPrepare(state.emptyProjectCwd);
});
els.btnNewSession.addEventListener("pointerleave", () => cancelProjectPrepare(state.emptyProjectCwd));
els.btnNewSession.addEventListener("click", (event) => {
  event.stopPropagation(); // 位于「未分组」标题行内，不触发开合
  createUnscopedSession().catch((error) => toast(errorText(error), "error"));
});

// 左栏顶部「新会话」：在当前工作区新建（DSH 的主按钮）；中栏停在面板上时一并回到会话
els.btnNewChat.addEventListener("click", () => {
  beginNewSession().catch((error) => toast(errorText(error), "error"));
});

let sessionSwitching = false;
let sessionSwitchPromise = null;
let sessionSwitchSeq = 0;
let queuedSwitchFile = null;
let queuedSwitchPromise = null;

/** 索引页的历史元数据（去掉 messages，与 bundle history 同形）。 */
function pageHistoryMeta(page) {
  return {
    revision: page.revision,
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
  loadPartialTurnHistory();
  return true;
}

/** 通知中心「一键跳转」：后台会话可能属于另一个项目，先切项目再打开标签。 */
async function openSessionFromNotification(file) {
  if (!file) return false;
  const listed = findSessionByFile(file);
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
async function switchToSession(file, { queued = false } = {}) {
  // 连续点击会话时合并为只切到最新目标，避免中间会话串行触发多次 IPC 与全量重建。
  if (sessionSwitching && sessionSwitchPromise) {
    queuedSwitchFile = file;
    if (!queuedSwitchPromise) {
      queuedSwitchPromise = sessionSwitchPromise.then(() => {
        const nextFile = queuedSwitchFile;
        queuedSwitchFile = null;
        queuedSwitchPromise = null;
        // 中途可能切走了后端频道，即使最后一次点击的是屏幕上的原会话也要重新对齐。
        return nextFile ? switchToSession(nextFile, { queued: true }) : false;
      });
    }
    return queuedSwitchPromise;
  }
  if (!queued && state.activeFile === file && !state.projectConnecting) {
    if (state.connected === false) return scheduleSessionReconnect(false, 0);
    return true;
  }
  sessionSwitching = true;
  let resolveSessionSwitch;
  const switchDone = new Promise((resolve) => { resolveSessionSwitch = resolve; });
  sessionSwitchPromise = switchDone;
  const startConnectSeq = typeof projectConnectSeq === "number" ? projectConnectSeq : null;
  let operation = null;
  let completed = false;
  let renderedHistoryPage = null;
  let latestHistoryPage = null; // 本次切换收到的最新索引首屏（可能晚于 bundle 到达）
  let loadingTimer = null;
  const clearLoadingTimer = () => {
    if (loadingTimer && typeof clearTimeout === "function") {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  };
  try {
    const interruptedPrev = invalidatePendingNewSession();
    // invalidatePendingNewSession 会推进 sessionSwitchSeq，更新本次切换的有效代次。
    const activeToken = ++sessionSwitchSeq;
    const isActiveSwitch = () =>
      activeToken === sessionSwitchSeq
      && (!queuedSwitchFile || queuedSwitchFile === file)
      && (startConnectSeq === null || projectConnectSeq === startConnectSeq);
    if (!(await ensureProjectReady())) return false;
    if (!isActiveSwitch()) return false;
    // 用户刚关闭了当前活动会话的标签 → 该会话即使有未发送附件/识图等待也算空会话
    const closeForced = forceCleanupFile != null && forceCleanupFile === state.activeFile;
    forceCleanupFile = null;
    const prev = interruptedPrev || snapshotActiveSession(closeForced ? { ignorePending: true } : {});
    const previousCwd = state.cwd;
    // 索引首屏先显示；Pi 频道继续在后台恢复，发送动作由 sessionPreparing 等待就绪。
    state.sessionPreparing = true;
    // 仅在索引读取确实较慢时才展示加载遮罩，避免本地秒开会话时一闪而过的「正在加载会话…」。
    if (typeof setTimeout === "function") {
      loadingTimer = setTimeout(() => {
        loadingTimer = null;
        if (!completed && !renderedHistoryPage && sessionPreparePromise === operation && isActiveSwitch()) {
          showChatLoading("正在加载会话…");
        }
      }, 220);
    }
    const listed = findSessionByFile(file);
    api.loadInitialHistory(file).then((response) => {
      if (!response || !response.ok) return;
      latestHistoryPage = response.page;
      if (completed) {
        // switchSession 已先返回并落地：索引页更新则直接升级视图，
        // 旧 bundle 快照不得覆盖刚完成的回答（是否接管由 adopt 内的状态守卫判定）。
        if (isActiveSwitch()) adoptFreshHistoryPage(file, response.page);
        return;
      }
      if (sessionPreparePromise !== operation || !isActiveSwitch()) return;
      clearLoadingTimer();
      if (listed && listed.cwd && listed.cwd !== state.cwd) {
        state.cwd = listed.cwd;
      }
      const pageMeta = response.page && response.page.sessionMeta;
      const metaModel = pageMeta && pageMeta.model && pageMeta.model.id
        ? (typeof resolveOptimisticModel === "function" ? resolveOptimisticModel(pageMeta.model) : pageMeta.model)
        : null;
      const optimisticSession = {
        ...(state.session || {}),
        sessionFile: file,
        sessionName: (listed && listed.name) || null,
        ...(metaModel ? { model: metaModel } : {}),
        ...(pageMeta && typeof pageMeta.thinkingLevel === "string" && pageMeta.thinkingLevel
          ? { thinkingLevel: pageMeta.thinkingLevel }
          : {}),
        isStreaming: isSessionRunning(file) && findRunDetail(file)?.phase !== "background",
      };
      resetConversationView(file, {
        retainCapabilities: true,
        session: optimisticSession,
        historyPage: response.page,
      });
      renderedHistoryPage = response.page;
      renderSessionList();
      hideChatLoading();
    }).catch(() => {});

    operation = (async () => {
      let res;
      try {
        res = await api.switchSession(file);
      } catch (error) {
        res = { ok: false, error: errorText(error) };
      }
      completed = true;
      clearLoadingTimer();
      if (sessionPreparePromise !== operation || !isActiveSwitch()) return false;
      if (res && res.ok) {
        const freshPage = latestHistoryPage;
        const bundleTotal = res.data && res.data.history ? res.data.history.total : NaN;
        const pageTotal = freshPage ? freshPage.total : NaN;
        // bundle 是运行完成前的旧快照（条目更少）：只采用它的会话元数据，
        // 聊天内容保留更新的索引页，避免旧快照覆盖刚完成的长回答。
        // 仅在仍停留在本会话时接管，防止覆盖更新的导航流程。
        const bundleOlder = state.activeFile === file
          && Number.isFinite(bundleTotal) && Number.isFinite(pageTotal) && pageTotal > bundleTotal;
        const alreadyHighlighted = state.activeFile === file && !!renderedHistoryPage;
        const bundle = bundleOlder
          ? { ...res.data, messages: freshPage.messages, history: pageHistoryMeta(freshPage), liveTurn: null }
          : res.data;
        // 索引更新只代表消息更多，不能沿用不同运行状态下生成的折叠和汇总。
        const retainConversation = alreadyHighlighted && state.isStreaming === !!bundle.state?.isStreaming &&
          (bundleOlder || historyPageMatchesBundle(renderedHistoryPage, bundle));
        applyConnectData(bundle, { retainConversation });
        if (state.activeFile === file && retainConversation) scrollToBottom();
        cleanupEmptySession(prev); // 离开的空会话自动删除
        if (!alreadyHighlighted) renderSessionList();
        return true;
      }
      if (res?.current?.state?.sessionFile) {
        applyConnectData(res.current);
        renderSessionList();
      } else if (!res?.stale && renderedHistoryPage) {
        // 频道已退出，不能把乐观显示的会话当作已连接的发送目标。
        connectTo(previousCwd);
      }
      if (!res || (!res.cancelled && !res.stale)) toast((res && res.error) || "会话加载失败", "error");
      return false;
    })();
    sessionPreparePromise = operation;
    return await operation;
  } finally {
    completed = true;
    clearLoadingTimer();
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
  if (!document.body || document.hidden || (els.sidebar && els.sidebar.classList && els.sidebar.classList.contains("collapsed"))) return;
  const spans = document.querySelectorAll("#session-list [data-mtime], #pinned-list [data-mtime], #project-list [data-mtime]");
  for (const span of spans) {
    const mtime = Number(span.dataset.mtime);
    if (mtime) span.textContent = fmtTime(mtime);
  }
}, SESSION_TIME_REFRESH_MS);

async function revealSearchField(file, query, kind, toolId) {
  const history = state.history;
  const current = () => file === state.activeFile && history === state.history && state.sessionFilter.trim() === query;
  const needle = query.toLowerCase();
  while (current()) {
    const tool = kind === "tool" && toolId && state.toolBlocks.get(toolId);
    const owner = tool ? tool.group || tool : kind === "thinking" && state.blocks.find(block =>
      block.kind === "assistant" && Array.isArray(block.message?.content) && block.message.content.some(p =>
        p?.type === "thinking" && !p.redacted && p.thinking?.toLowerCase().includes(needle)));
    if (owner?.el?.isConnected) {
      const process = owner.processOwner;
      if (process) {
        process.expanded = process.manualChoice = true;
        process.deferredCollapse = false;
        refreshTurnProcess(process);
      }
      if (tool?.group) {
        owner.expanded = true;
        refreshActivityGroup(owner);
      }
      let target = owner.el;
      if (tool?.el) {
        tool.expanded = true;
        syncInlineToolDetails(tool.el, tool);
        target = tool.el;
      } else if (kind === "thinking") {
        const rec = owner.partEls?.find(r => r.type === "thinking" && r.rendered?.toLowerCase().includes(needle));
        if (rec?.el) {
          rec.expanded = true;
          owner.el.classList.add("search-revealed");
          rec.el.classList.add("search-revealed");
          applyReasoningExpanded(rec.el, rec);
          target = rec.el;
        }
      }
      target.scrollIntoView({ block: "center" });
      target.animate?.([{ backgroundColor: "var(--bg-hover)" }, { backgroundColor: "transparent" }], 1600);
      return;
    }
    if (!state.renderStart && (!history?.hasMore || state.isStreaming)) break;
    const cursor = history?.cursor;
    const start = state.renderStart;
    await loadEarlierBlocks();
    if (cursor === history?.cursor && start === state.renderStart) break;
  }
  if (current()) toast("当前分支未找到该记录，可在会话内继续查找", "info");
}
