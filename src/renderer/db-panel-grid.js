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
      selectedRows: new Set(), // 多选行（页内行号）；anchorRow 为 Shift 连选锚点
      anchorRow: -1,
      dragSel: null, // 按住拖拽框选行：{ anchor, moved }
      suppressRnClick: false,
      editor: null, // { rowIdx, col, input }
      seq: 0,
    };
    g.el.className = "dbg";
    g.el.tabIndex = -1; // 让 Delete / Alt+Insert 等快捷键可冒泡到网格
    g.el.innerHTML = DbViews.gridShell(tab);
    bindEvents(g);
    load(g);
    return {
      el: g.el,
      refresh: () => load(g),
      dispose: () => closeRowMenu(g),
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
    g.selectedRows.clear();
    g.anchorRow = -1;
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
    applySelection(g);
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
        // 未填的列显示 <默认>：INSERT 时该列不出现，走 DEFAULT（自增列因此能正常工作）
        const unset = !(c.name in nr.values);
        const disp = unset ? '<span class="dbv-null">&lt;默认&gt;</span>' : cellDisplay(nr.values[c.name], nr.values[c.name] === null);
        return `<td class="dbg-cell new" data-ni="${ni}" data-col="${escapeHtml(c.name)}" data-tip="双击编辑">${disp}</td>`;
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
    // 自动提交模式下单元格编辑已即时落库，仅新行仍需显式提交
    const pendingNews = tab.newRows ? tab.newRows.length : 0;
    bar.querySelector('[data-gaction="submit"]').disabled = tab.txMode === "auto" ? !pendingNews : !n;
    bar.querySelector('[data-gaction="revert"]').disabled = tab.txMode === "auto" ? !pendingNews : !n;
    const delBtn = bar.querySelector('[data-gaction="delete-row"]');
    const selN = g.selectedRows.size;
    delBtn.disabled = !selN;
    delBtn.querySelector(".dbg-del-label").textContent = selN > 1 ? `删除 ${selN} 行` : "删除行";
    delBtn.setAttribute("data-tip", "删除选中行（Delete；手动提交模式下为标记，再按一次取消）");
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
    // PyCharm 式内联编辑：输入框直接填满单元格，无按钮条；Enter/点别处提交，Esc 取消，Ctrl+Shift+N 写 NULL
    wrap.innerHTML = long ? `<textarea rows="3" spellcheck="false"></textarea>` : `<input type="text" spellcheck="false" />`;
    td.appendChild(wrap);
    td.classList.add("editing");
    const input = wrap.querySelector(long ? "textarea" : "input");
    input.value = curIsNull ? "" : String(cur);
    // 新行留空 = 不设该列（INSERT 走 DEFAULT）；改已有行留空 = 写 NULL
    input.placeholder = isNew ? "留空=默认值 · Ctrl+Shift+N 写 NULL" : "留空即 NULL";
    input.title = "Enter 提交 · Tab 下一格 · Ctrl+Shift+N 写 NULL · Esc 取消 · 点别处自动提交";
    input.focus();
    input.select();
    // isNull 仅在 Ctrl+Shift+N 或已有行留空提交时成立；输入任意字符即为具体值
    g.editor = { ri, ni, col, input, wrap, isNull: false };
    const myEd = g.editor;
    // 点别处即提交；用 myEd 守卫避免 Tab/Enter 转场到新编辑器后的误提交
    input.addEventListener("blur", () => {
      if (g.editor === myEd) commitEditor(g);
    });
    input.addEventListener("keydown", async (ev) => {
      const isArea = input.tagName === "TEXTAREA";
      if (ev.key === "Escape") {
        ev.stopPropagation();
        closeEditor(g, true);
      } else if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === "n" || ev.key === "N")) {
        // 无按钮后的写 NULL 入口（新行留空=DEFAULT，显式 NULL 只能走这里）
        ev.preventDefault();
        ev.stopPropagation();
        if (!g.editor) return;
        g.editor.isNull = true;
        const nullNi = g.editor.ni;
        await commitEditor(g);
        // 自动提交模式：新行写 NULL 后即落库（与回车一致）
        if (nullNi !== null && nullNi !== undefined && g.tab.txMode === "auto") await submitNewRows(g);
      } else if (ev.key === "Tab") {
        // DataGrip 式连续录入：Tab 下一格、Shift+Tab 上一格、行尾 Tab 到下一行（新行行尾再增一行）
        ev.preventDefault();
        ev.stopPropagation();
        const { ri, ni, col } = g.editor;
        await commitEditor(g);
        await moveCellEditor(g, ri, ni, col, ev.shiftKey ? -1 : 1);
      } else if (ev.key === "Enter" && (!isArea || ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        const ni = g.editor.ni;
        await commitEditor(g);
        // 自动提交模式：新行回车即落库
        if (ni !== null && ni !== undefined && g.tab.txMode === "auto") await submitNewRows(g);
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

  async function commitEditor(g) {
    const ed = g.editor;
    if (!ed) return;
    const { tab } = g;
    const value = ed.input.value;
    const isNull = ed.isNull || value === "";
    closeEditor(g, false);
    // 新行留空 = 从 values 里去掉该列（INSERT 语句不出现此列，走 DEFAULT；自增主键因此免填）
    if (ed.ni !== null && ed.ni !== undefined && value === "" && !ed.isNull) {
      delete tab.newRows[ed.ni].values[ed.col];
      renderTable(g);
      renderEditBar(g);
      return;
    }
    await applyEdit(g, ed.ri, ed.ni, ed.col, isNull ? null : value, isNull);
  }

  /** Tab/Shift+Tab 在可见单元格间移动编辑器；跨行：已有行 → 下一已有行 → 新行；新行行尾 → 再增一行 */
  async function moveCellEditor(g, ri, ni, col, dir) {
    const { tab } = g;
    const cols = tab.columns.filter((c) => !tab.hiddenCols.has(c.name)).map((c) => c.name);
    const ci = cols.indexOf(col);
    if (ci < 0) return;
    const isNew = ni !== null && ni !== undefined;
    let tRi = ri;
    let tNi = ni;
    let tCi = ci + dir;
    if (tCi >= cols.length) {
      if (isNew) {
        if (ni === tab.newRows.length - 1) {
          if (tab.txMode === "auto") await submitNewRows(g); // 离开新行即落库（自动模式）
          addRow(g); // 连续录入
          return;
        }
        tNi = ni + 1;
      } else if (ri < tab.rows.length - 1) {
        tRi = ri + 1;
        tNi = null;
      } else if (tab.newRows.length) {
        tRi = null;
        tNi = 0;
      } else return;
      tCi = 0;
    } else if (tCi < 0) {
      if (isNew && ni > 0) {
        tNi = ni - 1;
      } else if (!isNew && ri > 0) {
        tRi = ri - 1;
      } else return;
      tCi = cols.length - 1;
    }
    const sel = tNi !== null && tNi !== undefined
      ? `td[data-ni="${tNi}"][data-col="${CSS.escape(cols[tCi])}"]`
      : `td[data-ri="${tRi}"][data-col="${CSS.escape(cols[tCi])}"]`;
    const td = g.el.querySelector(sel);
    if (td) openEditor(g, td);
  }

  /** 记录一次单元格更改；自动提交模式直接落库 */
  async function applyEdit(g, ri, ni, col, value, isNull) {
    const { ctx, tab } = g;
    if (ni !== null && ni !== undefined) {
      // 新行编辑一律先缓冲：自动提交模式在回车 / Tab 离开该行时落库（避免每改一格就 INSERT 出一条残缺行）
      tab.newRows[ni].values[col] = isNull ? null : value;
      renderTable(g);
      renderEditBar(g);
      return;
    }
    const row = tab.rows[ri];
    const orig = row ? row[col] : undefined;
    const origIsNull = orig === null || orig === undefined;
    // 未改动不记脏：输入框值恒为字符串，需与原值字符串化比对（数字 1 vs "1" 不算改）
    if ((origIsNull && isNull) || (!origIsNull && !isNull && String(orig) === String(value))) {
      const prev = tab.edits.get(ri);
      if (prev && col in prev) {
        delete prev[col];
        if (!Object.keys(prev).length) tab.edits.delete(ri);
        renderTable(g);
        renderEditBar(g);
      }
      return;
    }
    let rowEdits = tab.edits.get(ri);
    if (!rowEdits) {
      rowEdits = {};
      tab.edits.set(ri, rowEdits);
    }
    rowEdits[col] = { value, isNull };
    if (tab.txMode === "auto") {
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
      if (!Object.keys(nr.values).length) {
        tab.newRows.shift(); // 未填任何列的空行不落库（防“添加行后反悔”被提交成全 DEFAULT 幻影行）
        continue;
      }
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
    if (tab.txMode === "auto") await load(g);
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
      if (!Object.keys(nr.values).length) {
        tab.newRows.shift(); // 空行不落库
        continue;
      }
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

  function addRow(g, baseValues) {
    const { tab } = g;
    tab.newRows.push({ values: baseValues ? { ...baseValues } : {} });
    renderTable(g);
    renderEditBar(g);
    const tr = g.el.querySelector(`tr[data-new="${tab.newRows.length - 1}"]`);
    if (tr) {
      tr.scrollIntoView({ block: "nearest" });
      const td = tr.querySelector("td.dbg-cell");
      if (td) openEditor(g, td); // 即添即输：直接打开第一个单元格的编辑器
    }
  }

  /** 克隆一行为待插入新行（DataGrip Clone Row）；自增列不复制，交给 DEFAULT */
  function cloneRow(g, ri) {
    const { tab } = g;
    const row = tab.rows[ri];
    if (!row) return;
    const values = {};
    for (const c of tab.columns) {
      const meta = tab.colMetaMap && tab.colMetaMap.get(c.name);
      if (meta && /auto_increment|identity/i.test(meta.extra || "")) continue;
      values[c.name] = row[c.name];
    }
    addRow(g, values);
  }

  /** 删除所有选中行：自动提交模式立即落库；手动模式为标记/取消标记（提交时生效） */
  async function deleteSelected(g) {
    const { ctx, tab } = g;
    if (tab.readonly) return;
    const list = [...g.selectedRows].filter((ri) => tab.rows[ri]).sort((a, b) => a - b);
    if (!list.length) return;
    if (tab.txMode === "auto") {
      const ok = await ctx.confirmDialog({
        title: "删除行",
        message: `确认删除选中的 ${list.length} 行？该操作立即生效。`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      let done = 0;
      for (const ri of list) {
        const row = tab.rows[ri];
        const r = await ctx.api.dbDeleteRow(tab.sourceId, {
          db: tab.db, schema: tab.schema, table: tab.table,
          pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
        });
        if (!r.ok) {
          ctx.showErrorToast(`删除失败（已删 ${done}/${list.length}）：${r.error}`);
          load(g);
          return;
        }
        done++;
      }
      ctx.toast(`已删除 ${done} 行`, "info", 1500);
      load(g);
      return;
    }
    const allMarked = list.every((ri) => tab.deleted.has(ri));
    for (const ri of list) (allMarked ? tab.deleted.delete(ri) : tab.deleted.add(ri));
    renderTable(g);
    renderEditBar(g);
  }

  // ---------------------------------------------------------------------------
  // 行选择（点行号；Shift 连选 / Ctrl 多选 / 任意位置拖拽框选 / Ctrl+A 全选本页）
  // ---------------------------------------------------------------------------

  function selectRow(g, ri, ev) {
    const s = g.selectedRows;
    if (ev.shiftKey && g.anchorRow >= 0) {
      rangeSelect(g, g.anchorRow, ri);
      return;
    }
    if (ev.ctrlKey || ev.metaKey) {
      s.has(ri) ? s.delete(ri) : s.add(ri);
      g.anchorRow = ri;
    } else {
      s.clear();
      s.add(ri);
      g.anchorRow = ri;
    }
    applySelection(g);
    renderEditBar(g);
    g.el.focus({ preventScroll: true });
  }

  function rangeSelect(g, a, b) {
    g.selectedRows.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) g.selectedRows.add(i);
    g.anchorRow = a; // 框选后锚点跟到框选起点，后续 Shift 点选从这里连选
    applySelection(g);
    renderEditBar(g);
    g.el.focus({ preventScroll: true });
  }

  /** Ctrl+A 全选本页（只含已落库行，不含底部待插入新行） */
  function selectAll(g) {
    const n = (g.tab.rows || []).length;
    if (!n) return;
    g.selectedRows.clear();
    for (let i = 0; i < n; i++) g.selectedRows.add(i);
    g.anchorRow = 0;
    applySelection(g);
    renderEditBar(g);
    g.el.focus({ preventScroll: true });
  }

  /** 清空行选择（点空白处 / Esc） */
  function clearSelection(g) {
    if (!g.selectedRows.size) return;
    g.selectedRows.clear();
    g.anchorRow = -1;
    applySelection(g);
    renderEditBar(g);
  }

  /** 同格内拖选文字（没跨行）后跟着的那次 click：不折叠多选 */
  function wasTextDrag(g, ev) {
    const d = g.lastDown;
    g.lastDown = null;
    if (!d || (!ev.clientX && !ev.clientY)) return false;
    return Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 6;
  }

  function applySelection(g) {
    g.el.querySelectorAll("tr[data-row]").forEach((tr) => {
      tr.classList.toggle("selected", g.selectedRows.has(Number(tr.dataset.row)));
    });
  }

  // ---------------------------------------------------------------------------
  // 行右键菜单（复用面板 .db-ctx 样式）
  // ---------------------------------------------------------------------------

  function showRowMenu(g, x, y, tr) {
    closeRowMenu(g);
    const { tab } = g;
    const isNew = tr.dataset.new !== undefined;
    const n = g.selectedRows.size;
    let items;
    if (isNew) {
      items = [
        { id: "add", label: "添加行", icon: "plus" },
        { id: "drop-new", label: "移除此新行", icon: "close", danger: true },
      ];
    } else if (tab.readonly) {
      items = [{ id: "add", label: "添加行", icon: "plus" }];
    } else {
      items = [
        { id: "add", label: "添加行", icon: "plus" },
        { id: "clone", label: "克隆此行", icon: "copy" },
        "-",
        { id: "del", label: n > 1 ? `删除选中的 ${n} 行` : "删除此行", icon: "trash", danger: true },
      ];
    }
    const menu = document.createElement("div");
    menu.className = "db-ctx-wrap";
    menu.innerHTML = DbViews.contextMenu(items);
    document.body.appendChild(menu);
    const rect = menu.firstElementChild.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
    menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
    menu.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-ctx]");
      if (!btn) return;
      closeRowMenu(g);
      const id = btn.dataset.ctx;
      if (id === "add") addRow(g);
      else if (id === "clone") cloneRow(g, Number(tr.dataset.row));
      else if (id === "del") deleteSelected(g);
      else if (id === "drop-new") {
        tab.newRows.splice(Number(tr.dataset.new), 1);
        renderTable(g);
        renderEditBar(g);
      }
    });
    setTimeout(() => document.addEventListener("pointerdown", () => closeRowMenu(g), { once: true }), 0);
  }

  function closeRowMenu(g) {
    if (g && g.rowMenu) g.rowMenu = null;
    // 与面板共用同一兜底：全局同时只存在一个右键菜单
    document.querySelectorAll(".db-ctx-wrap").forEach((m) => m.remove());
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
      if (g.suppressRnClick) {
        g.suppressRnClick = false; // 拖选结束后的那一次 click 不再折叠选区 / 展开 JSON
        return;
      }
      const rn = ev.target.closest("td.dbg-rn");
      if (rn) {
        const tr = rn.closest("tr[data-row]");
        if (!tr) return;
        selectRow(g, Number(tr.dataset.row), ev);
        return;
      }
      const td = ev.target.closest("td.dbg-cell");
      if (td) {
        const tr = td.closest("tr[data-row]");
        // 点数据格即选中该行（与点行号同语义：Shift 连选 / Ctrl 点选）；同格拖选文字不碰选区
        if (tr && !ev.target.closest("input, textarea, select, button, a, .dbg-editor") && !wasTextDrag(g, ev)) {
          selectRow(g, Number(tr.dataset.row), ev);
        }
        if (ev.target.closest('[data-json="1"]')) showCellDetail(g, td);
        return;
      }
      // 点空白处（末行下方 / 空结果提示 / 底部栏空隙）清空选择；表头、工具栏、弹层不管这里
      if (
        !ev.target.closest(
          "tr[data-row], tr[data-new], thead, input, textarea, select, button, a, .dbg-editor, .dbg-toolbar, .db-ctx-wrap, .db-ddl-wrap, .dbg-where-pop, .dbg-sort-pop, .dbg-export-pop, .dbg-cols-pop, [data-gaction]"
        ) &&
        ev.target.closest(".dbg-scroll, .dbg-footer")
      ) {
        clearSelection(g);
      }
    });

    // PyCharm 式框选：行号列或数据单元格按住拖拽即框选连续行；Ctrl 按住时不启动（保留多选切换语义）
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.target.closest("tr[data-row]")) g.lastDown = { x: ev.clientX, y: ev.clientY };
      if (ev.ctrlKey || ev.metaKey) return;
      if (ev.target.closest("input, textarea, select, button, a, .dbg-editor")) return;
      const tr = ev.target.closest("tr[data-row]");
      if (!tr) return;
      const ri = Number(tr.dataset.row);
      g.dragSel = { anchor: ev.shiftKey && g.anchorRow >= 0 ? g.anchorRow : ri, moved: false };
    });
    el.addEventListener("pointerover", (ev) => {
      if (!g.dragSel || !(ev.buttons & 1)) return;
      const tr = ev.target.closest("tr[data-row]");
      if (!tr) return;
      const ri = Number(tr.dataset.row);
      if (!g.dragSel.moved && ri === g.dragSel.anchor) return; // 同行内移动不碰选区（不干扰文本选择/双击）
      g.dragSel.moved = true;
      rangeSelect(g, g.dragSel.anchor, ri);
    });
    const endDrag = () => {
      if (g.dragSel && g.dragSel.moved) g.suppressRnClick = true;
      g.dragSel = null;
    };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);

    el.addEventListener("contextmenu", (ev) => {
      const tr = ev.target.closest("tr[data-row], tr[data-new]");
      if (!tr) return;
      ev.preventDefault();
      ev.stopPropagation(); // 面板级 contextmenu 会全局清菜单，不能让它收到
      // 右键未选中的行 → 先把它变成唯一选中行（与 DataGrip 一致）
      if (tr.dataset.row !== undefined && !g.selectedRows.has(Number(tr.dataset.row))) {
        selectRow(g, Number(tr.dataset.row), ev);
      }
      showRowMenu(g, ev.clientX, ev.clientY, tr);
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
        g.tab.pageSize = Number(sel.value) || 500;
        g.tab.page = 0;
        load(g);
      }
    });

    el.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "r") {
        ev.preventDefault();
        load(g);
        return;
      }
      if (ev.target.closest("input, textarea, select, .dbg-editor")) return; // 编辑器内的按键归编辑器
      if ((ev.ctrlKey || ev.metaKey) && (ev.key === "a" || ev.key === "A")) {
        ev.preventDefault();
        selectAll(g);
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        submit(g);
      } else if (ev.key === "Delete" || ev.key === "Backspace") {
        if (g.selectedRows.size) {
          ev.preventDefault();
          deleteSelected(g);
        }
      } else if (ev.key === "Escape") {
        if (g.selectedRows.size) {
          ev.preventDefault();
          ev.stopPropagation(); // 别冒到面板级 Esc（会关闭整个数据库面板），只清空选择
          clearSelection(g);
        }
      } else if (ev.altKey && ev.key === "Insert") {
        ev.preventDefault();
        addRow(g);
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
      case "delete-row": deleteSelected(g); break;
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
