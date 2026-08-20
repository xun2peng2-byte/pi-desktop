// 表数据网格 —— 浏览 / 过滤 / 排序 / 分页 / 单元格编辑 / 待定更改提交 / 导出 / DDL
"use strict";

/* global escapeHtml, DbViews */

window.DbGrid = (() => {
  const CELL_TEXT_LIMIT = 80;
  const TX_KEY = "piDesktop.dbTxMode";

  function create({ ctx, panel, tab }) {
    const g = {
      ctx, panel, tab,
      el: document.createElement("div"),
      loading: false,
      selectedRow: -1,
      editor: null, // { rowIdx, col, input }
      seq: 0,
    };
    g.el.className = "dbg";
    g.el.innerHTML = DbViews.gridShell(tab);
    bindEvents(g);
    load(g);
    return {
      el: g.el,
      refresh: () => load(g),
      dispose: () => {},
      isDirty: () => dirtyCount(tab) > 0,
    };
  }

  // ---------------------------------------------------------------------------
  // 状态辅助
  // ---------------------------------------------------------------------------

  function dirtyCount(tab) {
    return (tab.edits ? tab.edits.size : 0) + (tab.newRows ? tab.newRows.length : 0) + (tab.deleted ? tab.deleted.size : 0);
  }

  function ensureEditState(tab) {
    if (!tab.edits) tab.edits = new Map();
    if (!tab.newRows) tab.newRows = [];
    if (!tab.deleted) tab.deleted = new Set();
    if (!tab.hiddenCols) tab.hiddenCols = new Set();
    if (!tab.orderBy) tab.orderBy = [];
    if (!tab.page) tab.page = 0;
    if (!tab.pageSize) tab.pageSize = 500;
    if (!tab.txMode) tab.txMode = localStorage.getItem(TX_KEY) || "manual";
  }

  /** 行的主键值（供编辑定位）；sqlite 的 rowid 伪列映射到 __rowid__ */
  function pkValuesOf(tab, row) {
    const out = {};
    for (const c of tab.pk || []) {
      out[c] = c === "rowid" ? row.__rowid__ : row[c];
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 数据加载
  // ---------------------------------------------------------------------------

  async function load(g) {
    const { ctx, tab } = g;
    ensureEditState(tab);
    const seq = ++g.seq;
    setLoading(g, true);
    // 列元数据（类型/中文注释）与数据并行拉取；注释用于列头 title 与 WHERE 补全
    const [res, metaRes] = await Promise.all([
      ctx.api.dbOpenTable(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table,
        where: tab.where, orderBy: tab.orderBy,
        offset: tab.page * tab.pageSize, limit: tab.pageSize,
      }),
      ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, tab.table),
    ]);
    if (metaRes.ok) {
      tab.colMeta = metaRes.columns;
      tab.colMetaMap = new Map(metaRes.columns.map((c) => [c.name, c]));
    }
    setLoading(g, false);
    if (seq !== g.seq) return; // 期间又发了新请求
    if (!res.ok) {
      g.tab.loadError = res.error;
      renderStatus(g);
      ctx.showErrorToast(`打开表失败：${res.error}`, res.driverMissing ? "驱动未安装" : undefined);
      return;
    }
    tab.loadError = null;
    tab.columns = res.data.columns.filter((c) => c.name !== "__rowid__");
    tab.hasRowid = res.data.columns.some((c) => c.name === "__rowid__");
    tab.rows = res.data.rows;
    tab.total = res.data.total;
    tab.pk = res.data.pk || [];
    tab.edits.clear();
    tab.newRows = [];
    tab.deleted.clear();
    g.selectedRow = -1;
    renderTable(g);
    renderStatus(g);
    renderEditBar(g);
  }

  function setLoading(g, on) {
    g.loading = on;
    g.el.classList.toggle("loading", on);
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function renderTable(g) {
    const { tab } = g;
    const table = g.el.querySelector(".dbg-table");
    const empty = g.el.querySelector(".dbg-empty");
    const cols = tab.columns.filter((c) => !tab.hiddenCols.has(c.name));
    table.innerHTML = theadHtml(tab, cols) + tbodyHtml(tab, cols);
    empty.hidden = !!(tab.rows && tab.rows.length);
    if (!tab.rows || !tab.rows.length) {
      empty.textContent = tab.loadError ? "" : "没有数据 —— 调整过滤条件或添加一行";
    } else {
      empty.textContent = "";
    }
    table.querySelectorAll("th[data-col]").forEach((th) => {
      th.addEventListener("click", () => toggleSort(g, th.dataset.col));
    });
  }

  function theadHtml(tab, cols) {
    const ord = {};
    for (const o of tab.orderBy) ord[o.column] = o.dir;
    return `<thead><tr><th class="dbg-rn">#</th>${cols
      .map((c) => {
        const dir = ord[c.name];
        const pk = (tab.pk || []).includes(c.name);
        const meta = tab.colMetaMap ? tab.colMetaMap.get(c.name) : null;
        const title = [meta && meta.type ? meta.type : c.type, meta && meta.comment ? meta.comment : ""]
          .filter(Boolean)
          .join(" — ");
        const commentChip = meta && meta.comment ? `<span class="dbg-col-comment">${escapeHtml(meta.comment)}</span>` : "";
        return `<th data-col="${escapeHtml(c.name)}" class="${dir ? "sorted" : ""}" data-tip="${escapeHtml(title)}">
          ${pk ? '<span class="dbg-pk" data-tip="主键">' + DbViews.icon("pk") + "</span>" : ""}
          <span class="dbg-col-name">${escapeHtml(c.name)}</span>${commentChip}
          <span class="dbg-sort">${dir === "asc" ? "↑" : dir === "desc" ? "↓" : ""}</span>
        </th>`;
      })
      .join("")}</tr></thead>`;
  }

  function tbodyHtml(tab, cols) {
    const rows = (tab.rows || [])
      .map((row, ri) => rowHtml(tab, cols, row, ri))
      .join("");
    const news = tab.newRows
      .map((nr, ni) => newRowHtml(tab, cols, nr, ni))
      .join("");
    return `<tbody>${rows}${news}</tbody>`;
  }

  function rowHtml(tab, cols, row, ri) {
    const edited = tab.edits.get(ri) || {};
    const deleted = tab.deleted.has(ri);
    const cells = cols
      .map((c) => {
        const change = edited[c.name];
        const val = change ? change.value : row[c.name];
        const isNull = change ? change.isNull : val === null;
        const cls = ["dbg-cell", change ? "edited" : "", deleted ? "deleted" : ""].join(" ");
        return `<td class="${cls}" data-ri="${ri}" data-col="${escapeHtml(c.name)}" data-tip="双击编辑">${cellDisplay(val, isNull)}</td>`;
      })
      .join("");
    return `<tr class="${deleted ? "row-deleted" : ""}" data-row="${ri}"><td class="dbg-rn">${ri + 1 + tab.page * tab.pageSize}</td>${cells}</tr>`;
  }

  function newRowHtml(tab, cols, nr, ni) {
    const cells = cols
      .map((c) => {
        const val = nr.values[c.name];
        return `<td class="dbg-cell new" data-ni="${ni}" data-col="${escapeHtml(c.name)}" data-tip="双击编辑">${cellDisplay(val, val === null || val === undefined)}</td>`;
      })
      .join("");
    return `<tr class="row-new" data-new="${ni}"><td class="dbg-rn">＋</td>${cells}</tr>`;
  }

  /** 单元格展示：null / 布尔 / 数字 / JSON / 长文本 分级渲染 */
  function cellDisplay(val, isNull) {
    if (isNull || val === null || val === undefined) return '<span class="dbv-null">&lt;null&gt;</span>';
    if (typeof val === "boolean") return `<span class="dbv-bool ${val}">${val}</span>`;
    if (typeof val === "number") return `<span class="dbv-num">${escapeHtml(String(val))}</span>`;
    const s = String(val);
    if (looksLikeJson(s)) {
      return `<span class="dbv-json" data-json="1" data-tip="点击展开 JSON">${s.length > 40 ? escapeHtml(s.slice(0, 40)) + "…" : escapeHtml(s)}</span>`;
    }
    if (s.length > CELL_TEXT_LIMIT) {
      return `<span class="dbv-text" data-tip="${escapeHtml(s)}">${escapeHtml(s.slice(0, CELL_TEXT_LIMIT))}<span class="dbv-more">…</span></span>`;
    }
    return `<span class="dbv-text">${escapeHtml(s)}</span>`;
  }

  function looksLikeJson(s) {
    const t = s.trim();
    if (!((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) return false;
    try {
      JSON.parse(t);
      return true;
    } catch {
      return false;
    }
  }

  function renderStatus(g) {
    const { tab } = g;
    const status = g.el.querySelector(".dbg-status");
    const pageInfo = g.el.querySelector(".dbg-page-info");
    if (tab.loadError) {
      status.innerHTML = `<span class="dbg-err">${escapeHtml(tab.loadError)}</span>`;
      pageInfo.textContent = "";
      return;
    }
    const total = tab.total != null ? tab.total : "?";
    const pages = pageCount(tab);
    status.innerHTML = `${tab.pk && tab.pk.length ? "" : '<span class="dbg-nopk" data-tip="无主键：编辑将按整行快照匹配">无声明主键</span>'}<span class="dbg-rows-label">${total} 行</span>`;
    pageInfo.textContent = `${tab.page + 1} / ${pages}`;
    g.el.querySelector('[data-gaction="page-prev"]').disabled = tab.page <= 0;
    g.el.querySelector('[data-gaction="page-first"]').disabled = tab.page <= 0;
    g.el.querySelector('[data-gaction="page-next"]').disabled = tab.page >= pages - 1;
    g.el.querySelector('[data-gaction="page-last"]').disabled = tab.page >= pages - 1;
  }

  function pageCount(tab) {
    return Math.max(1, Math.ceil((tab.total || 0) / tab.pageSize));
  }

  function renderEditBar(g) {
    const { tab } = g;
    const bar = g.el.querySelector(".dbg-editbar");
    const n = dirtyCount(tab);
    bar.hidden = false;
    if (tab.readonly) {
      const news = tab.newRows ? tab.newRows.length : 0;
      bar.querySelector(".dbg-pending-label").innerHTML =
        '<span class="dbg-nopk" data-tip="ClickHouse 是 OLAP 数据库，行级 UPDATE/DELETE 为重量级 mutation">OLAP 只读</span>' +
        (news ? `<span class="dbg-pending-n">${news} 行待插入</span>` : "");
      bar.querySelector('[data-gaction="add-row"]').hidden = false;
      const submitBtn = bar.querySelector('[data-gaction="submit"]');
      submitBtn.hidden = false;
      submitBtn.disabled = !news;
      PiTooltip.setText(submitBtn, "插入选中行（INSERT）");
      for (const act of ["revert", "delete-row"]) bar.querySelector(`[data-gaction="${act}"]`).hidden = true;
      g.panel.updateTabDirty(tab, news > 0);
      return;
    }
    const label = bar.querySelector(".dbg-pending-label");
    label.innerHTML =
      `<button class="dbg-tx-toggle" data-gaction="tx-toggle" data-tip="点击切换提交模式">${tab.txMode === "auto" ? "自动提交" : "手动提交"}</button>` +
      (n ? `<span class="dbg-pending-n">${n} 项待定更改</span>` : '<span class="dbg-clean">无更改</span>');
    bar.querySelector('[data-gaction="submit"]').disabled = !n || tab.txMode === "auto";
    bar.querySelector('[data-gaction="revert"]').disabled = !n || tab.txMode === "auto";
    bar.querySelector('[data-gaction="delete-row"]').disabled = g.selectedRow < 0;
    g.panel.updateTabDirty(tab, n > 0);
  }

  // ---------------------------------------------------------------------------
  // 排序 / 分页 / 过滤
  // ---------------------------------------------------------------------------

  function toggleSort(g, col) {
    const { tab } = g;
    const cur = tab.orderBy.find((o) => o.column === col);
    if (!cur) tab.orderBy = [{ column: col, dir: "asc" }];
    else if (cur.dir === "asc") tab.orderBy = [{ column: col, dir: "desc" }];
    else tab.orderBy = [];
    tab.page = 0;
    g.el.querySelector(".dbg-order-label").textContent = DbViews.orderLabel(tab.orderBy);
    load(g);
  }

  function applyWhere(g, value) {
    g.tab.where = value.trim();
    g.tab.page = 0;
    g.el.querySelector(".dbg-where-clear").hidden = !g.tab.where;
    load(g);
  }

  // ---------------------------------------------------------------------------
  // 编辑
  // ---------------------------------------------------------------------------

  function openEditor(g, td) {
    closeEditor(g, true);
    const { tab } = g;
    const ri = td.dataset.ri !== undefined ? Number(td.dataset.ri) : null;
    const ni = td.dataset.ni !== undefined ? Number(td.dataset.ni) : null;
    // 只读（OLAP）：存量行禁改，新行（待 INSERT）仍可编辑
    if (tab.readonly && ni === null) {
      g.ctx.toast("OLAP 只读：行级修改请用 SQL 控制台执行 ALTER … UPDATE", "warning", 3200);
      return;
    }
    const col = td.dataset.col;
    if (!col) return;
    const isNew = ni !== null;
    const row = isNew ? tab.newRows[ni].values : tab.rows[ri];
    const edited = !isNew && tab.edits.get(ri);
    const cur = isNew ? row[col] : edited && col in edited ? edited[col].value : row[col];
    const curIsNull = cur === null || cur === undefined;

    const wrap = document.createElement("div");
    wrap.className = "dbg-editor";
    const long = !curIsNull && String(cur).length > 60;
    wrap.innerHTML = `
      ${long ? `<textarea rows="3" spellcheck="false"></textarea>` : `<input type="text" spellcheck="false" />`}
      <div class="dbg-editor-bar">
        <button class="db-btn sm" data-ed="null" data-tip="设为 NULL">∅ NULL</button>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-ed="cancel">取消</button>
        <button class="db-btn sm accent" data-ed="ok">确定</button>
      </div>`;
    td.appendChild(wrap);
    td.classList.add("editing");
    const input = wrap.querySelector(long ? "textarea" : "input");
    input.value = curIsNull ? "" : String(cur);
    input.placeholder = "NULL（留空即 NULL）";
    input.focus();
    input.select();
    // isNull 仅在显式点「∅ NULL」或留空提交时成立；输入任意字符即为具体值
    g.editor = { ri, ni, col, input, wrap, isNull: false };

    wrap.querySelector('[data-ed="ok"]').addEventListener("click", () => commitEditor(g));
    wrap.querySelector('[data-ed="cancel"]').addEventListener("click", () => closeEditor(g, true));
    wrap.querySelector('[data-ed="null"]').addEventListener("click", () => {
      g.editor.isNull = true;
      commitEditor(g);
    });
    input.addEventListener("keydown", (ev) => {
      const isArea = input.tagName === "TEXTAREA";
      if (ev.key === "Escape") {
        ev.stopPropagation();
        closeEditor(g, true);
      } else if (ev.key === "Enter" && (!isArea || ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        g.editor.isNull = false;
        commitEditor(g);
      }
    });
  }

  function closeEditor(g, cancel) {
    if (!g.editor) return;
    const { wrap } = g.editor;
    const td = wrap.closest("td");
    wrap.remove();
    if (td) td.classList.remove("editing");
    g.editor = null;
  }

  function commitEditor(g) {
    const ed = g.editor;
    if (!ed) return;
    const { tab } = g;
    const value = ed.input.value;
    const isNull = ed.isNull || value === "";
    closeEditor(g, false);
    applyEdit(g, ed.ri, ed.ni, ed.col, isNull ? null : value, isNull);
  }

  /** 记录一次单元格更改；自动提交模式直接落库 */
  async function applyEdit(g, ri, ni, col, value, isNull) {
    const { ctx, tab } = g;
    if (ni !== null && ni !== undefined) {
      tab.newRows[ni].values[col] = isNull ? null : value;
      renderTable(g);
      renderEditBar(g);
      if (tab.txMode === "auto") await submitNewRows(g);
      return;
    }
    let rowEdits = tab.edits.get(ri);
    if (!rowEdits) {
      rowEdits = {};
      tab.edits.set(ri, rowEdits);
    }
    rowEdits[col] = { value, isNull };
    if (tab.txMode === "auto") {
      const row = tab.rows[ri];
      const r = await ctx.api.dbUpdateCell(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table, column: col, value, isNull,
        pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
      });
      if (r.ok) {
        row[col] = isNull ? null : value;
        delete rowEdits[col];
        if (!Object.keys(rowEdits).length) tab.edits.delete(ri);
        ctx.toast("已更新", "info", 1500);
      } else {
        ctx.showErrorToast(`更新失败：${r.error}`);
      }
    }
    renderTable(g);
    renderEditBar(g);
  }

  async function submitNewRows(g) {
    const { ctx, tab } = g;
    while (tab.newRows.length) {
      const nr = tab.newRows[0];
      let r;
      try {
        r = await ctx.api.dbInsertRow(tab.sourceId, { db: tab.db, schema: tab.schema, table: tab.table, values: nr.values });
      } catch (error) {
        r = { ok: false, error: error.message || String(error) };
      }
      if (!r.ok) {
        renderTable(g);
        renderEditBar(g);
        ctx.showErrorToast(`插入失败：${r.error}`);
        return;
      }
      tab.newRows.shift();
    }
    if (tab.txMode === "auto") load(g);
  }

  // ---------------------------------------------------------------------------
  // 提交 / 回滚 / 增删行
  // ---------------------------------------------------------------------------

  async function submit(g) {
    const { ctx, tab } = g;
    const total = dirtyCount(tab);
    if (!total) return;
    let done = 0;
    const fail = (stage, err) => {
      renderTable(g);
      renderEditBar(g);
      ctx.showErrorToast(`${stage}失败（已提交 ${done}/${total}）：${err}`);
    };

    for (const [ri, cols] of [...tab.edits.entries()]) {
      const row = tab.rows[ri];
      for (const [col, ch] of Object.entries(cols)) {
        const r = await ctx.api.dbUpdateCell(tab.sourceId, {
          db: tab.db, schema: tab.schema, table: tab.table, column: col,
          value: ch.value, isNull: ch.isNull,
          pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
        });
        if (!r.ok) return fail("更新", r.error);
        done++;
      }
    }
    while (tab.newRows.length) {
      const nr = tab.newRows[0];
      let r;
      try {
        r = await ctx.api.dbInsertRow(tab.sourceId, { db: tab.db, schema: tab.schema, table: tab.table, values: nr.values });
      } catch (error) {
        return fail("插入", error.message || String(error));
      }
      if (!r.ok) return fail("插入", r.error);
      tab.newRows.shift();
      done++;
    }
    for (const ri of [...tab.deleted]) {
      const row = tab.rows[ri];
      const r = await ctx.api.dbDeleteRow(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table,
        pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
      });
      if (!r.ok) return fail("删除", r.error);
      done++;
    }
    ctx.toast(`已提交 ${done} 项更改`, "info", 2200);
    load(g);
  }

  async function revert(g) {
    const ok = await g.ctx.confirmDialog({ title: "回滚待定更改", message: "放弃所有未提交的编辑、新增与删除？", okText: "回滚", danger: true });
    if (!ok) return;
    load(g);
  }

  function addRow(g) {
    const { tab } = g;
    tab.newRows.push({ values: {} });
    renderTable(g);
    renderEditBar(g);
    const tr = g.el.querySelector(`tr[data-new="${tab.newRows.length - 1}"]`);
    if (tr) tr.scrollIntoView({ block: "nearest" });
  }

  async function deleteRow(g) {
    const { ctx, tab } = g;
    const ri = g.selectedRow;
    if (ri < 0 || !tab.rows[ri]) return;
    if (tab.txMode === "auto") {
      const ok = await ctx.confirmDialog({ title: "删除行", message: `确认删除第 ${ri + 1 + tab.page * tab.pageSize} 行？该操作立即生效。`, okText: "删除", danger: true });
      if (!ok) return;
      const row = tab.rows[ri];
      const r = await ctx.api.dbDeleteRow(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table,
        pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
      });
      if (!r.ok) return ctx.showErrorToast(`删除失败：${r.error}`);
      ctx.toast("已删除", "info", 1500);
      load(g);
      return;
    }
    tab.deleted.has(ri) ? tab.deleted.delete(ri) : tab.deleted.add(ri);
    renderTable(g);
    renderEditBar(g);
  }

  // ---------------------------------------------------------------------------
  // 导出 / DDL / 列显示
  // ---------------------------------------------------------------------------

  function exportRows(g, format) {
    const { ctx, tab } = g;
    const cols = tab.columns.filter((c) => !tab.hiddenCols.has(c.name));
    const rows = tab.rows || [];
    let content = "";
    let name = tab.table;
    let filters = [];
    if (format === "csv") {
      content = toCsv(cols, rows);
      name += ".csv";
      filters = [{ name: "CSV", extensions: ["csv"] }];
    } else if (format === "json") {
      content = JSON.stringify(rows.map((r) => pickCols(r, cols)), null, 2);
      name += ".json";
      filters = [{ name: "JSON", extensions: ["json"] }];
    } else {
      content = toInsertSql(tab, cols, rows);
      name += ".sql";
      filters = [{ name: "SQL", extensions: ["sql"] }];
    }
    ctx.api.dbSaveExport({ content, defaultName: name, filters }).then((r) => {
      if (r && r.ok && !r.canceled) ctx.toast(`已导出到 ${r.filePath}`, "info", 3000);
      else if (r && !r.ok) ctx.showErrorToast(`导出失败：${r.error}`);
    });
  }

  function pickCols(row, cols) {
    const out = {};
    for (const c of cols) out[c.name] = row[c.name];
    return out;
  }

  function toCsv(cols, rows) {
    const escCsv = (v) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = cols.map((c) => escCsv(c.name)).join(",");
    const body = rows.map((r) => cols.map((c) => escCsv(r[c.name])).join(",")).join("\n");
    return head + "\n" + body;
  }

  function toInsertSql(tab, cols, rows) {
    const q = tab.dialect === "mysql" ? (s) => "`" + s + "`" : (s) => '"' + s + '"';
    const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
    return rows
      .map((r) => `INSERT INTO ${q(tab.table)} (${cols.map((c) => q(c.name)).join(", ")}) VALUES (${cols.map((c) => lit(r[c.name])).join(", ")});`)
      .join("\n");
  }

  async function showDdl(g) {
    const { ctx, tab } = g;
    closeDdl(g);
    const r = await ctx.api.dbDdl(tab.sourceId, { db: tab.db, schema: tab.schema, table: tab.table });
    if (!r.ok) return ctx.showErrorToast(`获取 DDL 失败：${r.error}`);
    const drawer = document.createElement("div");
    drawer.className = "db-ddl-wrap";
    drawer.innerHTML = DbViews.ddlDrawer(`${tab.table} — DDL`, r.ddl);
    g.el.querySelector(".dbg-wrap").appendChild(drawer);
  }

  function closeDdl(g) {
    const old = g.el.querySelector(".db-ddl-wrap");
    if (old) old.remove();
  }

  function copyDdl(g) {
    const pre = g.el.querySelector(".db-ddl-body");
    if (pre) copyText(pre.textContent, "DDL 已复制", 1500);
  }

  function toggleTxMode(g) {
    const { tab } = g;
    tab.txMode = tab.txMode === "auto" ? "manual" : "auto";
    localStorage.setItem(TX_KEY, tab.txMode);
    renderEditBar(g);
  }

  function showSortPopover(g) {
    const { tab } = g;
    closePopovers(g);
    const pop = document.createElement("div");
    pop.className = "db-pop dbg-sort-pop";
    const cur = tab.orderBy[0];
    pop.innerHTML =
      `<div class="db-pop-title">排序（点击切换 升序 → 降序 → 取消）</div>` +
      tab.columns
        .map((c) => {
          const active = cur && cur.column === c.name ? cur.dir : "";
          return `<button class="db-pop-item" data-sort-col="${escapeHtml(c.name)}"><span>${escapeHtml(c.name)}</span><span class="db-pop-dim">${active === "asc" ? "↑ 升序" : active === "desc" ? "↓ 降序" : ""}</span></button>`;
        })
        .join("");
    positionPop(g, pop, g.el.querySelector('[data-gaction="order-by"]'));
    pop.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-sort-col]");
      if (!btn) return;
      closePopovers(g);
      toggleSort(g, btn.dataset.sortCol);
    });
  }

  function showColumnsPopover(g) {
    const { tab } = g;
    closePopovers(g);
    const pop = document.createElement("div");
    pop.className = "db-pop dbg-cols-pop";
    pop.innerHTML =
      `<div class="db-pop-title">显示列</div>` +
      tab.columns
        .map(
          (c) => `<label class="db-pop-check"><input type="checkbox" data-col="${escapeHtml(c.name)}" ${tab.hiddenCols.has(c.name) ? "" : "checked"} /><span>${escapeHtml(c.name)}</span><span class="db-pop-dim">${escapeHtml(c.type || "")}</span></label>`
        )
        .join("");
    positionPop(g, pop, g.el.querySelector('[data-gaction="columns"]'));
    pop.addEventListener("change", (ev) => {
      const cb = ev.target.closest("input[data-col]");
      if (!cb) return;
      cb.checked ? tab.hiddenCols.delete(cb.dataset.col) : tab.hiddenCols.add(cb.dataset.col);
      renderTable(g);
    });
  }

  function showExportPopover(g) {
    closePopovers(g);
    const pop = document.createElement("div");
    pop.className = "db-pop";
    pop.innerHTML = `<div class="db-pop-title">导出当前页</div>` + ["csv", "json", "insert"]
      .map((f) => `<button class="db-pop-item" data-fmt="${f}">${f === "csv" ? "CSV" : f === "json" ? "JSON" : "INSERT 语句"}</button>`)
      .join("");
    positionPop(g, pop, g.el.querySelector('[data-gaction="export"]'));
    pop.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-fmt]");
      if (!btn) return;
      closePopovers(g);
      exportRows(g, btn.dataset.fmt);
    });
  }

  function positionPop(g, pop, anchor) {
    g.el.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const gr = g.el.getBoundingClientRect();
    pop.style.top = r.bottom - gr.top + 6 + "px";
    pop.style.right = Math.max(8, gr.right - r.right) + "px";
    pop.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    setTimeout(() => document.addEventListener("pointerdown", () => closePopovers(g), { once: true }), 0);
  }

  function closePopovers(g) {
    g.el.querySelectorAll(".db-pop").forEach((p) => p.remove());
  }

  // ---------------------------------------------------------------------------
  // 单元格详情弹层（JSON 美化 / 长文本）
  // ---------------------------------------------------------------------------

  function showCellDetail(g, td) {
    const span = td.querySelector('[data-json="1"]');
    if (!span) return;
    closePopovers(g);
    let pretty = span.textContent;
    try {
      pretty = JSON.stringify(JSON.parse(rawCellValue(g, td)), null, 2);
    } catch { /* 保持原文 */ }
    const pop = document.createElement("div");
    pop.className = "db-pop db-cell-pop";
    pop.innerHTML = `
      <div class="db-pop-title">${escapeHtml(td.dataset.col || "")}</div>
      <pre class="db-cell-detail">${escapeHtml(pretty)}</pre>
      <div class="db-cell-pop-actions"><button class="db-btn sm" data-act="copy">${DbViews.icon("copy")}<span>复制</span></button></div>`;
    g.el.appendChild(pop);
    const r = td.getBoundingClientRect();
    const gr = g.el.getBoundingClientRect();
    pop.style.top = Math.min(r.bottom - gr.top + 4, gr.height - 320) + "px";
    pop.style.left = Math.max(8, Math.min(r.left - gr.left, gr.width - 480)) + "px";
    pop.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    pop.querySelector('[data-act="copy"]').addEventListener("click", () => {
      copyText(pretty);
    });
    setTimeout(() => document.addEventListener("pointerdown", () => closePopovers(g), { once: true }), 0);
  }

  function rawCellValue(g, td) {
    const { tab } = g;
    const ri = Number(td.dataset.ri);
    const col = td.dataset.col;
    const row = tab.rows[ri];
    return row ? String(row[col] ?? "") : "";
  }

  // ---------------------------------------------------------------------------
  // WHERE 过滤框：列名补全（带中文注释）+ 操作符提示
  // ---------------------------------------------------------------------------

  const WHERE_OPERATORS = ["=", "!=", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IN", "NOT IN", "IS NULL", "IS NOT NULL", "BETWEEN"];
  const WHERE_KEYWORDS = ["AND", "OR", "NOT", "NULL"];
  const WHERE_CMP_DELAY_MS = 120;
  let whereCmpTimer = null;

  /** 解析 WHERE 输入上下文：字符串内不提示；词首→列/关键字；列名后→操作符 */
  function whereContext(tab, text, pos) {
    const before = text.slice(0, pos);
    const squote = (before.match(/'/g) || []).length;
    const dquote = (before.match(/"/g) || []).length;
    if (squote % 2 === 1 || dquote % 2 === 1) return null; // 字符串字面量内
    const wordMatch = /([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5$]*)$/.exec(before);
    const prefix = wordMatch ? wordMatch[1] : "";
    const head = before.slice(0, before.length - prefix.length).trimEnd();
    const prevMatch = /([A-Za-z_][\w$]*)$/.exec(head);
    const prev = prevMatch ? prevMatch[1] : "";
    const colNames = new Set((tab.colMeta || []).map((c) => c.name.toLowerCase()));
    // 前缀恰好是完整列名（刚接受补全/打完列名）→ 直接给操作符
    if (prefix && colNames.has(prefix.toLowerCase())) return { mode: "operator", prefix: "" };
    if (!prefix && prev && colNames.has(prev.toLowerCase())) return { mode: "operator", prefix: "" };
    return { mode: "column", prefix };
  }

  function whereItems(tab, ctxx) {
    if (ctxx.mode === "operator") {
      return WHERE_OPERATORS.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    const prefix = ctxx.prefix.toLowerCase();
    const cols = (tab.colMeta || []).map((c) => ({
      label: c.name,
      kind: "col",
      dim: [c.type, c.comment].filter(Boolean).join(" · "),
      comment: (c.comment || "").toLowerCase(),
    }));
    const kws = WHERE_KEYWORDS.map((k) => ({ label: k, kind: "kw", dim: "" }));
    if (!prefix) return cols.concat(kws);
    return cols
      .filter((it) => it.label.toLowerCase().startsWith(prefix) || (it.comment && it.comment.includes(prefix)))
      .concat(kws.filter((it) => it.label.toLowerCase().startsWith(prefix)));
  }

  function scheduleWhereCmp(g) {
    clearTimeout(whereCmpTimer);
    whereCmpTimer = setTimeout(() => recomputeWhereCmp(g), WHERE_CMP_DELAY_MS);
  }

  function recomputeWhereCmp(g) {
    if (!g.el.isConnected) return; // 面板/标签已关闭
    const input = g.el.querySelector(".dbg-where");
    const ctxx = whereContext(g.tab, input.value, input.selectionStart);
    if (!ctxx) return closeWhereCmp(g);
    const items = whereItems(g.tab, ctxx).slice(0, 40);
    if (!items.length) return closeWhereCmp(g);
    g.whereCmp = { open: true, items, index: 0, prefix: ctxx.prefix, mode: ctxx.mode };
    renderWhereCmp(g);
  }

  function renderWhereCmp(g) {
    const cmp = g.whereCmp;
    let pop = g.el.querySelector(".dbg-where-pop");
    if (!pop) {
      pop = document.createElement("div");
      pop.className = "dbg-where-pop";
      g.el.querySelector(".dbg-toolbar").appendChild(pop);
      pop.addEventListener("pointerdown", (ev) => {
        const item = ev.target.closest(".dbw-item");
        if (!item) return;
        ev.preventDefault(); // 防输入框失焦
        cmp.index = Number(item.dataset.i);
        acceptWhereCmp(g);
      });
    }
    pop.innerHTML = cmp.items
      .map(
        (it, i) => `
      <div class="dbw-item${i === cmp.index ? " active" : ""}" data-i="${i}">
        <span class="dbw-kind ${it.kind}">${it.kind === "col" ? "列" : it.kind === "op" ? "符" : "词"}</span>
        <span class="dbw-name">${escapeHtml(it.label)}</span>
        ${it.dim ? `<span class="dbw-dim" data-tip="${escapeHtml(it.dim)}">${escapeHtml(it.dim)}</span>` : ""}
      </div>`
      )
      .join("");
    const input = g.el.querySelector(".dbg-where");
    const ir = input.getBoundingClientRect();
    const tr = g.el.querySelector(".dbg-toolbar").getBoundingClientRect();
    pop.style.left = ir.left - tr.left + "px";
    pop.style.top = ir.bottom - tr.top + 4 + "px";
    pop.hidden = false;
    const active = pop.querySelector(".active");
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  function moveWhereCmp(g, delta) {
    const cmp = g.whereCmp;
    cmp.index = (cmp.index + delta + cmp.items.length) % cmp.items.length;
    renderWhereCmp(g);
  }

  function acceptWhereCmp(g) {
    const cmp = g.whereCmp;
    if (!cmp) return;
    const item = cmp.items[cmp.index];
    const input = g.el.querySelector(".dbg-where");
    if (cmp.mode === "operator") {
      input.value = input.value.slice(0, input.selectionStart) + " " + item.label + " " + input.value.slice(input.selectionStart);
    } else {
      const start = input.selectionStart - cmp.prefix.length;
      input.value = input.value.slice(0, start) + item.label + input.value.slice(input.selectionStart);
      input.selectionStart = input.selectionEnd = start + item.label.length;
    }
    closeWhereCmp(g);
    input.focus();
    scheduleWhereCmp(g); // 列名接受后链式提示操作符
  }

  function closeWhereCmp(g) {
    g.whereCmp = null;
    const pop = g.el.querySelector(".dbg-where-pop");
    if (pop) pop.hidden = true;
  }

  /** 弹层开启时优先消化导航键；返回 true 表示事件已被补全处理 */
  function whereCmpKeydown(g, ev) {
    const cmp = g.whereCmp;
    if (!cmp || !cmp.open) return false;
    if (ev.key === "ArrowDown") moveWhereCmp(g, 1);
    else if (ev.key === "ArrowUp") moveWhereCmp(g, -1);
    else if (ev.key === "Enter" || ev.key === "Tab") acceptWhereCmp(g);
    else if (ev.key === "Escape") closeWhereCmp(g);
    else return false;
    ev.preventDefault();
    ev.stopPropagation();
    return true;
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------

  function bindEvents(g) {
    const { el } = g;

    el.addEventListener("click", (ev) => {
      const act = ev.target.closest("[data-gaction]");
      if (act) {
        handleAction(g, act.dataset.gaction);
        return;
      }
      const rn = ev.target.closest("td.dbg-rn");
      if (rn) {
        const tr = rn.closest("tr[data-row]");
        if (!tr) return;
        g.el.querySelectorAll("tr.selected").forEach((t) => t.classList.remove("selected"));
        tr.classList.add("selected");
        g.selectedRow = Number(tr.dataset.row);
        renderEditBar(g);
        return;
      }
      const td = ev.target.closest("td.dbg-cell");
      if (td && ev.target.closest('[data-json="1"]')) showCellDetail(g, td);
    });

    el.addEventListener("dblclick", (ev) => {
      const td = ev.target.closest("td.dbg-cell");
      if (!td || td.classList.contains("editing")) return;
      openEditor(g, td);
    });

    const where = el.querySelector(".dbg-where");
    where.addEventListener("keydown", (ev) => {
      if (whereCmpKeydown(g, ev)) return;
      if (ev.key === "Enter") {
        applyWhere(g, where.value);
        closeWhereCmp(g);
      }
      ev.stopPropagation();
    });
    where.addEventListener("input", () => scheduleWhereCmp(g));
    where.addEventListener("focus", () => scheduleWhereCmp(g));
    where.addEventListener("blur", () => setTimeout(() => closeWhereCmp(g), 120));
    where.addEventListener("click", () => scheduleWhereCmp(g));

    el.addEventListener("change", (ev) => {
      const sel = ev.target.closest(".dbg-page-size");
      if (sel) {
        tab.pageSize = Number(sel.value) || 500;
        tab.page = 0;
        load(g);
      }
    });

    el.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "r") {
        ev.preventDefault();
        load(g);
      }
    });
  }

  function handleAction(g, action) {
    const { tab } = g;
    switch (action) {
      case "refresh": load(g); break;
      case "clear-where": g.el.querySelector(".dbg-where").value = ""; applyWhere(g, ""); break;
      case "order-by": showSortPopover(g); break;
      case "tx-toggle": toggleTxMode(g); break;
      case "page-prev": tab.page = Math.max(0, tab.page - 1); load(g); break;
      case "page-first": tab.page = 0; load(g); break;
      case "page-next": tab.page++; load(g); break;
      case "page-last": tab.page = pageCount(tab) - 1; load(g); break;
      case "page-size": break; // change 事件处理
      case "add-row": addRow(g); break;
      case "delete-row": deleteRow(g); break;
      case "submit": submit(g); break;
      case "revert": revert(g); break;
      case "export": showExportPopover(g); break;
      case "columns": showColumnsPopover(g); break;
      case "ddl": showDdl(g); break;
      case "close-ddl": closeDdl(g); break;
      case "copy-ddl": copyDdl(g); break;
      case "tx-mode": break;
    }
  }

  return { create };
})();
