"use strict";

// 右侧栏承载工作区改动、会话审阅、项目文件和预览。

const SESSION_INSPECTOR_STORAGE_KEY = "piDesktop.sessionInspectorOpen";
const SESSION_INSPECTOR_WIDTH_KEY = "piDesktop.sessionInspectorWidth";
const SESSION_INSPECTOR_DEFAULT_WIDTH = 360;
const SESSION_INSPECTOR_MIN_WIDTH = 260;
const SESSION_INSPECTOR_MAX_WIDTH = 900;
const SESSION_INSPECTOR_POLL_MS = 5000;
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
const inspectorSessionChanges = { file: null, cwd: null, records: [], loading: false, error: "", revision: 0 };
let sessionFileChangesTimer = null;
let inspectorChangesTab = "workspace";
let inspectorHistoricalTurn = null;
let inspectorPreviousTab = "workspace";
const inspectorNavigation = document.getElementById("session-inspector-navigation");
const inspectorScope = document.getElementById("session-inspector-scope");
const inspectorTitle = els.sessionInspector.querySelector(".session-inspector-title");
const inspectorViewButtons = [...els.sessionInspectorTabs.querySelectorAll("[data-inspector-view]")];
const inspectorScopeButtons = [...inspectorScope.querySelectorAll("[data-inspector-tab]")];
let lastSessionChangesKey = "";
let lastInspectorBodyKey = "";
let lastInspectorWorkspaceFetchedAt = 0;

function isEphemeralSessionFile(file) {
  return typeof file === "string" && file.startsWith("ephemeral-");
}

function resetSessionFileChanges() {
  inspectorHistoricalTurn = null;
  clearTimeout(sessionFileChangesTimer);
  const queryable = !!state.activeFile && !isEphemeralSessionFile(state.activeFile);
  Object.assign(inspectorSessionChanges, {
    file: state.activeFile, cwd: state.cwd, records: [], loading: queryable, error: "",
    revision: inspectorSessionChanges.revision + 1,
  });
  state.inspectorExpandedFile = null;
  renderSessionInspector();
  if (queryable) scheduleSessionFileChangesRefresh(0);
}

/** 乐观空会话落盘后原地绑定真实 sessionFile，不触发右侧栏加载闪烁。 */
function rebindSessionFileChanges(file) {
  if (!file || isEphemeralSessionFile(file)) return;
  if (inspectorSessionChanges.file === file) return;
  const hadEphemeral = isEphemeralSessionFile(inspectorSessionChanges.file) || inspectorSessionChanges.file === null;
  inspectorSessionChanges.file = file;
  inspectorSessionChanges.cwd = state.cwd;
  if (hadEphemeral) {
    inspectorSessionChanges.loading = false;
    inspectorSessionChanges.error = "";
  }
}

function scheduleSessionFileChangesRefresh(delay = 120) {
  clearTimeout(sessionFileChangesTimer);
  if (!state.activeFile || isEphemeralSessionFile(state.activeFile) || !api.sessionFileChanges) return;
  sessionFileChangesTimer = setTimeout(refreshSessionFileChanges, delay);
}

async function refreshSessionFileChanges() {
  const file = state.activeFile;
  const cwd = state.cwd;
  const revision = ++inspectorSessionChanges.revision;
  const current = () => file === state.activeFile && cwd === state.cwd && revision === inspectorSessionChanges.revision;
  if (!file || isEphemeralSessionFile(file) || !api.sessionFileChanges) return;
  try {
    const result = await api.sessionFileChanges(file);
    if (!current()) return;
    if (!result || !result.ok) throw new Error(result && result.error || "读取会话修改记录失败");
    Object.assign(inspectorSessionChanges, { file, cwd, records: result.records || [], loading: false, error: "" });
  } catch (error) {
    if (!current()) return;
    inspectorSessionChanges.loading = false;
    inspectorSessionChanges.error = String(error && error.message || error);
  }
  if (current()) renderSessionInspector();
}

function renderSessionChanges(files) {
  const expanded = String(state.inspectorOpen && state.inspectorTab === "files");
  const totals = files.reduce((sum, file) => ({ add: sum.add + (file.add || 0), del: sum.del + (file.del || 0) }), { add: 0, del: 0 });
  const hasStats = files.some((file) => file.statsKnown !== false);
  const key = `${files.length}|${hasStats ? 1 : 0}|${totals.add}|${totals.del}|${expanded}`;
  if (key === lastSessionChangesKey) return;
  lastSessionChangesKey = key;
  els.sessionChanges.hidden = !files.length;
  const label = `${files.length} 个文件`;
  els.sessionChanges.innerHTML = `<span>${label}</span>` +
    (hasStats ? `<span class="add">+${totals.add}</span><span class="del">-${totals.del}</span>` : "");
  const summary = hasStats
    ? `${label}已更改，增加 ${totals.add} 行，删除 ${totals.del} 行`
    : `${label}已更改`;
  els.sessionChanges.setAttribute("aria-label", `${summary}，查看本会话修改明细`);
  els.sessionChanges.setAttribute("aria-expanded", expanded);
  PiTooltip.setText(els.sessionChanges, `${summary}${hasStats ? "（按本会话修改操作累计）" : ""}。点击查看明细`);
}

function inspectorPathKey(value) {
  const path = String(value || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
}

function inspectorPathInside(file, cwd) {
  const fileKey = inspectorPathKey(file);
  const cwdKey = inspectorPathKey(cwd);
  return !!cwdKey && (fileKey === cwdKey || fileKey.startsWith(`${cwdKey}/`));
}

function inspectorAbsolutePath(value) {
  return /^(?:[a-z]:[\\/]|[\\/])/i.test(String(value || ""));
}

function inspectorRelativePath(filePath, cwd) {
  const path = String(filePath || "").replace(/\\/g, "/");
  const root = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!inspectorPathInside(path, root)) return path;
  return path.slice(root.length).replace(/^\/+/, "") || path;
}

