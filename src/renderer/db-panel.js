// 数据库面板 —— 生命周期 / 资源树 / 标签编排 / 数据源对话框 / 驱动安装
// 视图：db-panel-views.js · 网格：db-panel-grid.js · 控制台：db-panel-console.js · AI：db-panel-ai.js
"use strict";

/* global escapeHtml, DbViews, DbGrid, DbConsole, DbAi, DbJump, DbDesign, DbObjects, DbEr, DbCompare */

window.DbPanel = (() => {
  let ctx = null; // app.js 注入：{ api, state, els, toast, confirmDialog, showErrorToast }

  const dp = {
    open: false,
    visible: false,
    lastSourcesAt: 0,
    lastSourcesSig: "",
    sources: [],
    drivers: [],
    nodes: new Map(), // sourceId -> { expanded, loading, children: [{ name, kind, expanded, loading, children: tables[] }] }
    tabs: [],
    activeTab: null,
    selectedSourceId: null,
    selectedTableKey: null,
    filter: "",
    dialog: null, // { type: "source" | "groups", source, el }
    ctxMenu: null,
    schemaCache: new Map(), // `${id}|${db}|${schema}` -> { tables, at }
    tabSeq: 0,
    treeScroll: 0,
    sideCollapsed: (() => { try { return localStorage.getItem("db.sideCollapsed") === "1"; } catch { return false; } })(),
    ctxId: null, // 当前上下文（= 工作区标签 id）；多数据库标签各自持有视图状态
    pendingRestore: null, // 从 localStorage 恢复的视图（等数据源加载完再重建标签）
    agentPermissions: { defaultMode: "readonly", sources: {} }, // 模型写权限：全局默认 + 按数据源覆盖（主进程判定）
    discovered: [], // 项目配置里发现、尚未保存的连接（只用于预填表单）
    discoverAt: 0,
    discoverRoots: "",
  };

  const AGENT_MODE_LABELS = { readonly: "只读", ask: "修改需确认", full: "允许修改" };

  const DB_SCOPED_TYPES = new Set(["mysql", "sqlite", "clickhouse"]);

  // 每个数据库标签一份的视图状态（数据源/连接是全局的，只有视图状态按标签隔离）
  const dbCtxStore = new Map(); // ctxId -> { tabs, activeTab, selectedSourceId, selectedTableKey, filter, treeScroll }
  const VIEW_KEYS = ["tabs", "activeTab", "selectedSourceId", "selectedTableKey", "filter", "treeScroll"];

  function snapshotView() {
    const s = {};
    for (const k of VIEW_KEYS) s[k] = dp[k];
    return s;
  }

  function freshView() {
    return { tabs: [], activeTab: null, selectedSourceId: null, selectedTableKey: null, filter: "", treeScroll: 0 };
  }

  function applyView(snap) {
    const v = snap || freshView();
    for (const k of VIEW_KEYS) dp[k] = v[k];
  }

  // ---------------------------------------------------------------------------
  // 视图持久化（localStorage）：控制台内容、表页与开启的内页跨重启保留
  // ---------------------------------------------------------------------------

  function consoleSqlOf(tab) {
    const input = tab.controller && tab.controller.el && tab.controller.el.querySelector(".dbc-input");
    return input ? input.value : "";
  }

  function serializeView() {
    const kept = dp.tabs.filter((t) => t.kind === "table" || t.kind === "console");
    return {
      tabs: kept.map((t) =>
        t.kind === "console"
          ? { kind: "console", sourceId: t.sourceId, db: t.db, schema: t.schema, dialect: t.dialect, title: t.title, tooltip: t.tooltip, sql: consoleSqlOf(t) }
          : {
              kind: "table", sourceId: t.sourceId, db: t.db, schema: t.schema, dialect: t.dialect,
              table: t.table, tableKind: t.tableKind, title: t.title, tooltip: t.tooltip,
              where: t.where || "", orderBy: t.orderBy || [], page: t.page || 0, pageSize: t.pageSize || 500,
            }
      ),
      activeTabIndex: Math.max(0, kept.findIndex((t) => t.id === dp.activeTab)),
      selectedSourceId: dp.selectedSourceId,
      selectedTableKey: dp.selectedTableKey,
      filter: dp.filter,
    };
  }

  function viewKey(id) {
    return `piDesktop.dbView.${id}`;
  }

  let persistTimer = null;

  function persistView() {
    if (!dp.open || dp.ctxId == null) return;
    try {
      localStorage.setItem(viewKey(dp.ctxId), JSON.stringify(serializeView()));
    } catch { /* 隐私模式等场景忽略 */ }
  }

  function persistSoon() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistView, 400);
  }

  function loadStoredView(id) {
    try {
      const raw = JSON.parse(localStorage.getItem(viewKey(id)) || "null");
      return raw && Array.isArray(raw.tabs) ? raw : null;
    } catch {
      return null;
    }
  }

  /** 重建保存的内页（表页 / 控制台）；数据源已删除的内页跳过 */
  function restoreView(spec) {
    if (!spec) return;
    dp.tabs = [];
    dp.activeTab = null;
    for (const s of spec.tabs) {
      const src = sourceById(s.sourceId);
      if (!src) continue;
      if (s.kind === "table") {
        const tab = openTableTab(src, s.db || s.schema || "", s.table, s.tableKind || "table");
        if (!tab) continue;
        tab.where = s.where || "";
        tab.orderBy = Array.isArray(s.orderBy) ? s.orderBy : [];
        tab.page = s.page || 0;
        tab.pageSize = s.pageSize || 500;
        if (tab.where) tab.controller.refresh();
      } else {
        const tab = openConsoleTab(src, s.db || s.schema || "");
        if (!tab) continue;
        const sql = s.sql || "";
        if (sql) {
          const input = tab.controller.el.querySelector(".dbc-input");
          if (input) {
            input.value = sql;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
      }
    }
    const idx = Math.min(Math.max(0, Number(spec.activeTabIndex) || 0), Math.max(0, dp.tabs.length - 1));
    dp.activeTab = dp.tabs.length ? dp.tabs[idx].id : null;
    dp.selectedSourceId = spec.selectedSourceId || null;
    dp.selectedTableKey = spec.selectedTableKey || null;
    dp.filter = spec.filter || "";
    const filterInput = panelEl().querySelector(".dbp-tree-filter");
    if (filterInput) filterInput.value = dp.filter;
    renderTree();
    renderTabs();
    renderContent();
  }

  const SCHEMA_CACHE_TTL = 5 * 60 * 1000;
  const AI_MAX_TABLES = 12;
  const AI_SCHEMA_CHAR_LIMIT = 3200;

  // ---------------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    ctx.api.onDbDriverProgress(onDriverProgress);
    if (ctx.api.onDbAgentPermissionsChanged) ctx.api.onDbAgentPermissionsChanged(applyAgentPermissions);
    window.addEventListener("pi:full-access", () => applyAgentPermissions(dp.agentPermissions));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && dp.open && !document.querySelector(".modal-overlay:not(.hidden)")) {
        // 标签页模式：数据库标签不是当前标签时不响应
        if (window.WorkspaceTabs && !WorkspaceTabs.isActive("db")) return;
        if (dp.ctxMenu) return closeCtxMenu();
        if (dp.dialog) return closeDialog();
        if (closeJump()) return;
        // Esc 只收起弹层，不关整个数据库标签：编辑器、输入框、表格里按 Esc 是「取消 / 退出」，
        // 关标签用标签上的 × 或面板右上角的关闭按钮（PyCharm 同样不会因 Esc 关掉编辑器）。
        if (e.defaultPrevented) return;
        const target = e.target instanceof Element ? e.target : null;
        if (target && target.matches("#db-panel input")) target.blur();
        return;
      }
      if (dp.open && PiPlatform.isModKey(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
        if (window.WorkspaceTabs && !WorkspaceTabs.isActive("db")) return;
        if (document.querySelector(".modal-overlay:not(.hidden)")) return;
        e.preventDefault();
        openJump();
      }
    });
    panelEl().addEventListener("click", onPanelClick);
    panelEl().addEventListener("dblclick", onPanelDblClick);
    panelEl().addEventListener("input", onPanelInput);
    panelEl().addEventListener("change", onPanelChange);
    panelEl().addEventListener("contextmenu", onPanelContextMenu);
    document.addEventListener("click", (e) => {
      if (dp.ctxMenu && !e.target.closest(".db-ctx")) closeCtxMenu();
    });
    if (typeof window !== "undefined" && window.UiSelect) window.UiSelect.bind(panelEl());
    window.addEventListener("beforeunload", persistView);
    bindResizer();
  }

  function panelEl() {
    return document.getElementById("db-panel");
  }

  function isOpen() {
    return dp.open;
  }

  /** Ctrl/Cmd+F：活动数据库视图优先搜索当前打开的选择器，否则搜索表树。 */
  function focusSearch() {
    const panel = panelEl();
    if (!dp.open || !panel || panel.classList.contains("hidden")) return false;
    if (window.WorkspaceTabs && !window.WorkspaceTabs.isActive("db")) return false;

    let input = null;
    if (dp.dialog && dp.dialog.type === "groups") {
      input = dp.dialog.el.querySelector(".db-scope-filter");
    } else if (!dp.dialog) {
      input = panel.querySelector(".dbp-tree-filter");
    }
    if (input) {
      input.focus({ preventScroll: true });
      input.select();
    }
    return true;
  }

  function open() {
    openContext("db"); // 旧入口：单标签
  }

  const SOURCES_FRESH_MS = 15000;

  /** 按需加载低频数据库子模块（表设计器、表清单、ER 图、结构对比、快速跳转），减少首次打开数据库面板的脚本解析。 */
  function ensureDbModule(globalName, paths, label) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    if (!window.LazyPanels) return Promise.reject(new Error(`${label}模块未加载`));
    return LazyPanels.loadSequential(paths).then(() => {
      if (!window[globalName]) throw new Error(`${label}模块未注册`);
      return window[globalName];
    });
  }

  /** 标签页模式入口：切换到指定标签的视图上下文（热切回零重建，仅在快照过旧时后台同步） */
  function openContext(id) {
    if (dp.open && dp.ctxId === id) {
      dp.visible = true;
      panelEl().classList.remove("hidden");
      if (!dp.lastSourcesAt || (Date.now() - dp.lastSourcesAt > SOURCES_FRESH_MS)) {
        return refreshSources();
      }
      return;
    }
    if (dp.open && dp.ctxId != null) {
      dbCtxStore.set(dp.ctxId, snapshotView());
      persistView();
    }
    closeDialog();
    closeCtxMenu();
    closeJump();
    const memory = dbCtxStore.get(id);
    applyView(memory);
    dp.pendingRestore = memory ? null : loadStoredView(id);
    dp.ctxId = id;
    dp.open = true;
    dp.visible = true;
    dp.lastSourcesSig = "";
    panelEl().classList.remove("hidden");
    panelEl().innerHTML = DbViews.shell();
    applySideCollapsed();
    const filterInput = panelEl().querySelector(".dbp-tree-filter");
    if (filterInput) filterInput.value = dp.filter;
    renderTree();
    renderTabs();
    renderContent();
    renderAgentPermissionButton();
    refreshSources();
  }

  /** 切到非数据库视图：保留全部内存内页与 DOM，仅收起浮层并隐藏容器，切回时零重建秒开。 */
  function clearContext() {
    if (!dp.open && !dp.visible) return;
    dp.visible = false;
    closeCtxMenu();
    closeJump();
    panelEl()?.classList.add("hidden");
  }

  /** 标签关闭：丢弃内存快照（localStorage 保留，重开标签可恢复控制台）；若是当前展示的上下文则收起面板 */
  function closeContext(id) {
    const view = dp.ctxId === id ? dp : dbCtxStore.get(id);
    for (const tab of view?.tabs || []) Promise.resolve(tab.controller?.dispose?.()).catch(() => {});
    dbCtxStore.delete(id);
    if (dp.ctxId !== id) return;
    dp.open = false;
    dp.visible = false;
    dp.lastSourcesSig = "";
    closeDialog();
    closeCtxMenu();
    closeJump();
    panelEl().classList.add("hidden");
  }

  /** 工作区标签标题（PyCharm 逻辑）：该上下文活动的内页（SQL 控制台 / 表），无内页返回 null */
  function contextActiveTab(id) {
    const view = dp.ctxId === id ? dp : dbCtxStore.get(id);
    if (!view || !view.tabs) return null;
    return view.tabs.find((t) => t.id === view.activeTab) || null;
  }

  function close(opts) {
    for (const tab of dp.tabs || []) Promise.resolve(tab.controller?.dispose?.()).catch(() => {});
    dp.tabs = [];
    dp.activeTab = null;
    dp.open = false;
    dp.visible = false;
    dp.lastSourcesSig = "";
    closeDialog();
    closeCtxMenu();
    closeJump();
    panelEl().classList.add("hidden");
    if (!opts || opts.focusInput !== false) ctx.els.input.focus();
  }

  /** 面板内的关闭入口：标签页模式下由标签管理器关掉当前数据库标签 */
  function requestClose() {
    if (window.WorkspaceTabs) return WorkspaceTabs.closeTab(dp.ctxId || "db");
    return finishContext(dp.ctxId).then((ok) => { if (ok) close(); });
  }

  function hasPendingTransactions(id) {
    const view = dp.ctxId === id ? dp : dbCtxStore.get(id);
    return !!view?.tabs?.some((tab) => tab.kind === "console" && tab.controller?.isDirty?.());
  }

  async function finishContext(id) {
    if (!hasPendingTransactions(id)) return true;
    const yes = await ctx.confirmDialog({
      title: "未提交的数据库事务",
      message: "关闭数据库标签将回滚其中所有控制台尚未提交的事务。确认关闭？",
      okText: "回滚并关闭", danger: true,
    });
    if (!yes) return false;
    const view = dp.ctxId === id ? dp : dbCtxStore.get(id);
    for (const tab of view.tabs) if (tab.kind === "console" && tab.controller?.isDirty?.() && await tab.controller.dispose() === false) return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // 数据源列表
  // ---------------------------------------------------------------------------

  async function refreshSources({ force = false } = {}) {
    const res = await ctx.api.dbListSources();
    if (!res.ok) return ctx.showErrorToast(`加载数据源失败：${res.error}`);
    dp.lastSourcesAt = Date.now();
    const nextSig = JSON.stringify([res.sources, res.drivers, res.agentPermissions || null]);
    const unchanged = !force && nextSig === dp.lastSourcesSig && !dp.pendingRestore;
    dp.lastSourcesSig = nextSig;
    dp.sources = res.sources;
    dp.drivers = res.drivers;
    if (res.agentPermissions) dp.agentPermissions = res.agentPermissions;
    annotateAgentModes();
    renderAgentPermissionButton();
    for (const s of dp.sources) {
      if (!dp.nodes.has(s.id)) dp.nodes.set(s.id, { expanded: false, loading: false, children: null });
    }
    if (!unchanged) renderTree();
    discoverProjectSources();
    if (dp.pendingRestore) {
      const spec = dp.pendingRestore;
      dp.pendingRestore = null;
      restoreView(spec);
      return;
    }
    if (!dp.tabs.length && !unchanged) renderContent();
  }

  // ---------------------------------------------------------------------------
  // 项目配置自动发现：扫描当前项目与工作区项目的 .env / compose / prisma 等，
  // 列出还没保存的连接；点一下预填「新建数据源」表单，保存仍由用户确认。
  // ---------------------------------------------------------------------------

  function discoverRoots() {
    const empty = (cwd) => typeof isEmptyProjectCwd === "function" && isEmptyProjectCwd(cwd);
    const roots = [ctx.state.cwd, ...(ctx.state.projects || [])].filter((cwd) => cwd && !empty(cwd));
    return [...new Set(roots)].slice(0, 6);
  }

  async function discoverProjectSources(force) {
    if (!ctx.api.dbDiscover) return;
    const roots = discoverRoots();
    const key = roots.join("\n");
    if (!force && key === dp.discoverRoots && Date.now() - dp.discoverAt < 30000) return;
    dp.discoverRoots = key;
    dp.discoverAt = Date.now();
    if (!roots.length) {
      dp.discovered = [];
      return;
    }
    const res = await ctx.api.dbDiscover(roots).catch(() => null);
    if (!res || !res.ok || key !== dp.discoverRoots) return;
    dp.discovered = res.candidates || [];
    if (dp.open && !dp.tabs.length && !dp.dialog) renderContent();
  }

  function sameConnection(candidate, source) {
    if (candidate.type !== source.type) return false;
    if (candidate.type === "sqlite") return !!source.filePath && source.filePath === candidate.filePath;
    const host = (value) => (String(value || "").toLowerCase() === "localhost" ? "127.0.0.1" : String(value || "").toLowerCase());
    return host(candidate.host) === host(source.host) && Number(candidate.port) === Number(source.port) &&
      String(candidate.database || "") === String(source.database || "");
  }

  function unsavedDiscovered() {
    return (dp.discovered || []).filter((candidate) => !dp.sources.some((source) => sameConnection(candidate, source)));
  }

  /** 预填表单：密码不放进 dialog.source（避免被当成「已保存」），对话框建好后直接填进密码框 */
  function useDiscovered(id) {
    const candidate = (dp.discovered || []).find((item) => item.id === id);
    if (!candidate) return;
    const prefill = { type: candidate.type, name: candidate.name };
    for (const key of ["host", "port", "user", "database", "serviceName", "filePath"]) {
      if (candidate[key] !== undefined && candidate[key] !== "") prefill[key] = candidate[key];
    }
    openSourceDialog(prefill);
    const password = dp.dialog && dp.dialog.el.querySelector('[data-field="password"]');
    if (password && candidate.password) password.value = candidate.password;
    const note = dp.dialog && dp.dialog.el.querySelector(".db-test-result");
    if (note) {
      note.hidden = false;
      note.className = "db-test-result info";
      note.textContent = `已从 ${(candidate.sources || []).join("、")} 填入，确认无误后测试连接并保存。`;
    }
  }

  function sourceById(id) {
    return dp.sources.find((s) => s.id === id);
  }

  /** 按 id 或准确名称（不区分大小写、需唯一）找数据源：模型写的链接通常用名称。 */
  function sourceByReference(reference) {
    const key = String(reference || "").trim();
    const byId = sourceById(key);
    if (byId) return byId;
    const matches = dp.sources.filter((s) => String(s.name || "").toLocaleLowerCase() === key.toLocaleLowerCase());
    return matches.length === 1 ? matches[0] : null;
  }

  function defaultScopeOf(src) {
    if (DB_SCOPED_TYPES.has(src.type)) return src.database || "";
    if (src.type === "postgres" || src.type === "pglite") return "public";
    if (src.type === "mssql") return "dbo";
    if (src.type === "oracle") return String(src.user || "").toUpperCase();
    return "";
  }

  /**
   * 会话里的 pi://db 链接：kind = table（打开表，可带过滤）| console（打开控制台并填入 SQL，不执行）| source（定位数据源）。
   * 先等数据源列表（含启动恢复的视图）就绪，再开新页签，避免恢复逻辑把刚打开的页签冲掉。
   */
  async function reveal(spec = {}) {
    if (!dp.open) return false;
    await refreshSources();
    const src = sourceByReference(spec.source);
    if (!src) {
      ctx.toast(`未找到数据源「${spec.source || ""}」`, "error");
      return false;
    }
    dp.selectedSourceId = src.id;
    const scope = String(spec.scope || "").trim() || defaultScopeOf(src);
    if (spec.kind === "table") {
      const tab = openTableTab(src, scope, String(spec.table || ""), "table");
      if (tab && spec.where) {
        tab.where = String(spec.where);
        tab.page = 0;
        // 过滤条件要显示在 WHERE 输入框里，否则用户看到的行数和表不一致却不知道为什么
        const whereInput = tab.controller.el.querySelector(".dbg-where");
        const whereClear = tab.controller.el.querySelector(".dbg-where-clear");
        const whereBox = tab.controller.el.querySelector(".dbg-filter");
        if (whereInput) whereInput.value = tab.where;
        if (whereClear) whereClear.hidden = false;
        if (whereBox) whereBox.classList.add("has-value");
        tab.controller.refresh();
        persistSoon();
      }
      return !!tab;
    }
    if (spec.kind === "console") {
      const tab = openConsoleTab(src, scope || null);
      const input = tab && tab.controller.el.querySelector(".dbc-input");
      if (input && spec.sql) {
        input.value = String(spec.sql);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
      return !!tab;
    }
    const node = dp.nodes.get(src.id);
    if (node && !node.expanded) toggleSourceNode(src);
    else renderTree();
    return true;
  }

  // ---------------------------------------------------------------------------
  // 模型写权限（展示用；真正的判定在主进程 agent-permissions.js）
  // ---------------------------------------------------------------------------

  function agentModeOf(src) {
    if (src && src.readOnly) return { mode: "readonly", origin: "protected" };
    if (ctx.state.fullAccess) return { mode: "full", origin: "fullAccess" };
    const own = src && dp.agentPermissions.sources && dp.agentPermissions.sources[src.id];
    return own ? { mode: own, origin: "source" } : { mode: dp.agentPermissions.defaultMode || "readonly", origin: "default" };
  }

  function annotateAgentModes() {
    for (const src of dp.sources) {
      const effective = agentModeOf(src);
      src.agentMode = effective.mode;
      src.agentOrigin = effective.origin;
    }
  }

  function renderAgentPermissionButton() {
    const button = panelEl() && panelEl().querySelector("[data-action=\"agent-permission\"]");
    if (!button) return;
    const mode = ctx.state.fullAccess ? "full" : dp.agentPermissions.defaultMode || "readonly";
    button.dataset.mode = mode;
    button.dataset.tip = ctx.state.fullAccess ? "完全权限已开启，数据源只读保护仍有效" : "AI 修改数据库的全局默认权限；可在数据源右键菜单里单独设置";
    button.querySelector(".dbp-agent-perm-label").textContent = ctx.state.fullAccess ? "AI 完全权限" : `AI 权限：${AGENT_MODE_LABELS[mode] || mode}`;
  }

  function applyAgentPermissions(settings) {
    if (!settings || typeof settings !== "object") return;
    dp.agentPermissions = { defaultMode: settings.defaultMode || "readonly", sources: settings.sources || {} };
    annotateAgentModes();
    if (!dp.open) return;
    renderTree();
    renderAgentPermissionButton();
  }

  // ---------------------------------------------------------------------------
  // 资源树
  // ---------------------------------------------------------------------------

  function renderTree() {
    const tree = document.getElementById("dbp-tree");
    if (!tree) return;
    dp.treeScroll = tree.scrollTop;
    const filter = dp.filter.trim().toLowerCase();
    tree.innerHTML = filter ? filteredTreeHtml(filter) : fullTreeHtml();
    tree.scrollTop = dp.treeScroll;
    renderSideFoot();
  }

  function fullTreeHtml() {
    if (!dp.sources.length) {
      // 右侧欢迎页已有完整的类型卡片，这里只留一句提示，避免两处重复引导
      return `<div class="dbt-hint compact"><p>暂无数据源</p><p class="dbt-hint-sub">在右侧选择数据库类型开始连接</p></div>`;
    }
    return dp.sources.map((s) => sourceTreeHtml(s, 0)).join("");
  }

  function sourceTreeHtml(src, depth) {
    const node = dp.nodes.get(src.id) || { expanded: false };
    let html = DbViews.sourceNode(src, node, depth);
    if (!node.expanded) return html;
    if (node.loading) return html + DbViews.skeletonNodes(depth + 1, 3);
    if (node.error) return html + DbViews.emptyNode(depth + 1, node.error);
    if (!node.children) return html;
    if (!node.children.length) return html + DbViews.emptyNode(depth + 1, "（空）");
    if (node.children.length > 1) html += DbViews.scopeRow(src, node);
    const groups = visibleGroups(src, node);
    if (!groups.length) return html + DbViews.emptyNode(depth + 1, "（未选中任何库/schema，点上方行选择）");
    for (const child of groups) html += groupTreeHtml(src, child, depth + 1);
    return html;
  }

  /** 数据源当前可见的库/schema 分组：activeGroups 缺省 = 全部；数组 = 白名单 */
  function visibleGroups(src, node) {
    const all = (node && node.children) || [];
    if (!Array.isArray(src.activeGroups)) return all;
    const allow = new Set(src.activeGroups);
    return all.filter((g) => allow.has(g.name));
  }

  /** 库 / schema 分组节点（children 为表列表） */
  function groupTreeHtml(src, grp, depth) {
    const designable = !!(window.DbDdl && DbDdl.caps(src.type)) && !src.readOnly;
    let html = DbViews.treeNode({
      kind: grp.kind, depth, label: grp.name, expanded: grp.expanded, loading: grp.loading,
      iconName: grp.kind === "schema" ? "schema" : "db",
      attrs: `data-kind="${grp.kind}" data-source="${src.id}" data-grp="${escapeHtml(grp.name)}"`,
      actions: `<button class="dbt-act" data-action="open-objects" data-tip="表清单（双击库名也可打开）">${DbViews.icon("column")}</button>` +
        (designable ? `<button class="dbt-act" data-action="new-table" data-tip="新建表">${DbViews.icon("plus")}</button>` : ""),
    });
    if (!grp.expanded || !grp.children) return html;
    if (!grp.children.length) return html + DbViews.emptyNode(depth + 1, "（无表）");
    for (const t of grp.children) html += tableTreeHtml(src, grp, t, depth + 1);
    return html;
  }

  function tableTreeHtml(src, grp, t, depth) {
    const key = tableKey(src.id, grp.name, t.name);
    const active = dp.selectedTableKey === key ? " selected" : "";
    const cols = t.expanded && t.columns
      ? t.columns
          .map(
            (c) => `<div class="dbt-node dbt-column" style="--depth:${depth + 1}" data-tip="${escapeHtml(c.type)}${c.comment ? " — " + escapeHtml(c.comment) : ""}">
              <span class="dbt-caret empty"></span>
              ${c.isPk ? '<span class="dbt-pk">' + DbViews.icon("pk") + "</span>" : DbViews.icon("column")}
              <span class="dbt-label">${escapeHtml(c.name)}</span>
              <span class="dbt-comment">${escapeHtml(c.type)}</span>
            </div>`
          )
          .join("")
      : "";
    return `<div class="dbt-node dbt-table${active}" style="--depth:${depth}"
        data-kind="table" data-source="${src.id}" data-grp="${escapeHtml(grp.name)}" data-table="${escapeHtml(t.name)}">
      <span class="dbt-caret${t.expanded ? " open" : ""}" data-action="toggle-node"><svg viewBox="0 0 16 16"><path d="M6 4.5l4 3.5-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      ${DbViews.icon(t.kind === "view" ? "view" : "table")}
      <span class="dbt-label">${escapeHtml(t.name)}</span>
      ${t.comment ? `<span class="dbt-comment">${escapeHtml(t.comment)}</span>` : ""}
      ${t.rows != null ? `<span class="dbt-meta">${formatRows(t.rows)}</span>` : ""}
      <span class="dbt-actions">
        <button class="dbt-act" data-action="open-table" data-tip="查看数据">${DbViews.icon("table")}</button>
        <button class="dbt-act" data-action="design-table" data-tip="${t.kind === "view" || src.readOnly || !(window.DbDdl && DbDdl.caps(src.type)) ? "查看结构" : "设计表"}">${DbViews.icon("edit")}</button>
        <button class="dbt-act" data-action="table-ddl" data-tip="DDL">${DbViews.icon("ddl")}</button>
      </span>
    </div>${cols}${t.expanded ? structureNodes(t, depth + 1) : ""}`;
  }

  /** 表展开后列下面的索引 / 外键（主键索引不重复显示） */
  function structureNodes(t, depth) {
    const rows = [];
    for (const idx of t.indexes || []) {
      if (idx.primary) continue;
      rows.push(`<div class="dbt-node dbt-column dbt-index" style="--depth:${depth}" data-tip="${escapeHtml(idx.unique ? "唯一索引" : "索引")}：${escapeHtml(idx.columns.join(", "))}">
        <span class="dbt-caret empty"></span>${DbViews.icon("index")}
        <span class="dbt-label">${escapeHtml(idx.name)}</span>
        <span class="dbt-comment">${idx.unique ? "唯一 · " : ""}(${escapeHtml(idx.columns.join(", "))})</span>
      </div>`);
    }
    const fkGroups = new Map();
    for (const fk of t.fks || []) {
      const key = fk.constraint || fk.constraintName || fk.column;
      if (!fkGroups.has(key)) fkGroups.set(key, { name: key, cols: [], refTable: fk.refTable, refCols: [] });
      fkGroups.get(key).cols.push(fk.column);
      fkGroups.get(key).refCols.push(fk.refColumn);
    }
    for (const fk of fkGroups.values()) {
      rows.push(`<div class="dbt-node dbt-column dbt-fk" style="--depth:${depth}" data-tip="外键 ${escapeHtml(fk.name)}">
        <span class="dbt-caret empty"></span>${DbViews.icon("link")}
        <span class="dbt-label">${escapeHtml(fk.cols.join(", "))}</span>
        <span class="dbt-comment">→ ${escapeHtml(fk.refTable)}(${escapeHtml(fk.refCols.join(", "))})</span>
      </div>`);
    }
    return rows.join("");
  }

  function tableKey(sourceId, grp, table) {
    return `${sourceId}|${grp}|${table}`;
  }

  function formatRows(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function filteredTreeHtml(filter) {
    const out = [];
    for (const src of dp.sources) {
      const node = dp.nodes.get(src.id);
      if (!node || !node.children) continue;
      for (const grp of visibleGroups(src, node)) {
        for (const t of grp.children || []) {
          const hit = t.name.toLowerCase().includes(filter) || (t.comment || "").toLowerCase().includes(filter);
          if (!hit) continue;
          out.push(`<div class="dbt-node dbt-table" style="--depth:0"
            data-kind="table" data-source="${src.id}" data-grp="${escapeHtml(grp.name)}" data-table="${escapeHtml(t.name)}">
            <span class="dbt-caret empty"></span>
            ${DbViews.icon(t.kind === "view" ? "view" : "table")}
            <span class="dbt-label">${escapeHtml(t.name)}</span>
            <span class="dbt-comment">${escapeHtml(src.name)} · ${escapeHtml(grp.name)}${t.comment ? " · " + escapeHtml(t.comment) : ""}</span>
          </div>`);
        }
      }
    }
    return out.length ? out.join("") : `<div class="dbt-hint"><p>未找到匹配「${escapeHtml(dp.filter)}」的对象</p><p class="dbt-hint-sub">仅搜索已展开的库；先展开数据源加载对象</p></div>`;
  }

  function renderSideFoot() {
    const foot = document.getElementById("dbp-side-foot");
    if (!foot) return;
    // 只有已添加的数据源缺驱动时才警告；尚未用到的数据库类型按需安装即可
    const missing = dp.drivers.filter((d) => !d.installed && !d.builtin);
    const needed = neededDrivers();
    foot.innerHTML = needed.length
      ? `<button class="db-side-driver warn" data-action="install-driver-foot">${DbViews.icon("warn")}<span>${needed.length} 个数据源缺少驱动，点击安装</span></button>`
      : missing.length
        ? `<span class="db-side-driver muted">${DbViews.icon("download")}<span>驱动按需安装，连接时会提示</span></span>`
        : `<span class="db-side-driver ok">${DbViews.icon("check")}<span>驱动就绪</span></span>`;
  }

  /** 已添加的数据源所需、但尚未安装的驱动 */
  function neededDrivers() {
    const used = new Set(dp.sources.map((source) => DbViews.driverKeyFor(source.type)));
    return dp.drivers.filter((d) => !d.installed && !d.builtin && used.has(d.id));
  }

  // ---------------------------------------------------------------------------
  // 树交互：展开 / 连接 / 加载
  // ---------------------------------------------------------------------------

  async function toggleSourceNode(src) {
    const node = dp.nodes.get(src.id);
    if (node.expanded) {
      node.expanded = false;
      closeDialog();
      return renderTree();
    }
    node.expanded = true;
    renderTree();
    if (node.children) return;
    await loadSourceChildren(src, node);
  }

  async function loadSourceChildren(src, node) {
    node.loading = true;
    node.error = null;
    renderTree();
    try {
      const conn = await ensureConnected(src);
      if (!conn) {
        node.error = "未连接";
        return;
      }
      const res = await ctx.api.dbListDatabases(src.id);
      if (!res.ok) {
        node.error = res.error;
        if (res.driverMissing) offerDriverInstall(res.driverId);
        return;
      }
      node.children = buildChildren(src, res.data);
      // 只有一个库 / schema（SQLite 的 main、单库 MySQL 等）时直接展开，少点一层
      const only = visibleGroups(src, node);
      if (only.length === 1 && !only[0].expanded) setTimeout(() => toggleGroupNode(src, only[0]), 0);
    } catch (error) {
      node.error = error.message || String(error);
      ctx.showErrorToast(`加载数据库失败：${node.error}`);
    } finally {
      node.loading = false;
      renderTree();
    }
  }

  function buildChildren(src, data) {
    // PG 系：{ databases, schemas } → schema 分组；MySQL/SQLite：数组 → db 分组
    if (Array.isArray(data)) {
      return data.map((d) => ({ name: d.name, kind: "db", expanded: false, loading: false, children: null }));
    }
    return (data.schemas || []).map((s) => ({ name: s, kind: "schema", expanded: false, loading: false, children: null }));
  }

  async function toggleGroupNode(src, grp) {
    if (grp.expanded) {
      grp.expanded = false;
      return renderTree();
    }
    grp.expanded = true;
    renderTree();
    if (grp.children) return;
    grp.loading = true;
    renderTree();
    const db = grp.kind === "db" ? grp.name : null;
    const schema = grp.kind === "schema" ? grp.name : null;
    try {
      const res = await ctx.api.dbListTables(src.id, db, schema);
      grp.children = res.ok ? res.tables : [];
      if (!res.ok) ctx.showErrorToast(`加载表失败：${res.error}`);
    } catch (error) {
      ctx.showErrorToast(`加载表失败：${error.message || error}`);
    } finally {
      grp.loading = false;
      renderTree();
    }
  }

  async function toggleTableNode(src, grp, table) {
    if (table.expanded) {
      table.expanded = false;
      return renderTree();
    }
    table.expanded = true;
    renderTree();
    if (table.columns) return;
    const db = grp.kind === "db" ? grp.name : null;
    const schema = grp.kind === "schema" ? grp.name : null;
    try {
      const [res, idx, fks] = await Promise.all([
        ctx.api.dbListColumns(src.id, db, schema, table.name),
        ctx.api.dbIndexes ? ctx.api.dbIndexes(src.id, db, schema, table.name).catch(() => null) : null,
        table.kind === "view" ? null : ctx.api.dbForeignKeys(src.id, db, schema, table.name).catch(() => null),
      ]);
      table.columns = res.ok ? res.columns : [];
      table.indexes = idx && idx.ok ? idx.indexes : [];
      table.fks = fks && fks.ok && fks.data ? fks.data.out || [] : [];
      if (!res.ok) ctx.showErrorToast(`加载列失败：${res.error}`);
    } catch (error) {
      ctx.showErrorToast(`加载列失败：${error.message || error}`);
    } finally {
      renderTree();
    }
  }

  /** 确保已连接；未连接则发起连接（驱动缺失时引导安装） */
  async function ensureConnected(src) {
    if (src.runtime && src.runtime.connected) return true;
    const res = await ctx.api.dbConnect(src.id);
    if (res.ok) {
      src.runtime = { connected: true, serverVersion: res.serverVersion };
      return true;
    }
    if (res.driverMissing) {
      const installed = await offerDriverInstall(res.driverId);
      if (installed) return ensureConnected(src);
    } else {
      ctx.showErrorToast(`连接失败：${res.error}`);
    }
    const lst = await ctx.api.dbListSources();
    if (lst.ok) dp.sources = lst.sources;
    return false;
  }

  function findNode(sourceId, grpName) {
    const node = dp.nodes.get(sourceId);
    return node && node.children ? node.children.find((g) => g.name === grpName) : null;
  }

  // ---------------------------------------------------------------------------
  // 标签页
  // ---------------------------------------------------------------------------

  function renderTabs() {
    const tabsEl = document.getElementById("dbp-tabs");
    if (tabsEl) tabsEl.innerHTML = DbViews.tabStrip(dp.tabs, dp.activeTab);
    // 工作区标签名跟随活动内页（PyCharm 逻辑），内页变化时刷新标签栏
    if (window.WorkspaceTabs) window.WorkspaceTabs.render();
  }

  function renderContent() {
    const content = document.getElementById("dbp-content");
    if (!content) return;
    const tab = dp.tabs.find((t) => t.id === dp.activeTab);
    content.innerHTML = "";
    if (!tab) {
      content.innerHTML = `<div class="dbp-welcome-wrap">${DbViews.welcome(dp.sources, dp.drivers, unsavedDiscovered())}</div>`;
      return;
    }
    content.appendChild(tab.controller.el);
    if (tab.controller.focus) tab.controller.focus();
  }

  function activateTab(id) {
    if (dp.activeTab === id) return;
    dp.activeTab = id;
    renderTabs();
    renderContent();
    persistSoon();
  }

  async function closeTab(id) {
    const idx = dp.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = dp.tabs[idx];
    if (tab.controller.isDirty && tab.controller.isDirty()) {
      const ok = await ctx.confirmDialog({ title: "关闭标签", message: `「${tab.title}」有待提交更改，关闭将${tab.kind === "console" ? "回滚未提交事务" : "丢弃编辑"}，确认？`, okText: "关闭", danger: true });
      if (!ok) return;
    }
    if (tab.controller.dispose && await tab.controller.dispose() === false) return;
    dp.tabs.splice(idx, 1);
    if (dp.activeTab === id) dp.activeTab = dp.tabs.length ? dp.tabs[Math.max(0, idx - 1)].id : null;
    renderTabs();
    renderContent();
    persistSoon();
  }

  function updateTabDirty(tab, dirty) {
    if (tab.dirty === dirty) return;
    tab.dirty = dirty;
    renderTabs();
  }

  function openTableTab(src, grpName, tableName, kind) {
    const grp = findNode(src.id, grpName);
    // 树还没展开时按类型判断 scope 类型（mysql/sqlite/clickhouse 按库，其余按 schema）
    const grpKind = grp ? grp.kind : DB_SCOPED_TYPES.has(src.type) ? "db" : "schema";
    const db = grpKind === "db" ? grpName || null : null;
    const schema = grpKind === "schema" ? grpName || null : null;
    // 同一张表的标签已打开 → 激活复用，不重复开
    const dup = dp.tabs.find(
      (t) => t.kind === "table" && t.sourceId === src.id && t.table === tableName && t.db === db && t.schema === schema
    );
    if (dup) {
      activateTab(dup.id);
      return dup;
    }
    const id = `tab-${++dp.tabSeq}`;
    const qual = db || schema; // 同名表跨库可区分：bi_service.users vs death_service.users
    const tab = {
      id, kind: "table", sourceId: src.id, dialect: src.type,
      db, schema,
      table: tableName, tableKind: kind,
      title: qual ? `${qual}.${tableName}` : tableName,
      tooltip: `${src.name} · ${grpName} · ${tableName}`,
      where: "", orderBy: [], page: 0,
    };
    tab.allowInsert = !src.readOnly;
    if (src.readOnly) {
      tab.readonly = true;
      tab.readonlyReason = "只读数据源";
      tab.readonlyHint = "该数据源已开启只读保护，不能插入新行";
    } else if (src.type === "clickhouse") {
      tab.readonly = true; // OLAP：网格只读
      tab.readonlyReason = "OLAP 只读";
      tab.readonlyHint = "ClickHouse 是 OLAP 数据库，行级 UPDATE/DELETE 为重量级 mutation";
    }
    tab.controller = DbGrid.create({ ctx, panel: api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    persistSoon();
    return tab;
  }

  /** 外键跳转：打开目标表并带上过滤条件（已打开则复用该表页） */
  function openTableWithFilter(sourceId, group, tableName, where) {
    const src = sourceById(sourceId);
    if (!src || !tableName) return false;
    const tab = openTableTab(src, group || "", tableName, "table");
    if (!tab || !tab.controller) return false;
    tab.where = where || "";
    tab.page = 0;
    const whereInput = tab.controller.el && tab.controller.el.querySelector(".dbg-where");
    if (whereInput) whereInput.value = tab.where;
    const whereClear = tab.controller.el && tab.controller.el.querySelector(".dbg-where-clear");
    if (whereClear) whereClear.hidden = !tab.where;
    const whereBox = tab.controller.el && tab.controller.el.querySelector(".dbg-filter");
    if (whereBox) whereBox.classList.toggle("has-value", !!String(tab.where || "").trim());
    tab.controller.refresh();
    persistSoon();
    return true;
  }

  function openConsoleTab(src, grpName) {
    const grp = grpName ? findNode(src.id, grpName) : null;
    const grpKind = grp ? grp.kind : DB_SCOPED_TYPES.has(src.type) ? "db" : "schema";
    const id = `tab-${++dp.tabSeq}`;
    // MySQL 未指定库时：用树上第一个已加载的库兜底，保证补全有上下文
    let db = grpKind === "db" ? grpName || src.database || null : src.database || null;
    if (!db && src.type === "mysql") {
      const first = visibleGroups(src, dp.nodes.get(src.id))[0];
      if (first && first.kind === "db") db = first.name;
    }
    if (!db && src.type === "clickhouse") db = "default";
    // Oracle 的对象定位按 schema（= 用户名，大写）
    let schema = grpKind === "schema" ? grpName || null : null;
    if (!schema && (src.type === "postgres" || src.type === "pglite")) schema = "public";
    if (!schema && src.type === "mssql") schema = "dbo";
    if (!schema && src.type === "oracle") schema = (src.user || "").toUpperCase();
    // 标题带库/schema 名，不同库的控制台不再同名；同源同库多开时编号区分
    const dbName = db || schema;
    let title = dbName ? `${src.name} · ${dbName} · 控制台` : `${src.name} · 控制台`;
    const dupCount = dp.tabs.filter((t) => t.kind === "console" && t.sourceId === src.id && t.db === db && t.schema === schema).length;
    if (dupCount) title += ` (${dupCount + 1})`;
    const tab = {
      id, kind: "console", sourceId: src.id, dialect: src.type,
      db,
      schema,
      title,
      tooltip: `SQL 控制台 — ${src.name}${dbName ? " · " + dbName : ""}`,
    };
    tab.onChange = persistSoon; // 编辑器内容变化 → 节流持久化
    tab.controller = DbConsole.create({ ctx, panel: api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    persistSoon();
    return tab;
  }

  // ---------------------------------------------------------------------------
  // 表设计器 / 表清单（Navicat 式对象管理）
  // ---------------------------------------------------------------------------

  function scopeOf(src, grpName) {
    const grp = grpName ? findNode(src.id, grpName) : null;
    const grpKind = grp ? grp.kind : DB_SCOPED_TYPES.has(src.type) ? "db" : "schema";
    return { db: grpKind === "db" ? grpName || null : null, schema: grpKind === "schema" ? grpName || null : null };
  }

  function openDesignTab(src, grpName, tableName) {
    if (!window.DbDesign) {
      const expectedCtx = dp.ctxId;
      ensureDbModule("DbDesign", ["db-panel-design.js"], "表设计器")
        .then(() => { if (dp.open && dp.ctxId === expectedCtx) openDesignTab(src, grpName, tableName); })
        .catch((error) => ctx.showErrorToast("加载表设计器失败", String(error.message || error)));
      return null;
    }
    const scope = scopeOf(src, grpName);
    if (tableName) {
      const dup = dp.tabs.find((t) => t.kind === "design" && t.sourceId === src.id && t.table === tableName && t.db === scope.db && t.schema === scope.schema);
      if (dup) {
        activateTab(dup.id);
        return dup;
      }
    }
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "design", sourceId: src.id, dialect: src.type, ...scope, group: grpName || "",
      table: tableName || null, create: !tableName, sourceReadOnly: !!src.readOnly,
      title: tableName ? `设计 ${tableName}` : "新建表",
      tooltip: `${src.name} · ${grpName || ""}${tableName ? " · " + tableName : " · 新建表"}`,
    };
    tab.controller = DbDesign.create({ ctx, panel: controllerPanel, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    return tab;
  }

  function openObjectsTab(src, grpName) {
    if (!window.DbObjects) {
      const expectedCtx = dp.ctxId;
      ensureDbModule("DbObjects", ["db-panel-objects.js"], "表清单")
        .then(() => { if (dp.open && dp.ctxId === expectedCtx) openObjectsTab(src, grpName); })
        .catch((error) => ctx.showErrorToast("加载表清单失败", String(error.message || error)));
      return null;
    }
    const scope = scopeOf(src, grpName);
    const dup = dp.tabs.find((t) => t.kind === "objects" && t.sourceId === src.id && t.db === scope.db && t.schema === scope.schema);
    if (dup) {
      activateTab(dup.id);
      dup.controller.refresh();
      return dup;
    }
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "objects", sourceId: src.id, dialect: src.type, ...scope, group: grpName || "",
      sourceReadOnly: !!src.readOnly, title: `${grpName || src.name} · 表清单`, tooltip: `${src.name} · ${grpName || ""} 的所有表和视图`,
    };
    tab.controller = DbObjects.create({ ctx, panel: controllerPanel, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    return tab;
  }

  function openErTab(src, grpName) {
    if (!window.DbEr) {
      const expectedCtx = dp.ctxId;
      ensureDbModule("DbEr", ["db-panel-er.js"], "ER 图")
        .then(() => { if (dp.open && dp.ctxId === expectedCtx) openErTab(src, grpName); })
        .catch((error) => ctx.showErrorToast("加载 ER 图失败", String(error.message || error)));
      return null;
    }
    const scope = scopeOf(src, grpName);
    const dup = dp.tabs.find((t) => t.kind === "er" && t.sourceId === src.id && t.db === scope.db && t.schema === scope.schema);
    if (dup) {
      activateTab(dup.id);
      return dup;
    }
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "er", sourceId: src.id, dialect: src.type, ...scope, group: grpName || "",
      title: `${grpName || src.name} · ER 图`, tooltip: `${src.name} · ${grpName || ""} 的表关系图（按外键）`,
    };
    tab.controller = DbEr.create({ ctx, panel: controllerPanel, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    return tab;
  }

  function openCompareTab(src, grpName) {
    if (!window.DbCompare) {
      const expectedCtx = dp.ctxId;
      ensureDbModule("DbCompare", ["db-panel-design.js", "db-panel-compare.js"], "结构对比")
        .then(() => { if (dp.open && dp.ctxId === expectedCtx) openCompareTab(src, grpName); })
        .catch((error) => ctx.showErrorToast("加载结构对比失败", String(error.message || error)));
      return null;
    }
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "compare", sourceId: src.id, dialect: src.type, ...scopeOf(src, grpName), group: grpName || "",
      title: "结构对比", tooltip: `以 ${src.name} · ${grpName || ""} 为来源比较表结构`,
    };
    tab.controller = DbCompare.create({ ctx, panel: controllerPanel, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
    return tab;
  }

  /** 某个数据源的库 / schema 列表（未加载时先拉取；遵守「只显示这些库」设置） */
  async function groupsOfSource(sourceId) {
    const src = sourceById(sourceId);
    if (!src) return [];
    let node = dp.nodes.get(src.id);
    if (!node) {
      node = { expanded: false, loading: false, children: null };
      dp.nodes.set(src.id, node);
    }
    if (!node.children) await ensureSourceGroups(src, node);
    return visibleGroups(src, node).map((g) => ({ name: g.name, kind: g.kind }));
  }

  /** 结构改动后刷新树里对应的库（已加载过才刷），并清掉补全 / AI 用的结构缓存 */
  function afterStructureChange(sourceId, group) {
    dp.schemaCache.clear();
    const src = sourceById(sourceId);
    const grp = src && group ? findNode(src.id, group) : null;
    if (src && grp && grp.children) reloadGroup(src, grp);
    for (const t of dp.tabs) if (t.kind === "objects" && t.sourceId === sourceId && t.group === group) t.controller.refresh();
  }

  /** 设计器、表清单用的面板接口（数据源用 id 传递） */
  const controllerPanel = {
    updateTabDirty: (tab, dirty) => updateTabDirty(tab, dirty),
    openTableTab: (sourceId, group, table, kind) => {
      const src = sourceById(sourceId);
      return src ? openTableTab(src, group, table, kind || "table") : null;
    },
    openDesignTab: (sourceId, group, table) => {
      const src = sourceById(sourceId);
      return src ? openDesignTab(src, group, table) : null;
    },
    openDesignedTable: (tab) => controllerPanel.openTableTab(tab.sourceId, tab.group, tab.table, "table"),
    openErTab: (sourceId, group) => {
      const src = sourceById(sourceId);
      return src ? openErTab(src, group) : null;
    },
    openCompareTab: (sourceId, group) => {
      const src = sourceById(sourceId);
      return src ? openCompareTab(src, group) : null;
    },
    sources: () => dp.sources.slice(),
    groupsOf: (sourceId) => groupsOfSource(sourceId),
    afterStructureChange: (sourceId, group) => afterStructureChange(sourceId, group),
    openSqlInConsole: (tab, sql) => {
      const src = sourceById(tab.sourceId);
      if (!src) return;
      const consoleTab = openConsoleTab(src, tab.group || null);
      const input = consoleTab && consoleTab.controller.el.querySelector(".dbc-input");
      if (input) {
        input.value = sql;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
    },
    dropOrTruncate: async (tab, items, act) => {
      const objects = await ensureDbModule("DbObjects", ["db-panel-objects.js"], "表清单");
      const ok = await objects.dropOrTruncate(ctx, tab, items, act);
      if (ok) {
        if (act === "drop") {
          const gone = new Set(items.map((r) => r.name));
          for (const t of [...dp.tabs]) {
            if ((t.kind === "table" || t.kind === "design") && t.sourceId === tab.sourceId && gone.has(t.table) && t.db === tab.db && t.schema === tab.schema) {
              t.controller.isDirty = () => false;
              await closeTab(t.id);
            }
          }
        } else {
          for (const t of dp.tabs) if (t.kind === "table" && t.sourceId === tab.sourceId && items.some((r) => r.name === t.table)) t.controller.refresh();
        }
        afterStructureChange(tab.sourceId, tab.group);
      }
      return ok;
    },
    onDesignSaved: (tab, { oldTable, newTable, created }) => {
      tab.title = `设计 ${newTable}`;
      tab.tooltip = tab.tooltip.replace(/ · [^·]*$/, ` · ${newTable}`);
      renderTabs();
      for (const t of dp.tabs) {
        if (t.kind !== "table" || t.sourceId !== tab.sourceId || t.db !== tab.db || t.schema !== tab.schema) continue;
        if (!created && t.table === oldTable) {
          t.table = newTable;
          t.title = (t.db || t.schema) ? `${t.db || t.schema}.${newTable}` : newTable;
          t.controller.refresh();
        }
      }
      renderTabs();
      afterStructureChange(tab.sourceId, tab.group);
    },
  };

  /** 资源树右键：清空 / 删除单张表 */
  function dropOrTruncateFromTree(src, grpName, tableName, act) {
    const grp = findNode(src.id, grpName);
    const t = grp && grp.children ? grp.children.find((x) => x.name === tableName) : null;
    const tab = { sourceId: src.id, dialect: src.type, ...scopeOf(src, grpName), group: grpName };
    return controllerPanel.dropOrTruncate(tab, [{ name: tableName, kind: t ? t.kind : "table" }], act);
  }

  // ---------------------------------------------------------------------------
  // AI 上下文：把表结构压成紧凑文本
  // ---------------------------------------------------------------------------

  async function schemaContext(tab) {
    const key = `${tab.sourceId}|${tab.db}|${tab.schema}`;
    const cached = dp.schemaCache.get(key);
    let cache = cached && Date.now() - cached.at <= SCHEMA_CACHE_TTL ? cached : null;
    if (!cache) {
      const res = await ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema);
      if (!res.ok) throw new Error(res.error || "读取表结构失败");
      cache = { tables: res.tables, at: Date.now(), columns: new Map() };
    }
    const nextCache = { ...cache, columns: new Map(cache.columns) };
    const tables = cache.tables.slice(0, 40);
    // 焦点表优先取列
    const prioritized = [...tables].sort((a, b) => (a.name === tab.table ? -1 : b.name === tab.table ? 1 : 0));
    const withCols = prioritized.slice(0, AI_MAX_TABLES);
    await Promise.all(
      withCols.map(async (t) => {
        if (nextCache.columns.has(t.name)) return;
        const r = await ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, t.name);
        if (!r.ok) throw new Error(r.error || `读取 ${t.name} 列结构失败`);
        nextCache.columns.set(t.name, r.columns);
      })
    );
    dp.schemaCache.set(key, nextCache);
    const lines = [];
    let size = 0;
    for (const t of tables) {
      const cols = nextCache.columns.get(t.name);
      const line = cols
        ? `${t.name}(${cols.map((c) => `${c.name} ${c.type}${c.isPk ? " PK" : ""}`).join(", ")})${t.comment ? " -- " + t.comment : ""}`
        : `-- 表 ${t.name}${t.comment ? "：" + t.comment : ""}`;
      if (size + line.length > AI_SCHEMA_CHAR_LIMIT) break;
      lines.push(line);
      size += line.length;
    }
    return lines.join("\n");
  }

  const sources = DbPanelSources.create({
    get ctx() { return ctx; },
    get api() { return api; },
    dp, panelEl, renderTree, refreshSources, sourceById, toggleSourceNode, renderSideFoot,
    findNode, openConsoleTab, reloadSource, reloadGroup, openTableTab, renderTabs, renderContent,
    applyAgentPermissions, agentModeOf, AGENT_MODE_LABELS,
    openDesignTab: (...a) => openDesignTab(...a), openObjectsTab: (...a) => openObjectsTab(...a),
    openErTab: (...a) => openErTab(...a), openCompareTab: (...a) => openCompareTab(...a),
    dropOrTruncateFromTree: (...a) => dropOrTruncateFromTree(...a),
  });
  const {
    openSourceDialog, closeDialog, toggleGroupPicker, filterGroupPicker, saveSourceFromDialog,
    testConnectionInDialog, offerDriverInstall, installDriver, onDriverProgress, onPanelContextMenu,
    closeCtxMenu, showTableDdl,
  } = sources;

  // ---------------------------------------------------------------------------
  // ⌘O 跳到表
  // ---------------------------------------------------------------------------

  /** 已连接数据源：静默补拉库 / schema 列表（不展开节点） */
  async function ensureSourceGroups(src, node) {
    if (node.children || node.loading) return;
    const res = await ctx.api.dbListDatabases(src.id);
    if (res && res.ok) {
      node.children = buildChildren(src, res.data);
      renderTree();
    }
  }

  /** 静默补拉某个库 / schema 的表清单（不展开节点；失败留空，下次再试） */
  async function ensureGroupTables(src, grp) {
    if (grp.children || grp.loading) return;
    grp.loading = true;
    try {
      const res = await ctx.api.dbListTables(src.id, grp.kind === "db" ? grp.name : null, grp.kind === "schema" ? grp.name : null);
      if (res && res.ok) grp.children = res.tables;
    } finally {
      grp.loading = false;
    }
  }

  /** 在树上定位到表：展开数据源和库，选中并滚动到可见 */
  function revealTable(src, grp, table) {
    const node = dp.nodes.get(src.id);
    if (node) node.expanded = true;
    grp.expanded = true;
    dp.selectedSourceId = src.id;
    dp.selectedTableKey = tableKey(src.id, grp.name, table.name);
    if (dp.filter) {
      dp.filter = "";
      const input = panelEl().querySelector(".dbp-tree-filter");
      if (input) input.value = "";
    }
    renderTree();
    const el = panelEl().querySelector(`.dbt-node[data-kind="table"][data-source="${CSS.escape(src.id)}"][data-grp="${CSS.escape(grp.name)}"][data-table="${CSS.escape(table.name)}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }

  function revealSource(src) {
    dp.selectedSourceId = src.id;
    const node = dp.nodes.get(src.id);
    if (node && !node.expanded) toggleSourceNode(src);
    else renderTree();
    const el = panelEl().querySelector(`.dbt-node[data-kind="source"][data-source="${CSS.escape(src.id)}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }

  let jumper = null;

  function ensureJumper() {
    if (jumper) return Promise.resolve(jumper);
    return ensureDbModule("DbJump", ["db-panel-jump.js"], "快速定位").then((mod) => {
      if (!jumper) {
        jumper = mod.create({
          dp, panelEl, visibleGroups, ensureSourceGroups, ensureGroupTables, revealTable, revealSource,
          openTableTab, openConsoleTab,
        });
      }
      return jumper;
    });
  }

  function openJump() {
    if (!dp.open) return;
    closeCtxMenu();
    ensureJumper()
      .then((instance) => { if (dp.open && dp.visible) instance.open(); })
      .catch((error) => ctx.showErrorToast("加载快速定位失败", String(error.message || error)));
  }

  function closeJump() {
    return jumper ? jumper.close() : false;
  }

  // ---------------------------------------------------------------------------
  // 面板事件分发
  // ---------------------------------------------------------------------------

  function onPanelClick(e) {
    const tabEl = e.target.closest(".dbp-tab");
    if (tabEl && !e.target.closest(".dbp-tab-close")) {
      activateTab(tabEl.dataset.tab);
      return;
    }
    const act = e.target.closest("[data-action]");
    if (!act) {
      const plainNode = e.target.closest(".dbt-node");
      if (plainNode) selectNode(plainNode);
      return;
    }
    const action = act.dataset.action;
    const nodeEl = e.target.closest(".dbt-node");
    const src = nodeEl ? sourceById(nodeEl.dataset.source) : null;
    routeAction(action, act, nodeEl, src, e);
  }

  function routeAction(action, act, nodeEl, src, e) {
    switch (action) {
      case "close": requestClose(); break;
      case "new-source": showNewSourceMenu(act); break;
      case "new-source-of":
        openSourceDialog({ type: act.dataset.type, port: { mysql: 3306, postgres: 5432, mssql: 1433, oracle: 1521, clickhouse: 8123 }[act.dataset.type] });
        break;
      case "use-discovered": useDiscovered(act.dataset.id); break;
      case "new-console":
        if (src) return openConsoleTab(src, nodeEl && nodeEl.dataset.grp);
        if (dp.selectedSourceId) {
          const s = sourceById(dp.selectedSourceId);
          if (s) return openConsoleTab(s, null);
        }
        if (dp.sources.length === 1) return openConsoleTab(dp.sources[0], null);
        ctx.toast("先在左侧选中一个数据源", "warning", 2200);
        break;
      case "refresh-sources": refreshSources({ force: true }); break;
      case "agent-permission": {
        const rect = act.getBoundingClientRect();
        sources.openAgentPermissionMenu(rect.left, rect.bottom + 4, "default");
        break;
      }
      case "toggle-side": toggleSide(); break;
      case "close-tab": closeTab(act.dataset.tab); break;
      case "toggle-node": toggleNode(nodeEl); break;
      case "open-table":
        if (src && nodeEl) {
          const grp = findNode(src.id, nodeEl.dataset.grp);
          const t = grp && grp.children.find((x) => x.name === nodeEl.dataset.table);
          openTableTab(src, nodeEl.dataset.grp, nodeEl.dataset.table, t ? t.kind : "table");
        }
        break;
      case "table-ddl":
        if (src && nodeEl) showTableDdl(src, findNode(src.id, nodeEl.dataset.grp), nodeEl.dataset.table);
        break;
      case "design-table":
        if (src && nodeEl) openDesignTab(src, nodeEl.dataset.grp, nodeEl.dataset.table);
        break;
      case "open-objects":
        if (src && nodeEl) openObjectsTab(src, nodeEl.dataset.grp);
        break;
      case "new-table":
        if (src && nodeEl) openDesignTab(src, nodeEl.dataset.grp, null);
        break;
      case "connect-source": if (src) toggleSourceNode(src); break;
      case "pick-groups":
        if (src && nodeEl) toggleGroupPicker(src, nodeEl);
        break;
      case "disconnect-source":
        if (src) {
          ctx.api.dbDisconnect(src.id);
          src.runtime = { connected: false };
          const n = dp.nodes.get(src.id);
          if (n) n.children = null;
          renderTree();
        }
        break;
      case "edit-source": if (src) openSourceDialog(src); break;
      case "dialog-cancel": closeDialog(); break;
      case "save-source": saveSourceFromDialog(); break;
      case "test-connection": testConnectionInDialog(); break;
      case "install-driver": installDriver(act.dataset.driver); break;
      case "install-driver-foot": installMissingDrivers(); break;
      case "pick-db-file": pickDbFile(); break;
    }
  }

  /** 单击节点：记录选中数据源 / 表（SQL 控制台按钮的上下文）；数据源行整行点击即展开 */
  function selectNode(nodeEl) {
    const src = sourceById(nodeEl.dataset.source);
    if (!src) return;
    dp.selectedSourceId = src.id;
    if (nodeEl.dataset.kind === "table") {
      dp.selectedTableKey = tableKey(src.id, nodeEl.dataset.grp, nodeEl.dataset.table);
      // 单击表直接打开表格页（caret 展开列走 toggle-node，不经过这里）
      const grp = findNode(src.id, nodeEl.dataset.grp);
      const t = grp && grp.children.find((x) => x.name === nodeEl.dataset.table);
      openTableTab(src, nodeEl.dataset.grp, nodeEl.dataset.table, t ? t.kind : "table");
      renderTree();
    } else if (nodeEl.dataset.kind === "source") {
      toggleSourceNode(src);
    } else if (nodeEl.dataset.kind === "scope") {
      toggleGroupPicker(src, nodeEl);
    } else if (nodeEl.dataset.kind === "db" || nodeEl.dataset.kind === "schema") {
      const grp = findNode(src.id, nodeEl.dataset.grp);
      if (grp) toggleGroupNode(src, grp);
      // 双击库名打开表清单：单击会重绘树，浏览器的 dblclick 落不到同一节点，这里自己判断连击
      const key = `${src.id}|${nodeEl.dataset.grp}`;
      const now = Date.now();
      if (dp.lastGroupClick && dp.lastGroupClick.key === key && now - dp.lastGroupClick.at < 450) {
        dp.lastGroupClick = null;
        openObjectsTab(src, nodeEl.dataset.grp);
      } else {
        dp.lastGroupClick = { key, at: now };
      }
    }
  }

  function toggleNode(nodeEl) {
    if (!nodeEl) return;
    const src = sourceById(nodeEl.dataset.source);
    if (!src) return;
    dp.selectedSourceId = src.id;
    const kind = nodeEl.dataset.kind;
    if (kind === "source") return toggleSourceNode(src);
    const grp = findNode(src.id, nodeEl.dataset.grp);
    if (kind === "db" || kind === "schema") return grp && toggleGroupNode(src, grp);
    if (kind === "table" && grp) {
      const t = grp.children.find((x) => x.name === nodeEl.dataset.table);
      if (t) toggleTableNode(src, grp, t);
    }
  }

  function onPanelDblClick(e) {
    const nodeEl = e.target.closest(".dbt-node");
    if (!nodeEl || nodeEl.dataset.kind !== "table") return;
    const src = sourceById(nodeEl.dataset.source);
    if (!src) return;
    const grp = findNode(src.id, nodeEl.dataset.grp);
    const t = grp && grp.children.find((x) => x.name === nodeEl.dataset.table);
    openTableTab(src, nodeEl.dataset.grp, nodeEl.dataset.table, t ? t.kind : "table");
  }

  function onPanelInput(e) {
    if (e.target.classList.contains("dbp-tree-filter")) {
      dp.filter = e.target.value;
      renderTree();
    } else if (e.target.classList.contains("db-scope-filter")) {
      filterGroupPicker(e.target.value);
    }
  }

  function onPanelChange(e) {
    const field = e.target.dataset.field;
    if (!field || !dp.dialog) return;
    if (field === "ssh.enabled") {
      const body = dp.dialog.el.querySelector(".db-ssh-body");
      if (body) body.hidden = !e.target.checked;
    } else if (field === "oracleThick") {
      const body = dp.dialog.el.querySelector(".db-oracle-client-body");
      if (body) body.hidden = !e.target.checked;
    } else if (field === "ssl.enabled") {
      const body = dp.dialog.el.querySelector(".db-ssl-body");
      if (body) body.hidden = !e.target.checked;
      if (dp.dialog.source.type === "clickhouse") {
        const port = dp.dialog.el.querySelector('[data-field="port"]');
        if (port && Number(port.value) === (e.target.checked ? 8123 : 8443)) port.value = e.target.checked ? "8443" : "8123";
      }
    } else if (field === "ssh.authType") {
      const isKey = e.target.value === "key";
      dp.dialog.el.querySelectorAll(".db-ssh-pw").forEach((el) => (el.hidden = isKey));
      dp.dialog.el.querySelectorAll(".db-ssh-key").forEach((el) => (el.hidden = !isKey));
    }
  }

  function showNewSourceMenu(anchor) {
    const old = panelEl().querySelector(".db-newsrc-pop");
    if (old) return old.remove();
    const pop = document.createElement("div");
    pop.className = "db-newsrc-pop";
    const driverMap = {};
    for (const d of dp.drivers) driverMap[d.id] = d;
    const found = unsavedDiscovered().slice(0, 5);
    const foundHtml = found.length
      ? `<div class="db-pop-title">在项目配置里发现</div>` + found.map((c) => `
        <button class="db-newsrc-item" data-action="use-discovered" data-id="${escapeHtml(c.id)}">
          ${DbViews.typeBadge(c.type)}
          <span class="db-newsrc-label">${escapeHtml(c.name)}</span>
          <span class="db-newsrc-hint">${escapeHtml(DbViews.discoveredSummary(c))}</span>
        </button>`).join("") + '<div class="db-pop-sep"></div>'
      : "";
    pop.innerHTML = foundHtml + `<div class="db-pop-title">新建数据源</div>` + Object.entries(DbViews.TYPE_META)
      .map(([type, m]) => {
        const drv = driverMap[DbViews.driverKeyFor(type)];
        const need = drv && !drv.installed;
        return `<button class="db-newsrc-item" data-action="new-source-of" data-type="${type}">
          ${DbViews.typeBadge(type)}
          <span class="db-newsrc-label">${escapeHtml(m.label)}</span>
          <span class="db-newsrc-hint">${escapeHtml(m.hint)}</span>
          ${need ? DbViews.driverPill() : ""}
        </button>`;
      })
      .join("");
    panelEl().appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const pr = panelEl().getBoundingClientRect();
    pop.style.top = r.bottom - pr.top + 6 + "px";
    pop.style.right = Math.max(8, pr.right - r.right) + "px";
    pop.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    setTimeout(() => document.addEventListener("pointerdown", () => pop.remove(), { once: true }), 0);
  }

  async function pickDbFile() {
    const paths = await ctx.api.pickFiles();
    if (Array.isArray(paths) && paths.length) {
      const input = dp.dialog.el.querySelector('[data-field="filePath"]');
      if (input) input.value = paths[0];
    }
  }

  /** 刷新数据源：清空缓存并重新加载子树（保持展开态） */
  async function reloadSource(src) {
    const n = dp.nodes.get(src.id);
    if (!n) return;
    n.children = null;
    n.expanded = true;
    dp.schemaCache.clear();
    renderTree();
    await loadSourceChildren(src, n);
  }

  async function reloadGroup(src, grp) {
    grp.children = null;
    grp.expanded = true;
    grp.loading = true;
    renderTree();
    const db = grp.kind === "db" ? grp.name : null;
    const schema = grp.kind === "schema" ? grp.name : null;
    const res = await ctx.api.dbListTables(src.id, db, schema);
    grp.loading = false;
    grp.children = res.ok ? res.tables : [];
    if (!res.ok) ctx.showErrorToast(`加载表失败：${res.error}`);
    renderTree();
  }

  async function installMissingDrivers() {
    for (const d of neededDrivers()) await installDriver(d.id);
  }

  // ---------------------------------------------------------------------------
  // 侧边栏宽度拖拽 / 折叠
  // ---------------------------------------------------------------------------

  function applySideCollapsed() {
    const body = panelEl().querySelector(".dbp-body");
    if (body) body.classList.toggle("side-collapsed", !!dp.sideCollapsed);
  }

  function toggleSide() {
    dp.sideCollapsed = !dp.sideCollapsed;
    try {
      localStorage.setItem("db.sideCollapsed", dp.sideCollapsed ? "1" : "0");
    } catch {
      // 本地存储不可用时不影响本次折叠状态
    }
    applySideCollapsed();
  }

  function bindResizer() {
    panelEl().addEventListener("pointerdown", (e) => {
      const rz = e.target.closest(".dbp-side-resizer");
      if (!rz) return;
      e.preventDefault();
      const side = panelEl().querySelector(".dbp-side");
      const startX = e.clientX;
      const startW = side.getBoundingClientRect().width;
      const onMove = (ev) => {
        const w = Math.min(560, Math.max(200, startW + ev.clientX - startX));
        side.style.width = w + "px";
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
    });
  }

  // ---------------------------------------------------------------------------
  // 对外接口
  // ---------------------------------------------------------------------------

  const api = {
    init, open, openContext, clearContext, closeContext, close, isOpen, focusSearch,
    hasPendingTransactions, finishContext,
    dismissTransientUi: closeCtxMenu,
    updateTabDirty, schemaContext, contextActiveTab, openTableWithFilter, persistView, reveal,
    openJump, sourceReadOnly: (id) => !!(sourceById(id) || {}).readOnly,
  };

  return api;
})();

// app.js 先于此脚本加载并注入上下文，此处完成自初始化
