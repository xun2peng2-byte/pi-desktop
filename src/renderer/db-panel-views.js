// 数据库面板 —— HTML 构建（纯视图，无状态；交互在 db-panel*.js 经 data-action 分发）
"use strict";

/* global escapeHtml */

window.DbViews = (() => {
  const e = escapeHtml; // 全局 escapeHtml 已处理 null / 非字符串

  // ---------------------------------------------------------------------------
  // 图标
  // ---------------------------------------------------------------------------

  const ICONS = {
    plus: '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>',
    download: '<svg viewBox="0 0 16 16"><path d="M8 2.5v8M4.8 7.4L8 10.6l3.2-3.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 13.2h10" stroke-linecap="round"/></svg>',
    minus: '<svg viewBox="0 0 16 16"><path d="M3.5 8h9" stroke-linecap="round"/></svg>',
    close: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>',
    refresh: '<svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2.2v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    db: '<svg viewBox="0 0 16 16"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.2"/><path d="M2.6 3.6v8.8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V3.6"/><path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2"/></svg>',
    table: '<svg viewBox="0 0 16 16"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6"/><path d="M2.2 6.2h11.6M6 6.2v7"/></svg>',
    view: '<svg viewBox="0 0 16 16"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/></svg>',
    column: '<svg viewBox="0 0 16 16"><path d="M3 3.5h10M3 8h10M3 12.5h6" stroke-linecap="round"/></svg>',
    pk: '<svg viewBox="0 0 16 16"><circle cx="5.5" cy="8" r="2.8"/><path d="M8.3 8h5.2M11.5 8v2.4" stroke-linecap="round"/></svg>',
    schema: '<svg viewBox="0 0 16 16"><path d="M8 2.2v3.6M8 5.8L3.5 9M8 5.8l4.5 3.2" stroke-linecap="round"/><circle cx="8" cy="3.4" r="1.4"/><circle cx="3" cy="10.5" r="1.4"/><circle cx="13" cy="10.5" r="1.4"/></svg>',
    play: '<svg viewBox="0 0 16 16"><path d="M4.5 3.2v9.6l8-4.8-8-4.8z" stroke-linejoin="round"/></svg>',
    playSel: '<svg viewBox="0 0 16 16"><path d="M5 2.6v8l6.8-4L5 2.6z" stroke-linejoin="round"/><path d="M3 13.4h10" stroke-linecap="round"/></svg>',
    spark: '<svg viewBox="0 0 16 16"><path d="M8 1.8l1.5 3.9 3.9 1.5-3.9 1.5L8 12.6l-1.5-3.9-3.9-1.5 3.9-1.5L8 1.8z" stroke-linejoin="round"/></svg>',
    history: '<svg viewBox="0 0 16 16"><path d="M2.8 8a5.2 5.2 0 115.2 5.2c-1.5 0-2.8-.6-3.8-1.6M2.8 8V5.4M2.8 8h2.4M8 5.4V8l2 1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    export: '<svg viewBox="0 0 16 16"><path d="M8 10V2.5M5 5.5L8 2.5l3 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 9.5v3a1.5 1.5 0 001.5 1.5h7a1.5 1.5 0 001.5-1.5v-3" stroke-linecap="round"/></svg>',
    importRow: '<svg viewBox="0 0 16 16"><path d="M8 2.5v7M5 6.5L8 9.5l3-3" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.5 11.5v1A1.5 1.5 0 004 14h8a1.5 1.5 0 001.5-1.5v-1" stroke-linecap="round"/></svg>',
    check: '<svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 4.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    revert: '<svg viewBox="0 0 16 16"><path d="M3 7a5.5 5.5 0 109.4-3.6M3 2.6V7h4.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    console: '<svg viewBox="0 0 16 16"><rect x="2" y="2.6" width="12" height="10.8" rx="1.8"/><path d="M5 6.5l2.4 2-2.4 2M8 10.8h3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    filter: '<svg viewBox="0 0 16 16"><path d="M2.5 4h11l-4 4.8v3.4l-3 1.6v-5L2.5 4z" stroke-linejoin="round"/></svg>',
    sort: '<svg viewBox="0 0 16 16"><path d="M6 3.5v9M6 12.5l-2.4-2.4M6 12.5l2.4-2.4M10 12.5v-9M10 3.5L7.6 5.9M10 3.5l2.4 2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    eye: '<svg viewBox="0 0 16 16"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/></svg>',
    gear: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="1.8"/><path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1" stroke-linecap="round"/></svg>',
    ddl: '<svg viewBox="0 0 16 16"><path d="M5.5 4.5L2.8 8l2.7 3.5M10.5 4.5L13.2 8l-2.7 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    explain: '<svg viewBox="0 0 16 16"><path d="M8 14.5v-4M8 10.5c-2.8 0-4.5-1.6-4.5-4.5v-2.5M8 10.5c2.8 0 4.5-1.6 4.5-4.5V3.5M8 6V2" stroke-linecap="round"/></svg>',
    format: '<svg viewBox="0 0 16 16"><path d="M3 4h10M3 7.5h7M3 11h10M3 14h4" stroke-linecap="round"/></svg>',
    folder: '<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.4 1.8H12.5A1.5 1.5 0 0114 6.3v5.2a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg>',
    edit: '<svg viewBox="0 0 16 16"><path d="M9.8 3.4l2.8 2.8L5.8 13H3v-2.8l6.8-6.8zM8.8 4.4l2.8 2.8" stroke-linejoin="round"/></svg>',
    trash: '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4V3a1 1 0 011-1h1a1 1 0 011 1v1M4.5 4.5l.5 8a1.5 1.5 0 001.5 1.5h3a1.5 1.5 0 001.5-1.5l.5-8" stroke-linecap="round"/></svg>',
    plug: '<svg viewBox="0 0 16 16"><path d="M6 2.5V6M10 2.5V6M4.5 6h7v2a3.5 3.5 0 01-7 0V6zM8 11.5v2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    search: '<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>',
    warn: '<svg viewBox="0 0 16 16"><path d="M8 2.2L14.5 13.5H1.5L8 2.2z" stroke-linejoin="round"/><path d="M8 6.5v3.2" stroke-linecap="round"/><circle cx="8" cy="11.6" r="0.7" fill="currentColor" stroke="none"/></svg>',
    copy: '<svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.4a1.6 1.6 0 00-1.6-1.6H4.1a1.6 1.6 0 00-1.6 1.6v8.8a1.6 1.6 0 001.6 1.6h.4"/></svg>',
    null: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M4.2 11.8L11.8 4.2" stroke-linecap="round"/></svg>',
    first: '<svg viewBox="0 0 16 16"><path d="M11 4.5L7 8l4 3.5M4.5 3.5v9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    last: '<svg viewBox="0 0 16 16"><path d="M5 4.5L9 8l-4 3.5M11.5 3.5v9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    collapse: '<svg viewBox="0 0 16 16"><path d="M10 4.5L6 8l4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    expand: '<svg viewBox="0 0 16 16"><path d="M6 4.5l4 3.5-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    record: '<svg viewBox="0 0 16 16"><rect x="2.2" y="2.4" width="11.6" height="11.2" rx="1.8"/><path d="M4.8 5.6h2.4M8.8 5.6h2.4M4.8 8h2.4M8.8 8h2.4M4.8 10.4h2.4M8.8 10.4h2.4" stroke-linecap="round"/></svg>',
    er: '<svg viewBox="0 0 16 16"><rect x="1.8" y="2.2" width="5" height="4.2" rx="1"/><rect x="9.2" y="9.6" width="5" height="4.2" rx="1"/><path d="M6.8 4.3h2.2a1.4 1.4 0 011.4 1.4v3.9" stroke-linecap="round"/></svg>',
    compare: '<svg viewBox="0 0 16 16"><path d="M5.5 2.5v11M10.5 2.5v11" stroke-linecap="round"/><path d="M2 5.5h3.5M10.5 10.5H14M7.5 6.5l1.8 1.5-1.8 1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    link: '<svg viewBox="0 0 16 16"><path d="M6.8 9.2l2.4-2.4M7.4 4.8l1-1a2.6 2.6 0 013.7 3.7l-1 1M8.6 11.2l-1 1a2.6 2.6 0 01-3.7-3.7l1-1" stroke-linecap="round"/></svg>',
    jump: '<svg viewBox="0 0 16 16"><path d="M6 3.5h6.5V10M12.2 3.8L4 12" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    index: '<svg viewBox="0 0 16 16"><path d="M4 3v10M4 13l-2-2M4 13l2-2M8.5 4h5M8.5 8h3.8M8.5 12h2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    help: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.8"/><path d="M6.4 6.4a1.7 1.7 0 113 1.1c-.6.5-1.4.9-1.4 1.8" stroke-linecap="round"/><circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none"/></svg>',
    prev: '<svg viewBox="0 0 16 16"><path d="M4.5 10l3.5-3.5 3.5 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    next: '<svg viewBox="0 0 16 16"><path d="M4.5 6l3.5 3.5 3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function icon(name, cls) {
    return `<span class="db-ic${cls ? " " + cls : ""}">${ICONS[name] || ""}</span>`;
  }

  const TYPE_META = {
    mysql: { label: "MySQL / MariaDB", hint: "3306", glyph: "My", color: "#00758f" },
    postgres: { label: "PostgreSQL", hint: "5432", glyph: "Pg", color: "#336791" },
    mssql: { label: "SQL Server", hint: "1433", glyph: "Ms", color: "#cc2927" },
    oracle: { label: "Oracle", hint: "1521", glyph: "Or", color: "#c74634" },
    clickhouse: { label: "ClickHouse", hint: "8123 · 只读 OLAP", glyph: "Ch", color: "#c9a227" },
    sqlite: { label: "SQLite", hint: "本地文件", glyph: "Li", color: "#0f80cc" },
    pglite: { label: "PGlite 沙箱", hint: "本地沙箱", glyph: "πg", color: "#8e6cc9" },
  };

  function typeBadge(type, size) {
    const m = TYPE_META[type] || { glyph: "?", color: "#888", label: type };
    return `<span class="db-type-badge${size ? " " + size : ""}" style="--tbc:${m.color}">${e(m.glyph)}</span>`;
  }

  // ---------------------------------------------------------------------------
  // 面板骨架
  // ---------------------------------------------------------------------------

  function shell() {
    return `
    <div class="dbp-top ui-panel-head">
      <div class="dbp-top-left ui-panel-context">
        <span class="ui-panel-title">${icon("db", "dbp-logo")}数据库</span>
      </div>
      <div class="dbp-top-right ui-panel-actions">
        <button class="db-btn dbp-agent-perm" data-action="agent-permission" data-mode="readonly" data-tip="AI 修改数据库的全局默认权限；可在数据源右键菜单里单独设置">${icon("spark")}<span class="dbp-agent-perm-label">AI 权限：只读</span></button>
        <button class="db-btn" data-action="new-console" data-tip="为当前选中数据源新建 SQL 控制台">${icon("console")}<span>SQL 控制台</span></button>
        <button class="db-btn accent" data-action="new-source">${icon("plus")}<span>数据源</span></button>
        <span class="ui-panel-sep" aria-hidden="true"></span>
        <button class="db-icon-btn" data-action="refresh-sources" data-tip="刷新数据源列表" aria-label="刷新数据源列表">${icon("refresh")}</button>
        <button class="db-icon-btn" data-action="close" data-tip="关闭数据库标签" aria-label="关闭">${icon("close")}</button>
      </div>
    </div>
    <div class="dbp-body">
      <aside class="dbp-side">
        <div class="dbp-side-search">
          ${icon("search")}
          <input class="dbp-tree-filter" type="text" placeholder="搜索表、视图、列…" spellcheck="false" />
          <button class="db-icon-btn sm dbp-side-toggle" data-action="toggle-side" data-tip="折叠侧边栏">${icon("collapse")}</button>
        </div>
        <div class="dbp-tree" id="dbp-tree"></div>
        <div class="dbp-side-foot" id="dbp-side-foot"></div>
      </aside>
      <div class="dbp-side-resizer" data-tip="拖拽调整宽度"></div>
      <button class="dbp-side-expand" data-action="toggle-side" data-tip="展开侧边栏">${icon("expand")}</button>
      <div class="dbp-main">
        <div class="dbp-tabs" id="dbp-tabs"></div>
        <div class="dbp-content" id="dbp-content"></div>
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // 空状态：一句话 + 选类型直接进新建表单（驱动按需安装）
  // ---------------------------------------------------------------------------

  function welcome(sources, drivers, discovered) {
    const found = discoveredList(discovered || []);
    if (sources.length) {
      return `
      <div class="db-welcome ui-empty-state">
        <span class="ui-empty-state-icon">${icon("table")}</span>
        <div class="ui-empty-state-title">选择一个数据源开始</div>
        <div class="ui-empty-state-desc">双击左侧的表查看数据；${e(PiPlatform.shortcutText("Ctrl+Enter"))} 在 SQL 控制台运行当前语句，也可以让 pi 用自然语言写 SQL。</div>
        <div class="ui-empty-state-actions"><button class="btn btn-send" data-action="new-console">${icon("console")}<span>打开 SQL 控制台</span></button></div>
        ${found}
      </div>`;
    }
    const driverMap = {};
    for (const d of drivers) driverMap[d.id] = d;
    return `
    <div class="db-welcome ui-empty-state">
      <span class="ui-empty-state-icon">${icon("db")}</span>
      <div class="ui-empty-state-title">连接一个数据库</div>
      <div class="ui-empty-state-desc">${found ? "已从项目配置里找到下面的连接，点一下就填好表单；" : "选一个类型直接进入连接表单；"}驱动在第一次连接时自动安装。也可以用 PGlite 沙箱随时试 SQL。</div>
      ${found}
      <div class="db-source-cards">
        ${Object.entries(TYPE_META)
          .map(([type, m]) => sourceCard(type, m, driverMap[driverKeyFor(type)]))
          .join("")}
      </div>
    </div>`;
  }

  /** 项目配置里发现的连接（.env / docker-compose / prisma …）：一键预填「新建数据源」，不会自动保存 */
  function discoveredSummary(c) {
    if (c.type === "sqlite") return c.filePath || "";
    const target = `${c.user ? `${c.user}@` : ""}${c.host}:${c.port}${c.database || c.serviceName ? `/${c.database || c.serviceName}` : ""}`;
    const from = (c.sources || [])[0] || "";
    const more = (c.sources || []).length > 1 ? ` 等 ${c.sources.length} 处` : "";
    return `${target}${from ? ` · ${from}${more}` : ""}`;
  }

  function discoveredList(candidates) {
    if (!candidates.length) return "";
    return `
      <div class="ui-empty-state-list db-discover-list">
        <div class="ui-empty-state-label">在项目配置里发现</div>
        ${candidates.slice(0, 6).map((c) => `
        <button class="ui-choice" type="button" data-action="use-discovered" data-id="${e(c.id)}" data-tip="${e((c.sources || []).join("\n"))}">
          ${typeBadge(c.type)}
          <span class="ui-choice-text"><span class="db-discover-name">${e(c.name)}${c.example ? '<span class="db-pill subtle">示例</span>' : ""}</span><small>${e(discoveredSummary(c))}</small></span>
          <span class="ui-choice-go">填入表单 ›</span>
        </button>`).join("")}
      </div>`;
  }

  /** 驱动未装只是「首次使用前要装一下」，不是故障：用中性样式，避免整屏黄色警告 */
  function driverPill() {
    return `<span class="db-pill subtle" data-tip="首次连接时一键安装驱动">${icon("download")}按需安装</span>`;
  }

  function driverKeyFor(type) {
    return type; // 驱动 id 与数据源类型一一对应
  }

  function sourceCard(type, m, driver) {
    const needInstall = driver && !driver.installed;
    return `
    <button class="db-source-card" data-action="new-source-of" data-type="${type}">
      ${typeBadge(type, "lg")}
      <div class="db-source-card-body">
        <div class="db-source-card-title">${e(m.label)}</div>
        <div class="db-source-card-sub">${e(m.hint)}</div>
        ${needInstall ? driverPill() : ""}
      </div>
    </button>`;
  }

  // ---------------------------------------------------------------------------
  // 资源树
  // ---------------------------------------------------------------------------

  function treeNode({ kind, depth, label, comment, meta, expanded, loading, attrs, iconName, actions, badge, after }) {
    const caret = kind === "column" || kind === "empty"
      ? `<span class="dbt-caret empty"></span>`
      : `<span class="dbt-caret${expanded ? " open" : ""}${loading ? " loading" : ""}" data-action="toggle-node">${loading ? '<span class="db-mini-spinner"></span>' : '<svg viewBox="0 0 16 16"><path d="M6 4.5l4 3.5-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'}</span>`;
    return `
    <div class="dbt-node dbt-${kind}" style="--depth:${depth}" ${attrs || ""}>
      ${caret}
      ${badge || icon(iconName || "table")}
      <span class="dbt-label" data-tip="${e(label)}${comment ? " — " + e(comment) : ""}">${e(label)}</span>
      ${after || ""}
      ${comment ? `<span class="dbt-comment">${e(comment)}</span>` : ""}
      ${meta != null && meta !== "" ? `<span class="dbt-meta">${e(meta)}</span>` : ""}
      ${actions ? `<span class="dbt-actions">${actions}</span>` : ""}
    </div>`;
  }

  /** 模型写权限徽标：只读是默认不显示；单独设为只读（全局放开时）才提示。 */
  function agentBadge(src) {
    if (src.agentOrigin === "fullAccess") return `<span class="dbt-ai-badge full" data-tip="完全权限已开启，高危语句也会直接执行">AI 可写</span>`;
    if (src.agentMode === "full") return `<span class="dbt-ai-badge full" data-tip="AI 可直接修改此数据源（高危语句仍需确认）">AI 可写</span>`;
    if (src.agentMode === "ask") return `<span class="dbt-ai-badge ask" data-tip="AI 修改此数据源前需要你确认">AI 需确认</span>`;
    if (src.agentMode === "readonly" && src.agentOrigin === "source") return `<span class="dbt-ai-badge" data-tip="此数据源单独设为 AI 只读">AI 只读</span>`;
    return "";
  }

  function sourceNode(src, node, depth) {
    const rt = src.runtime || {};
    const dot = rt.connected ? "ok" : rt.status === "error" ? "err" : "idle";
    const actions = [
      rt.connected
        ? `<button class="dbt-act" data-action="disconnect-source" data-tip="断开">${icon("close")}</button>`
        : `<button class="dbt-act" data-action="connect-source" data-tip="连接">${icon("plug")}</button>`,
      `<button class="dbt-act" data-action="edit-source" data-tip="编辑">${icon("edit")}</button>`,
      `<button class="dbt-act" data-action="new-console" data-tip="SQL 控制台">${icon("console")}</button>`,
    ].join("");
    const meta = rt.connected && src.runtime.serverVersion ? src.runtime.serverVersion.split(" ")[0] : TYPE_META[src.type] ? TYPE_META[src.type].hint : "";
    return treeNode({
      kind: "source", depth, label: src.name, comment: "",
      meta, expanded: node.expanded, loading: node.loading,
      attrs: `data-kind="source" data-source="${e(src.id)}"`,
      badge: `<span class="dbt-src-badge">${typeBadge(src.type)}<span class="db-conn-dot ${dot}"></span></span>`,
      after: agentBadge(src),
      actions,
    });
  }

  function emptyNode(depth, text) {
    return `<div class="dbt-node dbt-empty" style="--depth:${depth}"><span class="dbt-caret empty"></span><span class="dbt-comment">${e(text)}</span></div>`;
  }

  /** 展开数据源/分组时的骨架占位行 */
  function skeletonNodes(depth, count) {
    let html = "";
    for (let i = 0; i < count; i++) {
      html += `<div class="dbt-node dbt-skeleton" style="--depth:${depth + 1}">` +
        `<span class="dbt-caret empty"></span>` +
        `<span class="skeleton-bar" style="width:${30 + ((i * 13) % 35)}%"></span></div>`;
    }
    return html;
  }

  /** 数据源下的「激活库/schema」过滤行：点开选择器勾选可见子集 */
  function scopeRow(src, node) {
    const all = node.children || [];
    const active = Array.isArray(src.activeGroups) ? src.activeGroups : null; // null = 全部显示
    const shown = active ? all.filter((g) => active.includes(g.name)).length : all.length;
    const kindLabel = all[0] && all[0].kind === "schema" ? "Schema" : "库";
    const label = active ? `${kindLabel}：已选 ${shown}/${all.length}` : `${kindLabel}：全部 ${all.length} 个`;
    return `<div class="dbt-node dbt-scope" style="--depth:1" data-kind="scope" data-source="${e(src.id)}" data-tip="选择要在树中显示的${kindLabel}（仅影响显示与加载，不影响连接）">
      <span class="dbt-caret empty"></span>
      ${icon("filter")}
      <span class="dbt-label">${e(label)}</span>
      <span class="dbt-actions">
        <button class="dbt-act" data-action="pick-groups" data-tip="选择显示的${kindLabel}">${icon("edit")}</button>
      </span>
    </div>`;
  }

  /** 库/schema 选择器弹层内容（全选/清空在头部按钮） */
  function groupPicker(src, node) {
    const all = node.children || [];
    const active = Array.isArray(src.activeGroups) ? new Set(src.activeGroups) : null;
    const checked = (name) => (active ? active.has(name) : true);
    const kindLabel = all[0] && all[0].kind === "schema" ? "Schema" : "库";
    const titleKind = kindLabel === "Schema" ? " Schema" : kindLabel;
    const rows = all
      .map(
        (g) => `<label class="db-pop-check" data-tip="${e(g.name)}">
          <input type="checkbox" data-grp-name="${e(g.name)}" ${checked(g.name) ? "checked" : ""} />
          <span>${e(g.name)}</span>
          <span class="db-pop-dim">${g.kind === "schema" ? "schema" : "db"}</span>
        </label>`
      )
      .join("");
    return `<div class="db-pop-title">显示的${titleKind}（未勾选则不在树中加载）</div>
      <div class="db-scope-search">
        ${icon("search")}
        <input class="db-scope-filter" type="text" placeholder="搜索${kindLabel}…" aria-label="搜索${kindLabel}" spellcheck="false" />
      </div>
      <div class="db-scope-tools">
        <button class="db-btn sm" data-scope="all">全选</button>
        <button class="db-btn sm" data-scope="none">清空</button>
      </div>
      <div class="db-scope-list">${rows}<div class="db-scope-empty" hidden>未找到匹配的${kindLabel}</div></div>`;
  }

  // ---------------------------------------------------------------------------
  // 数据源编辑对话框
  // ---------------------------------------------------------------------------

  function sourceDialog(src, drivers) {
    const isNew = !src.id;
    const type = src.type || "mysql";
    const ssh = src.ssh || {};
    const driver = drivers.find((d) => d.id === driverKeyFor(type));
    return `
    <div class="db-dialog" data-dialog="source">
      <div class="db-dialog-head">
        ${typeBadge(type)}
        <span class="db-dialog-title">${isNew ? "新建" : "编辑"} ${e(TYPE_META[type] ? TYPE_META[type].label : type)} 数据源</span>
        <button class="db-icon-btn" data-action="dialog-cancel">${icon("close")}</button>
      </div>
      <div class="db-dialog-body">
        <label class="db-field"><span>名称</span>
          <input class="db-input" data-field="name" value="${e(src.name || defaultName(type))}" spellcheck="false" />
        </label>
        <label class="db-check"><input type="checkbox" data-field="readOnly" ${src.readOnly ? "checked" : ""} /><span>只读保护（禁止网格编辑、AI 写入与导入）</span></label>
        ${type === "sqlite" ? sqliteFields(src) : ""}
        ${type === "pglite" ? `<div class="db-note">${icon("db")}沙箱数据保存在应用数据目录（按数据源隔离），无需外部服务，删除数据源即清空。</div>` : ""}
        ${type === "clickhouse" ? `<div class="db-note">${icon("warn")}ClickHouse 是 OLAP 数据库：网格可插入新行；修改已有行请用 SQL 控制台执行 ALTER … UPDATE/DELETE。</div>` : ""}
        ${NET_TYPES.has(type) ? hostFields(src) : ""}
        ${NET_TYPES.has(type) ? sshFields(ssh) : ""}
        ${driver && !driver.installed ? `
        <div class="db-driver-callout">
          ${icon("warn")}<span>${e(driver.label)} 驱动未安装</span>
          <button class="db-btn sm accent" data-action="install-driver" data-driver="${driver.id}">一键安装</button>
        </div>` : ""}
        <div class="db-test-result" hidden></div>
      </div>
      <div class="db-dialog-foot">
        <button class="db-btn" data-action="test-connection">${icon("plug")}<span>测试连接</span></button>
        <span class="db-flex-spacer"></span>
        <button class="db-btn" data-action="dialog-cancel">取消</button>
        <button class="db-btn accent" data-action="save-source">${icon("check")}<span>保存</span></button>
      </div>
    </div>`;
  }

  const NET_TYPES = new Set(["mysql", "postgres", "mssql", "oracle", "clickhouse"]);

  function defaultName(type) {
    return (TYPE_META[type] ? TYPE_META[type].label : type) || "数据源";
  }

  function defaultPort(type) {
    return { mysql: 3306, postgres: 5432, mssql: 1433, oracle: 1521, clickhouse: 8123 }[type] || 3306;
  }

  function hostFields(src) {
    const port = src.port || (src.type === "clickhouse" && src.ssl?.enabled ? 8443 : defaultPort(src.type));
    const dbLabel = src.type === "mysql" ? "数据库（可空，默认全库）" : src.type === "clickhouse" ? "数据库（默认 default）" : "数据库";
    const dbPlaceholder = src.type === "postgres" ? "postgres" : src.type === "mssql" ? "master" : src.type === "clickhouse" ? "default" : "";
    const dbField = src.type === "oracle"
      ? `<label class="db-field grow"><span>服务名（Service Name）</span>
          <input class="db-input" data-field="serviceName" value="${e(src.serviceName || "")}" placeholder="ORCL / XEPDB1" spellcheck="false" /></label>`
      : `<label class="db-field grow"><span>${dbLabel}</span>
          <input class="db-input" data-field="database" value="${e(src.database || "")}" spellcheck="false" placeholder="${dbPlaceholder}" /></label>`;
    const userPlaceholder = src.type === "clickhouse" ? "default" : "";
    return `
    <div class="db-field-row">
      <label class="db-field grow"><span>主机</span>
        <input class="db-input" data-field="host" value="${e(src.host || "127.0.0.1")}" spellcheck="false" /></label>
      <label class="db-field w-port"><span>端口</span>
        <input class="db-input" data-field="port" type="number" value="${e(port)}" /></label>
    </div>
    <div class="db-field-row">
      ${dbField}
      <label class="db-field grow"><span>用户</span>
        <input class="db-input" data-field="user" value="${e(src.user || "")}" spellcheck="false" placeholder="${userPlaceholder}" /></label>
    </div>
    <div class="db-field-row">
      <label class="db-field grow"><span>密码</span>
        <input class="db-input" data-field="password" type="password" placeholder="${src.hasPassword ? "（已保存，留空不变）" : ""}" value="" /></label>
      <label class="db-check"><input type="checkbox" data-field="savePassword" ${src.hasPassword !== false ? "checked" : ""} /><span>保存密码</span></label>
    </div>
    ${src.type === "mysql" || src.type === "postgres" ? sslFields(src) : ""}
    ${src.type === "mssql" ? mssqlFields(src) : ""}
    ${src.type === "oracle" ? `
    <div class="db-ssh-block">
      <label class="db-check"><input type="checkbox" data-field="oracleAutoLegacy" ${src.oracleAutoLegacy !== false ? "checked" : ""} /><span>版本不兼容时自动使用已安装的旧版客户端（独立进程）</span></label>
      <div class="db-note">仅在版本、认证协议或客户端加载不兼容时切换；密码和网络错误不会重试。macOS ARM 连接 11.2 需安装 x64 兼容运行时（Client 19 + Rosetta），无需降级整个应用。</div>
      <label class="db-check db-ssh-toggle"><input type="checkbox" data-field="oracleThick" ${src.oracleThick ? "checked" : ""} /><span>兼容旧版 Oracle（Thick 模式，需安装 Instant Client 19+）</span></label>
      <div class="db-ssl-body db-oracle-client-body" ${src.oracleThick ? "" : "hidden"}>
        <label class="db-field"><span>Instant Client 目录（Windows / macOS；Linux 请配置系统库搜索路径）</span>
          <input class="db-input" data-field="oracleClientDir" value="${e(src.oracleClientDir || "")}" placeholder="C:\\oracle\\instantclient_19_27" spellcheck="false" /></label>
        <div class="db-note">Oracle 11.2 请使用与软件架构一致的 Instant Client 19 Basic 包（不是 21/23）。目录留空时按系统路径查找；Thick 模式对本次运行的所有 Oracle 连接生效。若已连接过 Thin 数据源或需更换客户端目录，请保存后重启并先连接此数据源。</div>
      </div>
    </div>` : ""}
    ${src.type === "clickhouse" ? `
    <label class="db-check"><input type="checkbox" data-field="ssl.enabled" ${src.ssl?.enabled ? "checked" : ""} /><span>使用 HTTPS（系统信任证书）</span></label>
    <label class="db-check"><input type="checkbox" data-field="allowInsecureHttp" ${src.allowInsecureHttp ? "checked" : ""} /><span>允许明文 HTTP 直连（密码与数据会明文传输，仅限可信网络）</span></label>` : ""}`;
  }

  function mssqlFields(src) {
    const ssl = src.ssl || {};
    return `<div class="db-ssh-block">
      <div class="db-note">使用 SQL Server 用户名 / 密码认证；命名实例请填写实际 TCP 端口。Schema 选择用于浏览和补全，SQL 请使用 [schema].[table]。批处理以独占一行的 GO 分隔。</div>
      <label class="db-check"><input type="checkbox" data-field="ssl.enabled" ${ssl.enabled !== false ? "checked" : ""} /><span>使用 TLS 加密连接（默认开启）</span></label>
      <label class="db-check"><input type="checkbox" data-field="trustServerCertificate" ${src.trustServerCertificate ? "checked" : ""} /><span>信任服务器证书（跳过证书校验，仅限可信服务器）</span></label>
      <label class="db-field"><span>CA 证书（可空，使用系统信任）</span>
        <input class="db-input" data-field="ssl.caPath" value="${e(ssl.caPath || "")}" placeholder="ca.pem" spellcheck="false" /></label>
    </div>`;
  }

  /** SSL / TLS（MySQL、PostgreSQL）：证书路径存配置，连接时读取，密码仍加密存储 */
  function sslFields(src) {
    const ssl = src.ssl || {};
    const mode = ssl.mode || "prefer";
    return `
    <div class="db-ssh-block">
      <label class="db-check db-ssh-toggle"><input type="checkbox" data-field="ssl.enabled" ${ssl.enabled ? "checked" : ""} /><span>使用 SSL / TLS 加密连接</span></label>
      <div class="db-ssl-body" ${ssl.enabled ? "" : "hidden"}>
        <div class="db-field-row">
          <label class="db-field grow"><span>校验强度</span>
            ${dbSelect({
              field: "ssl.mode",
              value: mode,
              options: [
                { value: "prefer", label: "prefer（加密，不校验证书）" },
                { value: "require", label: "require（要求加密连接）" },
                { value: "verify-full", label: "verify-full（校验证书与主机名）" },
              ],
            })}
          </label>
        </div>
        <div class="db-field-row">
          <label class="db-field grow"><span>CA 证书</span>
            <input class="db-input" data-field="ssl.caPath" value="${e(ssl.caPath || "")}" placeholder="ca.pem" spellcheck="false" /></label>
          <label class="db-field grow"><span>客户端证书</span>
            <input class="db-input" data-field="ssl.certPath" value="${e(ssl.certPath || "")}" placeholder="client-cert.pem" spellcheck="false" /></label>
          <label class="db-field grow"><span>客户端私钥</span>
            <input class="db-input" data-field="ssl.keyPath" value="${e(ssl.keyPath || "")}" placeholder="client-key.pem" spellcheck="false" /></label>
        </div>
      </div>
    </div>`;
  }

  function sqliteFields(src) {
    return `
    <label class="db-field"><span>数据库文件</span>
      <div class="db-input-group">
        <input class="db-input grow" data-field="filePath" value="${e(src.filePath || "")}" placeholder="/path/to/app.db" spellcheck="false" />
        <button class="db-btn" data-action="pick-db-file">浏览…</button>
      </div>
    </label>`;
  }

  function sshFields(ssh) {
    const on = !!ssh.enabled;
    return `
    <div class="db-ssh-block">
      <label class="db-check db-ssh-toggle"><input type="checkbox" data-field="ssh.enabled" ${on ? "checked" : ""} /><span>使用 SSH 隧道（经跳板机连接）</span></label>
      <div class="db-ssh-body" ${on ? "" : "hidden"}>
        <div class="db-field-row">
          <label class="db-field grow"><span>SSH 主机</span>
            <input class="db-input" data-field="ssh.host" value="${e(ssh.host || "")}" spellcheck="false" /></label>
          <label class="db-field w-port"><span>端口</span>
            <input class="db-input" data-field="ssh.port" type="number" value="${e(ssh.port || 22)}" /></label>
          <label class="db-field grow"><span>SSH 用户</span>
            <input class="db-input" data-field="ssh.username" value="${e(ssh.username || "")}" spellcheck="false" /></label>
        </div>
        <div class="db-field-row">
          <label class="db-field"><span>认证</span>
            ${dbSelect({
              field: "ssh.authType",
              value: ssh.authType === "key" ? "key" : "password",
              options: [{ value: "password", label: "密码" }, { value: "key", label: "私钥" }],
            })}
          </label>
          <label class="db-field grow db-ssh-pw" ${ssh.authType === "key" ? "hidden" : ""}><span>SSH 密码</span>
            <input class="db-input" data-field="ssh.password" type="password" placeholder="${ssh.hasPassword ? "（已保存，留空不变）" : ""}" value="" /></label>
          <label class="db-field grow db-ssh-key" ${ssh.authType === "key" ? "" : "hidden"}><span>私钥路径</span>
            <input class="db-input" data-field="ssh.keyPath" value="${e(ssh.keyPath || "")}" placeholder="~/.ssh/id_rsa" spellcheck="false" /></label>
          <label class="db-field db-ssh-key" ${ssh.authType === "key" ? "" : "hidden"}><span>私钥口令</span>
            <input class="db-input" data-field="ssh.passphrase" type="password" placeholder="${ssh.hasPassphrase ? "（已保存，留空不变）" : ""}" value="" /></label>
        </div>
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // 驱动安装进度卡
  // ---------------------------------------------------------------------------

  function driverProgress(label, lines, phase) {
    const done = phase === "done";
    const err = phase === "error";
    return `
    <div class="db-driver-progress ${done ? "done" : err ? "error" : ""}">
      <div class="db-driver-progress-head">
        ${done ? icon("check") : err ? icon("warn") : '<span class="db-mini-spinner"></span>'}
        <span>${e(label)}</span>
      </div>
      <div class="db-driver-log">${lines.slice(-40).map((l) => `<div>${e(l)}</div>`).join("")}</div>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // 标签条
  // ---------------------------------------------------------------------------

  function tabStrip(tabs, activeId) {
    if (!tabs.length) return `<div class="dbp-tabs-empty"></div>`;
    return tabs
      .map(
        (t) => `
      <div class="dbp-tab${t.id === activeId ? " active" : ""}" data-tab="${t.id}" data-tip="${e(t.tooltip || t.title)}">
        ${t.kind === "console" ? icon("console") : t.kind === "design" ? icon("edit") : t.kind === "objects" ? icon("db") : t.kind === "er" ? icon("er") : t.kind === "compare" ? icon("compare") : t.tableKind === "view" ? icon("view") : icon("table")}
        <span class="dbp-tab-label">${e(t.title)}</span>
        ${t.dirty ? '<span class="dbp-tab-dirty" data-tip="有待提交更改"></span>' : ""}
        <button class="dbp-tab-close" data-action="close-tab" data-tab="${t.id}">${icon("close")}</button>
      </div>`
      )
      .join("");
  }

  // ---------------------------------------------------------------------------
  // 表网格（DbGrid 用）
  // ---------------------------------------------------------------------------

  function gridShell(tab) {
    const result = tab.mode === "result";
    const keys = result
      ? "点表头排序 · 双击编辑（Enter 提交 · Esc 取消）· ↑↓←→ 移动 · Ctrl+C/V 复制粘贴 · Ctrl+F 查找 · Shift 点选同列可看合计"
      : "双击或 Enter 编辑（Esc 取消）· ↑↓←→ 移动 · Ctrl+C/V 复制粘贴 · Ctrl+F 查找 · Ctrl+R 刷新 · Ctrl+Enter 提交 · Delete 删除行 · Alt+Insert 添加行 · Shift 点选同列可看合计 · 右键单元格可本地过滤 / 跳转关联行";
    const hasOrder = !!(tab.orderBy && tab.orderBy.length);
    const hasWhere = !!(tab.where && String(tab.where).trim());
    const refresh = result
      ? `<button class="db-icon-btn" data-gaction="refresh" data-tip="重新执行查询（Ctrl+R）"${tab.noRerun ? " hidden" : ""}>${icon("refresh")}</button>`
      : `<button class="db-icon-btn" data-gaction="refresh" data-tip="刷新（Ctrl+R）">${icon("refresh")}</button>
        ${dbSelect({
          value: tab.autoRefresh || 0,
          inputClass: "dbg-autorefresh",
          tip: "自动刷新间隔",
          ariaLabel: "自动刷新间隔",
          options: [
            { value: 0, label: "不自动刷新" },
            { value: 5, label: "每 5 秒" },
            { value: 15, label: "每 15 秒" },
            { value: 60, label: "每 60 秒" },
          ],
        })}`;
    const toolbar = result
      ? `<div class="dbg-toolbar">
        <div class="dbg-find wide">
          ${icon("search")}
          <input class="dbg-find-input" placeholder="在结果中查找（${PiPlatform.shortcut("Ctrl+F")}）" spellcheck="false" />
          <button class="db-icon-btn sm dbg-find-clear" data-gaction="clear-find" data-tip="清除查找" hidden>${icon("close")}</button>
        </div>
        <span class="dbg-localfilter" hidden></span>
        <span class="db-flex-spacer"></span>
        <span class="dbg-row-tools">
          <button class="db-icon-btn" data-gaction="add-row" data-tip="添加一行（Alt+Insert）：即添即输，Tab 跳下一格；右键可克隆现有行">${icon("plus")}</button>
          <button class="db-icon-btn danger-hover" data-gaction="delete-row" disabled data-tip="删除选中行（Delete）">${icon("minus")}</button>
          <span class="dbg-tool-sep" aria-hidden="true"></span>
        </span>
        ${refresh}
        <button class="db-icon-btn dbg-record-btn" data-gaction="record" data-tip="记录视图：竖排查看 / 编辑当前行的所有字段">${icon("record")}</button>
        <button class="db-icon-btn" data-gaction="columns" data-tip="显示哪些列">${icon("eye")}</button>
        <button class="db-btn sm" data-gaction="export" data-tip="导出结果">${icon("export")}<span>导出</span></button>
      </div>`
      : `<div class="dbg-toolbar">
        ${refresh}
        <span class="dbg-tool-sep" aria-hidden="true"></span>
        <span class="dbg-row-tools">
          <button class="db-icon-btn" data-gaction="add-row" data-tip="添加一行（Alt+Insert）：即添即输，Tab 跳下一格；右键可克隆现有行">${icon("plus")}</button>
          <button class="db-icon-btn danger-hover" data-gaction="delete-row" disabled data-tip="删除选中行（Delete）">${icon("minus")}</button>
          <span class="dbg-tool-sep" aria-hidden="true"></span>
        </span>
        <button class="db-icon-btn" data-gaction="ddl" data-tip="查看 DDL">${icon("ddl")}</button>
        <button class="db-icon-btn dbg-record-btn" data-gaction="record" data-tip="记录视图：竖排查看 / 编辑当前行的所有字段">${icon("record")}</button>
        <button class="db-icon-btn" data-gaction="columns" data-tip="显示哪些列">${icon("eye")}</button>
        <button class="db-icon-btn" data-gaction="import" data-tip="从 CSV / TSV 文件导入到本表">${icon("importRow")}</button>
        <button class="db-btn sm" data-gaction="export" data-tip="导出（当前页或全表）">${icon("export")}<span>导出</span></button>
        <span class="db-flex-spacer"></span>
        <span class="dbg-localfilter" hidden></span>
        <div class="dbg-find">
          ${icon("search")}
          <input class="dbg-find-input" placeholder="页内查找（${PiPlatform.shortcut("Ctrl+F")}）" spellcheck="false" />
          <button class="db-icon-btn sm dbg-find-clear" data-gaction="clear-find" data-tip="清除查找" hidden>${icon("close")}</button>
        </div>
      </div>
      <div class="dbg-filterbar">
        <div class="dbg-filter${hasWhere ? " has-value" : ""}">
          ${icon("filter")}
          <span class="dbg-sql-kw" aria-hidden="true">WHERE</span>
          <input class="dbg-where" placeholder="输入条件，回车应用（如 status = 1 AND type = 'a'）" value="${e(tab.where || "")}" spellcheck="false" />
          <button class="db-icon-btn sm dbg-where-clear" data-gaction="clear-where" data-tip="清除条件" ${hasWhere ? "" : "hidden"}>${icon("close")}</button>
        </div>
        <button class="dbg-order-btn${hasOrder ? " active" : ""}" type="button" data-gaction="order-by" data-tip="排序（ORDER BY）">
          ${icon("sort")}
          <span class="dbg-order-kw" aria-hidden="true">ORDER BY</span>
          <span class="dbg-order-label">${orderLabel(tab.orderBy)}</span>
        </button>
      </div>`;
    return `
    <div class="dbg-wrap${result ? " result" : ""}">
      ${toolbar}
      <div class="dbg-editbar" hidden>
        <span class="dbg-pending-label"></span>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-gaction="revert" data-tip="放弃所有待定更改">${icon("revert")}<span>回滚</span></button>
        <button class="db-btn sm accent" data-gaction="submit" data-tip="提交待定更改（${PiPlatform.shortcut("Ctrl+Enter")}）">${icon("check")}<span>提交</span></button>
      </div>
      <div class="dbg-body">
        <div class="dbg-scroll"><table class="dbg-table"></table><div class="dbg-empty" hidden></div></div>
        <aside class="dbg-record" hidden></aside>
      </div>
      <div class="dbg-footer">
        <span class="dbg-status"></span>
        <span class="dbg-agg"></span>
        <span class="db-flex-spacer"></span>
        <button class="dbg-tx-toggle" data-gaction="tx-toggle" hidden></button>
        ${result ? "" : `<div class="dbg-pager">
          <button class="db-icon-btn sm" data-gaction="page-first" data-tip="第一页" aria-label="第一页">${icon("first")}</button>
          <button class="db-icon-btn sm" data-gaction="page-prev" data-tip="上一页" aria-label="上一页">${'<svg viewBox="0 0 16 16"><path d="M10 4.5L6 8l4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'}</button>
          <span class="dbg-page-info"></span>
          <button class="db-icon-btn sm" data-gaction="page-next" data-tip="下一页" aria-label="下一页">${'<svg viewBox="0 0 16 16"><path d="M6 4.5l4 3.5-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'}</button>
          <button class="db-icon-btn sm" data-gaction="page-last" data-tip="最后一页" aria-label="最后一页">${icon("last")}</button>
          ${dbSelect({
            value: tab.pageSize || 500,
            inputClass: "dbg-page-size",
            tip: "每页行数",
            ariaLabel: "每页行数",
            options: [
              { value: 100, label: "100 / 页" },
              { value: 500, label: "500 / 页" },
              { value: 1000, label: "1000 / 页" },
            ],
          })}
        </div>`}
        <span class="db-icon-btn sm dbg-keys" tabindex="0" role="note" aria-label="快捷键" data-tip="${e(PiPlatform.shortcutText(keys))}">${icon("help")}</span>
      </div>
    </div>`;
  }

  function orderLabel(orderBy) {
    if (!orderBy || !orderBy.length) return "未排序";
    return orderBy.map((o) => `${o.column} ${o.dir === "desc" ? "DESC" : "ASC"}`).join(", ");
  }

  // ---------------------------------------------------------------------------
  // 控制台（DbConsole 用）
  // ---------------------------------------------------------------------------

  function consoleShell(tab) {
    return `
    <div class="dbc-wrap">
      <div class="dbc-toolbar">
        <button class="db-btn sm accent" data-caction="run" data-tip="运行（${PiPlatform.shortcut("Ctrl+Enter")}）：有选中运行选中，否则运行光标所在语句">${icon("play")}<span>运行</span></button>
        <button class="db-btn sm" data-caction="run-all" data-tip="运行全部语句（${PiPlatform.shortcut("Ctrl+Shift+Enter")}）">${icon("play")}<span>全部</span></button>
        <button class="db-btn sm danger-hover" data-caction="cancel" data-tip="停止当前查询">${icon("close")}<span>停止</span></button>
        <span class="dbg-tool-sep" aria-hidden="true"></span>
        <button class="db-icon-btn" data-caction="explain" data-tip="执行计划（EXPLAIN 当前语句）">${icon("explain")}</button>
        <button class="db-icon-btn" data-caction="format" data-tip="格式化 SQL">${icon("format")}</button>
        <button class="db-icon-btn" data-caction="history" data-tip="历史记录">${icon("history")}</button>
        <button class="db-icon-btn" data-caction="open-file" data-tip="打开 .sql 文件到本控制台">${icon("folder")}</button>
        <button class="db-icon-btn" data-caction="save-file" data-tip="另存为 .sql 文件">${icon("export")}</button>
        <span class="dbc-scope"></span>
        <span class="db-flex-spacer"></span>
        <span class="dbc-tx">
          <button class="db-btn sm dbc-tx-begin" data-caction="tx-begin" data-tip="开始手动事务：之后的修改只在本控制台可见，提交后才生效">开始事务</button>
          <button class="db-btn sm accent dbc-tx-end" data-caction="tx-commit" data-tip="提交当前控制台的事务" disabled>${icon("check")}<span>提交</span></button>
          <button class="db-btn sm danger-hover dbc-tx-end" data-caction="tx-rollback" data-tip="回滚当前控制台的事务" disabled>${icon("revert")}<span>回滚</span></button>
        </span>
        <button class="db-btn sm ai" data-caction="ai" data-tip="用自然语言生成 SQL">${icon("spark")}<span>AI 写 SQL</span></button>
      </div>
      <div class="dbc-editor">
        <pre class="dbc-hl" aria-hidden="true"><code></code></pre>
        <textarea class="dbc-input" spellcheck="false" placeholder="-- 输入 SQL，${PiPlatform.shortcut("Ctrl+Enter")} 运行选中/当前语句
-- 输入表名/关键字会有补全；试试「AI 写 SQL」"></textarea>
        <div class="dbc-completion" hidden></div>
      </div>
      <div class="dbc-findbar" hidden>
        ${icon("search")}
        <input class="dbc-find-input" placeholder="查找…" spellcheck="false" />
        <span class="dbc-find-count"></span>
        <button class="db-btn sm" data-caction="find-prev" data-tip="上一个（Shift+Enter）">上一个</button>
        <button class="db-btn sm" data-caction="find-next" data-tip="下一个（Enter）">下一个</button>
        <button class="db-icon-btn sm" data-caction="find-close" data-tip="关闭（Esc）">${icon("close")}</button>
      </div>
      <div class="dbc-split" data-tip="拖动调整编辑器高度，双击恢复" aria-hidden="true"></div>
      <div class="dbc-results" hidden>
        <div class="dbr-tabs"></div>
        <div class="dbr-panes"></div>
      </div>
      <div class="dbc-statusbar">
        <span class="dbc-dialect"></span>
        <span class="dbc-tx-status" role="status"></span>
        <span class="dbc-caret-pos"></span>
        <span class="dbc-diag" hidden></span>
        <span class="db-flex-spacer"></span>
        <span class="dbc-hint">${PiPlatform.shortcutText("Ctrl+Enter 运行 · Ctrl+Space 补全 · 写 JOIN 自动按外键补 ON")}</span>
      </div>
    </div>`;
  }

  /** 结果标签（标签条中的一项）：状态点 + 短 SQL + 行数徽标 + 关闭 */
  function resultTab(res, idx, active) {
    const err = !!res.error;
    const isRows = res.columns && res.columns.length;
    const meta = err ? "错误" : isRows ? `${res.rows.length} 行` : `${res.affectedRows} 行`;
    return `
    <div class="dbr-tab${active ? " active" : ""}${err ? " error" : ""}" data-card="${idx}" data-tip="${e(res.sql)}">
      ${err ? icon("warn", "dbr-err-ic") : '<span class="dbr-ok-dot"></span>'}
      <span class="dbr-tab-sql">${e(shortSql(res.sql))}</span>
      <span class="dbr-tab-meta">${e(meta)}</span>
      <button class="dbr-tab-close" data-caction="close-result" data-card="${idx}" data-tip="关闭结果">${icon("close")}</button>
    </div>`;
  }

  /** 结果面板（标签页内容）：头部信息行 + 网格 / 错误体 */
  function resultPane(res, idx, active) {
    if (res.error) {
      return `
      <div class="dbr-pane error${active ? " active" : ""}" data-pane="${idx}">
        <div class="dbr-head">
          <span class="dbr-sql" data-tip="${e(res.sql)}">${e(oneLine(res.sql))}</span>
          <span class="db-flex-spacer"></span>
          <span class="dbr-time">${res.durationMs} ms</span>
          <button class="db-btn sm ai" data-caction="ai-fix" data-card="${idx}">${icon("spark")}<span>AI 修复</span></button>
        </div>
        <div class="dbr-error">${e(res.error)}</div>
      </div>`;
    }
    const isRows = res.columns && res.columns.length;
    return `
    <div class="dbr-pane${active ? " active" : ""}" data-pane="${idx}">
      <div class="dbr-head">
        <span class="dbr-sql" data-tip="${e(res.sql)}">${e(oneLine(res.sql))}</span>
        <span class="db-flex-spacer"></span>
        <span class="dbr-count">${isRows ? `${res.rows.length} 行${res.truncated ? "（截断）" : ""}` : `影响 ${res.affectedRows} 行`}</span>
        <span class="dbr-time">${res.durationMs} ms</span>
      </div>
      <div class="dbr-body"></div>
    </div>`;
  }

  function oneLine(sql) {
    return sql.replace(/\s+/g, " ").slice(0, 120);
  }

  /** 标签上的短 SQL：去掉行注释与前导空白 */
  function shortSql(sql) {
    const s = sql
      .split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return s.length > 42 ? s.slice(0, 42) + "…" : s;
  }

  // ---------------------------------------------------------------------------
  // AI 对话框
  // ---------------------------------------------------------------------------

  function aiDialog(mode) {
    return `
    <div class="db-ai" data-dialog="ai">
      <div class="db-ai-head">
        ${icon("spark", "db-ai-ic")}
        <span>${mode === "fix" ? "AI 修复 SQL" : "AI 写 SQL"}</span>
        <button class="db-icon-btn" data-aiaction="close">${icon("close")}</button>
      </div>
      <div class="db-ai-body">
        ${mode === "fix"
          ? `<div class="db-ai-fix-note">将把报错的 SQL 与错误信息发给 pi，返回修复后的语句。</div>`
          : `<textarea class="db-ai-input" placeholder="例如：统计每个用户最近 30 天的订单总额，按金额降序取前 20" rows="3"></textarea>`}
        <div class="db-ai-privacy">仅发送表结构（表名 / 列名 / 类型 / 注释）与上述文字，不发送任何数据行。</div>
        <div class="db-ai-result" hidden></div>
      </div>
      <div class="db-ai-foot">
        <span class="db-ai-status"></span>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm accent" data-aiaction="send">${icon("spark")}<span>${mode === "fix" ? "修复" : "生成"}</span></button>
      </div>
    </div>`;
  }

  function aiResult(sql, raw) {
    return `
    <div class="db-ai-sql">${e(sql)}</div>
    ${raw && raw.trim() !== sql.trim() ? `<details class="db-ai-raw"><summary>原始回复</summary><pre>${e(raw)}</pre></details>` : ""}
    <div class="db-ai-actions">
      <button class="db-btn sm accent" data-aiaction="insert">${icon("check")}<span>插入编辑器</span></button>
      <button class="db-btn sm" data-aiaction="copy">${icon("copy")}<span>复制</span></button>
      <button class="db-btn sm" data-aiaction="regen">${icon("refresh")}<span>重新生成</span></button>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // 通用小件
  // ---------------------------------------------------------------------------

  /**
   * 数据库面板下拉：统一封装于 UiSelect（全应用同一实现）
   */
  function dbSelect(opts) {
    return UiSelect.markup({
      value: opts.value,
      options: opts.options,
      className: `db-select${opts.className ? " " + opts.className : ""}`,
      tip: opts.tip,
      ariaLabel: opts.ariaLabel,
      field: opts.field,
      inputClass: opts.inputClass,
    });
  }

  function contextMenu(items) {
    return `<div class="db-ctx">${items
      .map(
        (it) =>
          it === "-"
            ? `<div class="db-ctx-sep"></div>`
            : `<button class="db-ctx-item${it.danger ? " danger" : ""}" data-ctx="${it.id}">${it.icon ? icon(it.icon) : it.icon === "" ? '<span class="db-ctx-gap"></span>' : ""}<span>${e(it.label)}</span></button>`
      )
      .join("")}</div>`;
  }

  function ddlDrawer(title, ddl) {
    return `
    <div class="db-ddl">
      <div class="db-ddl-head">
        ${icon("ddl")}<span>${e(title)}</span>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-gaction="copy-ddl">${icon("copy")}<span>复制</span></button>
        <button class="db-icon-btn" data-gaction="close-ddl">${icon("close")}</button>
      </div>
      <pre class="db-ddl-body">${e(ddl || "-- 无 DDL")}</pre>
    </div>`;
  }

  return {
    icon, typeBadge, TYPE_META, driverKeyFor, driverPill, dbSelect, UiSelect, discoveredSummary,
    shell, welcome, treeNode, sourceNode, emptyNode, skeletonNodes, scopeRow, groupPicker,
    sourceDialog, driverProgress, tabStrip,
    gridShell, orderLabel, consoleShell, resultTab, resultPane,
    aiDialog, aiResult, contextMenu, ddlDrawer,
  };
})();