function inspectorProjectForFile(filePath, cwd, projects) {
  if (!inspectorAbsolutePath(filePath)) return cwd || null;
  return [...new Set((projects || []).filter(Boolean))]
    .sort((a, b) => inspectorPathKey(b).length - inspectorPathKey(a).length)
    .find((project) => inspectorPathInside(filePath, project)) || null;
}

function inspectorFileKey(file) {
  const absolute = inspectorPathKey(file && file.absolutePath);
  return absolute || `${inspectorPathKey(file && file.cwd)}\u0000${inspectorPathKey(file && (file.gitPath || file.path))}`;
}

function inspectorMergeStatus(previous, next) {
  if (!previous) return next;
  if (previous === "added" && next === "modified") return "added";
  if (previous === "deleted" && (next === "added" || next === "untracked")) return "modified";
  if (previous === "renamed" && next === "modified") return "renamed";
  return next;
}

function inspectorTasks() {
  if (typeof activePlanTasks === "function") {
    const active = activePlanTasks();
    if (active && Array.isArray(active.tasks)) return active.tasks;
  }
  const acpPlan = state.acpPlan;
  if (Array.isArray(acpPlan) && acpPlan.length && (!state.acpPlanFile || !state.activeFile || state.acpPlanFile === state.activeFile)) {
    return typeof normalizeAcpPlanEntries === "function" ? normalizeAcpPlanEntries(acpPlan) : acpPlan;
  }
  if (acpPlan && Array.isArray(acpPlan.tasks) && acpPlan.tasks.length && (!acpPlan.file || !state.activeFile || acpPlan.file === state.activeFile)) {
    return acpPlan.tasks;
  }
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

function inspectorWorkspaceCwd() {
  return state.cwd && !isEmptyProjectCwd(state.cwd) ? state.cwd : null;
}

function inspectorData(includeActivity = true) {
  const cwd = inspectorWorkspaceCwd();
  const current = inspectorWorkspace.cwd === cwd;
  const workspace = state.inspectorTab === "workspace";
  const sessionFiles = inspectorSessionFiles();
  const turn = state.inspectorTab === "turn";
  const turnFiles = state.inspectorOpen && inspectorChangesTab === "turn" ? inspectorTurnFiles() : [];
  const sessionCurrent = inspectorSessionChanges.file === state.activeFile && inspectorSessionChanges.cwd === state.cwd;
  return {
    files: workspace ? current ? inspectorWorkspace.files : [] : turn ? turnFiles : sessionFiles,
    turnFiles,
    turn,
    sessionFiles,
    sessionScope: !workspace,
    filesLoading: workspace ? !!cwd && (!current || inspectorWorkspace.loading) : !turn && sessionCurrent && inspectorSessionChanges.loading,
    filesError: workspace ? current ? inspectorWorkspace.error : "" : !turn && sessionCurrent ? inspectorSessionChanges.error : "",
    notRepo: workspace && current && inspectorWorkspace.notRepo,
    noProject: workspace && !cwd,
    tasks: inspectorTasks(),
    activity: includeActivity ? inspectorActivityItems() : [],
  };
}

function mergeInspectorWorkspaceFiles(files) {
  const previous = new Map(inspectorWorkspace.files.map((file) => [inspectorFileKey(file), file]));
  return files.map((file) => {
    const old = previous.get(inspectorFileKey(file));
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
    inspectorFileKey(file), file.path, file.status, !!file.untracked, file.add || 0, file.del || 0, !!file.statsKnown,
  ]));
}

let lastSessionFilesVersion = -1;
let sessionFilesMutationVersion = 0;
let cachedSessionFilesResult = [];
let cachedSessionFilesKey = "";

function markSessionFileChangesDirty() {
  sessionFilesMutationVersion += 1;
}

function inspectorSessionFiles() {
  const records = inspectorSessionChanges.file === state.activeFile && inspectorSessionChanges.cwd === state.cwd
    ? inspectorSessionChanges.records : [];
  const cacheKey = `${state.activeFile || ""}\u0000${state.cwd || ""}\u0000${inspectorSessionChanges.revision}\u0000${records.length}\u0000${state.blocks.length}\u0000${sessionFilesMutationVersion}`;
  if (cacheKey === cachedSessionFilesKey && lastSessionFilesVersion === sessionFilesMutationVersion) {
    return cachedSessionFilesResult;
  }
  const recorded = new Set(records.map((record) => record.toolCallId).filter(Boolean));
  const local = PiTurnSummary.collectFileChangeRecords(state.blocks).filter((record) => !record.toolCallId || !recorded.has(record.toolCallId));
  const changed = PiTurnSummary.mergeChangedFiles([...records, ...local].flatMap((record) => record.files), state.cwd);
  cachedSessionFilesResult = changed.map(inspectorRecordedFile);
  cachedSessionFilesKey = cacheKey;
  lastSessionFilesVersion = sessionFilesMutationVersion;
  return cachedSessionFilesResult;
}

function inspectorTurnFiles() {
  const files = inspectorHistoricalTurn?.files || PiTurnSummary.collectLatestTurnFiles(state.blocks);
  return files.map(inspectorRecordedFile);
}

function inspectorRecordedFile(file) {
  const absolute = inspectorAbsolutePath(file.path);
  const cwd = inspectorProjectForFile(file.path, state.cwd, state.projects);
  const absolutePath = !absolute && cwd ? `${String(cwd).replace(/[\\/]+$/, "")}/${file.path}` : file.path;
  return {
    ...file, cwd, absolutePath,
    gitPath: cwd ? inspectorRelativePath(file.path, cwd) : file.path,
    source: "session",
    diffs: file.diffs || [],
    diffLoading: false,
    sessionChanged: true,
    statsKnown: file.statsKnown !== false,
  };
}

