// 数据库面板 —— 生命周期 / 资源树 / 标签编排 / 数据源对话框 / 驱动安装
// 视图：db-panel-views.js · 网格：db-panel-grid.js · 控制台：db-panel-console.js · AI：db-panel-ai.js
"use strict";

/* global escapeHtml, DbViews, DbGrid, DbConsole, DbAi */

window.DbPanel = (() => {
  let ctx = null; // app.js 注入：{ api, state, els, toast, confirmDialog, showErrorToast }

  const dp = {
    open: false,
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
    ctxId: null, // 当前上下文（= 工作区标签 id）；多数据库标签各自持有视图状态
  };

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

  const SCHEMA_CACHE_TTL = 5 * 60 * 1000;
  const AI_MAX_TABLES = 12;
  const AI_SCHEMA_CHAR_LIMIT = 3200;

  // ---------------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    ctx.els.btnDb.addEventListener("click", () => {
      // 标签页模式：交给标签管理器开/关数据库标签
      if (window.WorkspaceTabs) return WorkspaceTabs.togglePanel("db");
      dp.open ? close() : open();
    });
    ctx.api.onDbDriverProgress(onDriverProgress);
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "D" || e.key === "d")) {
        e.preventDefault();
        if (window.WorkspaceTabs) return WorkspaceTabs.togglePanel("db");
        dp.open ? close() : open();
      } else if (e.key === "Escape" && dp.open && !document.querySelector(".modal-overlay:not(.hidden)")) {
        // 标签页模式：数据库标签不是当前标签时不响应
        if (window.WorkspaceTabs && !WorkspaceTabs.isActive("db")) return;
        if (dp.ctxMenu) return closeCtxMenu();
        if (dp.dialog) return closeDialog();
        requestClose();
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

  /** 标签页模式入口：切换到指定标签的视图上下文（同标签重激活 = 同步数据源列表） */
  function openContext(id) {
    if (dp.open && dp.ctxId === id) return refreshSources();
    if (dp.open && dp.ctxId != null) dbCtxStore.set(dp.ctxId, snapshotView());
    closeDialog();
    closeCtxMenu();
    applyView(dbCtxStore.get(id));
    dp.ctxId = id;
    dp.open = true;
    panelEl().classList.remove("hidden");
    panelEl().innerHTML = DbViews.shell();
    const filterInput = panelEl().querySelector(".dbp-tree-filter");
    if (filterInput) filterInput.value = dp.filter;
    renderTree();
    renderTabs();
    renderContent();
    refreshSources();
  }

  /** 标签关闭：丢弃该标签的视图快照；若是当前展示的上下文则收起面板 */
  function closeContext(id) {
    dbCtxStore.delete(id);
    if (dp.ctxId !== id) return;
    dp.open = false;
    closeDialog();
    closeCtxMenu();
    panelEl().classList.add("hidden");
  }

  /** 工作区标签标题（PyCharm 逻辑）：该上下文活动的内页（SQL 控制台 / 表），无内页返回 null */
  function contextActiveTab(id) {
    const view = dp.ctxId === id ? dp : dbCtxStore.get(id);
    if (!view || !view.tabs) return null;
    return view.tabs.find((t) => t.id === view.activeTab) || null;
  }

  function close(opts) {
    dp.open = false;
    closeDialog();
    closeCtxMenu();
    panelEl().classList.add("hidden");
    if (!opts || opts.focusInput !== false) ctx.els.input.focus();
  }

  /** 面板内的关闭入口：标签页模式下由标签管理器关掉当前数据库标签 */
  function requestClose() {
    if (window.WorkspaceTabs) return WorkspaceTabs.closeTab(dp.ctxId || "db");
    close();
  }

  // ---------------------------------------------------------------------------
  // 数据源列表
  // ---------------------------------------------------------------------------

  async function refreshSources() {
    const res = await ctx.api.dbListSources();
    if (!res.ok) return ctx.showErrorToast(`加载数据源失败：${res.error}`);
    dp.sources = res.sources;
    dp.drivers = res.drivers;
    for (const s of dp.sources) {
      if (!dp.nodes.has(s.id)) dp.nodes.set(s.id, { expanded: false, loading: false, children: null });
    }
    renderTree();
    if (!dp.tabs.length) renderContent();
  }

  function sourceById(id) {
    return dp.sources.find((s) => s.id === id);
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
      return `<div class="dbt-hint">${DbViews.icon("db")}<p>还没有数据源</p><p class="dbt-hint-sub">点击上方「＋ 数据源」连接 MySQL / PostgreSQL / SQLite，或创建一个内置沙箱</p></div>`;
    }
    return dp.sources.map((s) => sourceTreeHtml(s, 0)).join("");
  }

  function sourceTreeHtml(src, depth) {
    const node = dp.nodes.get(src.id) || { expanded: false };
    let html = DbViews.sourceNode(src, node, depth);
    if (!node.expanded) return html;
    if (node.loading) return html + DbViews.emptyNode(depth + 1, "连接中…");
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
    let html = DbViews.treeNode({
      kind: grp.kind, depth, label: grp.name, expanded: grp.expanded, loading: grp.loading,
      iconName: grp.kind === "schema" ? "schema" : "db",
      attrs: `data-kind="${grp.kind}" data-source="${src.id}" data-grp="${escapeHtml(grp.name)}"`,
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
            (c) => `<div class="dbt-node dbt-column" style="--depth:${depth + 1}" title="${escapeHtml(c.type)}${c.comment ? " — " + escapeHtml(c.comment) : ""}">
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
        <button class="dbt-act" data-action="open-table" title="查看数据">${DbViews.icon("table")}</button>
        <button class="dbt-act" data-action="table-ddl" title="DDL">${DbViews.icon("ddl")}</button>
      </span>
    </div>${cols}`;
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
    const missing = dp.drivers.filter((d) => !d.installed && !d.builtin);
    foot.innerHTML = missing.length
      ? `<button class="db-side-driver warn" data-action="install-driver-foot">${DbViews.icon("warn")}<span>${missing.length} 个驱动未安装，点击安装</span></button>`
      : `<span class="db-side-driver ok">${DbViews.icon("check")}<span>驱动就绪</span></span>`;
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
    const conn = await ensureConnected(src);
    if (!conn) {
      node.loading = false;
      node.error = "未连接";
      return renderTree();
    }
    const res = await ctx.api.dbListDatabases(src.id);
    node.loading = false;
    if (!res.ok) {
      node.error = res.error;
      if (res.driverMissing) offerDriverInstall(res.driverId);
      return renderTree();
    }
    node.children = buildChildren(src, res.data);
    renderTree();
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
    const res = await ctx.api.dbListTables(src.id, db, schema);
    grp.loading = false;
    grp.children = res.ok ? res.tables : [];
    if (!res.ok) ctx.showErrorToast(`加载表失败：${res.error}`);
    renderTree();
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
    const res = await ctx.api.dbListColumns(src.id, db, schema, table.name);
    table.columns = res.ok ? res.columns : [];
    renderTree();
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
      content.innerHTML = `<div class="dbp-welcome-wrap">${DbViews.welcome(dp.sources, dp.drivers)}</div>`;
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
  }

  async function closeTab(id) {
    const idx = dp.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = dp.tabs[idx];
    if (tab.controller.isDirty && tab.controller.isDirty()) {
      const ok = await ctx.confirmDialog({ title: "关闭标签", message: `「${tab.title}」有待提交更改，关闭将丢弃，确认？`, okText: "关闭", danger: true });
      if (!ok) return;
    }
    if (tab.controller.dispose) tab.controller.dispose();
    dp.tabs.splice(idx, 1);
    if (dp.activeTab === id) dp.activeTab = dp.tabs.length ? dp.tabs[Math.max(0, idx - 1)].id : null;
    renderTabs();
    renderContent();
  }

  function updateTabDirty(tab, dirty) {
    if (tab.dirty === dirty) return;
    tab.dirty = dirty;
    renderTabs();
  }

  async function openTableTab(src, grpName, tableName, kind) {
    const grp = findNode(src.id, grpName);
    const db = grp && grp.kind === "db" ? grpName : null;
    const schema = grp && grp.kind === "schema" ? grpName : null;
    // 同一张表的标签已打开 → 激活复用，不重复开
    const dup = dp.tabs.find(
      (t) => t.kind === "table" && t.sourceId === src.id && t.table === tableName && t.db === db && t.schema === schema
    );
    if (dup) {
      activateTab(dup.id);
      return;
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
    if (src.type === "clickhouse") tab.readonly = true; // OLAP：网格只读
    tab.controller = DbGrid.create({ ctx, panel: api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
  }

  function openConsoleTab(src, grpName) {
    const grp = grpName ? findNode(src.id, grpName) : null;
    const id = `tab-${++dp.tabSeq}`;
    // MySQL 未指定库时：用树上第一个已加载的库兜底，保证补全有上下文
    let db = grp && grp.kind === "db" ? grp.name : src.database || null;
    if (!db && src.type === "mysql") {
      const first = visibleGroups(src, dp.nodes.get(src.id))[0];
      if (first && first.kind === "db") db = first.name;
    }
    if (!db && src.type === "clickhouse") db = "default";
    // Oracle 的对象定位按 schema（= 用户名，大写）
    let schema = grp && grp.kind === "schema" ? grp.name : null;
    if (!schema && (src.type === "postgres" || src.type === "pglite")) schema = "public";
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
    tab.controller = DbConsole.create({ ctx, panel: api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    renderTabs();
    renderContent();
  }

  // ---------------------------------------------------------------------------
  // AI 上下文：把表结构压成紧凑文本
  // ---------------------------------------------------------------------------

  async function schemaContext(tab) {
    const key = `${tab.sourceId}|${tab.db}|${tab.schema}`;
    let cache = dp.schemaCache.get(key);
    if (!cache || Date.now() - cache.at > SCHEMA_CACHE_TTL) {
      const res = await ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema);
      cache = { tables: res.ok ? res.tables : [], at: Date.now(), columns: new Map() };
      dp.schemaCache.set(key, cache);
    }
    const tables = cache.tables.slice(0, 40);
    // 焦点表优先取列
    const prioritized = [...tables].sort((a, b) => (a.name === tab.table ? -1 : b.name === tab.table ? 1 : 0));
    const withCols = prioritized.slice(0, AI_MAX_TABLES);
    await Promise.all(
      withCols.map(async (t) => {
        if (cache.columns.has(t.name)) return;
        const r = await ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, t.name);
        cache.columns.set(t.name, r.ok ? r.columns : []);
      })
    );
    const lines = [];
    let size = 0;
    for (const t of tables) {
      const cols = cache.columns.get(t.name);
      const line = cols
        ? `${t.name}(${cols.map((c) => `${c.name} ${c.type}${c.isPk ? " PK" : ""}`).join(", ")})${t.comment ? " -- " + t.comment : ""}`
        : `-- 表 ${t.name}${t.comment ? "：" + t.comment : ""}`;
      if (size + line.length > AI_SCHEMA_CHAR_LIMIT) break;
      lines.push(line);
      size += line.length;
    }
    return lines.join("\n");
  }

  // ---------------------------------------------------------------------------
  // 数据源对话框
  // ---------------------------------------------------------------------------

  function openSourceDialog(source) {
    closeDialog();
    const el = document.createElement("div");
    el.className = "db-dialog-overlay";
    el.innerHTML = DbViews.sourceDialog(source, dp.drivers);
    panelEl().appendChild(el);
    dp.dialog = { type: "source", source, el };
    const nameInput = el.querySelector('[data-field="name"]');
    if (nameInput) nameInput.focus();
  }

  function closeDialog() {
    if (dp.dialog) {
      dp.dialog.el.remove();
      dp.dialog = null;
    }
  }

  // ---------------------------------------------------------------------------
  // 库/schema 可见性选择器（激活子集，性能与排版）
  // ---------------------------------------------------------------------------

  /** 开/关选择器弹层；anchor 为 scope 行元素 */
  function toggleGroupPicker(src, anchor) {
    if (dp.dialog && dp.dialog.type === "groups" && dp.dialog.source.id === src.id) return closeDialog();
    closeDialog();
    const node = dp.nodes.get(src.id);
    if (!node || !node.children) return;
    const el = document.createElement("div");
    el.className = "db-pop db-scope-pop";
    el.innerHTML = DbViews.groupPicker(src, node);
    panelEl().appendChild(el);
    dp.dialog = { type: "groups", source: src, el };
    positionGroupPicker(anchor, el);
    el.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    el.addEventListener("change", onGroupPickerChange);
    el.addEventListener("click", onGroupPickerClick);
    setTimeout(() => document.addEventListener("pointerdown", () => closeDialog(), { once: true }), 0);
  }

  function positionGroupPicker(anchor, el) {
    const r = anchor.getBoundingClientRect();
    const pr = panelEl().getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const maxTop = Math.max(8, pr.height - er.height - 8);
    const maxLeft = Math.max(8, pr.width - er.width - 8);
    el.style.top = Math.max(8, Math.min(r.bottom - pr.top + 4, maxTop)) + "px";
    el.style.left = Math.max(8, Math.min(r.left - pr.left, maxLeft)) + "px";
  }

  function filterGroupPicker(value) {
    if (!dp.dialog || dp.dialog.type !== "groups") return;
    const needle = String(value || "").trim().toLowerCase();
    let visible = 0;
    for (const input of dp.dialog.el.querySelectorAll("input[data-grp-name]")) {
      const row = input.closest(".db-pop-check");
      const matches = !needle || String(input.dataset.grpName || "").toLowerCase().includes(needle);
      if (row) row.hidden = !matches;
      if (matches) visible++;
    }
    const empty = dp.dialog.el.querySelector(".db-scope-empty");
    if (empty) empty.hidden = visible > 0;
  }

  function onGroupPickerChange(e) {
    const input = e.target.closest("input[data-grp-name]");
    if (!input || !dp.dialog) return;
    const src = dp.dialog.source;
    const node = dp.nodes.get(src.id);
    const all = (node && node.children ? node.children : []).map((g) => g.name);
    const selected = new Set(Array.isArray(src.activeGroups) ? src.activeGroups : all);
    if (input.checked) selected.add(input.dataset.grpName);
    else selected.delete(input.dataset.grpName);
    applyGroupSelection(src, all, selected);
  }

  function onGroupPickerClick(e) {
    const btn = e.target.closest("[data-scope]");
    if (!btn || !dp.dialog) return;
    const src = dp.dialog.source;
    const node = dp.nodes.get(src.id);
    const all = (node && node.children ? node.children : []).map((g) => g.name);
    applyGroupSelection(src, all, btn.dataset.scope === "all" ? new Set(all) : new Set());
    syncGroupPickerChecks(src);
  }

  function syncGroupPickerChecks(src) {
    const active = Array.isArray(src.activeGroups) ? new Set(src.activeGroups) : null;
    for (const input of dp.dialog.el.querySelectorAll("input[data-grp-name]")) {
      input.checked = active ? active.has(input.dataset.grpName) : true;
    }
  }

  /** 提交选择：全选 → 存 null（后续新增库自动可见）；子集/空集 → 存数组。乐观渲染 + 持久化 */
  async function applyGroupSelection(src, all, selected) {
    src.activeGroups = selected.size >= all.length ? null : all.filter((n) => selected.has(n));
    renderTree();
    const res = await ctx.api.dbSetActiveGroups(src.id, src.activeGroups);
    if (!res.ok) {
      ctx.showErrorToast(`保存库/schema 选择失败：${res.error}`);
      refreshSources(); // 回滚到持久化状态
    }
  }

  function dialogSourcePayload() {
    const d = dp.dialog;
    if (!d) return null;
    const base = { ...d.source };
    for (const input of d.el.querySelectorAll("[data-field]")) {
      const field = input.dataset.field;
      const value = input.type === "checkbox" ? input.checked : input.value;
      if (field.startsWith("ssh.")) {
        base.ssh = base.ssh || {};
        base.ssh[field.slice(4)] = field === "ssh.port" ? Number(value) : value;
      } else if (field === "port") {
        base.port = Number(value);
      } else if (field === "password") {
        if (value) base.password = value; // 留空 = 不变
      } else if (field === "savePassword") {
        base.savePassword = value;
        if (!value) base.password = ""; // 取消保存 → 清除
      } else {
        base[field] = value;
      }
    }
    if (base.ssh) base.ssh.enabled = !!base.ssh.enabled;
    return base;
  }

  async function saveSourceFromDialog() {
    const payload = dialogSourcePayload();
    if (!payload) return;
    if (!payload.name || !payload.name.trim()) return ctx.toast("请填写名称", "warning");
    if (payload.type === "sqlite" && !payload.filePath) return ctx.toast("请选择 SQLite 文件", "warning");
    const res = await ctx.api.dbSaveSource(payload, payload.id);
    if (!res.ok) return ctx.showErrorToast(`保存失败：${res.error}`);
    closeDialog();
    ctx.toast("数据源已保存", "info", 1800);
    refreshSources();
    // 新数据源自动展开连接
    if (res.source && !dp.nodes.get(res.source.id)) {
      dp.nodes.set(res.source.id, { expanded: false, loading: false, children: null });
    }
    if (res.source) {
      const src = sourceById(res.source.id);
      if (src && src.type !== "sqlite") toggleSourceNode(src);
    }
  }

  async function testConnectionInDialog() {
    const payload = dialogSourcePayload();
    const resultEl = dp.dialog.el.querySelector(".db-test-result");
    resultEl.hidden = false;
    resultEl.innerHTML = `<span class="db-mini-spinner"></span><span>连接中…</span>`;
    const res = await ctx.api.dbTestConnection(payload);
    if (res.ok) {
      resultEl.className = "db-test-result ok";
      resultEl.innerHTML = `${DbViews.icon("check")}<span>连接成功 · ${escapeHtml(res.serverVersion || "")} · ${res.latencyMs} ms</span>`;
    } else if (res.driverMissing) {
      resultEl.className = "db-test-result err";
      resultEl.innerHTML = `${DbViews.icon("warn")}<span>驱动未安装</span>
        <button class="db-btn sm accent" data-action="install-driver" data-driver="${res.driverId}">一键安装</button>`;
    } else {
      resultEl.className = "db-test-result err";
      resultEl.innerHTML = `${DbViews.icon("warn")}<span>${escapeHtml(res.error)}</span>`;
    }
  }

  // ---------------------------------------------------------------------------
  // 驱动安装
  // ---------------------------------------------------------------------------

  const driverInstalls = new Map(); // driverId -> { lines: [], opId, resolve }

  async function offerDriverInstall(driverId) {
    const driver = dp.drivers.find((d) => d.id === driverId);
    const ok = await ctx.confirmDialog({
      title: "安装数据库驱动",
      message: `${driver ? driver.label : driverId} 驱动未安装。一键安装（npm，约几十秒）？`,
      okText: "安装",
    });
    if (!ok) return false;
    return installDriver(driverId);
  }

  const DRIVER_UI_TIMEOUT_MS = 6 * 60 * 1000;

  function installDriver(driverId) {
    if (driverInstalls.has(driverId)) return driverInstalls.get(driverId).promise;
    const opId = `drv-${Date.now()}`;
    let resolveRef;
    const promise = new Promise((resolve) => (resolveRef = resolve));
    const inst = { lines: [], opId, resolve: resolveRef, promise, timer: null };
    driverInstalls.set(driverId, inst);
    showDriverProgress(driverId);
    // UI 级兜底超时：主进程异常未回包时也不能让安装状态卡死
    inst.timer = setTimeout(() => finishInstall(driverId, { ok: false, error: "安装超时" }), DRIVER_UI_TIMEOUT_MS);
    ctx.api.dbInstallDriver(driverId, opId).then((res) => finishInstall(driverId, res));
    return promise;
  }

  function finishInstall(driverId, res) {
    const inst = driverInstalls.get(driverId);
    if (!inst) return;
    clearTimeout(inst.timer);
    inst.phase = res && res.ok ? "done" : "error";
    if (!res || !res.ok) inst.lines.push((res && res.error) || "未知错误");
    showDriverProgress(driverId);
    setTimeout(async () => {
      driverInstalls.delete(driverId);
      if (!driverInstalls.size) {
        const holder = document.getElementById("db-driver-holder");
        if (holder) holder.remove();
      }
      const lst = await ctx.api.dbDriverStatus();
      if (lst.ok) {
        dp.drivers = lst.drivers;
        renderSideFoot();
      }
      inst.resolve(!!(res && res.ok));
    }, 1200);
  }

  function onDriverProgress(msg) {
    for (const [driverId, inst] of driverInstalls) {
      if (inst.opId !== msg.opId) continue;
      if (msg.line) inst.lines.push(msg.line);
      if (msg.phase) inst.phase = msg.phase;
      showDriverProgress(driverId);
    }
  }

  function showDriverProgress(driverId) {
    const inst = driverInstalls.get(driverId);
    if (!inst) return;
    const driver = dp.drivers.find((d) => d.id === driverId);
    let holder = document.getElementById("db-driver-holder");
    if (!holder) {
      holder = document.createElement("div");
      holder.id = "db-driver-holder";
      panelEl().appendChild(holder);
    }
    holder.innerHTML = DbViews.driverProgress(
      `安装 ${driver ? driver.label : driverId} 驱动`,
      inst.lines,
      inst.phase || "log"
    );
    if (driverInstalls.size === 0) holder.remove();
    const log = holder.querySelector(".db-driver-log");
    if (log) log.scrollTop = log.scrollHeight;
  }

  // ---------------------------------------------------------------------------
  // 右键菜单
  // ---------------------------------------------------------------------------

  function onPanelContextMenu(e) {
    const node = e.target.closest(".dbt-node");
    if (!node) return;
    e.preventDefault();
    const src = sourceById(node.dataset.source);
    if (!src) return;
    const items = [];
    if (node.dataset.kind === "source") {
      items.push(
        { id: "connect", label: src.runtime && src.runtime.connected ? "断开连接" : "连接", icon: "plug" },
        { id: "console", label: "SQL 控制台", icon: "console" },
        { id: "refresh", label: "刷新", icon: "refresh" },
        "-",
        { id: "edit", label: "编辑数据源", icon: "edit" },
        { id: "delete", label: "删除数据源", icon: "trash", danger: true }
      );
    } else if (node.dataset.kind === "table") {
      items.push(
        { id: "open", label: "查看数据", icon: "table" },
        { id: "ddl", label: "查看 DDL", icon: "ddl" },
        { id: "copy-name", label: "复制表名", icon: "copy" }
      );
    } else if (node.dataset.kind === "db" || node.dataset.kind === "schema") {
      items.push(
        { id: "console", label: "在此打开 SQL 控制台", icon: "console" },
        { id: "refresh-grp", label: "刷新表列表", icon: "refresh" }
      );
    }
    if (!items.length) return;
    dp.ctxMenu = { node, src, items };
    renderCtxMenu(e.clientX, e.clientY);
  }

  function renderCtxMenu(x, y) {
    closeCtxMenu(true);
    const menu = document.createElement("div");
    menu.className = "db-ctx-wrap";
    menu.innerHTML = DbViews.contextMenu(dp.ctxMenu.items);
    document.body.appendChild(menu);
    const rect = menu.firstElementChild.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
    menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
    dp.ctxMenu.el = menu;
    menu.addEventListener("click", onCtxMenuClick);
  }

  function closeCtxMenu(keepState) {
    if (dp.ctxMenu && dp.ctxMenu.el) dp.ctxMenu.el.remove();
    if (!keepState) dp.ctxMenu = null;
  }

  async function onCtxMenuClick(e) {
    const btn = e.target.closest("[data-ctx]");
    if (!btn) return;
    const { node, src } = dp.ctxMenu;
    const id = btn.dataset.ctx;
    closeCtxMenu();
    const grpName = node.dataset.grp;
    const tableName = node.dataset.table;
    const grp = grpName ? findNode(src.id, grpName) : null;
    switch (id) {
      case "connect":
        if (src.runtime && src.runtime.connected) {
          await ctx.api.dbDisconnect(src.id);
          src.runtime = { connected: false };
          const n = dp.nodes.get(src.id);
          if (n) n.children = null;
          renderTree();
        } else {
          toggleSourceNode(src);
        }
        break;
      case "console": openConsoleTab(src, grpName); break;
      case "refresh": {
        reloadSource(src);
        break;
      }
      case "refresh-grp":
        if (grp) reloadGroup(src, grp);
        break;
      case "edit": openSourceDialog(src); break;
      case "delete": deleteSource(src); break;
      case "open": openTableTab(src, grpName, tableName, "table"); break;
      case "ddl": showTableDdl(src, grp, tableName); break;
      case "copy-name": navigator.clipboard.writeText(tableName); ctx.toast("已复制", "info", 1200); break;
    }
  }

  async function deleteSource(src) {
    const ok = await ctx.confirmDialog({
      title: "删除数据源",
      message: `删除「${src.name}」？${src.type === "pglite" ? "沙箱数据将一并清空。" : "仅删除连接配置，不影响远端数据。"}`,
      okText: "删除",
      danger: true,
    });
    if (!ok) return;
    await ctx.api.dbDeleteSource(src.id);
    dp.nodes.delete(src.id);
    dp.tabs = dp.tabs.filter((t) => t.sourceId !== src.id);
    if (!dp.tabs.some((t) => t.id === dp.activeTab)) dp.activeTab = dp.tabs.length ? dp.tabs[0].id : null;
    refreshSources();
    renderTabs();
    renderContent();
  }

  async function showTableDdl(src, grp, tableName) {
    const db = grp && grp.kind === "db" ? grp.name : null;
    const schema = grp && grp.kind === "schema" ? grp.name : null;
    const res = await ctx.api.dbDdl(src.id, { db, schema, table: tableName });
    if (!res.ok) return ctx.showErrorToast(`获取 DDL 失败：${res.error}`);
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "console", sourceId: src.id, dialect: src.type, db, schema,
      title: `${tableName} DDL`, tooltip: `DDL — ${src.name}`,
    };
    tab.controller = DbConsole.create({ ctx, panel: api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    tab.controller.el.querySelector(".dbc-input").value = res.ddl + "\n";
    tab.controller.el.querySelector(".dbc-input").dispatchEvent(new Event("input", { bubbles: true }));
    renderTabs();
    renderContent();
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
        openSourceDialog({ type: act.dataset.type, port: { mysql: 3306, postgres: 5432, oracle: 1521, clickhouse: 8123 }[act.dataset.type] });
        break;
      case "new-console":
        if (src) return openConsoleTab(src, nodeEl && nodeEl.dataset.grp);
        if (dp.selectedSourceId) {
          const s = sourceById(dp.selectedSourceId);
          if (s) return openConsoleTab(s, null);
        }
        ctx.toast("先在左侧选中一个数据源", "warning", 2200);
        break;
      case "refresh-sources": refreshSources(); break;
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
    pop.innerHTML = `<div class="db-pop-title">新建数据源</div>` + Object.entries(DbViews.TYPE_META)
      .map(([type, m]) => {
        const drv = driverMap[DbViews.driverKeyFor(type)];
        const need = drv && !drv.installed;
        return `<button class="db-newsrc-item" data-action="new-source-of" data-type="${type}">
          ${DbViews.typeBadge(type)}
          <span class="db-newsrc-label">${escapeHtml(m.label)}</span>
          <span class="db-newsrc-hint">${escapeHtml(m.hint)}</span>
          ${need ? '<span class="db-pill warn">需装驱动</span>' : ""}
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
    for (const d of dp.drivers) {
      if (!d.installed && !d.builtin) await installDriver(d.id);
    }
  }

  // ---------------------------------------------------------------------------
  // 侧边栏宽度拖拽
  // ---------------------------------------------------------------------------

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
    init, open, openContext, closeContext, close, isOpen, focusSearch,
    updateTabDirty, schemaContext, contextActiveTab,
  };

  return api;
})();

// app.js 先于此脚本加载并注入上下文，此处完成自初始化
if (window.__dbPanelCtx) window.DbPanel.init(window.__dbPanelCtx);
