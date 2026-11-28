// 表设计器（Navicat「设计表」）：列 / 索引 / 外键表格化编辑，实时生成 SQL 预览，保存时执行。
// 新建表与修改已有表共用；SQL 由 DbDdl 生成，各方言做不到的修改在界面上直接置灰并说明。
"use strict";

/* global escapeHtml, DbViews, DbDdl */

window.DbDesign = (() => {
  let seq = 0;
  const newKey = (p) => `${p}:new:${++seq}`;

  const DEFAULT_ID_TYPE = { sqlite: "INTEGER", mysql: "bigint", postgres: "bigint", pglite: "bigint", mssql: "bigint", oracle: "NUMBER(19)" };
  const DEFAULT_TEXT_TYPE = { sqlite: "TEXT", mysql: "varchar(255)", postgres: "text", pglite: "text", mssql: "nvarchar(255)", oracle: "VARCHAR2(255)" };

  function create({ ctx, panel, tab }) {
    const d = {
      ctx, panel, tab,
      el: document.createElement("div"),
      caps: DbDdl.caps(tab.dialect),
      orig: null,
      next: null,
      pane: "cols",
      plan: { statements: [], errors: [], warnings: [] },
      saving: false,
      tables: [],
      suggest: null, // 输入建议浮层状态
    };
    d.el.className = "dbd";
    d.el.addEventListener("input", (ev) => onInput(d, ev));
    d.el.addEventListener("change", (ev) => onInput(d, ev));
    d.el.addEventListener("click", (ev) => onClick(d, ev));
    bindSuggest(d);
    d.el.addEventListener("keydown", (ev) => {
      if (suggestKey(d, ev)) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
        ev.preventDefault();
        save(d);
      }
    });
    load(d);
    return {
      el: d.el,
      refresh: () => load(d),
      dispose: () => {},
      isDirty: () => d.plan.statements.length > 0,
      focus: () => {
        const input = d.el.querySelector(tab.create ? "[data-dbd-table]" : ".dbd-pane.active input:not([disabled])");
        if (input && tab.create) input.focus();
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 读取结构 → 模型
  // ---------------------------------------------------------------------------

  /** MySQL 的 COLUMN_DEFAULT 是值不是表达式：字符串要补引号，表达式默认值要加括号 */
  function mysqlDefault(col) {
    const v = col.defaultValue;
    if (v == null) return null;
    const s = String(v);
    if (/^(current_timestamp(\(\d*\))?|now\(\)|null)$/i.test(s)) return s;
    if (/DEFAULT_GENERATED/i.test(col.extra || "")) return `(${s})`;
    if (/^(tiny|small|medium|big)?int|^decimal|^numeric|^float|^double|^bit|^bool|^year/i.test(col.type || "") && /^-?\d+(\.\d+)?$/.test(s)) return s;
    return DbDdl.lit("mysql", s);
  }

  function autoIncrementOf(dialect, col) {
    if (dialect === "mysql") return /auto_increment/i.test(col.extra || "");
    if (dialect === "postgres" || dialect === "pglite") return /^nextval\(/i.test(col.defaultValue || "");
    if (dialect === "mssql") return !!col.identity;
    return false;
  }

  function modelFromMeta(dialect, table, comment, columns, indexes, fkData) {
    const cols = columns.map((c) => ({
      key: `c:${c.name}`,
      name: c.name,
      type: c.type || "",
      nullable: c.nullable !== false,
      defaultValue: dialect === "mysql" ? mysqlDefault(c) : c.defaultValue != null ? String(c.defaultValue) : null,
      comment: c.comment || "",
      isPk: !!c.isPk,
      autoIncrement: autoIncrementOf(dialect, c),
      extra: c.extra || "",
      generated: !!c.generated || !!c.expression,
    }));
    const idx = (indexes || []).map((i) => ({ key: `i:${i.name}`, name: i.name, columns: i.columns.slice(), unique: !!i.unique, primary: !!i.primary, constraint: !!i.constraint }));
    const fkMap = new Map();
    for (const fk of (fkData && fkData.out) || []) {
      const name = fk.constraint || fk.constraintName || `${fk.column}_fk`;
      let entry = fkMap.get(name);
      if (!entry) {
        entry = { key: `f:${name}`, name, columns: [], refTable: fk.refTable, refGroup: fk.refGroup || "", refColumns: [] };
        fkMap.set(name, entry);
      }
      entry.columns.push(fk.column);
      entry.refColumns.push(fk.refColumn);
    }
    return { table, comment: comment || "", columns: cols, indexes: idx, fks: [...fkMap.values()] };
  }

  function clone(model) {
    return JSON.parse(JSON.stringify(model));
  }

  async function load(d) {
    const { ctx, tab } = d;
    d.el.innerHTML = `<div class="dbd-loading"><span class="db-mini-spinner"></span><span>读取表结构…</span></div>`;
    const tablesRes = await ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema).catch(() => null);
    d.tables = tablesRes && tablesRes.ok ? tablesRes.tables : [];
    if (tab.create) {
      const idType = DEFAULT_ID_TYPE[tab.dialect] || "integer";
      d.orig = null;
      d.next = {
        table: "", comment: "",
        columns: [{ key: newKey("c"), name: "id", type: idType, nullable: false, defaultValue: null, comment: "", isPk: true, autoIncrement: true }],
        indexes: [], fks: [],
      };
    } else {
      const [cols, idx, fks] = await Promise.all([
        ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, tab.table),
        ctx.api.dbIndexes ? ctx.api.dbIndexes(tab.sourceId, tab.db, tab.schema, tab.table) : Promise.resolve({ ok: true, indexes: [] }),
        ctx.api.dbForeignKeys(tab.sourceId, tab.db, tab.schema, tab.table),
      ].map((p) => Promise.resolve(p).catch((error) => ({ ok: false, error: error.message || String(error) }))));
      if (!cols.ok || !cols.columns || !cols.columns.length) {
        d.el.innerHTML = `<div class="dbd-loading err">读不到 ${escapeHtml(tab.table)} 的结构：${escapeHtml((cols && cols.error) || "表不存在或没有权限")}</div>`;
        return;
      }
      const meta = d.tables.find((t) => t.name === tab.table);
      d.isView = meta && meta.kind === "view";
      d.orig = modelFromMeta(tab.dialect, tab.table, meta ? meta.comment : "", cols.columns, idx.ok ? idx.indexes : [], fks.ok ? fks.data : null);
      d.next = clone(d.orig);
    }
    render(d);
    recompute(d);
  }

  // ---------------------------------------------------------------------------
  // 能力 / 只读判断
  // ---------------------------------------------------------------------------

  function readOnlyReason(d) {
    if (d.tab.sourceReadOnly) return "数据源开启了只读保护，只能查看结构";
    if (!d.caps) return "这个数据库类型暂只支持查看结构，修改请用 SQL 控制台";
    if (d.isView) return "这是视图，只能查看列；修改视图请用 SQL 控制台";
    return "";
  }

  function fieldDisabled(d, col, field) {
    if (readOnlyReason(d) || col.dropped || col.generated) return true;
    const existing = !d.tab.create && !col.key.includes(":new:");
    if (field === "pk" || field === "auto") return !d.tab.create;
    if (field === "comment") return !(d.caps && d.caps.columnComment);
    if (!existing) return false;
    if (field === "type") return !d.caps.alterType;
    if (field === "notnull") return !d.caps.alterNull;
    if (field === "default") return !d.caps.alterDefault;
    return false;
  }

  function capsNote(d) {
    const reason = readOnlyReason(d);
    if (reason) return reason;
    if (d.tab.create) return "";
    const notes = [];
    if (d.tab.dialect === "sqlite") notes.push("SQLite 只能新增、删除、重命名列和增删索引；改类型 / 非空 / 默认值或外键需要重建表，请在控制台操作");
    notes.push("主键与自增只能在新建表时设置");
    if (d.caps && !d.caps.transactional) notes.push(`${d.tab.dialect === "mysql" ? "MySQL" : d.tab.dialect === "oracle" ? "Oracle" : "此数据库"} 的结构修改会立即生效，不能整体回滚，保存前请看一眼 SQL 预览`);
    return notes.join("；");
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function render(d) {
    const { tab } = d;
    const ro = readOnlyReason(d);
    const note = capsNote(d);
    const tableComment = d.caps && d.caps.tableComment;
    d.el.innerHTML = `
      <div class="dbd-wrap${ro ? " readonly" : ""}">
        <div class="dbd-head">
          <label class="dbd-field"><span>表名</span><input class="dbd-input" data-dbd-table value="${escapeHtml(d.next.table)}" placeholder="new_table" spellcheck="false" ${ro ? "disabled" : ""} /></label>
          ${tableComment ? `<label class="dbd-field wide"><span>注释</span><input class="dbd-input" data-dbd-comment value="${escapeHtml(d.next.comment || "")}" placeholder="表的用途（可选）" ${ro ? "disabled" : ""} /></label>` : ""}
          <span class="db-flex-spacer"></span>
          <span class="dbd-state"></span>
          ${tab.create ? "" : `<button class="db-icon-btn" data-dact="reload" data-tip="重新读取结构（放弃未保存的修改）">${DbViews.icon("refresh")}</button>
          <button class="db-btn sm" data-dact="open-data">${DbViews.icon("table")}<span>打开数据</span></button>`}
          ${ro ? "" : `<button class="db-btn sm accent" data-dact="save" disabled data-tip="${PiPlatform.shortcut("Ctrl+S")}">${DbViews.icon("check")}<span>${tab.create ? "创建表" : "保存修改"}</span></button>`}
        </div>
        ${note ? `<div class="dbd-note">${DbViews.icon("warn")}<span>${escapeHtml(note)}</span></div>` : ""}
        <div class="dbd-tabs" role="tablist">
          ${[["cols", "列"], ["idx", "索引"], ["fk", "外键"], ["sql", "SQL 预览"]].map(([id, label]) =>
            `<button class="dbd-tab${d.pane === id ? " active" : ""}" data-dpane="${id}" role="tab">${label}<span class="dbd-count" data-count="${id}"></span></button>`).join("")}
        </div>
        <div class="dbd-body">
          <div class="dbd-pane${d.pane === "cols" ? " active" : ""}" data-pane="cols">${colsPane(d)}</div>
          <div class="dbd-pane${d.pane === "idx" ? " active" : ""}" data-pane="idx">${idxPane(d)}</div>
          <div class="dbd-pane${d.pane === "fk" ? " active" : ""}" data-pane="fk">${fkPane(d)}</div>
          <div class="dbd-pane${d.pane === "sql" ? " active" : ""}" data-pane="sql"><div class="dbd-sql-wrap"></div></div>
        </div>
        <div class="dbd-error" hidden></div>
      </div>`;
  }

  function rowState(d, item, origList) {
    if (item.dropped) return "dropped";
    if (item.key.includes(":new:")) return "new";
    const o = origList && origList.find((x) => x.key === item.key);
    return o && JSON.stringify({ ...o, dropped: undefined }) !== JSON.stringify({ ...item, dropped: undefined }) ? "changed" : "";
  }

  function colsPane(d) {
    const showComment = d.tab.dialect !== "sqlite";
    const rows = d.next.columns.map((c) => {
      const dis = (f) => (fieldDisabled(d, c, f) ? "disabled" : "");
      const state = rowState(d, c, d.orig && d.orig.columns);
      return `<tr data-key="${escapeHtml(c.key)}" class="${state}">
        <td><input class="dbd-cell mono" data-f="name" value="${escapeHtml(c.name)}" spellcheck="false" ${readOnlyReason(d) || c.dropped ? "disabled" : ""} /></td>
        <td><input class="dbd-cell mono" data-f="type" value="${escapeHtml(c.type)}" data-suggest="types" spellcheck="false" ${dis("type")} /></td>
        <td class="ck"><input type="checkbox" data-f="notnull" ${c.nullable ? "" : "checked"} ${dis("notnull")} /></td>
        <td><input class="dbd-cell mono" data-f="default" value="${escapeHtml(c.defaultValue == null ? "" : c.defaultValue)}" placeholder="无" spellcheck="false" ${dis("default")} /></td>
        <td class="ck"><input type="checkbox" data-f="pk" ${c.isPk ? "checked" : ""} ${dis("pk")} /></td>
        <td class="ck"><input type="checkbox" data-f="auto" ${c.autoIncrement ? "checked" : ""} ${dis("auto")} /></td>
        ${showComment ? `<td><input class="dbd-cell" data-f="comment" value="${escapeHtml(c.comment || "")}" ${dis("comment")} /></td>` : ""}
        <td class="act">${rowAction(d, c, "col")}</td>
      </tr>`;
    }).join("");
    return `<table class="dbd-table">
      <thead><tr><th style="width:18%">名称</th><th style="width:18%">类型</th><th class="ck">非空</th><th style="width:16%">默认值 <span class="dbd-th-hint" data-tip="按 SQL 表达式填写：字符串要加引号，如 'pending'；数字直接写；也可以写 CURRENT_TIMESTAMP">?</span></th><th class="ck">主键</th><th class="ck">自增</th>${showComment ? "<th>注释</th>" : ""}<th class="act"></th></tr></thead>
      <tbody>${rows}</tbody></table>
      ${readOnlyReason(d) ? "" : `<button class="db-btn sm dbd-add" data-dact="add-col">${DbViews.icon("plus")}<span>添加列</span></button>`}`;
  }

  function rowAction(d, item, kind) {
    if (readOnlyReason(d) || item.generated) return "";
    if (kind === "idx" && (item.primary || item.constraint)) return "";
    if (kind === "fk" && !d.tab.create && !(d.caps && d.caps.fkAlter) && !item.key.includes(":new:")) return "";
    if (item.dropped) return `<button class="db-btn sm" data-dact="restore" data-kind="${kind}" data-tip="撤销删除">恢复</button>`;
    return `<button class="db-icon-btn sm danger-hover" data-dact="remove" data-kind="${kind}" data-tip="删除" aria-label="删除">${DbViews.icon("trash")}</button>`;
  }

  function idxPane(d) {
    const ro = readOnlyReason(d);
    const rows = d.next.indexes.map((i) => {
      const fixed = ro || i.primary || i.constraint || i.dropped;
      const state = rowState(d, i, d.orig && d.orig.indexes);
      return `<tr data-key="${escapeHtml(i.key)}" class="${state}">
        <td><input class="dbd-cell mono" data-f="name" value="${escapeHtml(i.name)}" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td><input class="dbd-cell mono" data-f="columns" value="${escapeHtml(i.columns.join(", "))}" data-suggest="cols" placeholder="列名，多列用逗号分隔" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td class="ck"><input type="checkbox" data-f="unique" ${i.unique ? "checked" : ""} ${fixed ? "disabled" : ""} /></td>
        <td class="tag">${i.primary ? '<span class="dbd-tag">主键</span>' : i.constraint ? '<span class="dbd-tag" data-tip="由唯一约束自动创建，修改请用 SQL">约束</span>' : ""}</td>
        <td class="act">${rowAction(d, i, "idx")}</td>
      </tr>`;
    }).join("");
    return `${d.next.indexes.length ? `<table class="dbd-table">
      <thead><tr><th style="width:30%">名称</th><th>列</th><th class="ck">唯一</th><th class="tag"></th><th class="act"></th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="dbd-empty">还没有索引。经常出现在 WHERE、JOIN、ORDER BY 里的列适合加索引。</div>`}
      ${ro ? "" : `<button class="db-btn sm dbd-add" data-dact="add-idx">${DbViews.icon("plus")}<span>添加索引</span></button>`}`;
  }

  function fkPane(d) {
    const ro = readOnlyReason(d);
    const canAlter = d.tab.create || (d.caps && d.caps.fkAlter);
    const rows = d.next.fks.map((f) => {
      const fixed = ro || f.dropped || (!canAlter && !f.key.includes(":new:"));
      const state = rowState(d, f, d.orig && d.orig.fks);
      return `<tr data-key="${escapeHtml(f.key)}" class="${state}">
        <td><input class="dbd-cell mono" data-f="name" value="${escapeHtml(f.name)}" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td><input class="dbd-cell mono" data-f="columns" value="${escapeHtml(f.columns.join(", "))}" data-suggest="cols" placeholder="本表列" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td><input class="dbd-cell mono" data-f="refTable" value="${escapeHtml(f.refTable || "")}" data-suggest="tables" placeholder="引用的表" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td><input class="dbd-cell mono" data-f="refColumns" value="${escapeHtml(f.refColumns.join(", "))}" placeholder="引用列（选表后自动填主键）" spellcheck="false" ${fixed ? "disabled" : ""} /></td>
        <td class="act">${rowAction(d, f, "fk")}</td>
      </tr>`;
    }).join("");
    return `${d.next.fks.length ? `<table class="dbd-table">
      <thead><tr><th style="width:24%">名称</th><th style="width:22%">列</th><th style="width:24%">引用表</th><th>引用列</th><th class="act"></th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="dbd-empty">没有外键。</div>`}
      ${ro || !canAlter ? (canAlter ? "" : `<div class="dbd-empty small">SQLite 不能给已有表增删外键。</div>`) : `<button class="db-btn sm dbd-add" data-dact="add-fk">${DbViews.icon("plus")}<span>添加外键</span></button>`}`;
  }

  function renderSql(d) {
    const wrap = d.el.querySelector(".dbd-sql-wrap");
    if (!wrap) return;
    const { statements, errors, warnings } = d.plan;
    const parts = [];
    if (errors.length) parts.push(`<div class="dbd-msg err">${errors.map((x) => `<div>• ${escapeHtml(x)}</div>`).join("")}</div>`);
    if (warnings.length) parts.push(`<div class="dbd-msg warn">${warnings.map((x) => `<div>• ${escapeHtml(x)}</div>`).join("")}</div>`);
    if (statements.length) {
      parts.push(`<div class="dbd-sql-bar"><span>${statements.length} 条语句${d.caps && d.caps.transactional ? " · 在一个事务里执行，失败整体回滚" : ""}</span><span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-dact="copy-sql">${DbViews.icon("copy")}<span>复制</span></button>
        <button class="db-btn sm" data-dact="sql-console">${DbViews.icon("console")}<span>在控制台打开</span></button></div>
        <pre class="dbd-sql">${DbSqlHighlight(d, statements.map((s) => s + ";").join("\n\n"))}</pre>`);
    } else if (!errors.length) {
      parts.push(`<div class="dbd-empty">${d.tab.create ? "填写表名和列后，这里会显示 CREATE TABLE 语句。" : "还没有修改。"}</div>`);
    }
    wrap.innerHTML = parts.join("");
  }

  function DbSqlHighlight(d, sql) {
    return window.DbSql && window.DbSql.highlight ? window.DbSql.highlight(sql, d.tab.dialect) : escapeHtml(sql);
  }

  // ---------------------------------------------------------------------------
  // 计算改动
  // ---------------------------------------------------------------------------

  function scope(d) {
    return { db: d.tab.db, schema: d.tab.schema };
  }

  function recompute(d) {
    const { tab } = d;
    if (readOnlyReason(d)) d.plan = { statements: [], errors: [], warnings: [] };
    else if (tab.create) {
      d.plan = d.next.table || d.next.columns.some((c) => c.name !== "id")
        ? DbDdl.createTable(tab.dialect, scope(d), d.next)
        : { statements: [], errors: [], warnings: [] };
    } else d.plan = DbDdl.alterTable(tab.dialect, scope(d), d.orig, d.next);
    const n = d.plan.statements.length;
    const state = d.el.querySelector(".dbd-state");
    if (state) {
      state.className = "dbd-state" + (d.plan.errors.length ? " err" : n ? " dirty" : "");
      state.textContent = d.plan.errors.length ? `${d.plan.errors.length} 个问题` : n ? (tab.create ? `将执行 ${n} 条语句` : `${n} 处修改待保存`) : (tab.create ? "" : "没有修改");
      state.dataset.tip = d.plan.errors.join("；");
    }
    const saveBtn = d.el.querySelector('[data-dact="save"]');
    if (saveBtn) saveBtn.disabled = !n || d.plan.errors.length > 0 || d.saving;
    const counts = {
      cols: d.next.columns.filter((c) => !c.dropped).length,
      idx: d.next.indexes.filter((i) => !i.dropped).length,
      fk: d.next.fks.filter((f) => !f.dropped).length,
      sql: n,
    };
    for (const [k, v] of Object.entries(counts)) {
      const el = d.el.querySelector(`[data-count="${k}"]`);
      if (el) el.textContent = v ? String(v) : "";
    }
    renderSql(d);
    if (d.panel.updateTabDirty) d.panel.updateTabDirty(tab, n > 0);
  }

  let timer = null;
  function recomputeSoon(d) {
    clearTimeout(timer);
    timer = setTimeout(() => recompute(d), 80);
  }

  function markRow(d, tr, list, origList) {
    const item = list.find((x) => x.key === tr.dataset.key);
    if (!item) return;
    tr.className = rowState(d, item, origList);
  }

  function splitList(value) {
    return String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
  }

  function upperIfOracle(d, name) {
    return d.tab.dialect === "oracle" && /^[A-Za-z][A-Za-z0-9_$#]*$/.test(name) ? name.toUpperCase() : name;
  }

  function autoIndexName(d, idx) {
    const cols = idx.columns.map((c) => String(c).toLowerCase()).join("_");
    return upperIfOracle(d, `${idx.unique ? "uk" : "idx"}_${d.next.table || "t"}_${cols || "col"}`.slice(0, 60));
  }

  function autoFkName(d, fk) {
    return upperIfOracle(d, `fk_${d.next.table || "t"}_${fk.refTable || "ref"}`.slice(0, 60));
  }

  async function fillRefColumns(d, fk, tr) {
    if (fk.refColumns.length || !fk.refTable) return;
    const res = await d.ctx.api.dbListColumns(d.tab.sourceId, d.tab.db, d.tab.schema, fk.refTable).catch(() => null);
    const pk = res && res.ok ? res.columns.filter((c) => c.isPk).map((c) => c.name) : [];
    if (!pk.length || fk.refColumns.length) return;
    fk.refColumns = pk;
    const input = tr && tr.querySelector('[data-f="refColumns"]');
    if (input) input.value = pk.join(", ");
    recompute(d);
  }

  function onInput(d, ev) {
    const t = ev.target;
    if (t.matches("[data-dbd-table]")) {
      d.next.table = ev.type === "change" ? upperIfOracle(d, t.value.trim()) : t.value.trim();
      if (ev.type === "change") t.value = d.next.table;
      // 自动命名的索引 / 外键跟着表名走
      for (const idx of d.next.indexes) if (idx.autoName) idx.name = autoIndexName(d, idx);
      for (const fk of d.next.fks) if (fk.autoName) fk.name = autoFkName(d, fk);
      if (ev.type === "change") rerenderPanes(d);
      return recomputeSoon(d);
    }
    if (t.matches("[data-dbd-comment]")) {
      d.next.comment = t.value;
      return recomputeSoon(d);
    }
    const f = t.dataset.f;
    const tr = t.closest("tr[data-key]");
    if (!f || !tr) return;
    const pane = t.closest(".dbd-pane").dataset.pane;
    if (pane === "cols") {
      const col = d.next.columns.find((c) => c.key === tr.dataset.key);
      if (!col) return;
      if (f === "name") col.name = ev.type === "change" ? upperIfOracle(d, t.value.trim()) : t.value.trim();
      else if (f === "type") col.type = t.value.trim();
      else if (f === "notnull") col.nullable = !t.checked;
      else if (f === "default") col.defaultValue = t.value.trim() === "" ? null : t.value;
      else if (f === "pk") {
        col.isPk = t.checked;
        if (t.checked) col.nullable = false;
        const nn = tr.querySelector('[data-f="notnull"]');
        if (nn) nn.checked = !col.nullable;
      } else if (f === "auto") col.autoIncrement = t.checked;
      else if (f === "comment") col.comment = t.value;
      if (f === "name" && ev.type === "change") t.value = col.name;
      markRow(d, tr, d.next.columns, d.orig && d.orig.columns);
    } else if (pane === "idx") {
      const idx = d.next.indexes.find((i) => i.key === tr.dataset.key);
      if (!idx) return;
      if (f === "name") { idx.name = t.value.trim(); idx.autoName = false; }
      else if (f === "columns") idx.columns = splitList(t.value);
      else if (f === "unique") idx.unique = t.checked;
      if (idx.autoName && f !== "name") {
        idx.name = autoIndexName(d, idx);
        const nameInput = tr.querySelector('[data-f="name"]');
        if (nameInput) nameInput.value = idx.name;
      }
      markRow(d, tr, d.next.indexes, d.orig && d.orig.indexes);
    } else if (pane === "fk") {
      const fk = d.next.fks.find((x) => x.key === tr.dataset.key);
      if (!fk) return;
      if (f === "name") { fk.name = t.value.trim(); fk.autoName = false; }
      else if (f === "columns") fk.columns = splitList(t.value);
      else if (f === "refTable") {
        fk.refTable = t.value.trim();
        if (ev.type === "change") fillRefColumns(d, fk, tr);
      } else if (f === "refColumns") fk.refColumns = splitList(t.value);
      if (fk.autoName && f === "refTable") {
        fk.name = autoFkName(d, fk);
        const nameInput = tr.querySelector('[data-f="name"]');
        if (nameInput) nameInput.value = fk.name;
      }
      markRow(d, tr, d.next.fks, d.orig && d.orig.fks);
    }
    recomputeSoon(d);
  }

  // ---------------------------------------------------------------------------
  // 输入建议（类型 / 列名 / 表名）：自绘浮层代替原生 datalist（全应用不用原生下拉）。
  // 打字时出现，↑↓ 选择，Enter 采用，Esc 收起；列名输入框只补全逗号后的最后一段。
  // ---------------------------------------------------------------------------

  const SUGGEST_MAX = 12;

  function suggestSource(d, kind) {
    if (kind === "types") return DbDdl.typeHints(d.tab.dialect);
    if (kind === "cols") return d.next ? d.next.columns.filter((c) => !c.dropped && c.name).map((c) => c.name) : [];
    if (kind === "tables") return d.tables.map((t) => t.name);
    return [];
  }

  function openSuggest(d, input) {
    const kind = input.dataset.suggest;
    const start = kind === "cols" ? input.value.lastIndexOf(",") + 1 : 0;
    const q = input.value.slice(start).trim().toLowerCase();
    const taken = new Set(kind === "cols" ? splitList(input.value.slice(0, start)).map((x) => x.toLowerCase()) : []);
    const all = [...new Set(suggestSource(d, kind))].filter((x) => !taken.has(x.toLowerCase()));
    const rank = (x) => { const l = x.toLowerCase(); return l === q ? 0 : l.startsWith(q) ? 1 : l.includes(q) ? 2 : 3; };
    const items = all.filter((x) => rank(x) < 3).sort((a, b) => rank(a) - rank(b)).slice(0, SUGGEST_MAX);
    if (!items.length || (items.length === 1 && items[0].toLowerCase() === q)) return closeSuggest(d);
    let box = d.el.querySelector(".dbd-suggest");
    if (!box) {
      box = document.createElement("div");
      box.className = "dbd-suggest";
      box.setAttribute("role", "listbox");
      box.addEventListener("mousedown", (ev) => {
        ev.preventDefault(); // 保持输入框焦点
        const item = ev.target.closest("[data-i]");
        if (item) pickSuggest(d, Number(item.dataset.i));
      });
      d.el.appendChild(box);
    }
    d.suggest = { box, input, items, start, active: 0, moved: false };
    box.innerHTML = items.map((x, i) => `<div class="dbd-suggest-item${i === 0 ? " active" : ""}" data-i="${i}" role="option">${escapeHtml(x)}</div>`).join("");
    box.hidden = false;
    const r = input.getBoundingClientRect();
    const h = box.offsetHeight;
    const up = window.innerHeight - r.bottom < h + 8 && r.top > h + 8;
    Object.assign(box.style, { left: `${r.left}px`, minWidth: `${Math.max(r.width, 140)}px`, top: `${up ? r.top - h - 4 : r.bottom + 4}px` });
  }

  function closeSuggest(d) {
    if (!d.suggest) return;
    d.suggest.box.hidden = true;
    d.suggest = null;
  }

  function pickSuggest(d, i) {
    const s = d.suggest;
    if (!s || !s.items[i]) return;
    const { input } = s;
    const head = input.value.slice(0, s.start).replace(/\s*$/, "");
    input.value = s.start ? `${head} ${s.items[i]}` : s.items[i];
    closeSuggest(d);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** 浮层打开时接管 ↑↓ / Enter / Esc；Tab 只在用方向键选过之后才采用 */
  function suggestKey(d, ev) {
    const s = d.suggest;
    if (!s || ev.target !== s.input) {
      if (ev.key === "ArrowDown" && ev.target.dataset && ev.target.dataset.suggest && !ev.altKey) {
        openSuggest(d, ev.target);
        if (d.suggest) { ev.preventDefault(); return true; }
      }
      return false;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      s.active = (s.active + (ev.key === "ArrowDown" ? 1 : -1) + s.items.length) % s.items.length;
      s.moved = true;
      s.box.querySelectorAll(".dbd-suggest-item").forEach((el, i) => el.classList.toggle("active", i === s.active));
      s.box.children[s.active].scrollIntoView({ block: "nearest" });
      return true;
    }
    if (ev.key === "Enter" || (ev.key === "Tab" && s.moved)) {
      ev.preventDefault();
      pickSuggest(d, s.active);
      return true;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeSuggest(d);
      return true;
    }
    return false;
  }

  function bindSuggest(d) {
    d.el.addEventListener("input", (ev) => {
      if (ev.isTrusted && ev.target.dataset && ev.target.dataset.suggest) openSuggest(d, ev.target);
    });
    d.el.addEventListener("focusin", (ev) => {
      const t = ev.target;
      if (t.dataset && t.dataset.suggest && t.dataset.suggest !== "types" && !t.value.trim()) openSuggest(d, t);
    });
    d.el.addEventListener("focusout", (ev) => { if (d.suggest && ev.target === d.suggest.input) closeSuggest(d); });
    d.el.addEventListener("scroll", (ev) => { if (d.suggest && !(ev.target instanceof Element && ev.target.closest(".dbd-suggest"))) closeSuggest(d); }, true);
  }

  function rerenderPanes(d) {
    const map = { cols: colsPane, idx: idxPane, fk: fkPane };
    for (const [id, fn] of Object.entries(map)) {
      const pane = d.el.querySelector(`.dbd-pane[data-pane="${id}"]`);
      if (pane) pane.innerHTML = fn(d);
    }
    closeSuggest(d);
  }

  function listOf(d, kind) {
    return kind === "col" ? d.next.columns : kind === "idx" ? d.next.indexes : d.next.fks;
  }

  function onClick(d, ev) {
    const tabBtn = ev.target.closest("[data-dpane]");
    if (tabBtn) {
      d.pane = tabBtn.dataset.dpane;
      d.el.querySelectorAll(".dbd-tab").forEach((b) => b.classList.toggle("active", b === tabBtn));
      d.el.querySelectorAll(".dbd-pane").forEach((p) => p.classList.toggle("active", p.dataset.pane === d.pane));
      return;
    }
    const btn = ev.target.closest("[data-dact]");
    if (!btn) return;
    const act = btn.dataset.dact;
    if (act === "add-col") {
      const n = d.next.columns.length + 1;
      d.next.columns.push({ key: newKey("c"), name: upperIfOracle(d, `column_${n}`), type: DEFAULT_TEXT_TYPE[d.tab.dialect] || "text", nullable: true, defaultValue: null, comment: "", isPk: false, autoIncrement: false });
      rerenderPanes(d);
      recompute(d);
      const last = d.el.querySelector('.dbd-pane[data-pane="cols"] tbody tr:last-child [data-f="name"]');
      if (last) { last.focus(); last.select(); }
    } else if (act === "add-idx") {
      const idx = { key: newKey("i"), name: "", columns: [], unique: false, autoName: true };
      idx.name = autoIndexName(d, idx);
      d.next.indexes.push(idx);
      rerenderPanes(d);
      recompute(d);
      const last = d.el.querySelector('.dbd-pane[data-pane="idx"] tbody tr:last-child [data-f="columns"]');
      if (last) last.focus();
    } else if (act === "add-fk") {
      const fk = { key: newKey("f"), name: "", columns: [], refTable: "", refGroup: "", refColumns: [], autoName: true };
      fk.name = autoFkName(d, fk);
      d.next.fks.push(fk);
      rerenderPanes(d);
      recompute(d);
      const last = d.el.querySelector('.dbd-pane[data-pane="fk"] tbody tr:last-child [data-f="columns"]');
      if (last) last.focus();
    } else if (act === "remove" || act === "restore") {
      const tr = btn.closest("tr[data-key]");
      const list = listOf(d, btn.dataset.kind);
      const i = list.findIndex((x) => x.key === tr.dataset.key);
      if (i < 0) return;
      if (act === "restore") list[i].dropped = false;
      else if (list[i].key.includes(":new:")) list.splice(i, 1);
      else list[i].dropped = true;
      rerenderPanes(d);
      recompute(d);
    } else if (act === "save") save(d);
    else if (act === "reload") reload(d);
    else if (act === "open-data") d.panel.openDesignedTable && d.panel.openDesignedTable(d.tab);
    else if (act === "copy-sql") copyText(d.plan.statements.map((s) => s + ";").join("\n\n"), "SQL 已复制", 1500);
    else if (act === "sql-console") d.panel.openSqlInConsole && d.panel.openSqlInConsole(d.tab, d.plan.statements.map((s) => s + ";").join("\n\n"));
  }

  async function reload(d) {
    if (d.plan.statements.length) {
      const ok = await d.ctx.confirmDialog({ title: "重新读取结构", message: "会放弃还没保存的修改，确认？", okText: "放弃并重新读取", danger: true });
      if (!ok) return;
    }
    load(d);
  }

  // ---------------------------------------------------------------------------
  // 保存：可事务的方言整体执行、失败回滚；其余逐条执行、失败即停并说明已生效的部分
  // ---------------------------------------------------------------------------

  function showError(d, html) {
    const box = d.el.querySelector(".dbd-error");
    if (!box) return;
    box.hidden = !html;
    box.innerHTML = html || "";
  }

  async function execute(d, statements) {
    const { ctx, tab } = d;
    const useTx = d.caps && d.caps.transactional;
    let txId = null;
    if (useTx) {
      const begin = await ctx.api.dbBeginTransaction(tab.sourceId, tab.db, tab.schema);
      if (!begin || !begin.ok) return { ok: false, index: -1, error: (begin && begin.error) || "开始事务失败", applied: 0, tx: true };
      txId = begin.transactionId;
    }
    for (let i = 0; i < statements.length; i++) {
      let res;
      try {
        res = await ctx.api.dbQuery(tab.sourceId, statements[i], tab.db, tab.schema, 1, { timeoutMs: 120000, transactionId: txId || undefined });
      } catch (error) {
        res = { ok: false, error: error.message || String(error) };
      }
      if (!res || !res.ok) {
        if (txId) await ctx.api.dbRollbackTransaction(tab.sourceId, txId).catch(() => {});
        return { ok: false, index: i, error: (res && res.error) || "执行失败", applied: txId ? 0 : i, tx: !!txId };
      }
    }
    if (txId) {
      const commit = await ctx.api.dbCommitTransaction(tab.sourceId, txId);
      if (!commit || !commit.ok) return { ok: false, index: statements.length, error: (commit && commit.error) || "提交失败", applied: 0, tx: true };
    }
    return { ok: true, applied: statements.length };
  }

  async function save(d) {
    const { ctx, tab } = d;
    if (d.saving || readOnlyReason(d)) return;
    recompute(d);
    const plan = d.plan;
    if (plan.errors.length) {
      showError(d, plan.errors.map((x) => `<div>• ${escapeHtml(x)}</div>`).join(""));
      return;
    }
    if (!plan.statements.length) return;
    if (plan.destructive && plan.destructive.length) {
      const ok = await ctx.confirmDialog({
        title: "确认修改表结构",
        message: `这些修改会影响已有数据：\n\n${plan.destructive.map((x) => "• " + x).join("\n")}\n\n${d.caps.transactional ? "" : "这个数据库的结构修改不能回滚。"}确认保存？`,
        okText: "保存修改", danger: true,
      });
      if (!ok) return;
    }
    d.saving = true;
    recompute(d);
    showError(d, "");
    const res = await execute(d, plan.statements);
    d.saving = false;
    if (!res.ok) {
      const stmt = plan.statements[res.index] || "";
      const applied = res.tx ? "已整体回滚，表结构没有变化。" : res.applied ? `前 ${res.applied} 条已经生效（这个数据库不支持回滚结构修改），请重新读取后核对。` : "没有语句生效。";
      showError(d, `<div class="dbd-err-title">第 ${res.index + 1} 条语句执行失败：${escapeHtml(res.error)}</div>${stmt ? `<pre>${escapeHtml(stmt)}</pre>` : ""}<div>${applied}</div>`);
      recompute(d);
      return;
    }
    const oldTable = tab.table;
    const created = !!tab.create;
    const newTable = d.next.table;
    ctx.toast(created ? `已创建表 ${newTable}` : `已保存 ${plan.statements.length} 处修改`, "success", 2400);
    tab.create = false;
    tab.table = newTable;
    if (d.panel.onDesignSaved) d.panel.onDesignSaved(tab, { oldTable, newTable, created });
    load(d);
  }

  /** 读取一张表的结构模型（结构对比等共用）；scope = { sourceId, dialect, db, schema } */
  async function loadModel(ctx, scope, table, comment) {
    const [cols, idx, fks] = await Promise.all([
      ctx.api.dbListColumns(scope.sourceId, scope.db, scope.schema, table),
      ctx.api.dbIndexes ? ctx.api.dbIndexes(scope.sourceId, scope.db, scope.schema, table) : Promise.resolve({ ok: true, indexes: [] }),
      ctx.api.dbForeignKeys(scope.sourceId, scope.db, scope.schema, table),
    ].map((p) => Promise.resolve(p).catch(() => null)));
    if (!cols || !cols.ok || !cols.columns) return null;
    return modelFromMeta(scope.dialect, table, comment || "", cols.columns, idx && idx.ok ? idx.indexes : [], fks && fks.ok ? fks.data : null);
  }

  /** 执行一组结构语句：transactional 时整体事务，失败回滚；否则逐条执行、失败即停 */
  async function runStatements(ctx, scope, statements, transactional) {
    const fake = { ctx, tab: scope, caps: { transactional } };
    return execute(fake, statements);
  }

  return { create, loadModel, runStatements, modelFromMeta };
})();