function openTurnReview(block) {
  const latestUser = state.blocks.findLastIndex((item) => item.kind === "user");
  inspectorHistoricalTurn = state.blocks.indexOf(block) < latestUser ? block : null;
  selectInspectorTab("turn", false);
  state.inspectorExpandedFile = block.files.length === 1 ? inspectorFileKey(inspectorRecordedFile(block.files[0])) : null;
  renderSessionInspector();
  els.sessionInspectorBody.scrollTop = 0;
  els.sessionInspectorBody.querySelector("[data-inspector-file]")?.focus({ preventScroll: true });
}

function combineInspectorFiles(sessionFiles, workspaceResults) {
  const projects = [...new Set(workspaceResults.map((entry) => entry.cwd).filter(Boolean))];
  const files = new Map();
  const add = (file) => {
    const key = inspectorFileKey(file);
    const previous = files.get(key);
    if (!previous) {
      files.set(key, file);
      return;
    }
    const sessionFirst = previous.sessionChanged ? previous : file.sessionChanged ? file : previous;
    files.set(key, {
      ...previous,
      ...file,
      path: sessionFirst.path,
      gitPath: sessionFirst.gitPath || file.gitPath || file.path,
      cwd: sessionFirst.cwd || file.cwd,
      status: inspectorMergeStatus(sessionFirst.status, file.status),
      add: sessionFirst.sessionChanged ? sessionFirst.add || 0 : file.add || 0,
      del: sessionFirst.sessionChanged ? sessionFirst.del || 0 : file.del || 0,
      statsKnown: !!(sessionFirst.statsKnown || file.statsKnown),
      diffs: sessionFirst.diffs && sessionFirst.diffs.length ? sessionFirst.diffs : file.diffs || [],
      sessionChanged: !!(previous.sessionChanged || file.sessionChanged),
      workspaceChanged: !!(previous.workspaceChanged || file.workspaceChanged),
    });
  };
  sessionFiles.forEach(add);
  for (const entry of workspaceResults) {
    if (!entry.result || !entry.result.ok) continue;
    for (const file of Array.isArray(entry.result.files) ? entry.result.files : []) {
      const root = entry.result.root || entry.cwd;
      add({
        ...file,
        cwd: entry.cwd,
        root,
        gitPath: file.path,
        absolutePath: root ? `${String(root).replace(/[\\/]+$/, "")}/${file.path}` : file.path,
        source: "workspace",
        workspaceChanged: true,
      });
    }
  }
  const multipleProjects = projects.length > 1 || sessionFiles.some((file) => file.cwd && file.cwd !== state.cwd);
  return [...files.values()].map((file) => {
    const relative = file.gitPath || file.path;
    const fullPath = file.absolutePath || (file.cwd ? `${String(file.cwd).replace(/[\\/]+$/, "")}/${relative}` : file.path);
    return {
      ...file,
      displayPath: multipleProjects && file.cwd ? fullPath : relative,
      titlePath: fullPath,
    };
  });
}

