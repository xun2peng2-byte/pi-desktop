// ============================================================================
// pi desktop — 工作区标签管理器
// 会话（多个）、Git、数据库统一做成标签页，在标签栏来回切换。
// 关闭会话标签只关视图：会话文件与后台进程保留，从侧栏可随时再打开。
// ============================================================================

window.WorkspaceTabs = (() => {
  "use strict";

  const STORAGE_KEY = "piDesktop.workspaceTabs";
  const PANEL_KINDS = ["git", "db"];

  let ctx = null; // { api, state, els, toast, switchToSession, newSession }
  let tabs = []; // [{id, kind: 'session'|'git'|'db', file?}]
  let activeId = null;
  const doneSet = new Set(); // 后台运行完成的会话文件（标签上显示未读圆点）

  const $ = (id) => document.getElementById(id);
  const sessionId = (file) => `session:${file}`;
  const byId = (id) => tabs.find((t) => t.id === id);

  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  function persist() {
    try {
      const data = { tabs: tabs.map((t) => ({ kind: t.kind, file: t.file })), active: activeId };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      /* 隐私模式等场景下忽略 */
    }
  }

  function loadPersisted() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return raw && Array.isArray(raw.tabs) ? raw : null;
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // 视图切换（会话视图 / Git / 数据库 / 空状态 互斥）
  // ---------------------------------------------------------------------------

  function showView(kind) {
    $("session-view").classList.toggle("hidden", kind !== "session");
    $("git-panel").classList.toggle("hidden", kind !== "git");
    $("db-panel").classList.toggle("hidden", kind !== "db");
    $("workspace-empty").classList.toggle("hidden", kind !== "empty");
    if (kind === "git") openGitPanel();
    else if (kind === "db") openDbPanel();
    else if (kind === "session") ctx.els.input.focus();
  }

  function openGitPanel() {
    if (!window.GitPanel) return;
    if (!window.GitPanel.isOpen()) window.GitPanel.open();
    else if (window.GitPanel.refresh) window.GitPanel.refresh(); // 重新激活时同步最新状态
  }

  function openDbPanel() {
    if (window.DbPanel && !window.DbPanel.isOpen()) window.DbPanel.open();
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
    showView(tab.kind);
    render();
    persist();
  }

  async function activateSession(tab) {
    const already = activeId === tab.id && ctx.state.activeFile === tab.file;
    activeId = tab.id;
    doneSet.delete(tab.file);
    showView("session");
    render();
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

  function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const tab = tabs[idx];
    closePanelIfNeeded(tab.kind);
    tabs.splice(idx, 1);
    doneSet.delete(tab.file || id);
    if (activeId === id) {
      const next = tabs[Math.min(idx, tabs.length - 1)];
      if (next) activate(next.id);
      else {
        activeId = null;
        showView("empty");
      }
    }
    render();
    persist();
  }

  /** Git / DB 标签关闭时走面板自己的 close()：保留提交草稿等状态、复位 open 标记 */
  function closePanelIfNeeded(kind) {
    const opts = { focusInput: false }; // 焦点由下一个激活标签决定，不抢到输入框
    if (kind === "git" && window.GitPanel && window.GitPanel.isOpen()) window.GitPanel.close(opts);
    if (kind === "db" && window.DbPanel && window.DbPanel.isOpen()) window.DbPanel.close(opts);
  }

  /** 顶栏按钮 / 快捷键：未开则开，开了未激活则激活，已激活则关闭 */
  function togglePanel(kind) {
    if (!byId(kind)) {
      tabs.push({ id: kind, kind });
      activate(kind);
      return;
    }
    if (activeId === kind) closeTab(kind);
    else activate(kind);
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

  /** 侧栏删除会话后同步关掉它的标签 */
  function closeSessionTab(file) {
    closeTab(sessionId(file));
  }

  function isActive(kind) {
    return activeId === kind;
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
    activeId = tab.id;
    doneSet.delete(file);
    showView("session");
    render();
    persist();
  }

  /** 新会话 ephemeral → 真实落盘文件：活动会话标签的文件变了则重映射，否则返回 null */
  function remapActiveSessionTab(file) {
    const active = byId(activeId);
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
  }

  // ---------------------------------------------------------------------------
  // 渲染标签栏
  // ---------------------------------------------------------------------------

  function render() {
    const box = $("wtabs");
    if (!box) return;
    box.innerHTML = "";
    for (const t of tabs) box.appendChild(tabElFor(t));
  }

  function tabElFor(t) {
    const running = t.kind === "session" && ctx.state.runningSessions.has(t.file);
    return TabsView.tabEl({
      id: t.id,
      kind: t.kind,
      title: titleFor(t),
      tooltip: tooltipFor(t),
      active: t.id === activeId,
      running,
      done: !running && t.kind === "session" && doneSet.has(t.file),
    });
  }

  function titleFor(t) {
    if (t.kind === "git") return "Git";
    if (t.kind === "db") return "数据库";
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
    if (t.kind === "git") return "Git 管理（Ctrl+G）";
    if (t.kind === "db") return "数据库（Ctrl+Shift+D）";
    return t.file;
  }

  // ---------------------------------------------------------------------------
  // 启动时恢复上次打开的标签
  // ---------------------------------------------------------------------------

  function restore() {
    const saved = loadPersisted();
    if (!saved) return render();
    mergeSavedTabs(saved.tabs);
    ensureCurrentSessionTab();
    const target = byId(saved.active) || tabs.find((t) => t.kind === "session") || tabs[0];
    if (target) activate(target.id);
    else render();
  }

  function mergeSavedTabs(savedTabs) {
    const known = new Set(ctx.state.sessions.map((s) => s.file));
    for (const st of savedTabs) {
      if (st.kind === "session") {
        if (!st.file || st.file.startsWith("ephemeral-") || !known.has(st.file)) continue;
        if (!byId(sessionId(st.file))) tabs.push({ id: sessionId(st.file), kind: "session", file: st.file });
      } else if (PANEL_KINDS.includes(st.kind) && !byId(st.kind)) {
        tabs.push({ id: st.kind, kind: st.kind });
      }
    }
  }

  function ensureCurrentSessionTab() {
    const file = ctx.state.activeFile;
    if (!file || file.startsWith("ephemeral-")) return;
    if (byId(sessionId(file))) return;
    tabs.unshift({ id: sessionId(file), kind: "session", file });
  }

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  const ADD_ITEMS = [
    { kind: "session", label: "新建会话", kbd: "Ctrl+N" },
    { kind: "git", label: "Git", kbd: "Ctrl+G" },
    { kind: "db", label: "数据库", kbd: "Ctrl+Shift+D" },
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
    $("we-new-session").addEventListener("click", () => ctx.newSession());
    document.addEventListener("keydown", onKeydown);
    bindAddMenu();
  }

  /** Ctrl+Tab / Ctrl+Shift+Tab 在标签间循环 */
  function onKeydown(e) {
    if (!e.ctrlKey || e.altKey || e.key !== "Tab" || tabs.length < 2) return;
    e.preventDefault();
    const idx = tabs.findIndex((t) => t.id === activeId);
    const dir = e.shiftKey ? -1 : 1;
    activate(tabs[(idx + dir + tabs.length) % tabs.length].id);
  }

  function bindAddMenu() {
    const btn = $("wtab-add");
    const pop = $("wtab-add-pop");
    pop.innerHTML = TabsView.addMenuHtml(ADD_ITEMS);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      pop.classList.toggle("hidden");
    });
    pop.addEventListener("click", (e) => {
      const item = e.target.closest("[data-kind]");
      if (!item) return;
      pop.classList.add("hidden");
      if (item.dataset.kind === "session") ctx.newSession();
      else togglePanel(item.dataset.kind);
    });
    document.addEventListener("click", (e) => {
      if (!pop.classList.contains("hidden") && !e.target.closest(".wtabs-right")) pop.classList.add("hidden");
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
    init, openSession, togglePanel, closeTab, closeSessionTab,
    isActive, sync, render, markDone, restore,
  };
})();

// app.js 先于此脚本加载并注入上下文，此处完成自初始化
if (window.__tabsCtx) window.WorkspaceTabs.init(window.__tabsCtx);
