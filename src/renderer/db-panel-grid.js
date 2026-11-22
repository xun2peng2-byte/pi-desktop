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
      findText: "", // 页内查找（本地，不发查询）
      localFilters: new Map(), // col -> { op: "eq"|"ne", value } 本地列过滤
      activeCell: null, // { ri|ni, col } 复制/粘贴的锚点
      menuCtx: null, // 右键菜单上下文（单元格过滤 / 关联行）
      fks: null, // 外键（跳转关联行）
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
      dispose: () => {
        closeRowMenu(g);
        if (g.autoTimer) clearTimeout(g.autoTimer);
      },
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

  async function confirmDiscard(g) {
    return !dirtyCount(g.tab) || g.ctx.confirmDialog({
      title: "保留待定更改？",
      message: "继续刷新或切换页面会放弃未提交的编辑、新行和删除标记。请先提交，或确认放弃。",
      okText: "放弃更改并继续",
      danger: true,
    });
  }

  async function navigate(g, change) {
    if (!await confirmDiscard(g)) return;
    const { page, pageSize, where, orderBy } = g.tab;
    change();
    if (!await load(g, { discard: true })) {
      Object.assign(g.tab, { page, pageSize, where, orderBy });
      g.el.querySelector(".dbg-where").value = where || "";
      g.el.querySelector(".dbg-where-clear").hidden = !where;
      g.el.querySelector(".dbg-order-label").textContent = DbViews.orderLabel(orderBy);
    }
  }

  async function load(g, { discard = false, automatic = false } = {}) {
    const { ctx, tab } = g;
    ensureEditState(tab);
    if (dirtyCount(tab) && !discard) {
      if (automatic) return scheduleAutoRefresh(g);
      if (!await confirmDiscard(g)) return;
    }
    const pending = JSON.stringify([[...tab.edits], tab.newRows, [...tab.deleted]]);
    const seq = ++g.seq;
    setLoading(g, true);
    // 列元数据（类型/中文注释）与数据并行拉取；注释用于列头 title 与 WHERE 补全
    const [dataResult, metaResult] = await Promise.allSettled([
      ctx.api.dbOpenTable(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table,
        where: tab.where, orderBy: tab.orderBy,
        offset: tab.page * tab.pageSize, limit: tab.pageSize,
      }),
      ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, tab.table),
    ]);
    if (seq !== g.seq) return false; // 后发请求仍在进行，不能清掉其 loading
    setLoading(g, false);
    const res = dataResult.status === "fulfilled" ? dataResult.value : { ok: false, error: String(dataResult.reason?.message || dataResult.reason) };
    const metaRes = metaResult.status === "fulfilled" ? metaResult.value : null;
    if (metaRes?.ok) {
      tab.colMeta = metaRes.columns;
      tab.colMetaMap = new Map(metaRes.columns.map((c) => [c.name, c]));
    }
    if (pending !== JSON.stringify([[...tab.edits], tab.newRows, [...tab.deleted]])) {
      ctx.toast("加载期间产生了新编辑，已保留待定更改，请确认后重试", "warning");
      return false;
    }
    if (!res.ok) {
      g.tab.loadError = res.error;
      renderStatus(g);
      ctx.showErrorToast(`打开表失败：${res.error}`, res.driverMissing ? "驱动未安装" : undefined);
      scheduleAutoRefresh(g);
      return false;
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
    loadForeignKeys(g);
    scheduleAutoRefresh(g);
    return true;
  }

  /** 自动刷新（PyCharm Update Interval）：仅定时重拉当前页，不打断待提交更改 */
  function scheduleAutoRefresh(g) {
    if (g.autoTimer) {
      clearTimeout(g.autoTimer);
      g.autoTimer = null;
    }
    const seconds = Number(g.tab.autoRefresh) || 0;
    if (!seconds) return;
    g.autoTimer = setTimeout(() => load(g, { automatic: true }), seconds * 1000);
  }

  /** 外键元数据预取（“跳转关联行”右键菜单用，失败不影响使用） */
  async function loadForeignKeys(g) {
    const { ctx, tab } = g;
    if (tab.readonly || typeof ctx.api.dbForeignKeys !== "function") return;
    try {
      const r = await ctx.api.dbForeignKeys(tab.sourceId, tab.db, tab.schema, tab.table);
      g.fks = r && r.ok ? r.data : null;
    } catch {
      g.fks = null;
    }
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
    applyRowVisibility(g);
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
      const reason = tab.readonlyReason || "OLAP 只读";
      bar.querySelector(".dbg-pending-label").innerHTML =
        `<span class="dbg-nopk" data-tip="${escapeHtml(tab.readonlyHint || "只读视图：仅允许插入新行")}">${escapeHtml(reason)}</span>` +
        (news ? `<span class="dbg-pending-n">${news} 行待插入</span>` : "");
      bar.querySelector('[data-gaction="add-row"]').hidden = tab.allowInsert === false;
      const submitBtn = bar.querySelector('[data-gaction="submit"]');
      submitBtn.hidden = tab.allowInsert === false;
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
    navigate(g, () => {
      const cur = tab.orderBy.find((o) => o.column === col);
      if (!cur) tab.orderBy = [{ column: col, dir: "asc" }];
      else if (cur.dir === "asc") tab.orderBy = [{ column: col, dir: "desc" }];
      else tab.orderBy = [];
      tab.page = 0;
      g.el.querySelector(".dbg-order-label").textContent = DbViews.orderLabel(tab.orderBy);
    });
  }

  function applyWhere(g, value) {
    navigate(g, () => {
      g.tab.where = value.trim();
      g.tab.page = 0;
      g.el.querySelector(".dbg-where").value = g.tab.where;
      g.el.querySelector(".dbg-where-clear").hidden = !g.tab.where;
    });
  }

  // ---------------------------------------------------------------------------
  // 编辑
  // ---------------------------------------------------------------------------

  function openEditor(g, td) {
    closeEditor(g, true);
    const { tab } = g;
    const ri = td.dataset.ri !== undefined ? Number(td.dataset.ri) : null;
    const ni = td.dataset.ni !== undefined ? Number(td.dataset.ni) : null;
    // 只读保护（OLAP 或数据源只读保护）：存量行禁改，新行（待 INSERT）在允许插入时仍可编辑
    if (tab.readonly && (ni === null || tab.allowInsert === false)) {
      const msg = tab.allowInsert === false
        ? "当前数据源为只读保护模式，禁止修改数据"
        : "OLAP 只读：行级修改请用 SQL 控制台执行 ALTER … UPDATE";
      g.ctx.toast(msg, "warning", 3200);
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
    input.placeholder = isNew ? PiPlatform.shortcutText("留空=默认值 · Ctrl+Shift+N 写 NULL") : "留空即 NULL";
    input.title = PiPlatform.shortcutText("Enter 提交 · Tab 下一格 · Ctrl+Shift+N / Alt+N 写 NULL · Esc 取消 · 点别处自动提交");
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
      } else if (((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === "n" || ev.key === "N")) || (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === "n" || ev.key === "N"))) {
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
      if (r.ok && Number(r.affectedRows) === 0) {
        // 影响 0 行 = 目标行已被他人修改或删除（快照/主键未命中），显式报冲突而不是静默成功
        ctx.showErrorToast("未更新任何行：该行可能已被其他人修改或删除，正在重新加载");
        load(g);
        return;
      }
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
    const ops = [];
    for (const [ri, cols] of [...tab.edits.entries()]) {
      const row = tab.rows[ri];
      for (const [col, ch] of Object.entries(cols)) {
        ops.push({
          kind: "update", column: col, value: ch.value, isNull: ch.isNull,
          pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row,
        });
      }
    }
    for (const nr of tab.newRows) {
      if (Object.keys(nr.values).length) ops.push({ kind: "insert", values: nr.values }); // 空行不落库
    }
    for (const ri of [...tab.deleted]) {
      const row = tab.rows[ri];
      ops.push({ kind: "delete", pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row });
    }
    if (!ops.length) return;

    const r = await applyOps(g, ops);
    if (!r.ok) {
      if (r.partial) load(g, { discard: true }); // 回退路径可能已部分生效，重载对齐
      else { renderTable(g); renderEditBar(g); }
      ctx.showErrorToast(`提交失败：${r.error}${r.transactional ? "（已整批回滚，待定更改仍保留）" : "（部分更改可能已生效）"}`);
      return;
    }
    ctx.toast(`已提交 ${r.applied} 项更改${r.transactional ? "（事务已提交）" : ""}`, "info", 2200);
    tab.edits.clear();
    tab.newRows = [];
    tab.deleted.clear();
    renderEditBar(g);
    load(g);
  }

  /** 批量更改统一走主进程事务 API，不降级为逐条写入。 */
  async function applyOps(g, ops) {
    const { ctx, tab } = g;
    try {
      const r = await ctx.api.dbApplyChanges(tab.sourceId, { db: tab.db, schema: tab.schema, table: tab.table, ops });
      if (!r || r.ok === false) {
        return { ok: false, error: (r && r.error) || "未知错误", applied: 0, transactional: r?.transactional !== false, partial: r?.transactional === false };
      }
      return { ok: true, applied: Number(r.applied) || 0, transactional: r.transactional !== false };
    } catch (error) {
      return { ok: false, error: error.message || String(error), applied: 0, transactional: false, partial: true };
    }
  }

  async function revert(g) {
    const ok = await g.ctx.confirmDialog({ title: "回滚待定更改", message: "放弃所有未提交的编辑、新增与删除？", okText: "回滚", danger: true });
    if (!ok) return;
    load(g, { discard: true });
  }

  function addRow(g, baseValues) {
    const { tab } = g;
    if (tab.allowInsert === false) return;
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
      // 自增 / 标识列与生成列不能显式插入（PyCharm 的 Skip Generated Columns 行为）
      if (meta && (meta.generated || /auto_increment|identity|generated/i.test(meta.extra || ""))) continue;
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
      const ops = list.map((ri) => {
        const row = tab.rows[ri];
        return { kind: "delete", pk: tab.pk, pkValues: pkValuesOf(tab, row), snapshot: row };
      });
      const r = await applyOps(g, ops);
      if (!r.ok) {
        ctx.showErrorToast(`删除失败：${r.error}${r.transactional ? "（已整批回滚）" : ""}`);
        load(g);
        return;
      }
      ctx.toast(`已删除 ${r.applied} 行`, "info", 1500);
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

  function showRowMenu(g, x, y, tr, td) {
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
    // 单元格级：本地过滤（不发查询）+ 外键关联行跳转
    const col = td && td.dataset.col ? td.dataset.col : null;
    if (col) {
      const value = isNew
        ? String(((tab.newRows[Number(tr.dataset.new)] || { values: {} }).values || {})[col] ?? "")
        : cellRawText(tab, Number(tr.dataset.row), col);
      const extra = [
        { id: "filter-eq", label: `只看 ${col} = ${shortValue(value)}`, icon: "filter" },
        { id: "filter-ne", label: `排除 ${col} = ${shortValue(value)}`, icon: "filter" },
        ...fkItemsFor(g, col),
      ];
      items = [...items, "-", ...extra];
    }
    if (g.localFilters.size) items.push("-", { id: "filter-clear", label: `清除本地过滤（${g.localFilters.size} 列）`, icon: "close" });
    g.menuCtx = { tr, td, col };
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
      else if (id === "filter-eq" || id === "filter-ne") {
        const ri = g.menuCtx && g.menuCtx.tr.dataset.row !== undefined ? Number(g.menuCtx.tr.dataset.row) : null;
        const value = ri != null ? cellRawText(tab, ri, col) : "";
        g.localFilters.set(col, { op: id === "filter-eq" ? "eq" : "ne", value });
        applyRowVisibility(g);
      } else if (id === "filter-clear") {
        g.localFilters.clear();
        applyRowVisibility(g);
      } else if (id.startsWith("fk-out:") || id.startsWith("fk-in:")) {
        openRelatedRow(g, id);
      } else if (id === "drop-new") {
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
      content = "\uFEFF" + toCsv(cols, rows);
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
    const q = tab.dialect === "mssql" ? (s) => "[" + String(s).replace(/]/g, "]]") + "]" : tab.dialect === "mysql" ? (s) => "`" + s + "`" : (s) => '"' + s + '"';
    const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : quoteForDialect(tab.dialect, v));
    const table = tab.dialect === "mssql" ? `${q(tab.schema || "dbo")}.${q(tab.table)}` : q(tab.table);
    return rows
      .map((r) => `INSERT INTO ${table} (${cols.map((c) => q(c.name)).join(", ")}) VALUES (${cols.map((c) => lit(r[c.name])).join(", ")});`)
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
    pop.innerHTML =
      `<div class="db-pop-title">导出</div>` +
      [
        ["csv", "当前页 → CSV"], ["json", "当前页 → JSON"], ["insert", "当前页 → INSERT 语句"],
        ["csv-all", "全表 → CSV（后台分页导出）"], ["json-all", "全表 → JSON"], ["insert-all", "全表 → INSERT 语句"],
      ].map(([f, label]) => `<button class="db-pop-item" data-fmt="${f}">${label}</button>`).join("");
    positionPop(g, pop, g.el.querySelector('[data-gaction="export"]'));
    pop.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-fmt]");
      if (!btn) return;
      closePopovers(g);
      const fmt = btn.dataset.fmt;
      if (fmt.endsWith("-all")) exportAll(g, fmt.slice(0, -4));
      else exportRows(g, fmt);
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
    const raw = rawCellValue(g, td);
    const isJson = !!td.querySelector('[data-json="1"]');
    if (!isJson && raw.length <= 80) return;
    closePopovers(g);
    let pretty = raw;
    if (isJson) {
      try {
        pretty = JSON.stringify(JSON.parse(raw), null, 2);
      } catch { /* 保持原文 */ }
    }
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
    const onEsc = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePopovers(g);
        document.removeEventListener("keydown", onEsc, true);
      }
    };
    document.addEventListener("keydown", onEsc, true);
    setTimeout(() => document.addEventListener("pointerdown", () => {
      document.removeEventListener("keydown", onEsc, true);
      closePopovers(g);
    }, { once: true }), 0);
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
        if (!item || !g.whereCmp) return;
        ev.preventDefault(); // 防输入框失焦
        g.whereCmp.index = Number(item.dataset.i);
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
  // 页内查找 / 本地列过滤 / 剪贴板 / 关联行（全部本地，不发查询）
  // ---------------------------------------------------------------------------

  function visibleColumns(tab) {
    return (tab.columns || []).filter((c) => !tab.hiddenCols.has(c.name));
  }

  /** 单元格当前文本（含待提交更改） */
  function cellRawText(tab, ri, col) {
    const row = tab.rows[ri];
    if (!row) return "";
    const change = tab.edits.get(ri) && tab.edits.get(ri)[col];
    const value = change ? (change.isNull ? null : change.value) : row[col];
    return value === null || value === undefined ? "" : String(value);
  }

  function newRowRawText(tab, ni) {
    const nr = tab.newRows[ni];
    if (!nr) return "";
    return visibleColumns(tab).map((c) => (nr.values[c.name] === undefined || nr.values[c.name] === null ? "" : String(nr.values[c.name]))).join(" ");
  }

  /** TSV 单元格：含制表符/换行/引号时加引号转义（Excel 兼容） */
  function tsvCell(value) {
    const s = String(value == null ? "" : value);
    return /[\t\r\n"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** 解析粘贴文本为二维网格（TSV / CSV 混合：优先制表符，否则逗号） */
  function parseTsvGrid(text) {
    const src = String(text == null ? "" : text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const sep = src.includes("\t") ? "\t" : ",";
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; continue; }
        if (ch === '"') { quoted = false; continue; }
        field += ch;
        continue;
      }
      if (ch === '"') { quoted = true; continue; }
      if (ch === sep) { row.push(field); field = ""; continue; }
      if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
      field += ch;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
    return rows;
  }

  function copySelection(g) {
    const cols = visibleColumns(g.tab).map((c) => c.name);
    if (!cols.length) return false;
    const list = [...g.selectedRows].sort((a, b) => a - b).filter((ri) => g.tab.rows[ri]);
    let text = "";
    let cells = 0;
    // 点单单元格时仅复制活动单元格；多行选中或通过行号选中时复制整行 TSV
    if (g.selectionMode === "cell" && list.length <= 1 && g.activeCell && g.activeCell.ri != null && g.activeCell.col) {
      text = tsvCell(cellRawText(g.tab, g.activeCell.ri, g.activeCell.col));
      cells = 1;
    } else if (list.length) {
      text = list.map((ri) => cols.map((c) => tsvCell(cellRawText(g.tab, ri, c))).join("\t")).join("\r\n");
      cells = list.length * cols.length;
    } else if (g.activeCell && g.activeCell.ri != null && g.activeCell.col) {
      text = tsvCell(cellRawText(g.tab, g.activeCell.ri, g.activeCell.col));
      cells = 1;
    } else {
      return false;
    }
    copyText(text, `已复制 ${cells} 格`);
    return true;
  }

  async function pasteFromClipboard(g) {
    if (!g.activeCell || !g.activeCell.col) return g.ctx.toast("先点选一个起始单元格再粘贴", "warning", 2400);
    let text = "";
    try {
      const r = await g.ctx.api.readClipboardText();
      text = r && r.ok ? r.text : "";
    } catch {
      text = "";
    }
    if (!text) return g.ctx.toast("剪贴板为空或不可读", "warning", 2200);
    await pasteText(g, text);
  }

  /** 从锚点单元格向右下展开粘贴；越过末行时自动落到新行（待提交） */
  async function pasteText(g, text) {
    const { tab } = g;
    if (tab.readonly) return g.ctx.toast("只读视图不能粘贴", "warning", 2200);
    const cols = visibleColumns(tab).map((c) => c.name);
    const startCol = cols.indexOf(g.activeCell.col);
    if (startCol < 0) return;
    const grid = parseTsvGrid(text);
    if (!grid.length) return;
    const width = Math.max(...grid.map((r) => r.length));
    if (grid.length * width > 5000) return g.ctx.showErrorToast("粘贴内容过大（超过 5000 格），请拆分后再粘贴");
    const startRi = g.activeCell.ri;
    const startNi = g.activeCell.ni;
    let filled = 0;
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        const col = cols[startCol + c];
        if (!col) continue;
        const raw = grid[r][c];
        const value = raw === "" ? null : raw;
        let ri = null;
        let ni = null;
        if (startNi != null) ni = startNi + r;
        else if (startRi != null && startRi + r < tab.rows.length) ri = startRi + r;
        else if (startRi != null) ni = startRi + r - tab.rows.length;
        if (ni != null) {
          while (tab.newRows.length <= ni) tab.newRows.push({ values: {} });
          if (value === null) delete tab.newRows[ni].values[col];
          else tab.newRows[ni].values[col] = value;
          filled++;
        } else if (ri != null) {
          await applyEdit(g, ri, null, col, value === null ? "" : value, value === null);
          filled++;
        }
      }
    }
    renderTable(g);
    renderEditBar(g);
    g.ctx.toast(`已粘贴 ${filled} 格`, "info", 2000);
  }

  function matchesLocalFilters(tab, ri, filters) {
    if (!filters || !filters.size) return true;
    for (const [col, filter] of filters) {
      const hit = cellRawText(tab, ri, col) === filter.value;
      if (filter.op === "eq" ? !hit : hit) return false;
    }
    return true;
  }

  function applyRowVisibility(g) {
    const { tab } = g;
    const needle = (g.findText || "").trim().toLowerCase();
    let visible = 0;
    for (const tr of g.el.querySelectorAll("tr[data-row]")) {
      const ri = Number(tr.dataset.row);
      const text = visibleColumns(tab).map((c) => cellRawText(tab, ri, c.name)).join(" ");
      const show = (!needle || text.toLowerCase().includes(needle)) && matchesLocalFilters(tab, ri, g.localFilters);
      tr.hidden = !show;
      if (show) visible++;
    }
    for (const tr of g.el.querySelectorAll("tr[data-new]")) {
      const ni = Number(tr.dataset.new);
      tr.hidden = !!needle && !newRowRawText(tab, ni).toLowerCase().includes(needle);
    }
    renderLocalFilterBar(g, visible);
  }

  function renderLocalFilterBar(g, visible) {
    const bar = g.el.querySelector(".dbg-localfilter");
    if (!bar) return;
    const parts = [];
    for (const [col, filter] of g.localFilters) {
      parts.push(
        `<button class="dbg-lf-chip" data-gaction="clear-one-filter" data-col="${escapeHtml(col)}" data-tip="点击移除该本地过滤">` +
        `${escapeHtml(col)} ${filter.op === "eq" ? "=" : "≠"} ${escapeHtml(shortValue(filter.value))}<span>×</span></button>`
      );
    }
    if (g.findText) parts.push(`<span class="dbg-lf-chip find">查找命中 ${visible} 行</span>`);
    bar.innerHTML = parts.join("");
    bar.hidden = !parts.length;
  }

  function shortValue(value) {
    const s = String(value == null ? "" : value);
    return s.length > 18 ? s.slice(0, 18) + "…" : s;
  }

  function fkItemsFor(g, col) {
    const fks = g.fks;
    if (!fks) return [];
    const items = [];
    (fks.out || []).forEach((fk, i) => {
      if (fk.column === col) items.push({ id: `fk-out:${i}`, label: `→ ${fk.refTable}.${fk.refColumn} 的关联行`, icon: "table" });
    });
    (fks.in || []).forEach((fk, i) => {
      if (fk.refColumn === col) items.push({ id: `fk-in:${i}`, label: `← ${fk.table}.${fk.column} 引用本行`, icon: "table" });
    });
    return items.slice(0, 6);
  }

  function quoteForDialect(dialect, value) {
    const s = String(value);
    const escaped = (dialect === "mysql" ? s.replace(/\\/g, "\\\\") : s).replace(/'/g, "''");
    return (dialect === "mssql" ? "N'" : "'") + escaped + "'";
  }

  function openRelatedRow(g, id) {
    const { tab } = g;
    const fks = g.fks || {};
    const [kind, index] = String(id).split(":");
    const fk = kind === "fk-out" ? (fks.out || [])[Number(index)] : (fks.in || [])[Number(index)];
    if (!fk || !g.menuCtx || g.menuCtx.tr.dataset.row === undefined) return;
    const ri = Number(g.menuCtx.tr.dataset.row);
    const raw = cellRawText(tab, ri, g.menuCtx.col);
    const literal = raw === "" ? "NULL" : quoteForDialect(tab.dialect, raw);
    if (kind === "fk-out") {
      openRelated(g, fk.refGroup || "", fk.refTable, raw === "" ? `${fk.refColumn} IS NULL` : `${fk.refColumn} = ${literal}`);
    } else {
      openRelated(g, fk.group || "", fk.table, raw === "" ? `${fk.column} IS NULL` : `${fk.column} = ${literal}`);
    }
  }

  function openRelated(g, group, table, where) {
    if (typeof g.panel.openTableWithFilter !== "function") {
      return g.ctx.toast("当前版本不支持关联行跳转", "warning", 2200);
    }
    const ok = g.panel.openTableWithFilter(g.tab.sourceId, group, table, where);
    if (!ok) g.ctx.showErrorToast(`无法打开关联表 ${table}`);
  }

  async function exportAll(g, format) {
    const { ctx, tab } = g;
    if (g.transferBusy) return ctx.toast("正在执行导入/导出，请稍候…", "info", 1800);
    if (typeof ctx.api.dbExportTable !== "function") return ctx.toast("当前版本不支持全表导出", "warning", 2200);
    g.transferBusy = true;
    ctx.toast(`正在导出「${tab.table}」…`, "info", 2200);
    try {
      const r = await ctx.api.dbExportTable(tab.sourceId, {
        db: tab.db, schema: tab.schema, table: tab.table,
        where: tab.where, orderBy: tab.orderBy, format,
      });
      if (!r || r.canceled) return;
      if (!r.ok) return ctx.showErrorToast(`导出失败：${r.error}`);
      ctx.toast(`已导出 ${r.rows} 行到 ${r.filePath}${r.truncated ? "（超出上限已截断）" : ""}`, "info", 4000);
    } finally {
      g.transferBusy = false;
    }
  }

  async function importFromFile(g) {
    const { ctx, tab } = g;
    if (g.transferBusy) return ctx.toast("正在执行导入/导出，请稍候…", "info", 1800);
    if (tab.allowInsert === false) return ctx.toast("只读数据源不能导入", "warning", 2200);
    const columns = visibleColumns(tab).map((c) => c.name);
    const ok = await ctx.confirmDialog({
      title: "导入数据",
      message: `从 CSV / TSV 文件导入到「${tab.table}」？表头与列名匹配时按名称映射，否则按列顺序；${tab.dialect === "clickhouse" ? "ClickHouse 无事务，仅支持单行导入。" : "整批在一个事务中写入，失败自动回滚。"}`,
      okText: "选择文件",
    });
    if (!ok) return;
    g.transferBusy = true;
    ctx.toast(`正在导入到「${tab.table}」…`, "info", 2200);
    try {
      const r = await ctx.api.dbImportFile(tab.sourceId, { db: tab.db, schema: tab.schema, table: tab.table, columns });
      if (!r || r.canceled) return;
      if (!r.ok) {
        if (r.transactional === false) load(g);
        return ctx.showErrorToast(`导入失败（${r.transactional === false ? "无法确认是否已写入，请刷新核对" : "已回滚"}）：${r.error}`);
      }
      ctx.toast(`已导入 ${r.imported} 行（${r.headerUsed ? "按表头匹配" : "按列顺序"}）`, "info", 3600);
      load(g);
    } finally {
      g.transferBusy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------

  function bindEvents(g) {
    const { el } = g;

    el.addEventListener("click", (ev) => {
      const act = ev.target.closest("[data-gaction]");
      if (act) {
        handleAction(g, act.dataset.gaction, act);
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
        g.selectionMode = "row";
        selectRow(g, Number(tr.dataset.row), ev);
        return;
      }
      const td = ev.target.closest("td.dbg-cell");
      if (td) {
        const tr = td.closest("tr[data-row]");
        g.selectionMode = (ev.shiftKey || ev.ctrlKey || ev.metaKey) ? "row" : "cell";
        // 点数据格即选中该行（与点行号同语义：Shift 连选 / Ctrl 点选）；同格拖选文字不碰选区
        if (tr && !ev.target.closest("input, textarea, select, button, a, .dbg-editor") && !wasTextDrag(g, ev)) {
          selectRow(g, Number(tr.dataset.row), ev);
        }
        if (!ev.target.closest(".dbg-editor")) {
          g.el.querySelectorAll("td.dbg-cell.active-cell").forEach((cell) => cell.classList.remove("active-cell"));
          td.classList.add("active-cell");
          g.activeCell = {
            ri: td.dataset.ri !== undefined ? Number(td.dataset.ri) : null,
            ni: td.dataset.ni !== undefined ? Number(td.dataset.ni) : null,
            col: td.dataset.col || null,
          };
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
      showRowMenu(g, ev.clientX, ev.clientY, tr, ev.target.closest("td.dbg-cell"));
    });

    el.addEventListener("dblclick", (ev) => {
      const td = ev.target.closest("td.dbg-cell");
      if (!td || td.classList.contains("editing")) return;
      openEditor(g, td);
    });

    const findInput = el.querySelector(".dbg-find-input");
    if (findInput) {
      findInput.addEventListener("input", () => {
        g.findText = findInput.value;
        const clear = el.querySelector(".dbg-find-clear");
        if (clear) clear.hidden = !g.findText;
        applyRowVisibility(g);
      });
      findInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          findInput.value = "";
          g.findText = "";
          const clear = el.querySelector(".dbg-find-clear");
          if (clear) clear.hidden = true;
          applyRowVisibility(g);
        }
        ev.stopPropagation();
      });
    }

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
      const auto = ev.target.closest(".dbg-autorefresh");
      if (auto) {
        g.tab.autoRefresh = Number(auto.value) || 0;
        scheduleAutoRefresh(g);
        return;
      }
      const sel = ev.target.closest(".dbg-page-size");
      if (sel) {
        navigate(g, () => {
          g.tab.pageSize = Number(sel.value) || 500;
          g.tab.page = 0;
        }).then(() => { sel.value = String(g.tab.pageSize); });
      }
    });

    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && g.el.querySelector('.pv-select-trigger[aria-expanded="true"]')) return; // 下拉打开时由其自身处理关闭
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "r") {
        ev.preventDefault();
        load(g);
        return;
      }
      if (ev.target.closest("input, textarea, select, .dbg-editor")) return; // 编辑器内的按键归编辑器
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        ev.stopPropagation();
        const input = g.el.querySelector(".dbg-find-input");
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === "c") {
        if (copySelection(g)) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === "v") {
        ev.preventDefault();
        ev.stopPropagation();
        pasteFromClipboard(g);
        return;
      }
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

  function handleAction(g, action, act) {
    const { tab } = g;
    switch (action) {
      case "refresh": load(g); break;
      case "clear-where": applyWhere(g, ""); break;
      case "clear-find": {
        const input = g.el.querySelector(".dbg-find-input");
        if (input) input.value = "";
        g.findText = "";
        const clear = g.el.querySelector(".dbg-find-clear");
        if (clear) clear.hidden = true;
        applyRowVisibility(g);
        break;
      }
      case "clear-one-filter":
        if (act && act.dataset.col) g.localFilters.delete(act.dataset.col);
        applyRowVisibility(g);
        break;
      case "clear-local-filter":
        g.localFilters.clear();
        applyRowVisibility(g);
        break;
      case "import": importFromFile(g); break;
      case "order-by": showSortPopover(g); break;
      case "tx-toggle": toggleTxMode(g); break;
      case "page-prev": navigate(g, () => { tab.page = Math.max(0, tab.page - 1); }); break;
      case "page-first": navigate(g, () => { tab.page = 0; }); break;
      case "page-next": navigate(g, () => { tab.page++; }); break;
      case "page-last": navigate(g, () => { tab.page = pageCount(tab) - 1; }); break;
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
