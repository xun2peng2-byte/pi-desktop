// ============================================================================
// pi desktop — 工作区标签管理器
// 会话（多个）、Git、数据库统一做成标签页，在标签栏来回切换。
// 关闭会话标签只关视图：会话文件与后台进程保留，从侧栏可随时再打开。
// ============================================================================

window.WorkspaceTabs = (() => {
  "use strict";

  const STORAGE_KEY = "piDesktop.workspaceTabs";
  const POPOUT_REQ_KEY = "piDesktop.popoutRequest"; // 主窗口写入标签快照 → 小窗启动时认领（localStorage 跨窗口共享）
  const POPOUT_NONCE_RE = /^#popout=(.+)$/;
  const IS_POPOUT = POPOUT_NONCE_RE.test(location.hash || ""); // 小窗模式：单标签 + 独立存储，不与主窗口布局互踩

  let ctx = null; // { api, state, els, toast, switchToSession, newSession, openGitTabPicker, projectName }
  let tabs = []; // [{id, kind: 'session'|'git'|'db'|'usage'|'subagent'|'artifacts'|'artifact', file?, cwd?, toolCallId?, artifactId?}]
  let activeId = null;
  let dbTabSeq = 0; // 数据库标签序号（多开，各自独立视图状态）
  let restored = false; // restore() 完成前禁止 persist：启动时 sync 先于 restore 运行，提前持久化会冲掉保存的布局
  const doneSet = new Set(); // 后台运行完成的会话文件（标签上显示未读圆点）
  let renamingId = null; // 正在内联重命名的标签 id（期间暂停 render，避免输入框被重建）
  let menuEl = null; // 右键菜单元素（全局唯一）
  let dragId = null; // 正在拖拽的标签 id
  let overflowIds = []; // 当前因宽度不足被收进「更多标签页」菜单的标签
  let tabResizeObserver = null;

  const $ = (id) => document.getElementById(id);
  const sessionId = (file) => `session:${file}`;
  const gitTabId = (cwd) => `git:${cwd || ""}`;
  const ARTIFACTS_GALLERY_ID = "artifacts:gallery";
  const artifactTabId = (artifactId) => `artifact:${artifactId}`;
  const isArtifactKind = (kind) => kind === "artifact" || kind === "artifacts";
  const byId = (id) => tabs.find((t) => t.id === id);

  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  function persist() {
    if (!restored) return;
    try {
      // 小窗用 sessionStorage：各窗口独立，互不覆盖主窗口布局。
      const store = IS_POPOUT ? sessionStorage : localStorage;
      // id 一并保存：数据库标签恢复时会重新编号，active 需按旧 id → 新 id 映射找回
      const data = {
        tabs: tabs.map((t) => ({
          id: t.id, kind: t.kind, file: t.file, cwd: t.cwd,
          toolCallId: t.toolCallId, label: t.label, artifactId: t.artifactId,
          title: t.customTitle || undefined, pinned: t.pinned || undefined,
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
    return `${migration.target}${separator}${relative.split("/").join(separator)}`;
  }

  // ---------------------------------------------------------------------------
  // 视图切换（会话视图 / Git / 数据库 / 空状态 互斥）
  // ---------------------------------------------------------------------------

  function showView(kind, tab) {
    if (kind !== "db" && window.DbPanel && window.DbPanel.dismissTransientUi) {
      window.DbPanel.dismissTransientUi();
    }
    if (kind !== "usage" && window.UsagePanel) window.UsagePanel.closeContext();
    if (!isArtifactKind(kind) && window.ArtifactsPanel) window.ArtifactsPanel.clearContext();
    if (kind !== "db" && window.DbPanel && window.DbPanel.clearContext) window.DbPanel.clearContext(); // 懒加载中切走时标记为非活动
    $("session-view").classList.toggle("hidden", kind !== "session");
    $("git-panel").classList.toggle("hidden", kind !== "git");
    $("db-panel").classList.toggle("hidden", kind !== "db");
    $("usage-panel").classList.toggle("hidden", kind !== "usage");
    $("subagent-panel").classList.toggle("hidden", kind !== "subagent");
    $("artifacts-panel").classList.toggle("hidden", !isArtifactKind(kind));
    $("workspace-empty").classList.toggle("hidden", kind !== "empty");
    if (kind === "empty") renderWorkspaceEmptyRecent();
    if (kind === "git") openGitPanel(tab);
    else {
      if (window.GitPanel) window.GitPanel.clearContext(); // 离开 Git 视图（含数据库）：路由回当前项目
      if (kind === "db") openDbPanel(tab);
      else if (kind === "usage") window.UsagePanel && window.UsagePanel.openContext(tab && tab.id);
      else if (kind === "subagent") window.SubagentPanel && window.SubagentPanel.openContext(tab);
      else if (isArtifactKind(kind)) window.ArtifactsPanel && window.ArtifactsPanel.openContext(tab);
    }
  }

  function openGitPanel(tab) {
    if (!window.GitPanel) return;
    window.GitPanel.openContext(tab ? tab.cwd : null);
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
    doneSet.delete(id);
    showView(tab.kind, tab);
    render();
    persist();
  }

  async function activateSession(tab) {
    const already = activeId === tab.id && ctx.state.activeFile === tab.file;
    // 会话已经切到用户眼前（含从 Git / 数据库标签回到同一个会话标签）：它的完成通知立即算已读。
    if (typeof NotificationCenter !== "undefined") NotificationCenter.markSessionSeen(tab.file);
    activeId = tab.id;
    const clearedDone = doneSet.delete(tab.file);
    showView("session");
    ctx.els.input.focus(); // 只在主动激活会话时聚焦；后台 sync 不抢走菜单/搜索框焦点。
    render();
    if (clearedDone && typeof renderSessionList === "function") renderSessionList();
    persist();
    if (already) return;
    const ok = await ctx.switchToSession(tab.file);
    if (ok || activeId !== tab.id) return;
    removeFailedTab(tab);
  }

  /** 会话加载失败（文件被删等）：移除标签并回落到相邻标签 */
  function removeFailedTab(tab) {
    const idx = tabs.indexOf(tab);
    tabs.splice(idx, 1);
    const fallback = tabs[Math.min(idx, tabs.length - 1)];
    if (fallback) return activate(fallback.id);
    activeId = null;
    showView("empty");
    render();
    persist();
  }

  function closeTab(id, { activateNext = true, force = false, txConfirmed = false } = {}) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const tab = tabs[idx];
    if (tab.pinned && !force) return; // 固定标签不可关闭，先取消固定；删除会话时 force 摘掉
    if (tab.kind === "db" && !force && !txConfirmed && window.DbPanel?.hasPendingTransactions(tab.id)) {
      window.DbPanel.finishContext(tab.id).then((ok) => {
        if (ok) closeTab(id, { activateNext, txConfirmed: true });
      }).catch((error) => ctx.showErrorToast("关闭数据库标签失败", String(error.message || error)));
      return;
    }
    tabs.splice(idx, 1);
    doneSet.delete(tab.file || id);
    closePanelContext(tab);
    if (activeId === id) {
      // 用户主动关闭活动会话标签（删除会话走 force 路径）：
      // 未发过消息的空会话在切换落地后强制清理（附件/识图等待不算内容）
      if (tab.kind === "session" && !force && tab.file && typeof ctx.onSessionTabClosed === "function") {
        ctx.onSessionTabClosed(tab.file);
      }
      if (activateNext) {
        const next = tabs[Math.min(idx, tabs.length - 1)];
        if (next) activate(next.id);
        else {
          activeId = null;
          showView("empty");
          // 关闭的是最后一个会话标签（无切换目标）：立即按空会话清理
          if (tab.kind === "session" && !force && tab.file && typeof ctx.cleanupSessionNow === "function") {
            ctx.cleanupSessionNow(tab.file);
          }
        }
      } else {
        activeId = null;
      }
    }
    render();
    persist();
  }

  /** Git / DB 标签关闭：面板丢弃对应上下文快照；是当前展示的上下文则收起面板 */
  function closePanelContext(tab) {
    if (tab.kind === "git" && window.GitPanel) window.GitPanel.closeContext(tab.cwd || null);
    if (tab.kind === "db" && window.DbPanel) window.DbPanel.closeContext(tab.id);
    if (tab.kind === "usage" && window.UsagePanel) window.UsagePanel.closeContext(tab.id);
    if (tab.kind === "subagent" && window.SubagentPanel) window.SubagentPanel.closeContext(tab.id);
    if (isArtifactKind(tab.kind) && window.ArtifactsPanel) window.ArtifactsPanel.closeContext(tab.id);
  }

  /** 顶栏按钮 / 快捷键：Git = 当前项目标签开关；数据库 = 关当前/回最近/新建 */
  function togglePanel(kind) {
    if (kind === "git") return toggleGitTab();
    if (kind === "db") {
      const active = byId(activeId);
      if (active && active.kind === "db") return closeTab(activeId);
      const existing = [...tabs].reverse().find((t) => t.kind === "db");
      if (existing) return activate(existing.id);
      return newDbTab();
    }
    if (kind === "usage") {
      const existing = tabs.find((t) => t.kind === "usage");
      if (existing) return activeId === existing.id ? closeTab(existing.id) : activate(existing.id);
      return newUsageTab();
    }
    if (kind === "artifacts") {
      if (activeId === ARTIFACTS_GALLERY_ID) return closeTab(ARTIFACTS_GALLERY_ID);
      return showArtifacts();
    }
  }

  /** 打开（或激活）面板，不做切换关闭；供命令面板等「只打开」的入口使用 */
  function showPanel(kind) {
    if (kind === "git") return openGitTab(ctx.state.cwd || null);
    const existing = [...tabs].reverse().find((t) => t.kind === kind);
    if (existing) return activate(existing.id);
    if (kind === "db") return newDbTab();
    if (kind === "usage") return newUsageTab();
    if (kind === "artifacts") return showArtifacts();
  }

  /** 当前项目的 Git 标签：无则建，有则激活，已激活则关 */
  function toggleGitTab() {
    const cwd = ctx.state.cwd || null;
    const id = gitTabId(cwd);
    if (!byId(id)) tabs.push({ id, kind: "git", cwd });
    if (activeId === id) return closeTab(id);
    activate(id);
  }

  /** 项目选择器选定后：打开（或激活）指定仓库的 Git 标签 */
  function openGitTab(cwd) {
    const id = gitTabId(cwd);
    if (!byId(id)) tabs.push({ id, kind: "git", cwd });
    activate(id);
  }

  /** 新开数据库标签（可多开；标签名跟随内页的控制台/表页） */
  function newDbTab() {
    const id = `db:${++dbTabSeq}`;
    tabs.push({ id, kind: "db" });
    activate(id);
  }

  function newUsageTab() {
    const id = "usage:dashboard";
    if (!byId(id)) tabs.push({ id, kind: "usage" });
    activate(id);
  }

  /** Artifacts 画廊：全局唯一标签 */
  function showArtifacts() {
    if (!byId(ARTIFACTS_GALLERY_ID)) tabs.push({ id: ARTIFACTS_GALLERY_ID, kind: "artifacts" });
    activate(ARTIFACTS_GALLERY_ID);
  }

  /** 单个 Artifact 的查看标签：同一个 Artifact 只开一个，再次打开即激活。 */
  function openArtifactTab(artifactId, options = {}) {
    if (!artifactId) return;
    const id = artifactTabId(artifactId);
    let tab = byId(id);
    if (!tab) {
      tab = { id, kind: "artifact", artifactId, label: options.title || "Artifact" };
      const active = tabs.findIndex((t) => t.id === activeId);
      tabs.splice(active < 0 ? tabs.length : active + 1, 0, tab); // 紧挨着当前标签打开，便于来回对照
    } else if (options.title) {
      tab.label = options.title;
    }
    tab.version = options.version || null;
    activate(id);
  }

  /** 查看页读到最新元数据后同步标签名（Artifact 改名后旧标签跟着变）。 */
  function setArtifactTabTitle(artifactId, title) {
    const tab = byId(artifactTabId(artifactId));
    if (!tab || !title || tab.label === title) return;
    tab.label = title;
    render();
    persist();
  }

  /** Artifact 被删除：关闭它的查看标签。 */
  function closeArtifactTab(artifactId) {
    if (byId(artifactTabId(artifactId))) closeTab(artifactTabId(artifactId), { force: true });
  }

  function uniqueSubagentLabel(base, id) {
    const used = new Set(tabs.filter((tab) => tab.kind === "subagent" && tab.id !== id).map((tab) => titleFor(tab)));
    if (!used.has(base)) return base;
    let index = 2;
    while (used.has(`${base} (${index})`)) index++;
    return `${base} (${index})`;
  }

  /** 聊天中的 subagent 调用：注册实时快照并在工作区打开独立标签。 */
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
      if (!tab.customTitle) tab.label = uniqueSubagentLabel(window.SubagentPanel.titleFromArgs(block.args || {}), id);
    }
    activate(id);
  }

  /** 侧栏点击会话：没有标签则补一个，再激活（切换由 switchToSession 完成） */
  function openSession(file) {
    let tab = tabs.find((t) => t.kind === "session" && t.file === file);
    if (!tab) {
      tab = { id: sessionId(file), kind: "session", file };
      tabs.push(tab);
    }
    activate(tab.id);
  }

  /** 新会话的后端尚未返回 sessionFile：只建立前端标签，不触发会话切换 RPC。 */
  function openPendingSession(file) {
    let tab = tabs.find((t) => t.kind === "session" && t.file === file);
    if (!tab) {
      tab = { id: sessionId(file), kind: "session", file };
      tabs.push(tab);
    }
    activeId = tab.id;
    showView("session");
    ctx.els.input.focus();
    render();
    persist();
  }

  /** 临时新会话被项目/会话切换取代：安静移除，后续真实连接数据会重新对齐标签。 */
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

  /** 数据库等工具视图发起引用后，回到当前已加载的会话输入区。 */
  function activateCurrentSession() {
    let tab = tabs.find((entry) => entry.kind === "session" && entry.file === ctx.state.activeFile);
    if (!tab && ctx.state.activeFile) {
      tab = { id: sessionId(ctx.state.activeFile), kind: "session", file: ctx.state.activeFile };
      tabs.push(tab);
    }
    if (!tab) tab = [...tabs].reverse().find((entry) => entry.kind === "session");
    if (!tab) return false;
    activate(tab.id);
    return true;
  }

  /** 侧栏删除会话后同步关掉它的标签 */
  function closeSessionTab(file, options) {
    closeTab(sessionId(file), options);
  }

  function deleteActiveSessionTab(tab) {
    if (!tab || tab.kind !== "session" || !tab.file || typeof deleteSession !== "function") return;
    const entry = ctx.state.sessions.find((session) => session.file === tab.file);
    deleteSession(entry || { file: tab.file, title: tab.customTitle || tab.label || "未命名会话" });
  }

  function isActive(kind) {
    return activeId === kind || (activeId != null && activeId.startsWith(kind + ":"));
  }

  // ---------------------------------------------------------------------------
  // 与 app.js 的同步钩子
  // ---------------------------------------------------------------------------

  /** 会话数据加载完成（applyConnectData）后调用：保证活动会话有标签并激活 */
  function sync() {
    const file = ctx.state.activeFile;
    if (!file) return render();
    let tab = tabs.find((t) => t.kind === "session" && t.file === file);
    if (!tab) tab = remapActiveSessionTab(file);
    if (!tab) {
      tab = { id: sessionId(file), kind: "session", file };
      tabs.push(tab);
    }
    // 会话数据在后台刷新时只同步其标签，不抢占用户正在查看的工具/子代理面板。
    const visible = byId(activeId);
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

  /** 新会话 ephemeral → 真实落盘文件：活动会话标签的文件变了则重映射，否则返回 null */
  function remapActiveSessionTab(file) {
    let active = byId(activeId);
    // 新会话准备期间允许先切到 Git/数据库页；真实 sessionFile 返回后仍要找到
    // 那个乐观标签完成映射，不能把 ephemeral 标签永久留在标签栏。
    if (!active || active.kind !== "session") {
      active = tabs.find(
        (tab) => tab.kind === "session" && tab.file && tab.file.startsWith("ephemeral-ui-new-")
      );
    }
    if (!active || active.kind !== "session" || active.file === file) return null;
    const oldKnown = ctx.state.sessions.some((s) => s.file === active.file);
    if (oldKnown && !active.file.startsWith("ephemeral-")) return null;
    active.file = file;
    active.id = sessionId(file);
    return active;
  }

  /** 后台会话完成：标签上显示未读圆点（激活即清除） */
  function markDone(file) {
    if (sessionId(file) === activeId) return;
    if (!tabs.some((t) => t.kind === "session" && t.file === file)) return;
    doneSet.add(file);
    render();
    if (typeof renderSessionList === "function") renderSessionList();
  }

  function isDone(file) {
    return doneSet.has(file);
  }

  // ---------------------------------------------------------------------------
  // 渲染标签栏
  // ---------------------------------------------------------------------------

  function render() {
    const box = $("wtabs");
    if (!box || renamingId) return; // 重命名输入框打开期间不重建标签栏
    box.innerHTML = "";
    for (const t of tabs) box.appendChild(tabElFor(t));
    layoutOverflow();
  }

  function tabRunning(t) {
    if (t.kind === "session") return ctx.state.runningSessions.has(t.file);
    return t.kind === "subagent" && window.SubagentPanel && window.SubagentPanel.isRunning(t.id);
  }

  function tabElFor(t) {
    const running = tabRunning(t);
    const waiting = running && t.kind === "session" && ctx.state.runDetails.get(t.file)?.phase === "waiting";
    return TabsView.tabEl({
      id: t.id,
      kind: t.kind,
      title: titleFor(t),
      tooltip: tooltipFor(t),
      active: t.id === activeId,
      running,
      waiting,
      done: !running && t.kind === "session" && doneSet.has(t.file),
      pinned: !!t.pinned,
    });
  }

  function titleFor(t) {
    if (t.customTitle) return t.customTitle; // 用户自定义名称优先
    if (t.kind === "git") {
      const cwd = t.cwd || ctx.state.cwd; // 无绑定仓库的标签跟随当前项目，标题同步显示
      return cwd ? `Git — ${ctx.projectName(cwd)}` : "Git";
    }
    if (t.kind === "db") {
      // PyCharm 逻辑：标签名跟随该标签内活动的 SQL 控制台 / 表页
      const inner = window.DbPanel && window.DbPanel.contextActiveTab ? window.DbPanel.contextActiveTab(t.id) : null;
      return inner ? inner.title : "数据库";
    }
    if (t.kind === "usage") return "Token 用量";
    if (t.kind === "subagent") return t.label || "子代理";
    if (t.kind === "artifacts") return "Artifacts";
    if (t.kind === "artifact") return t.label || "Artifact";
    const entry = ctx.state.sessions.find((s) => s.file === t.file);
    let title = entry && entry.title;
    if (t.file === ctx.state.activeFile) {
      const typed = (ctx.els.sessionName.value || "").trim();
      if (typed) title = typed; // 重命名输入即时反映到标签
      else if (ctx.state.session && ctx.state.session.sessionName) title = ctx.state.session.sessionName;
    }
    return !title || title === "(empty session)" ? "新会话" : title;
  }

  function tooltipFor(t) {
    if (t.kind === "git") {
      const cwd = t.cwd || ctx.state.cwd;
      return cwd ? `Git — ${cwd}` : "Git 管理（Ctrl+G）";
    }
    if (t.kind === "db") {
      const inner = window.DbPanel && window.DbPanel.contextActiveTab ? window.DbPanel.contextActiveTab(t.id) : null;
      return inner && inner.tooltip ? inner.tooltip : "数据库（Ctrl+Shift+D）";
    }
    if (t.kind === "usage") return "Token 使用看板";
    if (t.kind === "subagent") return `${t.label || "子代理"} · 所属会话 ${t.file || "未知"}`;
    if (t.kind === "artifacts") return "Artifacts：模型生成的页面、文档与图";
    if (t.kind === "artifact") return `${t.label || "Artifact"} · Artifact`;
    return t.file;
  }

  /**
   * 标签栏空间不足时，从右向左收起普通标签；固定标签和活动标签最后收起。
   * DOM 仍保留完整标签，已有的排序、重命名和测试选择器不受影响。
   */
  function layoutOverflow() {
    const box = $("wtabs");
    const btn = $("wtab-overflow");
    const pop = $("wtab-overflow-pop");
    if (!box || !btn || !pop || renamingId) return;

    const els = [...box.querySelectorAll(".wtab")];
    for (const el of els) el.hidden = false;
    btn.hidden = true;
    overflowIds = [];

    if (box.scrollWidth <= box.clientWidth + 1) {
      pop.innerHTML = "";
      closeOverflowMenu();
      return;
    }

    // 箭头出现后可用宽度会再次缩小，基于最终宽度决定收起数量。
    btn.hidden = false;
    const ordinary = els.filter((el) => el.dataset.id !== activeId && !byId(el.dataset.id).pinned).reverse();
    const pinned = els.filter((el) => el.dataset.id !== activeId && byId(el.dataset.id).pinned).reverse();
    for (const el of [...ordinary, ...pinned]) {
      if (box.scrollWidth <= box.clientWidth + 1) break;
      el.hidden = true;
    }

    overflowIds = els.filter((el) => el.hidden).map((el) => el.dataset.id);
    if (!overflowIds.length) {
      btn.hidden = true;
      closeOverflowMenu();
      return;
    }

    const items = overflowIds.map((id) => {
      const t = byId(id);
      const running = tabRunning(t);
      const waiting = running && t.kind === "session" && ctx.state.runDetails.get(t.file)?.phase === "waiting";
      return {
        id: t.id,
        kind: t.kind,
        title: titleFor(t),
        tooltip: tooltipFor(t),
        running,
        waiting,
        done: !running && t.kind === "session" && doneSet.has(t.file),
        pinned: !!t.pinned,
      };
    });
    pop.innerHTML = TabsView.overflowMenuHtml(items);
    PiTooltip.setText(btn, `${overflowIds.length} 个更多标签页`);
    btn.setAttribute("aria-label", `${overflowIds.length} 个更多标签页`);
  }

  function closeOverflowMenu() {
    const btn = $("wtab-overflow");
    const pop = $("wtab-overflow-pop");
    if (!btn || !pop) return;
    pop.hidden = true;
    btn.classList.remove("active");
    btn.setAttribute("aria-expanded", "false");
  }

  // ---------------------------------------------------------------------------
  // 启动时恢复上次打开的标签
  // ---------------------------------------------------------------------------

  function restore(activateSaved = true) {
    if (restored) return; // app.js boot 完成与 tabs.js 解析两个触发点互友，只跑一次
    const saved = loadPersisted();
    if (!saved) {
      restored = true;
      return render();
    }
    const idMap = mergeSavedTabs(saved.tabs);
    ensureCurrentSessionTab();
    const target = byId(idMap.get(saved.active) || saved.active) || tabs.find((t) => t.kind === "session") || tabs[0];
    restored = true; // 先放行 persist，activate 会带着合并后的布局落盘
    if (target && activateSaved) activate(target.id);
    else {
      render();
      persist();
    }
  }

  /** 按保存顺序重建标签栏（sync 先建的当前会话标签会被复用并挪到保存位置），返回旧 id → 新 id 映射（数据库标签恢复时重新编号） */
  function mergeSavedTabs(savedTabs) {
    const known = new Set(ctx.state.sessions.map((s) => s.file));
    const idMap = new Map();
    const merged = [];
    for (const st of savedTabs) {
      let tab = null;
      if (st.kind === "session") {
        if (!st.file || st.file.startsWith("ephemeral-")) continue;
        // 已删除的会话不恢复；但当前活动会话即使不在列表（空会话被列表过滤）也要保住它的保存位置
        if (!known.has(st.file) && st.file !== ctx.state.activeFile) continue;
        tab = byId(sessionId(st.file)) || { id: sessionId(st.file), kind: "session", file: st.file };
      } else if (st.kind === "git") {
        const cwd = st.cwd || null;
        tab = byId(gitTabId(cwd)) || { id: gitTabId(cwd), kind: "git", cwd };
      } else if (st.kind === "db") {
        // 数据库标签 id 保持稳定：控制台 / 表页的持久化视图按 ctxId 存档
        const savedId = typeof st.id === "string" && /^db:\d+$/.test(st.id) ? st.id : null;
        if (savedId) {
          dbTabSeq = Math.max(dbTabSeq, Number(savedId.slice(3)) || 0);
          tab = byId(savedId) || { id: savedId, kind: "db" };
        } else {
          tab = { id: `db:${++dbTabSeq}`, kind: "db" };
        }
      } else if (st.kind === "usage") {
        tab = byId("usage:dashboard") || { id: "usage:dashboard", kind: "usage" };
      } else if (st.kind === "subagent") {
        if (!st.id || !st.toolCallId || !st.file || (!known.has(st.file) && st.file !== ctx.state.activeFile)) continue;
        tab = byId(st.id) || { id: st.id, kind: "subagent", file: st.file, toolCallId: st.toolCallId, label: st.label || "子代理" };
      } else if (st.kind === "artifacts") {
        tab = byId(ARTIFACTS_GALLERY_ID) || { id: ARTIFACTS_GALLERY_ID, kind: "artifacts" };
      } else if (st.kind === "artifact") {
        if (typeof st.artifactId !== "string" || !/^[a-f0-9]{12}$/.test(st.artifactId)) continue;
        const id = artifactTabId(st.artifactId);
        tab = byId(id) || { id, kind: "artifact", artifactId: st.artifactId, label: st.label || "Artifact" };
      }
      if (!tab || merged.includes(tab)) continue;
      if (st.title) tab.customTitle = st.title;
      if (st.pinned) tab.pinned = true;
      merged.push(tab);
      if (st.id) idMap.set(st.id, tab.id);
    }
    for (const t of tabs) if (!merged.includes(t)) merged.push(t); // 保存布局之外的标签（如未持久化的新标签）追加末尾
    tabs = merged;
    return idMap;
  }

  function ensureCurrentSessionTab() {
    const file = ctx.state.activeFile;
    if (!file || file.startsWith("ephemeral-")) return;
    if (byId(sessionId(file))) return;
    tabs.unshift({ id: sessionId(file), kind: "session", file });
  }

  // ---------------------------------------------------------------------------
  // 重命名（双击 / 右键菜单）：内联输入框，Enter/失焦提交，Esc 取消，清空恢复默认名
  // ---------------------------------------------------------------------------

  function startRename(id) {
    const t = byId(id);
    const box = $("wtabs");
    // id 含 Windows 路径反斜杠，不能用属性选择器，改按 dataset 匹配
    const el = box && [...box.querySelectorAll(".wtab")].find((n) => n.dataset.id === id);
    const titleEl = el && el.querySelector(".wtab-title");
    if (!t || !titleEl) return;
    renamingId = id;
    const input = document.createElement("input");
    input.className = "wtab-rename";
    input.value = titleFor(t);
    input.spellcheck = false;
    input.maxLength = 60;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit) {
        const v = input.value.trim();
        if (v) t.customTitle = v;
        else delete t.customTitle;
      }
      renamingId = null;
      render();
      persist();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    // 输入框上的点击/双击/拖拽不冒泡到标签（避免触发激活/重命名/拖走）
    for (const ev of ["click", "dblclick", "mousedown"]) input.addEventListener(ev, (e) => e.stopPropagation());
  }

  // ---------------------------------------------------------------------------
  // 固定：固定标签排到左侧固定区末尾，无关闭按钮，中键/右键关闭均被拒
  // ---------------------------------------------------------------------------

  function togglePin(id) {
    const t = byId(id);
    if (!t) return;
    t.pinned = !t.pinned;
    if (t.pinned) {
      tabs.splice(tabs.indexOf(t), 1);
      let lastPinned = -1;
      for (let i = 0; i < tabs.length; i++) if (tabs[i].pinned) lastPinned = i;
      tabs.splice(lastPinned + 1, 0, t);
    }
    render();
    persist();
  }

  // ---------------------------------------------------------------------------
  // 拆分到小窗：右键菜单「在小窗中打开」/ 标签拖出窗口外松手 → 独立小窗只打开这一个标签。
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

  async function detachTab(id, point) {
    const t = byId(id);
    if (!t) return;
    if (!ctx.api || typeof ctx.api.detachTab !== "function") {
      ctx.toast("当前版本不支持拆分小窗", "error");
      return;
    }
    if (t.kind === "session" && t.file && String(t.file).startsWith("ephemeral-")) {
      ctx.toast("空会话先发送一条消息后再拆分到小窗", "warning");
      return;
    }
    if (t.kind !== "session" && t.kind !== "git" && t.kind !== "db" && t.kind !== "usage" && !isArtifactKind(t.kind)) {
      ctx.toast("该标签暂不支持拆分到小窗", "warning");
      return;
    }
    const nonce = `popout-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const snapshot = {
      kind: t.kind, file: t.file || null, cwd: t.cwd || null,
      title: t.customTitle || null, pinned: !!t.pinned,
      artifactId: t.artifactId || null, label: t.label || null,
    };
    try {
      localStorage.setItem(POPOUT_REQ_KEY, JSON.stringify({ nonce, tab: snapshot }));
    } catch (e) {
      ctx.toast("拆分小窗失败：无法暂存标签信息", "error");
      return;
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
      } catch (e) {}
      ctx.toast((res && res.error) || "拆分小窗失败", "error");
      return;
    }
    closeTab(id);
  }

  // 小窗启动入口（bootstrap 中替代 restore 调用）：认领快照并只打开这一个标签。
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
    } catch (e) {}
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
    else if (snap.kind === "usage") tab = byId("usage:dashboard") || { id: "usage:dashboard", kind: "usage" };
    else if (snap.kind === "artifacts") tab = { id: ARTIFACTS_GALLERY_ID, kind: "artifacts" };
    else if (snap.kind === "artifact" && snap.artifactId) {
      tab = { id: artifactTabId(snap.artifactId), kind: "artifact", artifactId: snap.artifactId, label: snap.label || "Artifact" };
    }
    if (!tab) {
      render();
      return;
    }
    if (snap.title) tab.customTitle = snap.title;
    if (snap.pinned) tab.pinned = true;
    tabs = [tab];
    activate(tab.id);
  }

  // 标签拖出窗口外松手 → 拆分到小窗（取消的拖拽屏幕坐标为 0，不过滤会误触）。
  function isDragOutsideWindow(e) {
    if (!e || (!e.screenX && !e.screenY)) return false;
    const MARGIN = 16;
    return e.clientX < -MARGIN || e.clientY < -MARGIN
      || e.clientX > window.innerWidth + MARGIN || e.clientY > window.innerHeight + MARGIN;
  }

  // ---------------------------------------------------------------------------
  // 右键菜单：固定 / 重命名 / 小窗 / 关闭
  // ---------------------------------------------------------------------------

  function openTabMenu(id, x, y) {
    closeTabMenu();
    const t = byId(id);
    if (!t) return;
    menuEl = document.createElement("div");
    menuEl.className = "wtab-menu";
    const canDeleteSession = t.kind === "session" && t.file && !String(t.file).startsWith("ephemeral-");
    menuEl.innerHTML = TabsView.ctxMenuHtml([
      { act: "pin", label: t.pinned ? "取消固定" : "固定标签页", icon: TabsView.SVGS.pin },
      { act: "rename", label: "重命名…" },
      { act: "popout", label: "在小窗中打开", icon: TabsView.SVGS.popout },
      { sep: true },
      { act: "close", label: "关闭标签页", icon: TabsView.SVGS.close, disabled: !!t.pinned },
      ...(canDeleteSession ? [{ act: "delete", label: "删除会话", danger: true }] : []),
    ]);
    document.body.appendChild(menuEl);
    const mw = menuEl.offsetWidth;
    const mh = menuEl.offsetHeight;
    menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - mw - 4)) + "px";
    menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - mh - 4)) + "px";
    menuEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      const act = btn.dataset.act;
      closeTabMenu();
      if (act === "pin") togglePin(id);
      else if (act === "rename") startRename(id);
      else if (act === "popout") detachTab(id);
      else if (act === "close") closeTab(id);
      else if (act === "delete") deleteActiveSessionTab(t);
    });
  }

  function closeTabMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
  }

  // ---------------------------------------------------------------------------
  // 拖拽排序：dragover 标记插入位置（前/后半区），drop 时重排并持久化
  // ---------------------------------------------------------------------------

  function bindDragDrop(box) {
    box.addEventListener("dragstart", (e) => {
      const tabEl = e.target.closest(".wtab");
      if (!tabEl || renamingId) return e.preventDefault();
      dragId = tabEl.dataset.id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", dragId);
      requestAnimationFrame(() => tabEl.classList.add("dragging"));
    });
    box.addEventListener("dragover", (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      clearDropMarks();
      const over = e.target.closest(".wtab");
      if (!over || over.dataset.id === dragId) return;
      const rect = over.getBoundingClientRect();
      over.classList.add(e.clientX < rect.left + rect.width / 2 ? "drop-before" : "drop-after");
    });
    box.addEventListener("drop", (e) => {
      if (!dragId) return;
      e.preventDefault();
      const over = e.target.closest(".wtab");
      if (over && over.dataset.id !== dragId) {
        const rect = over.getBoundingClientRect();
        moveTab(dragId, over.dataset.id, e.clientX < rect.left + rect.width / 2);
      }
      endDrag();
    });
    box.addEventListener("dragend", (e) => {
      const id = dragId;
      const outside = !!id && isDragOutsideWindow(e);
      endDrag();
      if (outside) detachTab(id, { x: e.screenX, y: e.screenY });
    });
  }

  function moveTab(srcId, targetId, before) {
    const src = byId(srcId);
    if (!src) return;
    tabs.splice(tabs.indexOf(src), 1);
    let idx = tabs.findIndex((t) => t.id === targetId);
    if (idx === -1) idx = tabs.length;
    else if (!before) idx += 1;
    tabs.splice(idx, 0, src);
    render();
    persist();
  }

  function endDrag() {
    dragId = null;
    clearDropMarks();
    const box = $("wtabs");
    if (box) box.querySelectorAll(".wtab.dragging").forEach((n) => n.classList.remove("dragging"));
  }

  function clearDropMarks() {
    const box = $("wtabs");
    if (box) box.querySelectorAll(".drop-before,.drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
  }

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  const ADD_ITEMS = [
    { kind: "session", label: "新建会话", kbd: "Ctrl+N" },
    { kind: "git", label: "Git…", kbd: "Ctrl+G" },
    { kind: "db", label: "数据库", kbd: "Ctrl+Shift+D" },
    { kind: "usage", label: "Token 用量" },
    { kind: "artifacts", label: "Artifacts" },
  ];

  function bindEvents() {
    const box = $("wtabs");
    box.addEventListener("click", (e) => {
      const tabEl = e.target.closest(".wtab");
      if (!tabEl) return;
      if (e.target.closest(".wtab-close")) closeTab(tabEl.dataset.id);
      else activate(tabEl.dataset.id);
    });
    box.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      const tabEl = e.target.closest(".wtab");
      if (!tabEl) return;
      e.preventDefault();
      closeTab(tabEl.dataset.id);
    });
    box.addEventListener("dblclick", (e) => {
      const tabEl = e.target.closest(".wtab");
      if (!tabEl || e.target.closest(".wtab-close")) return;
      e.preventDefault();
      startRename(tabEl.dataset.id);
    });
    box.addEventListener("contextmenu", (e) => {
      const tabEl = e.target.closest(".wtab");
      if (!tabEl) return;
      e.preventDefault();
      openTabMenu(tabEl.dataset.id, e.clientX, e.clientY);
    });
    bindDragDrop(box);
    document.addEventListener("click", (e) => {
      if (menuEl && !e.target.closest(".wtab-menu")) closeTabMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && menuEl) closeTabMenu();
    });
    window.addEventListener("blur", closeTabMenu);
    $("we-new-session").addEventListener("click", () => ctx.newSession());
    bindWorkspaceEmptyRecent();
    $("btn-git").addEventListener("click", () => togglePanel("git"));
    document.addEventListener("keydown", onKeydown);
    bindOverflowMenu();
    bindAddMenu();
    bindOverflowResize();
  }

  /** 工作区全局快捷键 */
  function onKeydown(e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      togglePanel("db");
      return;
    }
    if (!e.ctrlKey || e.altKey || e.key !== "Tab" || tabs.length < 2) return;
    e.preventDefault();
    const idx = tabs.findIndex((t) => t.id === activeId);
    const dir = e.shiftKey ? -1 : 1;
    activate(tabs[(idx + dir + tabs.length) % tabs.length].id);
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
      if (item) ctx.switchToSession(item.dataset.file);
    });
  }

  function bindAddMenu() {
    const btn = $("wtab-add");
    const pop = $("wtab-add-pop");
    pop.innerHTML = TabsView.addMenuHtml(ADD_ITEMS);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeOverflowMenu();
      pop.classList.toggle("hidden");
    });
    pop.addEventListener("click", (e) => {
      const item = e.target.closest("[data-kind]");
      if (!item) return;
      pop.classList.add("hidden");
      const kind = item.dataset.kind;
      if (kind === "session") return ctx.newSession();
      if (kind === "git") return ctx.openGitTabPicker(); // 选项目后打开/激活该仓库的 Git 标签
      if (kind === "db") return newDbTab(); // 「+」菜单每次都新开一个数据库标签
      if (kind === "usage") return newUsageTab();
      if (kind === "artifacts") return showArtifacts();
      togglePanel(kind);
    });
    document.addEventListener("click", (e) => {
      if (!pop.classList.contains("hidden") && !e.target.closest(".wtabs-right")) pop.classList.add("hidden");
    });
  }

  function bindOverflowMenu() {
    const btn = $("wtab-overflow");
    const pop = $("wtab-overflow-pop");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = pop.hidden;
      $("wtab-add-pop").classList.add("hidden");
      closeOverflowMenu();
      if (!opening) return;
      pop.hidden = false;
      btn.classList.add("active");
      btn.setAttribute("aria-expanded", "true");
    });
    pop.addEventListener("click", (e) => {
      const closer = e.target.closest("[data-close]");
      if (closer) {
        e.stopPropagation();
        closeTab(closer.dataset.close);
        return;
      }
      const item = e.target.closest(".wtab-overflow-item");
      if (!item) return;
      closeOverflowMenu();
      activate(item.dataset.id);
    });
    document.addEventListener("click", (e) => {
      if (!pop.hidden && !e.target.closest(".wtab-overflow-anchor")) closeOverflowMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !pop.hidden) closeOverflowMenu();
    });
  }

  function bindOverflowResize() {
    if (window.ResizeObserver) {
      tabResizeObserver = new ResizeObserver(layoutOverflow);
      tabResizeObserver.observe($("tabbar"));
    } else {
      window.addEventListener("resize", layoutOverflow);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(layoutOverflow);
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
    isActive, isDone, sync, render, markDone, restore, openGitTab, newDbTab, newUsageTab, openSubagentTab,
    showArtifacts, openArtifactTab, setArtifactTabTitle, closeArtifactTab,
    detachTab, claimPopout,
  };
})();