async function refreshInspectorWorkspace() {
  if (inspectorWorkspaceInFlight) {
    inspectorWorkspacePending = true;
    return;
  }
  const cwd = inspectorWorkspaceCwd();
  if (!cwd) {
    Object.assign(inspectorWorkspace, { cwd: null, files: [], loading: false, error: "", notRepo: false });
    return;
  }
  inspectorWorkspaceInFlight = true;
  if (inspectorWorkspace.cwd !== cwd) {
    Object.assign(inspectorWorkspace, { cwd, files: [], loading: true, error: "", notRepo: false });
    state.inspectorExpandedFile = null;
    renderSessionInspector();
  }
  try {
    const sessionFiles = inspectorSessionFiles();
    const changedProjects = PiTurnSummary.collectChangedProjects(sessionFiles, cwd, state.projects);
    const queryCwds = [...new Set([cwd, ...changedProjects].filter(Boolean))];
    const workspaceResults = await Promise.all(queryCwds.map(async (project) => {
      try {
        return { cwd: project, result: await api.gitWorkspaceChanges(project) };
      } catch (error) {
        return { cwd: project, result: { ok: false, error: errorText(error) } };
      }
    }));
    if (cwd !== inspectorWorkspaceCwd()) return;
    const currentResult = workspaceResults.find((entry) => entry.cwd === cwd)?.result;
    const files = combineInspectorFiles([], workspaceResults);
    const workspaceChanged = inspectorWorkspaceKey(files) !== inspectorWorkspaceKey(inspectorWorkspace.files);
    const error = currentResult && currentResult.ok ? "" : currentResult?.error || "无法读取工作区改动";
    const notRepo = !!currentResult?.notRepo;
    const shouldRender = workspaceChanged || inspectorWorkspace.loading || error !== inspectorWorkspace.error || notRepo !== inspectorWorkspace.notRepo;
    Object.assign(inspectorWorkspace, {
      files: workspaceChanged ? mergeInspectorWorkspaceFiles(files) : inspectorWorkspace.files,
      loading: false,
      error,
      notRepo,
    });
    lastInspectorWorkspaceFetchedAt = Date.now();
    if (shouldRender) renderSessionInspector();
    if (state.inspectorExpandedFile) refreshInspectorFileDiff(state.inspectorExpandedFile);
  } catch (error) {
    if (cwd === state.cwd) {
      Object.assign(inspectorWorkspace, {
        cwd,
        files: [],
        loading: false,
        error: errorText(error),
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
  if (!state.inspectorOpen || state.inspectorTab !== "workspace" || document.visibilityState === "hidden") return;
  clearTimeout(inspectorWorkspaceRefreshTimer);
  inspectorWorkspaceRefreshTimer = setTimeout(() => {
    inspectorWorkspaceRefreshTimer = null;
    refreshInspectorWorkspace();
  }, delay);
}

async function refreshInspectorFileDiff(filePath) {
  if (state.inspectorTab !== "workspace") return;
  const cwd = state.cwd;
  const file = inspectorWorkspace.cwd === cwd
    ? inspectorWorkspace.files.find((item) => inspectorFileKey(item) === filePath || item.path === filePath)
    : null;
  if (!file || file.diffLoading || !file.workspaceChanged || file.diffs.length) return;
  const projectCwd = file.cwd || cwd;
  file.diffLoading = true;
  file.diffError = "";
  renderSessionInspector();
  try {
    const result = await api.gitWorkspaceDiff(projectCwd, { file: file.gitPath || file.path, untracked: file.untracked });
    const current = inspectorWorkspace.cwd === cwd
      ? inspectorWorkspace.files.find((item) => inspectorFileKey(item) === filePath || item.path === filePath)
      : null;
    if (!current) return;
    current.diffLoading = false;
    current.diffs = result && result.ok && result.diff ? [result.diff] : [];
    current.diffError = result && !result.ok ? result.error || "无法读取差异" : "";
    renderSessionInspector();
  } catch (error) {
    const current = inspectorWorkspace.files.find((item) => inspectorFileKey(item) === filePath || item.path === filePath);
    if (!current || inspectorWorkspace.cwd !== cwd) return;
    current.diffLoading = false;
    current.diffError = errorText(error);
    renderSessionInspector();
  }
}

function renderInspectorTabs(data) {
  const tab = state.inspectorTab;
  const changes = tab === "workspace" || tab === "files" || tab === "turn";
  const view = changes ? "changes" : tab === "tool" ? "activity" : tab;
  const workspaceCount = inspectorWorkspace.cwd === inspectorWorkspaceCwd() ? inspectorWorkspace.files.length : 0;
  const fileCounts = { workspace: workspaceCount, files: data.sessionFiles.length, turn: data.turnFiles.length };
  const counts = { changes: fileCounts[inspectorChangesTab], todo: data.tasks.length };
  const hasPreview = !!window.FilePreviewDock?.hasTabs();
  for (const button of inspectorViewButtons) {
    const id = button.dataset.inspectorView;
    const pressed = String(view === id);
    if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
    if (id === "preview" && button.hidden !== !hasPreview) button.hidden = !hasPreview;
    const badge = button._badge || (button._badge = button.querySelector(".session-inspector-tab-count"));
    if (badge) {
      const hide = !counts[id];
      if (badge.hidden !== hide) badge.hidden = hide;
      const text = counts[id] > 99 ? "99+" : String(counts[id]);
      if (badge.textContent !== text) badge.textContent = text;
    }
  }
  if (inspectorScope.hidden !== !changes) inspectorScope.hidden = !changes;
  inspectorScope.querySelector("[data-inspector-refresh]").hidden = tab === "turn";
  for (const button of inspectorScopeButtons) {
    if (button.dataset.inspectorTab === "turn") button.textContent = inspectorHistoricalTurn ? "所选轮次" : "本轮";
    const pressed = String(tab === button.dataset.inspectorTab);
    if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
  }
}

/** 右侧审阅栏当前展示的操作块；聊天行与「活动」列表都只写入 toolCallId。 */
function inspectorToolBlock() {
  return state.inspectorToolId && state.toolBlocks ? state.toolBlocks.get(state.inspectorToolId) || null : null;
}

const INSPECTOR_TOOL_COPY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5.6" y="5.6" width="7.8" height="7.8" rx="1.6"/><path d="M10.4 5.6V4a1.6 1.6 0 0 0-1.6-1.6H4A1.6 1.6 0 0 0 2.4 4v4.8A1.6 1.6 0 0 0 4 10.4h1.6"/></svg>';
const INSPECTOR_TOOL_STATUS = {
  running: { cls: "running", text: "运行中", glyph: '<span class="spinner"></span>' },
  error: { cls: "error", text: "失败", glyph: "✗" },
  done: { cls: "done", text: "已完成", glyph: "✓" },
  waiting: { cls: "waiting", text: "等待中", glyph: "…" },
};

function inspectorToolStatus(block) {
  return INSPECTOR_TOOL_STATUS[block.status] || INSPECTOR_TOOL_STATUS.waiting;
}

function inspectorToolHeadHtml(block) {
  const status = inspectorToolStatus(block);
  const keyArg = (isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args, block.name))
    || block.target
    || (Array.isArray(block.locations) && block.locations[0]?.path)
    || "";
  const meta = [keyArg ? clipRowText(keyArg, 72) : "", toolRowMeta(block.name, block)].filter(Boolean);
  const mcpInfo = typeof parseMcpToolName === "function" ? parseMcpToolName(block.name) : null;
  const mcpPill = mcpInfo ? `<span class="tool-mcp-pill">${escapeHtml(mcpInfo.server)}</span>` : "";
  const exitPill = block.exitCode != null && block.exitCode !== 0
    ? `<span class="tool-exit-pill">exit ${escapeHtml(String(block.exitCode))}</span>`
    : "";
  return `<div class="session-inspector-tool">` +
    '<button type="button" class="session-inspector-activity-back" data-inspector-action="activity">‹ 返回活动</button>' +
    `<div class="session-inspector-tool-head">` +
    `<span class="session-inspector-tool-icon" aria-hidden="true">${toolIconSvg(toolIconName(block.name))}</span>` +
    `<span class="session-inspector-tool-copy">` +
    `<span class="session-inspector-tool-title">${escapeHtml(toolRowLabel(block.name))}${mcpPill}` +
    `<span class="session-inspector-tool-status ${status.cls}">${status.glyph}${status.text}</span>${exitPill}</span>` +
    (meta.length ? `<span class="session-inspector-tool-meta" data-tip="${escapeHtml(meta.join(" · "))}">${escapeHtml(meta.join(" · "))}</span>` : "") +
    `</span>` +
    `<button type="button" class="session-inspector-tool-copy-btn" data-inspector-tool-copy data-tip="复制本次操作详情" aria-label="复制本次操作详情">${INSPECTOR_TOOL_COPY_ICON}</button>` +
    `</div>` +
    `<div class="session-inspector-tool-body"></div></div>`;
}

function renderInspectorTool() {
  const block = inspectorToolBlock();
  if (!block) return inspectorEmptyHtml("还没有选择操作", "在会话里点击一行操作，或从「活动」里选一项。");
  return inspectorToolHeadHtml(block);
}

/** 正文沿用聊天里的同一套渲染（命令+输出 / diff / 参数 / 任务快照）；历史分页输出按需补读。 */
function hydrateInspectorTool() {
  const block = inspectorToolBlock();
  const body = els.sessionInspectorBody.querySelector(".session-inspector-tool-body");
  if (!block || !body) return;
  renderToolBody(body, block);
  if (!block.lazyEntryId || block.lazyLoading) return;
  const loading = hydrateToolBlock(block);
  loading.then(() => {
    if (state.inspectorTab === "tool" && inspectorToolBlock() === block) renderSessionInspector();
  }, () => {});
}

/** 聊天行 / 「活动」列表选中一项操作：打开右侧栏显示详情。 */
function openSessionInspectorTool(block) {
  if (!block || !block.toolCallId) return;
  state.inspectorToolId = block.toolCallId;
  selectInspectorTab("tool");
}

function inspectorEmptyHtml(title, detail) {
  return `<div class="session-inspector-empty"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3z"/><path d="M5.5 8h5"/></svg>` +
    `<div class="session-inspector-empty-title">${escapeHtml(title)}</div>` +
    `<div class="session-inspector-empty-detail">${escapeHtml(detail)}</div></div>`;
}

function inspectorFileRowHtml(file, index) {
  const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
  const path = (file.displayPath || file.path).replace(/\\/g, "/").replace(/\/$/, "");
  const slash = path.lastIndexOf("/");
  const expanded = state.inspectorExpandedFile === inspectorFileKey(file) || state.inspectorExpandedFile === file.path;
  const canPreview = window.FilePreviewDock && file.status !== "deleted" && !/[\\/]$/.test(file.path);
  const opensPreview = canPreview && file.workspaceChanged;
  const expand = `data-inspector-file="${index}" aria-expanded="${expanded}"`;
  const preview = `data-inspector-preview="${index}"`;
  const chevron = `<span class="session-inspector-file-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>`;
  const stats = file.statsKnown
    ? `<span class="session-inspector-file-stats"><span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span></span>`
    : "";
  const action = opensPreview
    ? `<button type="button" class="ui-icon-btn" ${expand} aria-label="${expanded ? "收起" : "展开"} ${escapeHtml(path)} 的差异" data-tip="${expanded ? "收起差异" : "展开差异"}">${chevron}</button>`
    : canPreview ? `<button type="button" class="ui-icon-btn" ${preview} aria-label="预览 ${escapeHtml(path)}" data-tip="在侧栏预览">${FILE_PREVIEW_ICON}</button>` : "";
  return `<div class="session-inspector-file${expanded ? " expanded" : ""}"><div class="session-inspector-file-line">` +
    `<button type="button" class="session-inspector-file-row" ${opensPreview ? preview : expand} data-tip="${escapeHtml(file.titlePath || file.path)}">` +
    `<span class="session-inspector-file-status ${escapeHtml(file.status || "modified")}" data-tip="${status.label}">${status.glyph}</span>` +
    `<span class="session-inspector-file-path"><span>${escapeHtml(path.slice(slash + 1))}</span>` +
    (slash > 0 ? `<small>${escapeHtml(path.slice(0, slash))}</small>` : "") +
    `</span>${stats}${opensPreview ? "" : chevron}</button>${action}</div>` +
    (expanded ? `<div class="session-inspector-file-detail">${inspectorFileDetailHtml(file)}</div>` : "") + "</div>";
}

function inspectorFileDetailHtml(file) {
  if (file.diffLoading) return '<div class="turn-file-detail-empty">正在读取差异…</div>';
  if (file.diffError) return `<div class="turn-file-detail-empty">${escapeHtml(file.diffError)}</div>`;
  if (file.workspaceChanged && !file.diffs.length) return '<div class="turn-file-detail-empty">没有可显示的文本差异</div>';
  return turnFileDetailHtml(file);
}

function renderInspectorFiles(data) {
  const files = data.files;
  if (data.turn && !files.length) return inspectorEmptyHtml("本轮还没有记录到文件改动", "可切换到本会话或工作区查看其他改动。");
  if (data.filesLoading && !files.length) return inspectorEmptyHtml("正在读取改动", "");
  if (data.noProject) return inspectorEmptyHtml("当前会话没有项目目录", "");
  if (data.notRepo && !files.length) return inspectorEmptyHtml("当前项目不是 Git 仓库", "");
  if (data.filesError && !files.length) return inspectorEmptyHtml(data.sessionScope ? "无法读取会话改动" : "无法读取工作区改动", data.filesError);
  if (!files.length) return inspectorEmptyHtml(data.sessionScope ? "本会话还没有文件改动" : "工作区没有未提交的改动", "");
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const hasStats = files.some((file) => file.statsKnown);
  const projects = [...new Set(files.map((file) => file.cwd).filter(Boolean))];
  const rows = files.map(inspectorFileRowHtml).join("");
  return `<div class="session-inspector-summary">` +
    `<span>${files.length} 个文件</span>` +
    (hasStats ? `<span class="session-inspector-summary-stats"><span class="add">+${totals.add}</span><span class="del">-${totals.del}</span></span>` : "") +
    `<span class="session-inspector-git-actions">${projects.map((cwd) =>
      `<button type="button" class="session-inspector-git" data-inspector-action="git" data-inspector-git-cwd="${escapeHtml(cwd)}" data-tip="${escapeHtml(cwd)}">${projects.length === 1 ? "在 Git 中查看" : `Git · ${escapeHtml(projectName(cwd))}`}</button>`
    ).join("")}</span></div>` +
    inspectorScopeNote(data) +
    (data.filesError ? `<div class="session-inspector-scope-note">完整历史暂未加载：${escapeHtml(data.filesError)}</div>` : "") +
    `<div class="session-inspector-files">${rows}</div>`;
}

function inspectorScopeNote(data) {
  if (!data.sessionScope) return "";
  const label = data.turn ? "本轮" : "本会话";
  const content = data.turn && inspectorHistoricalTurn
    ? '正在审阅历史回复<button type="button" class="session-inspector-git" data-inspector-action="latest">回到最新一轮</button>'
    : `仅${label}已记录的修改，行数按修改操作累计。`;
  return `<div class="session-inspector-scope-note">${content}</div>`;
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
    const label = toolRowLabel(item.name);
    const selected = !!item.toolCallId && item.toolCallId === state.inspectorToolId;
    const attrs = item.toolCallId ? ` data-inspector-tool="${escapeHtml(item.toolCallId)}"` : " disabled";
    return `<button type="button" class="session-inspector-activity-row${selected ? " active" : ""}${item.toolCallId ? "" : " static"}"${attrs}>` +
      `<span class="session-inspector-activity-status ${status.cls}" data-tip="${status.text}"></span>` +
      `<span class="session-inspector-activity-copy"><b>${escapeHtml(label)}</b>` +
      (key ? `<span data-tip="${escapeHtml(key)}">${escapeHtml(key)}</span>` : "") +
      `</span><span class="session-inspector-activity-state">${status.text}</span></button>`;
  }).join("");
  return `<div class="session-inspector-summary"><span>最近 ${data.activity.length} 项操作（点击查看详情）</span></div>` +
    `<div class="session-inspector-activity">${rows}</div>`;
}

const SESSION_INSPECTOR_TAB_KEY = "piDesktop.sessionInspectorTab";

function updateInspectorBadge(data) {
  const openTasks = data.tasks.filter((task) => task.status !== "completed").length;
  const value = data.sessionFiles.length || openTasks;
  els.inspectorBadge.hidden = !value;
  els.inspectorBadge.textContent = value > 99 ? "99+" : String(value || "");
  const needsAttention = els.btnInspector.classList.contains("needs-attention");
  const baseTip = state.inspectorOpen
    ? "收起右侧栏"
    : needsAttention ? "会话已完成，打开右侧栏" : "打开右侧栏";
  PiTooltip.setText(els.btnInspector, `${baseTip}（Ctrl+Alt+B）`);
  els.btnInspector.setAttribute("aria-label", baseTip);
}

function renderSessionInspector() {
  if (!els.sessionInspector) return;
  if (state.inspectorTab === "preview" && !window.FilePreviewDock?.hasTabs()) {
    state.inspectorTab = inspectorPreviousTab;
    syncInspectorPollTimer();
  }
  const needActivity = !!(state.inspectorOpen && state.inspectorTab === "activity");
  const data = inspectorData(needActivity);
  renderSessionChanges(data.sessionFiles);
  updateInspectorBadge(data);
  window.FilePreviewDock?.syncSidebar();
  if (!state.inspectorOpen) return;
  const cwd = inspectorWorkspaceCwd();
  const nextTitle = cwd ? projectName(cwd) : "右侧栏";
  if (inspectorTitle.textContent !== nextTitle) inspectorTitle.textContent = nextTitle;
  PiTooltip.setText(inspectorTitle, cwd || "");
  renderInspectorTabs(data);
  const bodyHidden = state.inspectorTab === "tree" || state.inspectorTab === "preview";
  if (els.sessionInspectorBody.hidden !== bodyHidden) els.sessionInspectorBody.hidden = bodyHidden;
  if (bodyHidden) return;
  if (state.inspectorTab === "tool") {
    lastInspectorBodyKey = "";
    els.sessionInspectorBody.innerHTML = renderInspectorTool();
    hydrateInspectorTool();
    return;
  }
  const html = state.inspectorTab === "todo"
    ? renderInspectorTodo(data)
    : state.inspectorTab === "activity"
      ? renderInspectorActivity(data)
      : renderInspectorFiles(data);
  const bodyKey = `${state.inspectorTab}\u0000${html}`;
  if (bodyKey !== lastInspectorBodyKey) {
    lastInspectorBodyKey = bodyKey;
    els.sessionInspectorBody.innerHTML = html;
  }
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

function setSessionInspectorSummary() {
  if (!state.inspectorOpen) els.btnInspector.classList.add("needs-attention");
  renderSessionInspector();
  scheduleSessionFileChangesRefresh();
}

let sessionInspectorStylesLoaded = false;
function ensureSessionInspectorStyles() {
  if (sessionInspectorStylesLoaded) return;
  if (typeof document === "undefined" || !document.head) return;
  if (document.querySelector('link[href="styles-session-inspector.css"]')) {
    sessionInspectorStylesLoaded = true;
    return;
  }
  sessionInspectorStylesLoaded = true;
  if (window.LazyPanels && typeof LazyPanels.loadStyle === "function") {
    LazyPanels.loadStyle("styles-session-inspector.css").catch(() => { sessionInspectorStylesLoaded = false; });
    return;
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "styles-session-inspector.css";
  link.dataset.lazyPanelStyle = "styles-session-inspector.css";
  link.addEventListener("error", () => { sessionInspectorStylesLoaded = false; }, { once: true });
  document.head.appendChild(link);
}

function setSessionInspectorOpen(open, save = true) {
  if (open) window.SideChat?.collapse();
  const restoreFocus = !open && els.sessionInspector.contains(document.activeElement);
  state.inspectorOpen = !!open;
  if (state.inspectorOpen) ensureSessionInspectorStyles();
  els.sessionInspector.hidden = !state.inspectorOpen;
  els.sessionWorkspace.classList.toggle("inspector-open", state.inspectorOpen);
  els.btnInspector.classList.toggle("active", state.inspectorOpen);
  if (state.inspectorOpen) els.btnInspector.classList.remove("needs-attention");
  els.btnInspector.setAttribute("aria-expanded", state.inspectorOpen ? "true" : "false");
  document.documentElement.dataset.inspectorOpen = state.inspectorOpen ? "true" : "false";
  // 本函数在脚本加载期就会被初始化调用，此时后加载的 sidebar-layout.js 还没定义 setSidebarCollapsed。
  if (state.inspectorOpen && !state.sidebarCollapsed && window.innerWidth <= 1050 && typeof setSidebarCollapsed === "function") {
    setSidebarCollapsed(true, false);
  }
  if (state.inspectorOpen && state.inspectorTab === "preview" && window.ArtifactDock?.isOpen()) ArtifactDock.close();
  if (save) {
    try { localStorage.setItem(SESSION_INSPECTOR_STORAGE_KEY, state.inspectorOpen ? "1" : "0"); } catch { /* ignore */ }
  }
  if (!state.inspectorOpen && inspectorWorkspaceRefreshTimer) {
    clearTimeout(inspectorWorkspaceRefreshTimer);
    inspectorWorkspaceRefreshTimer = null;
  }
  syncInspectorPollTimer();
  renderSessionInspector();
  window.ArtifactDock?.syncLayout();
  if (state.inspectorOpen) scheduleInspectorWorkspaceRefresh(0);
  if (restoreFocus) els.btnInspector.focus();
}

function selectInspectorTab(tab, save = true) {
  const wasOpen = state.inspectorOpen;
  if (tab === "preview" && state.inspectorTab !== "preview") inspectorPreviousTab = state.inspectorTab;
  if (tab === "workspace" || tab === "files" || tab === "turn") inspectorChangesTab = tab;
  if (state.inspectorTab !== tab) state.inspectorExpandedFile = null;
  state.inspectorTab = tab;
  if (save && tab !== "tool" && tab !== "preview") {
    try { localStorage.setItem(SESSION_INSPECTOR_TAB_KEY, tab); } catch { /* ignore */ }
  }
  if (!wasOpen) {
    setSessionInspectorOpen(true, tab !== "preview");
    return;
  }
  // 侧栏已经打开：直接切换视图，避免重复触发布局重算与非 workspace 页签的无用 git 刷新。
  if (tab === "preview" && window.ArtifactDock?.isOpen()) ArtifactDock.close();
  syncInspectorPollTimer();
  renderSessionInspector();
  if (tab === "workspace") {
    const cwd = inspectorWorkspaceCwd();
    const fresh = inspectorWorkspace.cwd === cwd && !inspectorWorkspace.loading && (Date.now() - lastInspectorWorkspaceFetchedAt) < 3000;
    if (!fresh) scheduleInspectorWorkspaceRefresh(0);
  }
}

function applySessionInspectorWidth(width, save = false) {
  const value = Math.round(Math.min(SESSION_INSPECTOR_MAX_WIDTH, Math.max(SESSION_INSPECTOR_MIN_WIDTH, width)));
  els.sessionWorkspace.style.setProperty("--session-inspector-width", `${value}px`);
  window.ArtifactDock?.syncLayout();
  if (save) {
    try { localStorage.setItem(SESSION_INSPECTOR_WIDTH_KEY, String(value)); } catch { /* ignore */ }
  }
}

function toggleSessionInspector() {
  setSessionInspectorOpen(!state.inspectorOpen);
}

els.btnInspector.addEventListener("click", toggleSessionInspector);
Shortcuts.register({
  keys: "Ctrl+Alt+B",
  group: "会话与导航",
  desc: "打开 / 收起右侧栏",
  run: toggleSessionInspector,
});
els.sessionChanges.addEventListener("click", () => {
  selectInspectorTab("files", false);
  scheduleSessionFileChangesRefresh(0);
});
els.sessionInspectorClose.addEventListener("click", () => setSessionInspectorOpen(false));
inspectorNavigation.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const view = button.dataset.inspectorView;
  const tab = view === "changes" ? inspectorChangesTab : view || button.dataset.inspectorTab;
  if (tab) selectInspectorTab(tab);
  else if (button.hasAttribute("data-inspector-refresh")) {
    if (state.inspectorTab === "workspace") scheduleInspectorWorkspaceRefresh(0);
    else scheduleSessionFileChangesRefresh(0);
  }
});
els.sessionInspectorBody.addEventListener("click", async (event) => {
  if (event.target.closest('[data-inspector-action="latest"]')) {
    inspectorHistoricalTurn = null;
    state.inspectorExpandedFile = null;
    renderSessionInspector();
    inspectorScope.querySelector('[data-inspector-tab="turn"]').focus();
    return;
  }
  const gitButton = event.target.closest('[data-inspector-action="git"]');
  if (gitButton) {
    if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(gitButton.dataset.inspectorGitCwd || state.cwd || null);
    return;
  }
  const toolRow = event.target.closest("[data-inspector-tool]");
  if (toolRow) {
    state.inspectorToolId = toolRow.dataset.inspectorTool;
    selectInspectorTab("tool");
    els.sessionInspectorBody.querySelector('[data-inspector-action="activity"]')?.focus();
    return;
  }
  if (event.target.closest('[data-inspector-action="activity"]')) {
    selectInspectorTab("activity");
    els.sessionInspectorTabs.querySelector('[data-inspector-view="activity"]').focus();
    return;
  }
  if (event.target.closest("[data-inspector-tool-copy]")) {
    const body = els.sessionInspectorBody.querySelector(".session-inspector-tool-body");
    if (body) await copyText(body.textContent || "", "详情已复制");
    return;
  }
  const toolCopyBtn = event.target.closest("[data-tool-copy-output]");
  if (toolCopyBtn) {
    const out = els.sessionInspectorBody.querySelector(".session-inspector-tool-body .tool-output");
    if (out && out.textContent) await copyText(out.textContent, "输出已复制");
    return;
  }
  const toolTailBtn = event.target.closest("[data-tool-tail]");
  if (toolTailBtn) {
    const out = els.sessionInspectorBody.querySelector(".session-inspector-tool-body .tool-output");
    if (out) out.scrollTop = out.scrollHeight;
    return;
  }
  const toolFpBtn = event.target.closest("[data-tool-fp-open]");
  if (toolFpBtn && window.FilePreviewDock) {
    const target = toolFpBtn.dataset.toolFpOpen;
    const line = Number(toolFpBtn.dataset.fpLine) || null;
    if (target) await FilePreviewDock.open({ path: target, cwd: state.cwd || "", line, source: toolFpBtn.hasAttribute("data-fp-source") });
    return;
  }
  const fileButton = event.target.closest("[data-inspector-file], [data-inspector-preview]");
  if (!fileButton) return;
  const preview = fileButton.hasAttribute("data-inspector-preview");
  const index = Number(preview ? fileButton.dataset.inspectorPreview : fileButton.dataset.inspectorFile);
  const file = inspectorData().files[index];
  if (!file) return;
  if (preview) {
    const base = file.workspaceChanged && (file.untracked || file.status === "added") ? "" : undefined;
    const path = file.absolutePath || file.path;
    const opened = await FilePreviewDock.open({ path, cwd: file.cwd || "", base, displayPath: file.displayPath, source: true });
    if (opened === false) await api.openPath(path, file.cwd || "", "");
    return;
  }
  const fileKey = inspectorFileKey(file);
  state.inspectorExpandedFile = state.inspectorExpandedFile === fileKey ? null : fileKey;
  renderSessionInspector();
  if (state.inspectorExpandedFile) refreshInspectorFileDiff(fileKey);
});

els.sessionInspectorResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  const resizer = els.sessionInspectorResizer;
  const startX = event.clientX;
  const startWidth = els.sessionInspector.getBoundingClientRect().width;
  resizer.setPointerCapture(event.pointerId);
  resizer.classList.add("dragging");
  document.body.classList.add("col-resizing-inspector");
  const move = frameResizeHandler((next) => applySessionInspectorWidth(startWidth + startX - next.clientX));
  const stop = (next) => {
    move.flush();
    resizer.removeEventListener("pointermove", move);
    resizer.removeEventListener("pointerup", stop);
    resizer.removeEventListener("pointercancel", stop);
    resizer.classList.remove("dragging");
    document.body.classList.remove("col-resizing-inspector");
    applySessionInspectorWidth(startWidth + startX - next.clientX, true);
  };
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", stop);
  resizer.addEventListener("pointercancel", stop);
});

