// ============================================================================
// pi desktop — 中栏视图路由（DSH 三栏布局）
// 中栏同一时刻只显示一个视图：当前会话，或 Git / 数据库 / 用量 / Artifacts / 子代理 /
// 单个 Artifact 这类全局面板（对应 DSH 的 ctx.layout.selectPanel）。切换入口是左栏的
// 会话树与底部导航，不再有标题栏标签页。关闭面板只关视图：会话文件与后台进程保留。
// 模块名沿用 WorkspaceTabs，面板上下文（Git 按仓库、数据库按 ctxId、子代理按调用）仍以
// 「视图条目」记账，保证各面板的快照、恢复与小窗拆分逻辑不变。
// ============================================================================

window.WorkspaceTabs = (() => {
  "use strict";

  const STORAGE_KEY = "piDesktop.workspaceTabs";
  const GIT_LAST_KEY = "piDesktop.gitLastCwd"; // Git 视图上次管理的仓库：从导航进 Git 时直接回到它
  const EDITOR_LAST_KEY = "piDesktop.editorLastCwd"; // 编辑器视图上次打开的项目
  const POPOUT_REQ_KEY = "piDesktop.popoutRequest"; // 主窗口写入视图快照 → 小窗启动时认领（localStorage 跨窗口共享）
  const POPOUT_NONCE_RE = /^#popout=(.+)$/;
  const IS_POPOUT = POPOUT_NONCE_RE.test(location.hash || ""); // 小窗模式：单视图 + 独立存储，不与主窗口布局互踩

  let ctx = null; // { api, state, els, toast, switchToSession, newSession, openGitTabPicker, projectName }
  let tabs = []; // [{id, kind: 'session'|'git'|'db'|'ssh'|'usage'|'subagent'|'artifacts'|'artifact', file?, cwd?, toolCallId?, artifactId?}]
  let activeId = null;
  let dbTabSeq = 0; // 数据库视图序号：控制台 / 表页的持久化视图按 ctxId 存档，恢复时保持稳定
  let restored = false; // restore() 完成前禁止 persist：启动时 sync 先于 restore 运行，提前持久化会冲掉保存的布局
  const doneSet = new Set(); // 后台运行完成、还没看过的会话文件（侧栏显示「待查看」）

  const $ = (id) => document.getElementById(id);
  const sessionId = (file) => `session:${file}`;
  const gitTabId = (cwd) => `git:${cwd || ""}`;
  const editorTabId = (cwd) => `editor:${cwd || ""}`;
  const ARTIFACTS_GALLERY_ID = "artifacts:gallery";
  const USAGE_ID = "usage:dashboard";
  const SSH_ID = "ssh:workspace";
  const TERMINAL_ID = "terminal:workspace";
  const artifactTabId = (artifactId) => `artifact:${artifactId}`;
  const isArtifactKind = (kind) => kind === "artifact" || kind === "artifacts";
  const byId = (id) => tabs.find((t) => t.id === id);
  const activeTab = () => byId(activeId);

  // ---------------------------------------------------------------------------
  // 持久化：记住当前视图与面板上下文，会话本身由 app 的 activeFile 恢复
  // ---------------------------------------------------------------------------

  function persist() {
    if (!restored) return;
    try {
      // 小窗用 sessionStorage：各窗口独立，互不覆盖主窗口布局。
      const store = IS_POPOUT ? sessionStorage : localStorage;
      const data = {
        tabs: tabs.map((t) => ({
          id: t.id, kind: t.kind, file: t.file, cwd: t.cwd,
          toolCallId: t.toolCallId, label: t.label, artifactId: t.artifactId,
        })),
        active: activeId,
      };
      store.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      /* 隐私模式等场景下忽略 */
    }
  }

  function loadPersisted() {
    try {
      const store = IS_POPOUT ? sessionStorage : localStorage;
      const raw = JSON.parse(store.getItem(STORAGE_KEY) || "null");
      if (!raw || !Array.isArray(raw.tabs)) return null;
      return { ...raw, tabs: raw.tabs.map((tab) => ({ ...tab, file: migratedSessionTabFile(tab.file) })) };
    } catch (e) {
      return null;
    }
  }

  function migratedSessionTabFile(file) {
    const migration = ctx.state.sessionStorageMigration;
    if (!migration || typeof file !== "string") return file;
    const normalize = (value) => value.replace(/\\/g, "/").replace(/\/$/, "");
    const source = normalize(migration.source);
    const normalized = normalize(file);
    const insensitive = /^[A-Za-z]:/.test(source);
    const matches = insensitive ? normalized.toLowerCase().startsWith(`${source.toLowerCase()}/`) : normalized.startsWith(`${source}/`);
    if (!matches) return file;
    const relative = normalized.slice(source.length + 1);
    const separator = migration.target.includes("\\") ? "\\" : "/";
    return `${migration.target.replace(/[\\/]$/, "")}${separator}${relative.split("/").join(separator)}`;
  }

  // ---------------------------------------------------------------------------
  // 视图切换（会话视图 / Git / 数据库 / 空状态 互斥）
  // ---------------------------------------------------------------------------

  let currentViewKind = null;
  let navItemsCache = null;

  function clearInactivePanel(prevKind, nextKind) {
    if (!prevKind || prevKind === nextKind) return;
    if (prevKind === "db" && nextKind !== "db" && window.DbPanel) {
      window.DbPanel.dismissTransientUi?.();
      window.DbPanel.clearContext?.();
    } else if (prevKind === "usage" && nextKind !== "usage" && window.UsagePanel) {
      if (window.UsagePanel.clearContext) window.UsagePanel.clearContext();
      else window.UsagePanel.closeContext();
    } else if (prevKind === "ssh" && nextKind !== "ssh" && window.SshWorkspace) {
      window.SshWorkspace.clearContext();
    } else if (prevKind === "terminal" && nextKind !== "terminal" && window.TerminalWorkspace) {
      window.TerminalWorkspace.clearContext();
    } else if (prevKind === "editor" && nextKind !== "editor" && window.EditorPanel) {
      window.EditorPanel.clearContext();
    } else if (isArtifactKind(prevKind) && !isArtifactKind(nextKind) && window.ArtifactsPanel) {
      window.ArtifactsPanel.clearContext();
    } else if (prevKind === "subagent" && nextKind !== "subagent" && window.SubagentPanel) {
      window.SubagentPanel.clearContext?.();
    } else if (prevKind === "git" && nextKind !== "git" && window.GitPanel) {
      window.GitPanel.clearContext();
    }
  }

  function showView(kind, tab) {
    const prevKind = currentViewKind || document.body.dataset.view || null;
    if (kind === "session" && prevKind === "session" && !$("session-view")?.classList.contains("hidden")) {
      return;
    }
    clearInactivePanel(prevKind, kind);
    currentViewKind = kind;
    $("session-view").classList.toggle("hidden", kind !== "session");
    $("git-panel").classList.toggle("hidden", kind !== "git");
    $("db-panel").classList.toggle("hidden", kind !== "db");
    $("usage-panel").classList.toggle("hidden", kind !== "usage");
    $("ssh-panel").classList.toggle("hidden", kind !== "ssh");
    $("terminal-workspace-panel")?.classList.toggle("hidden", kind !== "terminal");
    $("editor-panel")?.classList.toggle("hidden", kind !== "editor");
    $("subagent-panel").classList.toggle("hidden", kind !== "subagent");
    $("artifacts-panel").classList.toggle("hidden", !isArtifactKind(kind));
    $("workspace-empty").classList.toggle("hidden", kind !== "empty");
    document.body.dataset.view = kind;
    if (kind === "empty") renderWorkspaceEmptyRecent();
    if (kind === "git") openGitPanel(tab);
    else if (kind === "db") openDbPanel(tab);
    else if (kind === "usage") window.UsagePanel && window.UsagePanel.openContext(tab && tab.id);
    else if (kind === "ssh") openSshPanel(tab);
    else if (kind === "terminal") openTerminalPanel(tab);
    else if (kind === "editor") openEditorPanel(tab);
    else if (kind === "subagent") window.SubagentPanel && window.SubagentPanel.openContext(tab);
    else if (isArtifactKind(kind)) window.ArtifactsPanel && window.ArtifactsPanel.openContext(tab);
  }

  function openGitPanel(tab) {
    if (!window.GitPanel) return;
    window.GitPanel.openContext(tab ? tab.cwd : null);
  }

  /** SSH 工作区：带着待打开的连接进入时直接打开它（只用一次，不持久化）。 */
  function openSshPanel(tab) {
    if (!window.SshWorkspace) return;
    const connectionId = tab && tab.connectionId;
    const path = tab && tab.sshPath;
    if (tab) {
      delete tab.connectionId;
      delete tab.sshPath;
    }
    window.SshWorkspace.openContext(connectionId ? { connectionId, path } : {});
  }

  function openTerminalPanel(tab) {
    if (!window.TerminalWorkspace) return;
    const opts = tab && tab.terminalOptions ? tab.terminalOptions : {};
    if (tab) delete tab.terminalOptions;
    window.TerminalWorkspace.openContext(opts);
  }

  function openEditorPanel(tab) {
    if (!window.EditorPanel) return;
    const opts = tab && tab.editorOptions ? tab.editorOptions : {};
    if (tab) delete tab.editorOptions;
    window.EditorPanel.openContext({ cwd: tab ? tab.cwd : null, ...opts });
  }

  function openDbPanel(tab) {
    if (!window.DbPanel) return;
    window.DbPanel.openContext(tab ? tab.id : "db");
  }

  // ---------------------------------------------------------------------------
  // 激活 / 关闭
  // ---------------------------------------------------------------------------

  function activate(id) {
    const tab = byId(id);
    if (!tab) return;
    if (tab.kind === "session") return activateSession(tab);
    activeId = id;
    showView(tab.kind, tab);
    render();
    persist();
  }

  /** 会话视图只保留一个条目：切到别的会话时替换它，而不是像标签页那样越积越多。 */
  function sessionEntryFor(file) {
    let tab = tabs.find((t) => t.kind === "session");
    if (!tab) {
      tab = { id: sessionId(file), kind: "session", file };
      tabs.unshift(tab);
    } else if (tab.file !== file) {
      tab.file = file;
      tab.id = sessionId(file);
    }
    return tab;
  }

  async function activateSession(tab) {
    const already = activeId === tab.id && ctx.state.activeFile === tab.file;
    // 会话已经切到用户眼前（含从 Git / 数据库视图回到同一个会话）：它的完成通知立即算已读。
    NotificationCenter.markSessionSeen(tab.file);
    activeId = tab.id;
    const clearedDone = doneSet.delete(tab.file);
    showView("session");
    ctx.els.input.focus(); // 只在主动激活会话时聚焦；后台 sync 不抢走菜单/搜索框焦点。
    render();
    if (clearedDone) renderSessionList();
    persist();
    if (already) return;
    const ok = await ctx.switchToSession(tab.file);
    if (ok || activeId !== tab.id) return;
    removeFailedSession(tab);
  }

  /** 会话加载失败（文件被删等）：摘掉会话条目，中栏回落到空状态 */
  function removeFailedSession(tab) {
    tabs.splice(tabs.indexOf(tab), 1);
    activeId = null;
    showView("empty");
    render();
    persist();
  }

  function closeTab(id, { activateNext = true, force = false, txConfirmed = false } = {}) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const tab = tabs[idx];
    if (tab.kind === "db" && !force && !txConfirmed && window.DbPanel?.hasPendingTransactions(tab.id)) {
      window.DbPanel.finishContext(tab.id).then((ok) => {
        if (ok) closeTab(id, { activateNext, txConfirmed: true });
      }).catch((error) => ctx.showErrorToast("关闭数据库视图失败", String(error.message || error)));
      return;
    }
    tabs.splice(idx, 1);
    doneSet.delete(tab.file || id);
    closePanelContext(tab);
    // 删除当前会话时调用方紧接着新建会话（activateNext: false），中栏保持原样等它落地
    if (activeId === id) {
      activeId = null;
      if (activateNext && tab.kind === "session") {
        // 用户主动关闭会话视图（删除会话走 force 路径）：未发过消息的空会话立即清理
        if (!force && tab.file && typeof ctx.cleanupSessionNow === "function") ctx.cleanupSessionNow(tab.file);
        showView("empty");
      } else if (activateNext && !activateCurrentSession()) {
        showView("empty");
      }
    }
    render();
    persist();
  }

  /** 面板关闭：丢弃对应上下文快照；是当前展示的上下文则收起面板 */
  function closePanelContext(tab) {
    if (tab.kind === "git" && window.GitPanel) window.GitPanel.closeContext(tab.cwd || null);
    if (tab.kind === "db" && window.DbPanel) window.DbPanel.closeContext(tab.id);
    if (tab.kind === "usage" && window.UsagePanel) window.UsagePanel.closeContext(tab.id);
    if (tab.kind === "ssh" && window.SshWorkspace) window.SshWorkspace.closeContext(tab.id);
    if (tab.kind === "terminal" && window.TerminalWorkspace) window.TerminalWorkspace.closeContext(tab.id);
    if (tab.kind === "editor" && window.EditorPanel) window.EditorPanel.closeContext(tab.cwd || null);
    if (tab.kind === "subagent" && window.SubagentPanel) window.SubagentPanel.closeContext(tab.id);
    if (isArtifactKind(tab.kind) && window.ArtifactsPanel) window.ArtifactsPanel.closeContext(tab.id);
  }

  /** 左栏导航 / 快捷键：面板已在中栏则回到会话，否则打开它（面板上下文保留，再点即恢复）。 */
  function togglePanel(kind) {
    if (isActive(kind === "artifacts" ? "artifacts" : kind)) {
      if (activateCurrentSession()) return;
      return closeTab(activeId);
    }
    return showPanel(kind);
  }

  /** 打开（或激活）面板，不做切换关闭；供命令面板等「只打开」的入口使用 */
  function showPanel(kind) {
    if (kind === "git") return openGitTab(defaultGitCwd());
    if (kind === "db") return newDbTab();
    if (kind === "usage") return newUsageTab();
    if (kind === "ssh") return openSsh();
    if (kind === "terminal") return openTerminal();
    if (kind === "editor") return openEditorTab(defaultEditorCwd());
    if (kind === "artifacts") return showArtifacts();
  }

  /** Git 视图全局只有一个条目：打开指定仓库即把它重绑到该 cwd（各仓库视图状态由 GitPanel 快照） */
  function openGitTab(cwd) {
    let tab = tabs.find((t) => t.kind === "git");
    if (!tab) {
      tab = { id: gitTabId(cwd), kind: "git", cwd };
      tabs.push(tab);
    } else if (tab.cwd !== cwd) {
      tab.cwd = cwd;
      tab.id = gitTabId(cwd);
    }
    if (cwd) {
      try {
        localStorage.setItem(GIT_LAST_KEY, cwd);
      } catch {
        // 本地存储不可用时忽略
      }
    }
    activate(tab.id);
  }

  /** 导航 / 快捷键进 Git：优先打开当前工作区仓库；无项目时回退到上次管理的仓库或第一个项目 */
  function defaultGitCwd() {
    const { state } = ctx;
    const isEmpty = isEmptyProjectCwd(state.cwd);
    if (state.cwd && !isEmpty) return state.cwd;
    const known = (cwd) => !!cwd && (state.projects.includes(cwd) || cwd === state.cwd);
    const entry = tabs.find((t) => t.kind === "git");
    if (entry && known(entry.cwd)) return entry.cwd;
    let last = null;
    try {
      last = localStorage.getItem(GIT_LAST_KEY);
    } catch {
      // 本地存储不可用时回退到默认项目
    }
    if (known(last)) return last;
    return state.projects[0] || state.cwd || null;
  }

  /** 顶栏分支按钮显示的是当前会话项目：点它打开的也是这个项目，再点回到会话 */
  function toggleCurrentProjectGit() {
    const cwd = ctx.state.cwd || null;
    const entry = tabs.find((t) => t.kind === "git");
    if (isActive("git") && entry && entry.cwd === cwd) {
      if (activateCurrentSession()) return;
      return closeTab(activeId);
    }
    openGitTab(cwd);
  }

  /** 内置编辑器视图全局唯一：支持按项目切换并携带目标文件/行号直跳。 */
  function openEditorTab(cwdOrOptions, extraOptions = {}) {
    const opts = cwdOrOptions && typeof cwdOrOptions === "object"
      ? cwdOrOptions
      : { cwd: cwdOrOptions, ...(extraOptions || {}) };
    const cwd = opts.cwd !== undefined ? (opts.cwd || null) : defaultEditorCwd();
    let tab = tabs.find((t) => t.kind === "editor");
    if (!tab) {
      tab = { id: editorTabId(cwd), kind: "editor", cwd };
      tabs.push(tab);
    } else if (tab.cwd !== cwd) {
      tab.cwd = cwd;
      tab.id = editorTabId(cwd);
    }
    if (opts.path || opts.line || opts.column) {
      tab.editorOptions = {
        path: opts.path || null,
        line: opts.line || null,
        column: opts.column || null,
      };
    }
    if (cwd) {
      try {
        localStorage.setItem(EDITOR_LAST_KEY, cwd);
      } catch {
        // 本地存储不可用时忽略
      }
    }
    if (activeId === tab.id && document.body.dataset.view === "editor") {
      openEditorPanel(tab);
      render();
      persist();
      return;
    }
    activate(tab.id);
  }

  function defaultEditorCwd() {
    const { state } = ctx;
    const isEmpty = isEmptyProjectCwd(state.cwd);
    if (state.cwd && !isEmpty) return state.cwd;
    const known = (cwd) => !!cwd && (state.projects.includes(cwd) || cwd === state.cwd);
    const entry = tabs.find((t) => t.kind === "editor");
    if (entry && known(entry.cwd)) return entry.cwd;
    let last = null;
    try {
      last = localStorage.getItem(EDITOR_LAST_KEY);
    } catch {
      // 本地存储不可用时回退到默认项目
    }
    if (known(last)) return last;
    return state.projects[0] || state.cwd || null;
  }

  function toggleCurrentProjectEditor() {
    const cwd = defaultEditorCwd();
    const entry = tabs.find((t) => t.kind === "editor");
    if (isActive("editor") && entry && entry.cwd === cwd) {
      if (activateCurrentSession()) return;
      return closeTab(activeId);
    }
    openEditorTab(cwd);
  }

  /** 数据库视图：中栏只有一个，内部的控制台 / 表页由数据库面板自己分页 */
  function newDbTab() {
    const existing = tabs.find((t) => t.kind === "db");
    if (existing) return activate(existing.id);
    const id = `db:${++dbTabSeq}`;
    tabs.push({ id, kind: "db" });
    activate(id);
  }

  /** SSH 工作区：全局唯一视图；connectionId 给定时进入后直接打开该连接（已打开则切过去）。 */
  function openSsh(connectionId, options = {}) {
    let tab = byId(SSH_ID);
    if (!tab) {
      tab = { id: SSH_ID, kind: "ssh" };
      tabs.push(tab);
    }
    if (connectionId) tab.connectionId = String(connectionId);
    if (connectionId && options.path) tab.sshPath = String(options.path);
    if (activeId === SSH_ID && document.body.dataset.view === "ssh") {
      openSshPanel(tab);
      return;
    }
    activate(SSH_ID);
  }

  /** Warp 风格终端模式：全局唯一视图；支持携带 cwd / profileId / sshConnectionId / prefillCommand 打开。 */
  function openTerminal(options = {}) {
    let tab = byId(TERMINAL_ID);
    if (!tab) {
      tab = { id: TERMINAL_ID, kind: "terminal" };
      tabs.push(tab);
    }
    if (options && typeof options === "object" && Object.keys(options).length) {
      tab.terminalOptions = { ...options };
    }
    if (activeId === TERMINAL_ID && document.body.dataset.view === "terminal") {
      openTerminalPanel(tab);
      return;
    }
    activate(TERMINAL_ID);
  }

  function newUsageTab() {
    if (!byId(USAGE_ID)) tabs.push({ id: USAGE_ID, kind: "usage" });
    activate(USAGE_ID);
  }

  /** Artifacts 画廊：全局唯一视图 */
  function showArtifacts() {
    if (!byId(ARTIFACTS_GALLERY_ID)) tabs.push({ id: ARTIFACTS_GALLERY_ID, kind: "artifacts" });
    activate(ARTIFACTS_GALLERY_ID);
  }

  /** 单个 Artifact 的全屏查看：同一个 Artifact 只有一个条目，再次打开即激活。 */
  function openArtifactTab(artifactId, options = {}) {
    if (!artifactId) return;
    const id = artifactTabId(artifactId);
    let tab = byId(id);
    if (!tab) {
      tab = { id, kind: "artifact", artifactId, label: options.title || "Artifact" };
      tabs.push(tab);
    } else if (options.title) {
      tab.label = options.title;
    }
    tab.version = options.version || null;
    activate(id);
  }

  /** 查看页读到最新元数据后同步标题（Artifact 改名后旧条目跟着变）。 */
  function setArtifactTabTitle(artifactId, title) {
    const tab = byId(artifactTabId(artifactId));
    if (!tab || !title || tab.label === title) return;
    tab.label = title;
    render();
    persist();
  }

  /** Artifact 被删除：关闭它的查看视图。 */
  function closeArtifactTab(artifactId) {
    if (byId(artifactTabId(artifactId))) closeTab(artifactTabId(artifactId), { force: true });
  }

  function uniqueSubagentLabel(base, id) {
    const used = new Set(tabs.filter((tab) => tab.kind === "subagent" && tab.id !== id).map((tab) => tab.label));
    if (!used.has(base)) return base;
    let index = 2;
    while (used.has(`${base} (${index})`)) index++;
    return `${base} (${index})`;
  }

  /** 聊天中的 subagent 调用：注册实时快照并在中栏打开它的执行详情。 */
  function openSubagentTab(file, block) {
    if (!block || !block.toolCallId || !window.SubagentPanel) return;
    const id = window.SubagentPanel.tabId(block.toolCallId);
    window.SubagentPanel.registerBlock(file, block);
    let tab = byId(id);
    if (!tab) {
      const base = window.SubagentPanel.titleFromArgs(block.args || {});
      tab = { id, kind: "subagent", file, toolCallId: block.toolCallId, label: uniqueSubagentLabel(base, id) };
      tabs.push(tab);
    } else {
      tab.file = file;
      tab.toolCallId = block.toolCallId;
      tab.label = uniqueSubagentLabel(window.SubagentPanel.titleFromArgs(block.args || {}), id);
    }
    activate(id);
  }

  /** 侧栏点击会话：替换会话视图条目并激活（切换由 switchToSession 完成） */
  function openSession(file) {
    activate(sessionEntryFor(file).id);
  }

  /** 新会话的后端尚未返回 sessionFile：只建立前端条目，不触发会话切换 RPC。 */
  function openPendingSession(file) {
    const tab = sessionEntryFor(file);
    activeId = tab.id;
    showView("session");
    ctx.els.input.focus();
    render();
    persist();
  }

  /** 临时新会话被项目/会话切换取代：安静移除，后续真实连接数据会重新对齐条目。 */
  function cancelPendingSession(file) {
    const index = tabs.findIndex((tab) => tab.kind === "session" && tab.file === file);
    if (index < 0) return;
    const [tab] = tabs.splice(index, 1);
    if (activeId === tab.id) {
      activeId = null;
      showView("session");
    }
    render();
    persist();
  }

  /** 从面板回到当前已加载的会话（数据库发起引用、再点一次导航入口等）。 */
  function activateCurrentSession() {
    const file = ctx.state.activeFile;
    const tab = file ? sessionEntryFor(file) : tabs.find((entry) => entry.kind === "session");
    if (!tab) return false;
    activate(tab.id);
    return true;
  }

  /** 侧栏删除会话后同步摘掉它的会话条目 */
  function closeSessionTab(file, options) {
    closeTab(sessionId(file), options);
  }

  function isActive(kind) {
    return activeId === kind || (activeId != null && activeId.startsWith(kind + ":"));
  }

  /** 当前中栏视图的种类：session / git / db / ssh / usage / artifacts / artifact / subagent / empty */
  function activeKind() {
    const tab = activeTab();
    return tab ? tab.kind : document.body.dataset.view || "empty";
  }

  // ---------------------------------------------------------------------------
  // 与 app.js 的同步钩子
  // ---------------------------------------------------------------------------

  /** 会话数据加载完成（applyConnectData）后调用：保证活动会话有条目并在中栏显示 */
  function sync() {
    const file = ctx.state.activeFile;
    if (!file) return render();
    const tab = sessionEntryFor(file);
    // 会话数据在后台刷新时只同步条目，不抢占用户正在查看的面板。
    const visible = activeTab();
    if (visible && visible.kind !== "session") {
      render();
      persist();
      return;
    }
    activeId = tab.id;
    doneSet.delete(file);
    showView("session");
    render();
    persist();
  }

  /** 后台会话完成：侧栏显示「待查看」（打开该会话即清除） */
  function markDone(file) {
    if (sessionId(file) === activeId) return;
    doneSet.add(file);
    render();
    renderSessionList();
  }

  function isDone(file) {
    return doneSet.has(file);
  }

  // ---------------------------------------------------------------------------
  // 渲染：左栏导航的选中态跟随中栏视图
  // ---------------------------------------------------------------------------

  function render() {
    const kind = activeKind();
    const navKind = kind === "artifact" ? "artifacts" : kind;
    const items = navItemsCache || (navItemsCache = [...document.querySelectorAll("[data-nav-view]")]);
    for (const item of items) {
      const on = item.dataset.navView === navKind;
      if (item.classList.contains("active") !== on) {
        item.classList.toggle("active", on);
        if (on) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
      }
    }
    const subagentRunning = tabs.some((t) => t.kind === "subagent" && window.SubagentPanel && window.SubagentPanel.isRunning(t.id));
    document.body.classList.toggle("subagent-running", subagentRunning);
  }

  // ---------------------------------------------------------------------------
  // 启动时恢复上次的中栏视图
  // ---------------------------------------------------------------------------

  function restore(activateSaved = true) {
    if (restored) return; // app.js boot 完成与 tabs.js 解析两个触发点互斥，只跑一次
    const saved = loadPersisted();
    if (!saved) {
      restored = true;
      return render();
    }
    const idMap = mergeSavedTabs(saved.tabs, saved.active);
    ensureCurrentSessionTab();
    const target = byId(idMap.get(saved.active) || saved.active) || tabs.find((t) => t.kind === "session") || tabs[0];
    restored = true; // 先放行 persist，activate 会带着合并后的布局落盘
    if (target && activateSaved) activate(target.id);
    else {
      render();
      persist();
    }
  }

  /** 恢复面板条目（会话只保留当前活动的那一个），返回旧 id → 新 id 映射 */
  function mergeSavedTabs(savedTabs, savedActive) {
    const known = new Set(ctx.state.sessions.map((s) => s.file));
    const idMap = new Map();
    const merged = tabs.filter((t) => t.kind === "session");
    let hasDb = false;
    // 旧版每个仓库一个 Git 条目：只保留上次停留的那个（否则取第一个），其余映射过去
    const gitSaved = savedTabs.filter((t) => t.kind === "git");
    const keepGit = gitSaved.find((t) => t.id === savedActive) || gitSaved[0];
    for (const st of savedTabs) {
      let tab = null;
      if (st.kind === "git") {
        const kept = merged.find((t) => t.kind === "git");
        if (kept) {
          if (st.id) idMap.set(st.id, kept.id);
          continue;
        }
        const cwd = keepGit.cwd || null;
        tab = tabs.find((t) => t.kind === "git") || { id: gitTabId(cwd), kind: "git", cwd };
      } else if (st.kind === "db" && !hasDb) {
        // 数据库视图 id 保持稳定：控制台 / 表页的持久化视图按 ctxId 存档
        const savedId = typeof st.id === "string" && /^db:\d+$/.test(st.id) ? st.id : null;
        if (savedId) dbTabSeq = Math.max(dbTabSeq, Number(savedId.slice(3)) || 0);
        tab = byId(savedId) || { id: savedId || `db:${++dbTabSeq}`, kind: "db" };
        hasDb = true;
      } else if (st.kind === "usage") {
        tab = byId(USAGE_ID) || { id: USAGE_ID, kind: "usage" };
      } else if (st.kind === "ssh") {
        tab = byId(SSH_ID) || { id: SSH_ID, kind: "ssh" };
      } else if (st.kind === "terminal") {
        tab = byId(TERMINAL_ID) || { id: TERMINAL_ID, kind: "terminal" };
      } else if (st.kind === "editor") {
        const kept = merged.find((t) => t.kind === "editor");
        if (kept) {
          if (st.id) idMap.set(st.id, kept.id);
          continue;
        }
        const cwd = st.cwd || null;
        tab = tabs.find((t) => t.kind === "editor") || { id: editorTabId(cwd), kind: "editor", cwd };
      } else if (st.kind === "subagent") {
        if (!st.id || !st.toolCallId || !st.file || (!known.has(st.file) && st.file !== ctx.state.activeFile)) continue;
        tab = byId(st.id) || { id: st.id, kind: "subagent", file: st.file, toolCallId: st.toolCallId, label: st.label || "子代理" };
      } else if (st.kind === "artifacts") {
        tab = byId(ARTIFACTS_GALLERY_ID) || { id: ARTIFACTS_GALLERY_ID, kind: "artifacts" };
      } else if (st.kind === "artifact") {
        if (typeof st.artifactId !== "string" || !/^[a-f0-9]{12}$/.test(st.artifactId)) continue;
        const id = artifactTabId(st.artifactId);
        tab = byId(id) || { id, kind: "artifact", artifactId: st.artifactId, label: st.label || "Artifact" };
      } else if (st.kind === "session" && st.id) {
        // 保存时的会话条目映射到当前会话条目，让「上次停在会话」仍回到会话
        const current = merged.find((t) => t.kind === "session");
        if (current) idMap.set(st.id, current.id);
        continue;
      }
      if (!tab || merged.includes(tab)) continue;
      merged.push(tab);
      if (st.id) idMap.set(st.id, tab.id);
    }
    for (const t of tabs) if (!merged.includes(t)) merged.push(t);
    tabs = merged;
    return idMap;
  }

  function ensureCurrentSessionTab() {
    const file = ctx.state.activeFile;
    if (!file || file.startsWith("ephemeral-")) return;
    sessionEntryFor(file);
  }

  // ---------------------------------------------------------------------------
  // 拆分到小窗：会话菜单「在小窗中打开」→ 独立小窗只打开这一个视图。
  // 快照经 localStorage 摆渡（跨窗口共享），小窗启动时按 nonce 认领并删除。
  // ---------------------------------------------------------------------------

  function popoutNonce() {
    const m = POPOUT_NONCE_RE.exec(location.hash || "");
    if (!m) return "";
    try {
      return decodeURIComponent(m[1]);
    } catch (e) {
      return m[1];
    }
  }

  async function detachSnapshot(snapshot, point) {
    if (!ctx.api || typeof ctx.api.detachTab !== "function") {
      ctx.toast("当前版本不支持拆分小窗", "error");
      return false;
    }
    const nonce = `popout-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    try {
      localStorage.setItem(POPOUT_REQ_KEY, JSON.stringify({ nonce, tab: snapshot }));
    } catch (e) {
      ctx.toast("拆分小窗失败：无法暂存视图信息", "error");
      return false;
    }
    let res = null;
    try {
      res = await ctx.api.detachTab({ nonce, x: point && point.x, y: point && point.y });
    } catch (e) {
      res = { ok: false };
    }
    if (!res || res.ok === false) {
      try {
        localStorage.removeItem(POPOUT_REQ_KEY);
      } catch {
        // 本地存储不可用时忽略清理
      }
      ctx.toast((res && res.error) || "拆分小窗失败", "error");
      return false;
    }
    return true;
  }

  /** 会话在小窗中打开；主窗口里正看着它时回落到空状态，避免两个窗口同时驱动同一会话。 */
  async function detachSession(file, point) {
    if (!file || String(file).startsWith("ephemeral-")) {
      ctx.toast("空会话先发送一条消息后再拆分到小窗", "warning");
      return;
    }
    const ok = await detachSnapshot({ kind: "session", file, cwd: null, artifactId: null, label: null }, point);
    if (ok && tabs.some((t) => t.kind === "session" && t.file === file)) closeSessionTab(file);
  }

  /** 面板（Git / 数据库 / 用量 / Artifacts）在小窗中打开 */
  async function detachTab(id, point) {
    const t = byId(id);
    if (!t) return;
    if (t.kind === "session") return detachSession(t.file, point);
    if (t.kind !== "git" && t.kind !== "db" && t.kind !== "editor" && t.kind !== "usage" && !isArtifactKind(t.kind)) {
      ctx.toast("该视图暂不支持拆分到小窗", "warning");
      return;
    }
    const snapshot = {
      kind: t.kind, file: t.file || null, cwd: t.cwd || null,
      artifactId: t.artifactId || null, label: t.label || null,
    };
    if (await detachSnapshot(snapshot, point)) closeTab(id);
  }

  // 小窗启动入口（bootstrap 中替代 restore 调用）：认领快照并只打开这一个视图。
  // 快照丢失（如手动构造 hash）时退化为空小窗，不碰主窗口布局。
  function claimPopout() {
    const nonce = popoutNonce();
    if (!nonce) return false;
    let snapshot = null;
    try {
      const raw = JSON.parse(localStorage.getItem(POPOUT_REQ_KEY) || "null");
      if (raw && raw.nonce === nonce && raw.tab) {
        snapshot = raw.tab;
        localStorage.removeItem(POPOUT_REQ_KEY);
      }
    } catch {
      // 快照缺失或格式无效时退化为空小窗
    }
    document.body.classList.add("popout");
    restored = true;
    if (snapshot) openPopoutTab(snapshot);
    else render();
    return true;
  }

  function openPopoutTab(snap) {
    let tab = null;
    if (snap.kind === "session" && snap.file) tab = { id: sessionId(snap.file), kind: "session", file: snap.file };
    else if (snap.kind === "git") {
      const cwd = snap.cwd || ctx.state.cwd || null;
      tab = { id: gitTabId(cwd), kind: "git", cwd };
    } else if (snap.kind === "db") tab = { id: `db:${++dbTabSeq}`, kind: "db" };
    else if (snap.kind === "terminal") tab = { id: TERMINAL_ID, kind: "terminal" };
    else if (snap.kind === "editor") {
      const cwd = snap.cwd || ctx.state.cwd || null;
      tab = { id: editorTabId(cwd), kind: "editor", cwd };
    }
    else if (snap.kind === "usage") tab = { id: USAGE_ID, kind: "usage" };
    else if (snap.kind === "artifacts") tab = { id: ARTIFACTS_GALLERY_ID, kind: "artifacts" };
    else if (snap.kind === "artifact" && snap.artifactId) {
      tab = { id: artifactTabId(snap.artifactId), kind: "artifact", artifactId: snap.artifactId, label: snap.label || "Artifact" };
    }
    if (!tab) {
      render();
      return;
    }
    tabs = [tab];
    activate(tab.id);
  }

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  function openCurrentInEditor(options) {
    if (options && typeof options === "object" && !(typeof Event !== "undefined" && options instanceof Event)) {
      return openEditorTab(options);
    }
    return openEditorTab(defaultEditorCwd());
  }

  async function openExternalWinc(options = {}) {
    if (!ctx?.api?.wincOpen) return false;
    const rawPath = typeof options.path === "string" ? options.path.trim() : "";
    const fallbackCwd = typeof ctx.state?.cwd === "string" ? ctx.state.cwd.trim() : "";
    const targetPath = rawPath || fallbackCwd;
    const payload = targetPath
      ? {
        path: targetPath,
        ...(options.line ? { line: options.line } : {}),
        ...(options.column ? { column: options.column } : {}),
      }
      : {};
    const invoke = () => (options.diff && targetPath
      ? ctx.api.wincDiff({ path: targetPath, token: options.token })
      : ctx.api.wincOpen(payload));
    try {
      let res = await invoke();
      if (res && res.notInstalled && ctx.api.wincChoose) {
        const shouldPick = ctx.confirmDialog
          ? await ctx.confirmDialog({
            title: "未检测到 Winc",
            message: "未在系统默认位置或 PATH 中找到 Winc。如果你已下载便携版，可直接选择本地 Winc 应用/可执行文件；否则请先从 winc.si/downloads 安装。",
            okText: "选择本地 Winc",
            cancelText: "取消",
          })
          : false;
        if (!shouldPick) {
          ctx.toast?.("可前往 winc.si/downloads 下载安装 Winc", "info");
          return false;
        }
        const chosen = await ctx.api.wincChoose();
        if (chosen && chosen.cancelled) return false;
        if (!chosen || !chosen.ok) {
          ctx.toast?.((chosen && chosen.error) || "选择 Winc 失败", "error");
          return false;
        }
        res = await invoke();
      }
      if (!res || !res.ok) {
        ctx.toast?.((res && res.error) || "打开 Winc 失败", "error");
        return false;
      }
      return true;
    } catch (error) {
      ctx.toast?.((error && error.message) || "打开 Winc 失败", "error");
      return false;
    }
  }

  function bindEvents() {
    $("we-new-session").addEventListener("click", () => ctx.newSession());
    bindWorkspaceEmptyRecent();
    $("btn-git").addEventListener("click", toggleCurrentProjectGit);
    $("btn-editor")?.addEventListener("click", toggleCurrentProjectEditor);
    // 左栏导航：data-nav-view 声明目标面板，再点一次回到会话
    document.addEventListener("click", (e) => {
      const item = e.target.closest("[data-nav-view]");
      if (!item || item.disabled) return;
      togglePanel(item.dataset.navView);
    });
    document.addEventListener("keydown", onKeydown);
    Shortcuts.register({
      keys: "Ctrl+Shift+D",
      group: "会话与导航",
      desc: "数据库面板",
      run: () => togglePanel("db"),
    });
    Shortcuts.register({
      keys: "Ctrl+Shift+E",
      group: "会话与导航",
      desc: "内置编辑器",
      run: () => togglePanel("editor"),
    });
  }

  /** 工作区全局按键：Esc 从全局面板回到会话 */
  function onKeydown(e) {
    // Esc 从全局面板回到会话（面板内的弹层、编辑器先消费 Esc）。SSH、终端与内置编辑器例外：Esc 属于面板内交互。
    if (e.key === "Escape" && !e.defaultPrevented && !["session", "empty", "ssh", "terminal", "editor"].includes(activeKind())) {
      if (document.querySelector(".modal-overlay:not(.hidden), .picker-popover:not(.hidden)")) return;
      if (e.target && e.target.closest && e.target.closest("input, textarea, [contenteditable='true'], .cm-editor")) return;
      activateCurrentSession();
    }
  }

  function renderWorkspaceEmptyRecent() {
    const box = $("we-recent");
    if (!box) return;
    const recent = [...ctx.state.sessions]
      .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
      .slice(0, 5);
    box.hidden = !recent.length;
    if (!recent.length) return;
    box.innerHTML =
      `<div class="we-recent-title">最近会话</div>` +
      recent.map((s) =>
        `<button class="we-recent-item" data-file="${escapeHtml(s.file)}">` +
        `<span class="we-recent-name">${escapeHtml(s.title || "未命名会话")}</span>` +
        `<span class="we-recent-meta">${escapeHtml(ctx.projectName(s.cwd || ""))} · ${fmtTime(s.mtime || 0)}</span>` +
        `</button>`
      ).join("");
  }

  function bindWorkspaceEmptyRecent() {
    const box = $("we-recent");
    if (!box) return;
    box.addEventListener("click", (e) => {
      const item = e.target.closest("[data-file]");
      if (item) openSession(item.dataset.file);
    });
  }

  // ---------------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    bindEvents();
    render();
  }

  return {
    init, openSession, openPendingSession, cancelPendingSession, activateCurrentSession, togglePanel, showPanel, closeTab, closeSessionTab,
    isActive, activeKind, isDone, sync, render, markDone, restore, openGitTab, openEditorTab, newDbTab, newUsageTab, openSsh, openTerminal, openSubagentTab,
    openEditor: openCurrentInEditor,
    openExternalWinc,
    showArtifacts, openArtifactTab, setArtifactTabTitle, closeArtifactTab,
    detachTab, detachSession, claimPopout,
  };
})();