els.sessionInspectorResizer.addEventListener("dblclick", () => {
  applySessionInspectorWidth(SESSION_INSPECTOR_DEFAULT_WIDTH, true);
});

PiResizer.bind(els.sessionInspectorResizer, {
  axis: "x",
  label: "调整右侧栏宽度",
  value: () => els.sessionInspector.getBoundingClientRect().width,
  onStep: (delta) => applySessionInspectorWidth(els.sessionInspector.getBoundingClientRect().width + delta, true),
  onReset: () => applySessionInspectorWidth(SESSION_INSPECTOR_DEFAULT_WIDTH, true),
});

let inspectorResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(inspectorResizeTimer);
  inspectorResizeTimer = setTimeout(() => {
    if (window.innerWidth <= 1050 && state.inspectorOpen && !state.sidebarCollapsed) {
      setSidebarCollapsed(true, false);
    }
  }, 80);
});

let inspectorPollTimer = null;
function syncInspectorPollTimer() {
  const active = !!(state.inspectorOpen && state.inspectorTab === "workspace");
  if (active && !inspectorPollTimer) {
    inspectorPollTimer = setInterval(() => {
      if (state.inspectorOpen && state.inspectorTab === "workspace" && document.visibilityState !== "hidden") {
        refreshInspectorWorkspace();
      }
    }, SESSION_INSPECTOR_POLL_MS);
  } else if (!active && inspectorPollTimer) {
    clearInterval(inspectorPollTimer);
    inspectorPollTimer = null;
  }
}

(function initSessionInspector() {
  let saved = null;
  let savedWidth = SESSION_INSPECTOR_DEFAULT_WIDTH;
  let savedTab = null;
  try { saved = localStorage.getItem(SESSION_INSPECTOR_STORAGE_KEY); } catch { /* ignore */ }
  try { savedWidth = parseInt(localStorage.getItem(SESSION_INSPECTOR_WIDTH_KEY), 10) || SESSION_INSPECTOR_DEFAULT_WIDTH; } catch { /* ignore */ }
  try { savedTab = localStorage.getItem(SESSION_INSPECTOR_TAB_KEY); } catch { /* ignore */ }
  if (["turn", "files", "workspace", "tree", "todo", "activity"].includes(savedTab)) state.inspectorTab = savedTab;
  if (savedTab === "files" || savedTab === "turn") inspectorChangesTab = savedTab;
  applySessionInspectorWidth(savedWidth);
  // 新用户默认关闭：首屏聚焦对话区；有待查看内容时审阅按钮会亮绿点提示
  const open = saved === "1";
  setSessionInspectorOpen(open, false);
})();

window.addEventListener("focus", () => {
  scheduleInspectorWorkspaceRefresh(0);
  scheduleSessionFileChangesRefresh(0);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") scheduleInspectorWorkspaceRefresh(0);
});
