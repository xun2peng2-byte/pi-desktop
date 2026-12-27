// 表数据网格 —— 浏览 / 过滤 / 排序 / 分页 / 单元格编辑 / 待定更改提交 / 导出 / DDL
// 两种模式：表页（tab.mode 缺省，服务端分页 / 排序 / WHERE）与查询结果（tab.mode = "result"，
// 控制台的结果集：本地排序，单表 SELECT 且含主键时可直接编辑，DataGrip 的可编辑结果集）。
"use strict";

/* global escapeHtml, DbViews, DbSql */

window.DbGrid = (() => {
  const CELL_TEXT_LIMIT = 80;
  const CELL_TIP_LIMIT = 240;
  const INITIAL_ROW_CHUNK = 60;
  const ROW_CHUNK_SIZE = 220;
  const CHUNK_CELLS = 3000;
  const WINDOW_MARGIN = 12;
  const HTML_SPECIAL_RE = /[&<>"']/;
  const fastEsc = (s) => (HTML_SPECIAL_RE.test(s) ? escapeHtml(s) : s);
  const TX_KEY = "piDesktop.dbTxMode";
  const RECORD_KEY = "piDesktop.dbRecordView";
  const RESULT_MAX_ROWS = 1000;
  const SORT_COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

  function create({ ctx, panel, tab, result }) {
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
      whereCmp: null, // WHERE 过滤框补全弹层状态
      whereCmpBlurTimer: null,
      seq: 0,
      disposed: false,
      renderToken: 0,
      renderedRows: 0,
      rowWindow: null,
      chunkState: null,
      chunkRafHandle: null,
      chunkFallbackHandle: null,
      hadRowFilter: false,
      fksLoadedKey: null,
      cellDetailEsc: null,
    };
    g.el.className = "dbg";
    g.el.tabIndex = -1; // 让 Delete / Alt+Insert 等快捷键可冒泡到网格
    g.el.innerHTML = DbViews.gridShell(tab);
    g.recordOpen = (() => { try { return localStorage.getItem(RECORD_KEY) === "1"; } catch { return false; } })();
    if (tab.mode === "result") g.pendingResult = result || null;
    bindEvents(g);
    load(g);
    return {
      el: g.el,
      refresh: () => load(g),
      dispose: () => {
        g.disposed = true;
        closeRowWindow(g);
        cancelChunkRender(g);
        closePopovers(g);
        closeRowMenu(g);
        closeWhereCmp(g);
        if (g.autoTimer) {
          clearTimeout(g.autoTimer);
          g.autoTimer = null;
        }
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

  function syncWhereUi(g, value) {
    const val = value || "";
    const input = g.el.querySelector(".dbg-where");
    if (input && input.value !== val) input.value = val;
    const clear = g.el.querySelector(".dbg-where-clear");
    if (clear) clear.hidden = !val;
    const box = g.el.querySelector(".dbg-filter");
    if (box) box.classList.toggle("has-value", !!val.trim());
  }

  function syncOrderUi(g, orderBy) {
    const label = g.el.querySelector(".dbg-order-label");
    if (label) label.textContent = DbViews.orderLabel(orderBy);
    const btn = g.el.querySelector(".dbg-order-btn");
    if (btn) btn.classList.toggle("active", !!(orderBy && orderBy.length));
  }

  async function navigate(g, change) {
    if (!await confirmDiscard(g)) return;
    const { page, pageSize, where, orderBy } = g.tab;
    change();
    if (!await load(g, { discard: true })) {
      Object.assign(g.tab, { page, pageSize, where, orderBy });
      syncWhereUi(g, where);
      syncOrderUi(g, orderBy);
    }
  }

  function isGridVisible(g) {
    if (g.disposed || !g.el || !g.el.isConnected) return false;
    if (typeof document !== "undefined" && document.hidden) return false;
    if (typeof g.el.closest === "function" && g.el.closest(".hidden")) return false;
    return true;
  }

  async function load(g, { discard = false, automatic = false } = {}) {
    if (g.disposed) return false;
    const { ctx, tab } = g;
    ensureEditState(tab);
    if (tab.mode === "result") return loadResult(g, { discard });
    if (automatic && !isGridVisible(g)) {
      scheduleAutoRefresh(g);
      return false;
    }
    if (dirtyCount(tab) && !discard) {
      if (automatic) return scheduleAutoRefresh(g);
      if (!await confirmDiscard(g)) return;
      if (g.disposed) return false;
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
    if (g.disposed || seq !== g.seq) return false; // 已销毁或后发请求仍在进行，不能清掉其 loading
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
    const fkKey = `${tab.sourceId}|${tab.db || ""}|${tab.schema || ""}|${tab.table || ""}`;
    if (!automatic || g.fksLoadedKey !== fkKey) loadForeignKeys(g, fkKey);
    scheduleAutoRefresh(g);
    return true;
  }

  // ---------------------------------------------------------------------------
  // 查询结果模式：首帧用控制台已拿到的结果，刷新 = 重新执行（只对只读查询）
  // ---------------------------------------------------------------------------

  async function loadResult(g, { discard = false } = {}) {
    if (g.disposed) return false;
    const { ctx, tab } = g;
    if (dirtyCount(tab) && !discard && !await confirmDiscard(g)) return false;
    if (g.disposed) return false;
    let data = g.pendingResult;
    g.pendingResult = null;
    if (!data) {
      if (tab.noRerun || !DbSql.isReadQuery(tab.sql, tab.dialect)) {
        ctx.toast("这条语句不是查询，不会重复执行", "info", 2200);
        return false;
      }
      const seq = ++g.seq;
      setLoading(g, true);
      let res;
      try {
        res = await ctx.api.dbQuery(tab.sourceId, tab.sql, tab.db, tab.schema, RESULT_MAX_ROWS, {
          timeoutMs: 120000, transactionId: tab.transactionId || undefined,
        });
      } catch (error) {
        res = { ok: false, error: error.message || String(error) };
      }
      if (g.disposed || seq !== g.seq) return false;
      setLoading(g, false);
      if (!res || !res.ok) {
        ctx.showErrorToast(`重新执行失败：${(res && res.error) || "未知错误"}`);
        return false;
      }
      data = (res.resultSets || []).find((r) => r.columns && r.columns.length) || res;
    }
    tab.columns = (data.columns || []).map((c) => ({ name: c.name, type: c.type || "" }));
    tab.baseRows = data.rows || [];
    tab.truncated = !!data.truncated;
    tab.total = tab.baseRows.length;
    tab.page = 0;
    if (!tab.targetResolved) {
      await resolveEditTarget(g);
      if (g.disposed) return false;
    }
    tab.rows = sortedRows(tab);
    tab.edits.clear();
    tab.newRows = [];
    tab.deleted.clear();
    g.selectedRows.clear();
    g.anchorRow = -1;
    renderTable(g);
    renderStatus(g);
    renderEditBar(g);
    if (!tab.readonly) loadForeignKeys(g);
    return true;
  }

  /** 单表 SELECT + 结果含全部主键列 + 都是真实列 → 可编辑；否则只读并说明原因 */
  async function resolveEditTarget(g) {
    const { ctx, tab } = g;
    tab.targetResolved = true;
    const readonly = (hint) => {
      tab.readonly = true;
      tab.allowInsert = false;
      tab.readonlyReason = "只读结果";
      tab.readonlyHint = hint;
      tab.pk = [];
    };
    if (tab.sourceReadOnly) return readonly("数据源开启了只读保护");
    if (tab.dialect === "clickhouse") return readonly("ClickHouse 是 OLAP 数据库，结果不可直接编辑");
    if (tab.transactionId) return readonly("控制台有未提交的手动事务，结果暂不可编辑（提交或回滚后重新运行）");
    const target = DbSql.singleTableSelect(tab.sql, tab.dialect);
    if (!target) return readonly("只有单表 SELECT（不含 JOIN、GROUP BY、函数或改名列）的结果可以直接编辑");
    const names = tab.columns.map((c) => c.name);
    if (new Set(names).size !== names.length) return readonly("结果里有同名列，无法确定要改哪一列");
    const dbScoped = ["mysql", "sqlite", "clickhouse"].includes(tab.dialect);
    const db = target.qualifier && dbScoped ? target.qualifier : tab.db;
    const schema = target.qualifier && !dbScoped ? target.qualifier : tab.schema;
    const table = tab.dialect === "oracle" && !target.quoted ? target.table.toUpperCase() : target.table;
    let meta = null;
    try {
      meta = await ctx.api.dbListColumns(tab.sourceId, db, schema, table);
    } catch { meta = null; }
    if (!meta || !meta.ok || !meta.columns || !meta.columns.length) return readonly(`读不到表 ${table} 的结构，结果只读`);
    const tableCols = new Map(meta.columns.map((c) => [String(c.name).toLowerCase(), c]));
    const pk = meta.columns.filter((c) => c.isPk).map((c) => c.name);
    if (!pk.length) return readonly(`${table} 没有主键，无法准确定位要改的行`);
    if (!names.every((n) => tableCols.has(String(n).toLowerCase()))) return readonly("结果里有计算列或别名列");
    const byLower = new Map(names.map((n) => [String(n).toLowerCase(), n]));
    if (!pk.every((p) => byLower.has(String(p).toLowerCase()))) return readonly(`结果里缺少主键列（${pk.join(", ")}），无法定位行`);
    tab.table = table;
    tab.db = db;
    tab.schema = schema;
    tab.pk = pk.map((p) => byLower.get(String(p).toLowerCase()));
    tab.colMeta = meta.columns;
    tab.colMetaMap = new Map(meta.columns.map((c) => [byLower.get(String(c.name).toLowerCase()) || c.name, c]));
    tab.readonly = false;
    tab.allowInsert = true;
  }

  /** 结果模式的本地排序（稳定排序；数字按数值、空值排最后） */
  function sortedRows(tab) {
    const rows = tab.baseRows || [];
    const order = (tab.orderBy || [])[0];
    if (!order) return rows.slice();
    const dir = order.dir === "desc" ? -1 : 1;
    const col = order.column;
    // 预提取排序键（Schwartzian transform），避免 O(N log N) 比较期重复创建 Collator/Number/String。
    const keyed = rows.map((row, i) => {
      const v = row[col];
      if (v === null || v === undefined) return { row, i, isNull: true, isNum: false, num: 0, str: "" };
      if (typeof v === "number") {
        return Number.isNaN(v)
          ? { row, i, isNull: false, isNum: false, num: 0, str: "NaN" }
          : { row, i, isNull: false, isNum: true, num: v, str: "" };
      }
      if (typeof v === "object") {
        return { row, i, isNull: false, isNum: false, num: 0, str: JSON.stringify(v) };
      }
      const s = String(v);
      const trimmed = s.trim();
      if (trimmed !== "") {
        const c0 = trimmed.charCodeAt(0);
        if ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46) {
          const n = Number(trimmed);
          if (!Number.isNaN(n)) return { row, i, isNull: false, isNum: true, num: n, str: s };
        }
      }
      return { row, i, isNull: false, isNum: false, num: 0, str: s };
    });
    keyed.sort((a, b) => {
      if (a.isNull || b.isNull) return a.isNull && b.isNull ? a.i - b.i : a.isNull ? 1 : -1;
      let cmp;
      if (a.isNum && b.isNum) cmp = a.num - b.num;
      else cmp = SORT_COLLATOR.compare(a.isNum ? (a.str || String(a.num)) : a.str, b.isNum ? (b.str || String(b.num)) : b.str);
      return cmp * dir || a.i - b.i;
    });
    return keyed.map((it) => it.row);
  }

  /** 自动刷新（PyCharm Update Interval）：仅定时重拉当前页，不打断待提交更改 */
  function scheduleAutoRefresh(g) {
    if (g.autoTimer) {
      clearTimeout(g.autoTimer);
      g.autoTimer = null;
    }
    if (g.disposed) return;
    const seconds = Number(g.tab.autoRefresh) || 0;
    if (!seconds) return;
    g.autoTimer = setTimeout(() => {
      g.autoTimer = null;
      if (g.disposed) return;
      if (!isGridVisible(g)) {
        scheduleAutoRefresh(g);
        return;
      }
      load(g, { automatic: true });
    }, seconds * 1000);
  }

  /** 外键元数据预取（“跳转关联行”右键菜单用，失败不影响使用） */
  async function loadForeignKeys(g, fkKey = null) {
    const { ctx, tab } = g;
    if (g.disposed || tab.readonly || typeof ctx.api.dbForeignKeys !== "function") return;
    if (tab.mode === "result" && !tab.table) return;
    const key = fkKey || `${tab.sourceId}|${tab.db || ""}|${tab.schema || ""}|${tab.table || ""}`;
    try {
      const r = await ctx.api.dbForeignKeys(tab.sourceId, tab.db, tab.schema, tab.table);
      if (g.disposed) return;
      g.fks = r && r.ok ? r.data : null;
      if (r && r.ok) g.fksLoadedKey = key;
    } catch {
      if (g.disposed) return;
      g.fks = null;
    }
    const outCols = new Set(((g.fks && g.fks.out) || []).map((fk) => fk.column));
    const changed = outCols.size !== (tab.fkCols ? tab.fkCols.size : 0) || [...outCols].some((c) => !tab.fkCols.has(c));
    tab.fkCols = outCols;
    if (changed && !g.editor && tab.rows) renderTable(g);
  }

  /** 外键列的目标（列名 → 第一条出向外键） */
  function fkTargetOf(g, col) {
    return ((g.fks && g.fks.out) || []).find((fk) => fk.column === col) || null;
  }

  function setLoading(g, on) {
    g.loading = on;
    g.el.classList.toggle("loading", on);
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function clearChunkTimers(g) {
    if (g.chunkRafHandle != null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(g.chunkRafHandle);
      g.chunkRafHandle = null;
    }
    if (g.chunkFallbackHandle != null) {
      clearTimeout(g.chunkFallbackHandle);
      g.chunkFallbackHandle = null;
    }
  }

  function cancelChunkRender(g) {
    clearChunkTimers(g);
    g.chunkState = null;
  }

  function appendRowChunk(g, limitCount) {
    const state = g.chunkState;
    if (g.disposed || !state || state.token !== g.renderToken || !state.tbody) {
      cancelChunkRender(g);
      return;
    }
    const { tab } = g;
    const rows = tab.rows || [];
    const end = Math.min(rows.length, state.nextRow + limitCount);
    if (end > state.nextRow) {
      if (state.ordered) {
        const batch = state.ordered.slice(state.nextRow, end);
        for (let i = 0; i < batch.length; i++) {
          setResultIndex(batch[i], state.nextRow + i);
          if (g.selectedRows.has(state.nextRow + i)) batch[i].classList.add("selected");
        }
        state.tbody.append(...batch);
      } else {
        const html = rowsRangeHtml(g, tab, state.colInfo, state.nextRow, end);
        state.tbody.insertAdjacentHTML("beforeend", html);
      }
      state.nextRow = end;
      g.renderedRows = end;
    }
    if (state.nextRow >= rows.length) {
      if (tab.newRows && tab.newRows.length) {
        state.tbody.insertAdjacentHTML("beforeend", tab.newRows.map((nr, ni) => newRowHtml(tab, state.colInfo, nr, ni)).join(""));
      }
      cancelChunkRender(g);
      return;
    }
    scheduleNextChunk(g);
  }

  function scheduleNextChunk(g) {
    if (g.disposed || !g.chunkState || g.chunkRafHandle != null || g.chunkFallbackHandle != null) return;
    const columns = g.chunkState.columns;
    const count = Math.min(ROW_CHUNK_SIZE, Math.max(1, Math.floor(CHUNK_CELLS / columns)));
    const run = () => {
      clearChunkTimers(g);
      appendRowChunk(g, count);
    };
    if (typeof requestAnimationFrame === "function" && (!document || !document.hidden)) {
      g.chunkRafHandle = requestAnimationFrame(run);
      // Electron 窗口被遮挡时 rAF 可能暂停，定时器保证剩余行仍能挂载。
      g.chunkFallbackHandle = setTimeout(run, 32);
    } else {
      g.chunkFallbackHandle = setTimeout(run, 0);
    }
  }

  function flushPendingRows(g) {
    if (!g.chunkState) return;
    clearChunkTimers(g);
    appendRowChunk(g, Infinity);
  }

  // 只读结果的行高固定。完整数据仍在 tab.rows，DOM 只保留可见行和上下缓冲。
  // 过滤时索引指向原始行号，复制、聚合和键盘选区继续使用同一组行号。
  function closeRowWindow(g) {
    if (!g.rowWindow) return;
    const { observer, table } = g.rowWindow;
    observer.disconnect();
    table.classList.remove("windowed");
    table.removeAttribute("aria-rowcount");
    g.rowWindow = null;
  }

  function createRowWindow(g, table, scroll, colInfo) {
    const body = table.tBodies[0];
    const spacer = () => {
      const tr = body.insertRow();
      tr.className = "dbg-spacer";
      tr.setAttribute("aria-hidden", "true");
      tr.insertCell().colSpan = colInfo.length + 1;
      return tr;
    };
    const view = { table, scroll, body, colInfo, top: spacer(), bottom: spacer(),
      from: 0, to: 0, rowHeight: 33, indices: null };
    g.rowWindow = view;
    view.observer = new ResizeObserver(() => {
      if (g.rowWindow !== view || !scroll.clientHeight) return;
      const sample = body.querySelector("tr[data-row]");
      if (!sample) return;
      const height = sample.getBoundingClientRect().height;
      if (height !== view.rowHeight) {
        view.rowHeight = height;
        view.top.style.height = view.from * height + "px";
        view.bottom.style.height = ((view.indices || g.tab.rows).length - view.to) * height + "px";
      }
      if (!table.classList.contains("windowed")) {
        // 按首屏内容确定列宽，避免滚动到不同长度的字段时横向跳动。
        const headers = [...table.tHead.rows[0].cells];
        const widths = headers.map(th => th.getBoundingClientRect().width);
        headers.forEach((th, i) => { th.style.width = widths[i] + "px"; });
        table.classList.add("windowed");
      }
      drawRowWindow(g);
    });
    view.observer.observe(scroll);
  }

  function drawRowWindow(g, reset = false, focus = null) {
    const view = g.rowWindow;
    const { scroll, rowHeight, indices, colInfo, body, top, bottom } = view;
    const count = indices ? indices.length : g.tab.rows.length;
    const first = focus ?? Math.floor(scroll.scrollTop / rowHeight);
    const visible = focus == null ? Math.ceil(scroll.clientHeight / rowHeight) + 1 : 1;
    const capacity = Math.max(INITIAL_ROW_CHUNK, visible + 2 * WINDOW_MARGIN);
    const start = Math.max(0, Math.min(count - capacity, first - WINDOW_MARGIN));
    const end = Math.min(count, start + capacity);
    const buffered = first >= view.from + 3 && first + visible <= view.to - 3;
    if (!reset && (buffered || (start === view.from && end === view.to))) return;
    const range = (a, b) => rowsRangeHtml(g, g.tab, colInfo, a, b, indices);
    if (reset || start >= view.to || end <= view.from) {
      body.replaceChildren(top, bottom);
      bottom.insertAdjacentHTML("beforebegin", range(start, end));
    } else {
      // 滚动时复用重叠区域，避免重建正在查看或横向选中的单元格。
      for (let i = view.from; i < start; i++) top.nextElementSibling.remove();
      for (let i = view.to; i > end; i--) bottom.previousElementSibling.remove();
      if (start < view.from) top.insertAdjacentHTML("afterend", range(start, view.from));
      if (end > view.to) bottom.insertAdjacentHTML("beforebegin", range(view.to, end));
    }
    view.from = start;
    view.to = end;
    top.style.height = start * rowHeight + "px";
    bottom.style.height = (count - end) * rowHeight + "px";
    if (reset) view.table.setAttribute("aria-rowcount", String(count + 1));
  }

  function ensureResultRow(g, ri) {
    const view = g.rowWindow;
    if (view) {
      const slot = view.indices ? view.indices.indexOf(ri) : ri;
      if (slot >= 0 && (slot < view.from || slot >= view.to)) drawRowWindow(g, false, slot);
    } else if (ri >= g.renderedRows && g.chunkState) flushPendingRows(g);
  }

  function renderTable(g, { sync = false } = {}) {
    cancelChunkRender(g);
    closeRowWindow(g);
    const token = ++g.renderToken;
    const { tab } = g;
    const scrollWrap = g.el.querySelector(".dbg-scroll");
    const prevScrollTop = scrollWrap ? scrollWrap.scrollTop : 0;
    const prevScrollLeft = scrollWrap ? scrollWrap.scrollLeft : 0;
    const table = g.el.querySelector(".dbg-table");
    const empty = g.el.querySelector(".dbg-empty");
    const cols = tab.columns.filter((c) => !tab.hiddenCols.has(c.name));
    const colInfo = cols.map((c) => ({
      name: c.name,
      escName: escapeHtml(c.name),
      isFk: !!(tab.fkCols && tab.fkCols.has(c.name)),
    }));
    const rows = tab.rows || [];
    const hasFilter = !!(g.findText && g.findText.trim()) || g.localFilters.size > 0;
    const preserveDeepViewport = prevScrollTop > 0 || !!(g.activeCell && g.activeCell.ri != null && g.activeCell.ri >= INITIAL_ROW_CHUNK);
    const windowed = !sync && tab.mode === "result" && tab.readonly && rows.length > INITIAL_ROW_CHUNK * 2
      && rows.length * (cols.length + 1) > CHUNK_CELLS;
    const chunked = !windowed && !sync && !hasFilter && !preserveDeepViewport && rows.length > INITIAL_ROW_CHUNK && !(tab.newRows && tab.newRows.length);
    const firstEnd = windowed ? 0 : chunked ? INITIAL_ROW_CHUNK : rows.length;
    const initialBody = rowsRangeHtml(g, tab, colInfo, 0, firstEnd) +
      (chunked ? "" : tab.newRows.map((nr, ni) => newRowHtml(tab, colInfo, nr, ni)).join(""));
    table.innerHTML = theadHtml(tab, cols) + `<tbody>${initialBody}</tbody>`;
    g.renderedRows = firstEnd;
    empty.hidden = !!rows.length;
    if (!rows.length) {
      empty.textContent = tab.loadError ? "" : "没有数据 —— 调整过滤条件或添加一行";
    } else {
      empty.textContent = "";
    }
    if (windowed) createRowWindow(g, table, scrollWrap, colInfo);
    else if (chunked) {
      g.chunkState = { token, colInfo, columns: colInfo.length + 1, nextRow: firstEnd, tbody: table.tBodies[0] };
      scheduleNextChunk(g);
    }
    applyRowVisibility(g);
    renderAgg(g);
    renderRecord(g);
    if (g.activeCell) {
      const sel = g.activeCell.ni != null
        ? `td[data-ni="${g.activeCell.ni}"][data-col="${CSS.escape(g.activeCell.col || "")}"]`
        : `td[data-ri="${g.activeCell.ri}"][data-col="${CSS.escape(g.activeCell.col || "")}"]`;
      const td = g.activeCell.col ? table.querySelector(sel) : null;
      if (td) td.classList.add("active-cell");
    }
    if (scrollWrap && (prevScrollTop > 0 || prevScrollLeft > 0)) {
      scrollWrap.scrollTop = prevScrollTop;
      scrollWrap.scrollLeft = prevScrollLeft;
    }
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
        const fk = tab.fkCols && tab.fkCols.has(c.name);
        return `<th data-col="${escapeHtml(c.name)}" class="${dir ? "sorted" : ""}" data-tip="${escapeHtml(title)}">
          ${pk ? '<span class="dbg-pk" data-tip="主键">' + DbViews.icon("pk") + "</span>" : ""}${fk ? '<span class="dbg-fk" data-tip="外键：单元格右侧 ↗ 打开关联行">' + DbViews.icon("link") + "</span>" : ""}
          <span class="dbg-col-name">${escapeHtml(c.name)}</span>${commentChip}
          <span class="dbg-sort">${dir === "asc" ? "↑" : dir === "desc" ? "↓" : ""}</span>
        </th>`;
      })
      .join("")}</tr></thead>`;
  }

  function rowsRangeHtml(g, tab, colInfo, start, end, indices = null) {
    const rows = tab.rows || [];
    const parts = new Array(Math.max(0, end - start));
    const offset = tab.page * tab.pageSize;
    const hasEdits = tab.edits && tab.edits.size > 0;
    const hasDeleted = tab.deleted && tab.deleted.size > 0;
    const hasSelected = g.selectedRows && g.selectedRows.size > 0;
    const activeRi = g.activeCell && g.activeCell.ni == null ? g.activeCell.ri : -1;
    const activeCol = activeRi >= 0 ? g.activeCell.col : null;
    const jumpHtml = `<button class="dbg-fk-jump" data-gaction="fk-jump" data-tip="打开关联行" aria-label="打开关联行">${DbViews.icon("jump")}</button>`;
    for (let slot = start; slot < end; slot++) {
      const ri = indices ? indices[slot] : slot;
      const row = rows[ri];
      const edited = hasEdits ? tab.edits.get(ri) : null;
      const deleted = hasDeleted && tab.deleted.has(ri);
      const selected = hasSelected && g.selectedRows.has(ri);
      const isRowActive = ri === activeRi;
      let cells = "";
      for (let ci = 0; ci < colInfo.length; ci++) {
        const c = colInfo[ci];
        const change = edited ? edited[c.name] : null;
        const val = change ? change.value : row[c.name];
        const isNull = change ? change.isNull : val === null;
        const fk = c.isFk && !isNull && val !== undefined;
        let cls = "dbg-cell";
        if (change) cls += " edited";
        if (deleted) cls += " deleted";
        if (fk) cls += " fk";
        if (isRowActive && c.name === activeCol) cls += " active-cell";
        cells += `<td class="${cls}" data-ri="${ri}" data-col="${c.escName}">${cellDisplay(val, isNull)}${fk ? jumpHtml : ""}</td>`;
      }
      const trCls = deleted ? (selected ? "row-deleted selected" : "row-deleted") : (selected ? "selected" : "");
      const position = g.rowWindow ? ` aria-rowindex="${slot + 2}"` : "";
      parts[slot - start] = `<tr${trCls ? ` class="${trCls}"` : ""} data-row="${ri}"${position}><td class="dbg-rn">${ri + 1 + offset}</td>${cells}</tr>`;
    }
    return parts.join("");
  }

  function newRowHtml(tab, colInfo, nr, ni) {
    const cells = colInfo
      .map((c) => {
        // 未填的列显示 <默认>：INSERT 时该列不出现，走 DEFAULT（自增列因此能正常工作）
        const unset = !(c.name in nr.values);
        const disp = unset ? '<span class="dbv-null">&lt;默认&gt;</span>' : cellDisplay(nr.values[c.name], nr.values[c.name] === null);
        return `<td class="dbg-cell new" data-ni="${ni}" data-col="${c.escName}">${disp}</td>`;
      })
      .join("");
    return `<tr class="row-new" data-new="${ni}"><td class="dbg-rn">＋</td>${cells}</tr>`;
  }

  /** 单元格展示：null / 布尔 / 数字 / JSON / 长文本 分级渲染 */
  function cellDisplay(val, isNull) {
    if (isNull || val === null || val === undefined) return '<span class="dbv-null">&lt;null&gt;</span>';
    if (typeof val === "boolean") return `<span class="dbv-bool ${val}">${val}</span>`;
    if (typeof val === "number") return `<span class="dbv-num">${String(val)}</span>`;
    const s = String(val);
    if (looksLikeJsonFast(s)) {
      return `<span class="dbv-json" data-json="1" data-tip="点击展开 JSON">${s.length > 40 ? fastEsc(s.slice(0, 40)) + "…" : fastEsc(s)}</span>`;
    }
    if (s.length > CELL_TEXT_LIMIT) {
      const tip = s.length > CELL_TIP_LIMIT ? fastEsc(s.slice(0, CELL_TIP_LIMIT)) + "…" : fastEsc(s);
      return `<span class="dbv-text" data-tip="${tip}">${fastEsc(s.slice(0, CELL_TEXT_LIMIT))}<span class="dbv-more">…</span></span>`;
    }
    return `<span class="dbv-text">${fastEsc(s)}</span>`;
  }

  /** 表格单元格渲染期的零解析 JSON 形态快检，避免逐格 JSON.parse 阻塞主线程。 */
  function looksLikeJsonFast(s) {
    const len = s.length;
    if (len < 2) return false;
    let start = 0;
    while (start < len && s.charCodeAt(start) <= 32) start++;
    if (start >= len) return false;
    let end = len - 1;
    while (end > start && s.charCodeAt(end) <= 32) end--;
    const first = s.charCodeAt(start);
    const last = s.charCodeAt(end);
    if (first === 123 && last === 125) {
      let next = start + 1;
      while (next < end && s.charCodeAt(next) <= 32) next++;
      return next === end || s.charCodeAt(next) === 34;
    }
    if (first === 91 && last === 93) {
      let next = start + 1;
      while (next < end && s.charCodeAt(next) <= 32) next++;
      if (next === end) return true;
      const ch = s.charCodeAt(next);
      return ch === 34 || ch === 123 || ch === 91 || ch === 45 || ch === 116 || ch === 102 || ch === 110 || (ch >= 48 && ch <= 57);
    }
    return false;
  }

  function looksLikeJson(s) {
    if (!looksLikeJsonFast(s)) return false;
    try {
      JSON.parse(s);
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
      if (pageInfo) pageInfo.textContent = "";
      return;
    }
    const total = tab.total != null ? tab.total : "?";
    const chips = [];
    if (tab.readonly) {
      chips.push(`<span class="dbg-nopk" data-tip="${escapeHtml(tab.readonlyHint || "只读")}">${escapeHtml(tab.readonlyReason || "只读")}</span>`);
    } else if (tab.mode === "result") {
      chips.push(`<span class="dbg-editable" data-tip="单表查询结果：可直接编辑，提交后写回 ${escapeHtml(tab.table)}">可编辑 · ${escapeHtml(tab.table)}</span>`);
    } else if (!(tab.pk && tab.pk.length)) {
      chips.push('<span class="dbg-nopk" data-tip="无主键：编辑将按整行快照匹配">无声明主键</span>');
    }
    if (tab.mode === "result") {
      status.innerHTML = `<span class="dbg-rows-label">${total} 行${tab.truncated ? `<span class="dbg-trunc" data-tip="控制台最多取前 ${RESULT_MAX_ROWS} 行；需要全部数据请加 WHERE 或用表页导出">（已截断）</span>` : ""}</span>${chips.join("")}`;
      return;
    }
    const pages = pageCount(tab);
    status.innerHTML = `<span class="dbg-rows-label">${total} 行</span>${chips.join("")}`;
    if (!pageInfo) return;
    pageInfo.textContent = `${tab.page + 1} / ${pages}`;
    g.el.querySelector('[data-gaction="page-prev"]').disabled = tab.page <= 0;
    g.el.querySelector('[data-gaction="page-first"]').disabled = tab.page <= 0;
    g.el.querySelector('[data-gaction="page-next"]').disabled = tab.page >= pages - 1;
    g.el.querySelector('[data-gaction="page-last"]').disabled = tab.page >= pages - 1;
  }

  function pageCount(tab) {
    return Math.max(1, Math.ceil((tab.total || 0) / tab.pageSize));
  }

  /**
   * 待定更改条：只在有未提交更改时出现（DataGrip 的 Submit/Revert）；
   * 增删行在工具栏，提交模式在底栏，只读原因在状态栏。
   */
  function renderEditBar(g) {
    const { tab } = g;
    const bar = g.el.querySelector(".dbg-editbar");
    const news = tab.newRows ? tab.newRows.length : 0;
    const edits = tab.edits ? [...tab.edits.values()].reduce((n, row) => n + Object.keys(row).length, 0) : 0;
    const dels = tab.deleted ? tab.deleted.size : 0;
    const n = dirtyCount(tab);
    // 自动提交模式下单元格编辑已即时落库，仅新行仍需显式提交
    const pending = tab.readonly || tab.txMode === "auto" ? news : n;
    bar.hidden = !pending;
    const label = bar.querySelector(".dbg-pending-label");
    if (!pending) {
      label.innerHTML = "";
    } else {
      const parts = [];
      if (edits && !tab.readonly && tab.txMode !== "auto") parts.push(`修改 ${edits} 格`);
      if (news) parts.push(`新增 ${news} 行`);
      if (dels && !tab.readonly && tab.txMode !== "auto") parts.push(`删除 ${dels} 行`);
      label.innerHTML = `<span class="dbg-pending-n">${pending} 项待提交</span><span class="dbg-pending-detail">${parts.join(" · ")}</span>`;
    }
    const submitBtn = bar.querySelector('[data-gaction="submit"]');
    submitBtn.disabled = !pending;
    bar.querySelector('[data-gaction="revert"]').disabled = !pending;
    PiTooltip.setText(submitBtn, tab.readonly ? "插入新行（INSERT）" : `提交待定更改（${PiPlatform.shortcut("Ctrl+Enter")}）`);

    const tools = g.el.querySelector(".dbg-row-tools");
    if (tools) tools.hidden = tab.allowInsert === false && !!tab.readonly;
    const addBtn = g.el.querySelector('.dbg-toolbar [data-gaction="add-row"]');
    if (addBtn) addBtn.hidden = tab.allowInsert === false;
    const delBtn = g.el.querySelector('.dbg-toolbar [data-gaction="delete-row"]');
    if (delBtn) {
      const selN = [...g.selectedRows].filter((ri) => tab.rows && tab.rows[ri]).length;
      delBtn.hidden = !!tab.readonly;
      delBtn.disabled = !selN;
      PiTooltip.setText(delBtn, selN > 1
        ? `删除选中的 ${selN} 行（Delete${tab.txMode === "auto" ? "，立即生效" : "，提交后生效"}）`
        : `删除选中行（Delete${tab.txMode === "auto" ? "，立即生效" : "，提交后生效"}）`);
    }
    const tx = g.el.querySelector(".dbg-tx-toggle");
    if (tx) {
      tx.hidden = !!tab.readonly;
      tx.textContent = tab.txMode === "auto" ? "自动提交" : "手动提交";
      tx.classList.toggle("auto", tab.txMode === "auto");
      PiTooltip.setText(tx, tab.txMode === "auto"
        ? "自动提交：改一格立即写入数据库。点击切换为手动提交"
        : "手动提交：改动先暂存，点「提交」或 Ctrl+Enter 一次写入。点击切换为自动提交");
    }
    g.panel.updateTabDirty(tab, tab.readonly ? news > 0 : n > 0);
  }

  // ---------------------------------------------------------------------------
  // 排序 / 分页 / 过滤
  // ---------------------------------------------------------------------------

  function setResultIndex(row, ri) {
    const index = String(ri);
    if (row.dataset.row === index) return;
    row.dataset.row = index;
    row.cells[0].textContent = String(ri + 1);
    for (let c = 1; c < row.cells.length; c++) row.cells[c].dataset.ri = index;
  }

  /** 已经显示完整的结果集只改行顺序和行号，无需重建几千个单元格及其提示、外键按钮。 */
  function reorderResultRows(g, table, previous) {
    if (g.chunkState || g.editor || !previous.length) return false;
    const body = table.tBodies[0];
    const rows = Array.from(body.rows);
    if (rows.length !== previous.length) return false;
    const nodes = new Map(previous.map((row, index) => [row, rows[index]]));
    const ordered = g.tab.rows.map(row => nodes.get(row));
    if (nodes.size !== rows.length || ordered.includes(undefined)) return false;
    const columns = rows[0].cells.length;
    const changes = ordered.reduce((n, row, index) => n + Number(rows[index] !== row), 0);
    const scroll = g.el.querySelector(".dbg-scroll");
    const chunked = changes * columns > CHUNK_CELLS * 2 && !g.hadRowFilter && !scroll.scrollTop && !scroll.scrollLeft;
    for (const el of body.querySelectorAll(".selected, .active-cell")) el.classList.remove("selected", "active-cell");
    if (chunked) {
      // 只在首屏分批重排。深滚动和本地过滤需要立即保留完整的滚动范围。
      body.replaceChildren();
      g.chunkState = { token: ++g.renderToken, ordered, columns, nextRow: 0, tbody: body };
      appendRowChunk(g, INITIAL_ROW_CHUNK);
    } else if (changes) {
      let next = body.firstElementChild;
      for (let i = 0; i < ordered.length; i++) {
        const row = ordered[i];
        if (row === next) next = next.nextElementSibling;
        else body.insertBefore(row, next);
        setResultIndex(row, i);
      }
    }
    return true;
  }

  function refreshResultOrder(g, previous) {
    const table = g.el.querySelector(".dbg-table");
    if (!g.rowWindow && !reorderResultRows(g, table, previous)) return renderTable(g);
    const order = g.tab.orderBy[0];
    for (const th of table.tHead.querySelectorAll("th[data-col]")) {
      const dir = order?.column === th.dataset.col ? order.dir : "";
      th.classList.toggle("sorted", !!dir);
      th.querySelector(".dbg-sort").textContent = dir === "asc" ? "↑" : dir === "desc" ? "↓" : "";
    }
    applyRowVisibility(g);
    renderAgg(g);
    renderRecord(g);
  }

  function toggleSort(g, col) {
    const { tab } = g;
    if (tab.mode === "result") {
      if (dirtyCount(tab)) return g.ctx.toast("先提交或回滚待定更改，再排序", "warning", 2400);
      const cur = tab.orderBy.find((o) => o.column === col);
      tab.orderBy = !cur ? [{ column: col, dir: "asc" }] : cur.dir === "asc" ? [{ column: col, dir: "desc" }] : [];
      const previous = tab.rows;
      tab.rows = sortedRows(tab);
      g.selectedRows.clear();
      g.anchorRow = -1;
      g.activeCell = null;
      refreshResultOrder(g, previous);
      renderEditBar(g);
      return;
    }
    navigate(g, () => {
      const cur = tab.orderBy.find((o) => o.column === col);
      if (!cur) tab.orderBy = [{ column: col, dir: "asc" }];
      else if (cur.dir === "asc") tab.orderBy = [{ column: col, dir: "desc" }];
      else tab.orderBy = [];
      tab.page = 0;
      syncOrderUi(g, tab.orderBy);
    });
  }

  function applyWhere(g, value) {
    navigate(g, () => {
      g.tab.where = value.trim();
      g.tab.page = 0;
      syncWhereUi(g, g.tab.where);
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
    // 先清状态再移除：移除节点会同步触发输入框 blur，blur 里看到 editor 仍在会再提交一次并重复 remove
    g.editor = null;
    if (wrap.isConnected) wrap.remove();
    if (td) td.classList.remove("editing");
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
      if (!patchCellDom(g, null, ed.ni, ed.col)) renderTable(g);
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
    if (tRi != null && tRi >= g.renderedRows && g.chunkState) flushPendingRows(g);
    const sel = tNi !== null && tNi !== undefined
      ? `td[data-ni="${tNi}"][data-col="${CSS.escape(cols[tCi])}"]`
      : `td[data-ri="${tRi}"][data-col="${CSS.escape(cols[tCi])}"]`;
    const td = g.el.querySelector(sel);
    if (td) openEditor(g, td);
  }

  /** 单格就地更新 DOM，避免每次编辑一个单元格就重建整张 500–1000 行大表。 */
  function patchCellDom(g, ri, ni, col) {
    const { tab } = g;
    const isNew = ni !== null && ni !== undefined;
    const sel = isNew
      ? `td[data-ni="${ni}"][data-col="${CSS.escape(col)}"]`
      : `td[data-ri="${ri}"][data-col="${CSS.escape(col)}"]`;
    const td = g.el.querySelector(sel);
    if (!td) return false;
    if (isNew) {
      const nr = tab.newRows[ni];
      if (!nr) return false;
      const unset = !(col in nr.values);
      td.innerHTML = unset ? '<span class="dbv-null">&lt;默认&gt;</span>' : cellDisplay(nr.values[col], nr.values[col] === null);
      renderAgg(g);
      renderRecord(g);
      return true;
    }
    const row = tab.rows && tab.rows[ri];
    if (!row) return false;
    const edited = tab.edits ? tab.edits.get(ri) : null;
    const change = edited ? edited[col] : null;
    const val = change ? change.value : row[col];
    const isNull = change ? change.isNull : val === null;
    const isFk = !!(tab.fkCols && tab.fkCols.has(col) && !isNull && val !== undefined);
    const deleted = !!(tab.deleted && tab.deleted.has(ri));
    const active = !!(g.activeCell && g.activeCell.ni == null && g.activeCell.ri === ri && g.activeCell.col === col);
    let cls = "dbg-cell";
    if (change) cls += " edited";
    if (deleted) cls += " deleted";
    if (isFk) cls += " fk";
    if (active) cls += " active-cell";
    td.className = cls;
    const jumpHtml = isFk
      ? `<button class="dbg-fk-jump" data-gaction="fk-jump" data-tip="打开关联行" aria-label="打开关联行">${DbViews.icon("jump")}</button>`
      : "";
    td.innerHTML = `${cellDisplay(val, isNull)}${jumpHtml}`;
    renderAgg(g);
    renderRecord(g);
    return true;
  }

  /** 记录一次单元格更改；自动提交模式直接落库 */
  async function applyEdit(g, ri, ni, col, value, isNull) {
    const { ctx, tab } = g;
    if (ni !== null && ni !== undefined) {
      // 新行编辑一律先缓冲：自动提交模式在回车 / Tab 离开该行时落库（避免每改一格就 INSERT 出一条残缺行）
      tab.newRows[ni].values[col] = isNull ? null : value;
      if (!patchCellDom(g, null, ni, col)) renderTable(g);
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
        if (!patchCellDom(g, ri, null, col)) renderTable(g);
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
      if (g.disposed) return;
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
    if (!patchCellDom(g, ri, null, col)) renderTable(g);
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
    if (g.tab.mode === "result") {
      g.tab.edits.clear();
      g.tab.newRows = [];
      g.tab.deleted.clear();
      renderTable(g);
      renderEditBar(g);
      return;
    }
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
    renderAgg(g);
    renderRecord(g);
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
    let name = tab.table || "result";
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
    const table = tab.dialect === "mssql" ? `${q(tab.schema || "dbo")}.${q(tab.table || "result")}` : q(tab.table || "result");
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
    const options = g.tab.mode === "result"
      ? [["csv", "结果 → CSV"], ["json", "结果 → JSON"], ["insert", "结果 → INSERT 语句"]]
      : [
          ["csv", "当前页 → CSV"], ["json", "当前页 → JSON"], ["insert", "当前页 → INSERT 语句"],
          ["csv-all", "全表 → CSV（后台分页导出）"], ["json-all", "全表 → JSON"], ["insert-all", "全表 → INSERT 语句"],
        ];
    pop.innerHTML =
      `<div class="db-pop-title">导出</div>` +
      options.map(([f, label]) => `<button class="db-pop-item" data-fmt="${f}">${label}</button>`).join("");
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
    if (g.cellDetailEsc) {
      document.removeEventListener("keydown", g.cellDetailEsc, true);
      g.cellDetailEsc = null;
    }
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
      }
    };
    g.cellDetailEsc = onEsc;
    document.addEventListener("keydown", onEsc, true);
    setTimeout(() => document.addEventListener("pointerdown", () => {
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
  // WHERE 过滤框：上下文感知补全（列名含中文注释 / 操作符 / 逻辑连接词）
  // ---------------------------------------------------------------------------

  const WHERE_OPERATORS = ["=", "!=", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IN", "NOT IN", "IS NULL", "IS NOT NULL", "BETWEEN"];
  const WHERE_LOGIC_KEYWORDS = ["AND", "OR"];
  const WHERE_NOT_OPERATORS = ["LIKE", "IN", "BETWEEN"];
  const WHERE_IS_RHS = ["NULL", "NOT NULL"];
  const WHERE_IS_NOT_RHS = ["NULL"];
  const WHERE_COMPARE_WORDS = new Set(["LIKE", "ILIKE", "IN", "BETWEEN", "REGEXP"]);
  const WHERE_TERMINAL_OPS = new Set(["IS NULL", "IS NOT NULL", "NULL", "NOT NULL"]);

  /** 将光标前文本词法化；处于未闭合引号内时返回 inQuote: true */
  function tokenizeWherePrefix(before) {
    const tokens = [];
    const len = before.length;
    let i = 0;
    while (i < len) {
      const ch = before[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const start = i;
        const quote = ch;
        i++;
        let closed = false;
        while (i < len) {
          if (before[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (before[i] === quote) {
            if (before[i + 1] === quote) {
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return { inQuote: true, tokens: [], endsWithSpace: false };
        const raw = before.slice(start, i);
        tokens.push({ type: "str", text: raw, inner: raw.slice(1, -1), quote, start, end: i });
        continue;
      }
      if (ch === "`" || ch === "[") {
        const start = i;
        const close = ch === "`" ? "`" : "]";
        i++;
        let closed = false;
        while (i < len) {
          if (before[i] === close) {
            if (before[i + 1] === close) {
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return { inQuote: true, tokens: [], endsWithSpace: false };
        const raw = before.slice(start, i);
        tokens.push({ type: "qident", text: raw.slice(1, -1), raw, start, end: i });
        continue;
      }
      const two = before.slice(i, i + 2);
      if (two === "!=" || two === "<>" || two === ">=" || two === "<=") {
        tokens.push({ type: "op", text: two, start: i, end: i + 2 });
        i += 2;
        continue;
      }
      if (ch === "=" || ch === ">" || ch === "<") {
        tokens.push({ type: "op", text: ch, start: i, end: i + 1 });
        i++;
        continue;
      }
      if (ch === "(" || ch === ")" || ch === ",") {
        tokens.push({ type: "punct", text: ch, start: i, end: i + 1 });
        i++;
        continue;
      }
      const numMatch = /^\d+(?:\.\d+)?/.exec(before.slice(i));
      if (numMatch) {
        const text = numMatch[0];
        tokens.push({ type: "num", text, start: i, end: i + text.length });
        i += text.length;
        continue;
      }
      const wordMatch = /^[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5$]*/.exec(before.slice(i));
      if (wordMatch) {
        const text = wordMatch[0];
        tokens.push({ type: "word", text, upper: text.toUpperCase(), start: i, end: i + text.length });
        i += text.length;
        continue;
      }
      tokens.push({ type: "other", text: ch, start: i, end: i + 1 });
      i++;
    }
    return { inQuote: false, tokens, endsWithSpace: len > 0 && /\s$/.test(before) };
  }

  function whereColumns(tab) {
    return (tab && tab.colMeta && tab.colMeta.length) ? tab.colMeta : ((tab && tab.columns) || []);
  }

  function isBetweenAndAt(tokens, andIdx) {
    let depth = 0;
    for (let i = andIdx - 1; i >= 0; i--) {
      const t = tokens[i];
      if (t.type === "punct" && t.text === ")") { depth++; continue; }
      if (t.type === "punct" && t.text === "(") {
        if (depth === 0) return false;
        depth--;
        continue;
      }
      if (depth > 0) continue;
      if (t.type === "word") {
        if (t.upper === "BETWEEN") return true;
        if (t.upper === "AND" || t.upper === "OR") return false;
      }
      if (t.type === "punct" && t.text === ",") return false;
    }
    return false;
  }

  function enclosingParenIsBoolean(tokens, endIdx) {
    let depth = 0;
    for (let i = endIdx; i >= 0; i--) {
      const t = tokens[i];
      if (t.type === "punct" && t.text === ")") { depth++; continue; }
      if (t.type === "punct" && t.text === "(") {
        if (depth === 0) {
          const prev = tokens[i - 1];
          if (!prev) return true;
          if (prev.type === "punct" && prev.text === "(") return true;
          if (prev.type === "word" && (prev.upper === "AND" || prev.upper === "OR" || prev.upper === "NOT")) return true;
          return false;
        }
        depth--;
      }
    }
    return false;
  }

  /**
   * 解析 WHERE 输入上下文：
   * - 字符串字面量内 / 比较操作符后（待填值）/ 已完成条件后（无连接词前缀）：返回 null，避免弹出并劫持回车搜索
   * - 行首 / AND / OR / NOT / 布尔左括号后：推荐列（行首无前缀时不预选，直接按回车仍提交）
   * - 完整列名后（空格或刚接受补全或键入操作符前缀）：推荐操作符
   * - 已完成条件 + 空格 + 词前缀：仅推荐 AND / OR
   */
  function whereContext(tab, text, pos, opts) {
    const manual = Boolean(opts && opts.manual);
    const afterAccept = Boolean(opts && opts.afterAccept);
    const caret = typeof pos === "number" ? pos : text.length;
    const before = text.slice(0, caret);
    const lex = tokenizeWherePrefix(before);
    if (lex.inQuote) return null;

    const { tokens, endsWithSpace } = lex;
    let prefix = "";
    let prevTokens = tokens;
    if (!endsWithSpace && tokens.length && tokens[tokens.length - 1].type === "word") {
      prefix = tokens[tokens.length - 1].text;
      prevTokens = tokens.slice(0, -1);
    }

    const colNames = new Set(whereColumns(tab).map((c) => c.name.toLowerCase()));
    const isColToken = (t) => {
      if (!t) return false;
      if (t.type === "qident") return true;
      if (t.type === "word") return colNames.has(t.text.toLowerCase());
      if (t.type === "str" && t.quote === '"') return colNames.has(t.inner.toLowerCase());
      return false;
    };
    const isCompareToken = (t) => !!t && (t.type === "op" || (t.type === "word" && WHERE_COMPARE_WORDS.has(t.upper)));
    const isBoolNotAt = (idx) => {
      const t = prevTokens[idx];
      if (!t || t.type !== "word" || t.upper !== "NOT") return false;
      const beforeNot = prevTokens[idx - 1];
      if (!beforeNot) return true;
      if (beforeNot.type === "punct" && beforeNot.text === "(") return true;
      return beforeNot.type === "word" && (beforeNot.upper === "AND" || beforeNot.upper === "OR" || beforeNot.upper === "NOT");
    };
    const isExprStarterAt = (idx) => {
      if (idx < 0) return true;
      const t = prevTokens[idx];
      if (t.type === "word" && t.upper === "OR") return true;
      if (t.type === "word" && t.upper === "AND") return !isBetweenAndAt(prevTokens, idx);
      if (isBoolNotAt(idx)) return true;
      if (t.type === "punct" && t.text === "(") return enclosingParenIsBoolean(prevTokens, idx);
      return false;
    };

    // 1. 表达式起始位置（开头 / 布尔 AND / OR / 一元 NOT / 布尔左括号后）
    if (isExprStarterAt(prevTokens.length - 1)) {
      if (afterAccept && prefix && colNames.has(prefix.toLowerCase())) {
        return { mode: "operator", prefix: "", preselect: false };
      }
      return { mode: "column", prefix, preselect: prefix.length > 0 };
    }

    const lastIdx = prevTokens.length - 1;
    const last = prevTokens[lastIdx];
    const prev2 = prevTokens[lastIdx - 1];

    // 2. 期望值位置（=, !=, >, <, LIKE, IN, BETWEEN, BETWEEN x AND, IN(...) 内）
    const expectingValue =
      isCompareToken(last) ||
      (last.type === "word" && last.upper === "AND" && isBetweenAndAt(prevTokens, lastIdx)) ||
      (last.type === "punct" && (last.text === "(" || last.text === ","));
    if (expectingValue) {
      if (manual) return { mode: "column", prefix, preselect: prefix.length > 0 };
      return null;
    }

    // 3. 列名 + IS / IS NOT / NOT 后的操作符补全
    const colBefore = (idx) => isColToken(prevTokens[idx]) && isExprStarterAt(idx - 1);
    if (last.type === "word" && last.upper === "NOT" && prev2 && prev2.type === "word" && prev2.upper === "IS" && colBefore(lastIdx - 2)) {
      return { mode: "is_not_rhs", prefix, preselect: prefix.length > 0 };
    }
    if (last.type === "word" && last.upper === "IS" && colBefore(lastIdx - 1)) {
      return { mode: "is_rhs", prefix, preselect: prefix.length > 0 };
    }
    if (last.type === "word" && last.upper === "NOT" && colBefore(lastIdx - 1)) {
      return { mode: "not_op", prefix, preselect: prefix.length > 0 };
    }

    // 4. LHS 列名之后（已有空格或正在输入操作符关键词，如 user_code li / user_code is）
    if (colBefore(lastIdx)) {
      const hasGap = prefix ? last.end < before.length - prefix.length : endsWithSpace;
      if (hasGap || afterAccept || manual) {
        return { mode: "operator", prefix, preselect: prefix.length > 0 };
      }
      return null;
    }

    // 5. 其余均为已完成的值/条件（如 user_code=''、id = 123、IN (1, 2)、IS NULL 等）
    // 只有空出一格并开始输入连接词前缀（a / o）或手动 Ctrl+Space 才提示 AND / OR
    if (prefix && last.end < before.length - prefix.length) {
      return { mode: "logic", prefix, preselect: true };
    }
    if (manual && endsWithSpace) {
      return { mode: "logic", prefix: "", preselect: false };
    }
    return null;
  }

  function whereItems(tab, ctxx) {
    const prefix = (ctxx.prefix || "").toLowerCase();
    if (ctxx.mode === "operator") {
      const list = prefix ? WHERE_OPERATORS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_OPERATORS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "not_op") {
      const list = prefix ? WHERE_NOT_OPERATORS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_NOT_OPERATORS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "is_rhs") {
      const list = prefix ? WHERE_IS_RHS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_IS_RHS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "is_not_rhs") {
      const list = prefix ? WHERE_IS_NOT_RHS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_IS_NOT_RHS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "logic") {
      const list = prefix ? WHERE_LOGIC_KEYWORDS.filter((k) => k.toLowerCase().startsWith(prefix)) : WHERE_LOGIC_KEYWORDS;
      return list.map((k) => ({ label: k, kind: "kw", dim: "" }));
    }
    const cols = whereColumns(tab).map((c) => ({
      label: c.name,
      kind: "col",
      dim: [c.type, c.comment].filter(Boolean).join(" · "),
      comment: (c.comment || "").toLowerCase(),
    }));
    if (!prefix) return cols;
    const nameMatches = cols.filter((it) => it.label.toLowerCase().startsWith(prefix));
    const commentMatches = cols.filter((it) => !it.label.toLowerCase().startsWith(prefix) && it.comment && it.comment.includes(prefix));
    const matchedKws = "not".startsWith(prefix) ? [{ label: "NOT", kind: "kw", dim: "" }] : [];
    return nameMatches.concat(commentMatches, matchedKws);
  }

  function recomputeWhereCmp(g, opts) {
    if (!g.el.isConnected) return; // 面板/标签已关闭
    const input = g.el.querySelector(".dbg-where");
    if (!input) return;
    const pos = input.selectionStart == null ? input.value.length : input.selectionStart;
    const ctxx = whereContext(g.tab, input.value, pos, opts);
    if (!ctxx) return closeWhereCmp(g);
    const items = whereItems(g.tab, ctxx).slice(0, 40);
    if (!items.length) return closeWhereCmp(g);
    const lowerPrefix = (ctxx.prefix || "").toLowerCase();
    // 唯一候选与已输入词完全一致时，说明用户已打完该词，自动收起避免挡路
    if (!(opts && opts.manual) && lowerPrefix && items.length === 1 && items[0].label.toLowerCase() === lowerPrefix) {
      return closeWhereCmp(g);
    }
    // 已完整打出某项（如 id，且还存在 id_card）或无前缀列表时，不默认预选，按回车直接搜索
    const exactFirst = Boolean(lowerPrefix && items[0].label.toLowerCase() === lowerPrefix);
    const index = ctxx.preselect && !exactFirst ? 0 : -1;
    g.whereCmp = {
      open: true,
      items,
      index,
      prefix: ctxx.prefix,
      mode: ctxx.mode,
      snapshotValue: input.value,
      snapshotPos: pos,
    };
    renderWhereCmp(g);
  }

  function renderWhereCmp(g) {
    const cmp = g.whereCmp;
    const host = g.el.querySelector(".dbg-filterbar") || g.el.querySelector(".dbg-toolbar");
    let pop = g.el.querySelector(".dbg-where-pop");
    if (!pop) {
      pop = document.createElement("div");
      pop.className = "dbg-where-pop";
      host.appendChild(pop);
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
    const hr = host.getBoundingClientRect();
    pop.style.left = Math.max(0, ir.left - hr.left) + "px";
    pop.style.top = ir.bottom - hr.top + 6 + "px";
    pop.hidden = false;
    const active = pop.querySelector(".active");
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  function moveWhereCmp(g, delta) {
    const cmp = g.whereCmp;
    if (cmp.index < 0) cmp.index = delta > 0 ? 0 : cmp.items.length - 1;
    else cmp.index = (cmp.index + delta + cmp.items.length) % cmp.items.length;
    renderWhereCmp(g);
  }

  function acceptWhereCmp(g) {
    const cmp = g.whereCmp;
    if (!cmp) return;
    const idx = cmp.index < 0 ? 0 : cmp.index;
    const item = cmp.items[idx];
    if (!item) return closeWhereCmp(g);
    const input = g.el.querySelector(".dbg-where");
    const pos = input.selectionStart == null ? input.value.length : input.selectionStart;
    const selEnd = input.selectionEnd == null ? pos : input.selectionEnd;
    const start = Math.max(0, pos - cmp.prefix.length);
    const head = input.value.slice(0, start);
    const tail = input.value.slice(selEnd);
    const isOpMode = cmp.mode === "operator" || cmp.mode === "not_op" || cmp.mode === "is_rhs" || cmp.mode === "is_not_rhs";

    let insert = item.label;
    let chainOpts = null;
    if (isOpMode) {
      const needLead = head.length > 0 && !/\s$/.test(head);
      const isTerminal = WHERE_TERMINAL_OPS.has(item.label);
      const needTrail = !isTerminal && !/^\s/.test(tail);
      insert = (needLead ? " " : "") + item.label + (needTrail ? " " : "");
    } else if (cmp.mode === "logic" || (cmp.mode === "column" && item.kind === "kw")) {
      const needLead = head.length > 0 && !/\s$/.test(head);
      const needTrail = !/^\s/.test(tail);
      insert = (needLead ? " " : "") + item.label + (needTrail ? " " : "");
      chainOpts = {};
    } else {
      // 列名接受后：若后面还没有紧跟操作符，则温和提示操作符（不预选，不影响直接键入 = 或回车）
      const hasOpAfter = /^\s*(=|!=|<>|>=|<=|>|<|\b(LIKE|ILIKE|IN|IS|NOT|BETWEEN)\b)/i.test(tail);
      if (!hasOpAfter) chainOpts = { afterAccept: true };
    }

    input.value = head + insert + tail;
    const nextPos = head.length + insert.length;
    input.selectionStart = input.selectionEnd = nextPos;
    closeWhereCmp(g);
    input.focus();
    if (chainOpts) recomputeWhereCmp(g, chainOpts);
  }

  function closeWhereCmp(g) {
    if (g.whereCmpBlurTimer) {
      clearTimeout(g.whereCmpBlurTimer);
      g.whereCmpBlurTimer = null;
    }
    g.whereCmp = null;
    const pop = g.el.querySelector(".dbg-where-pop");
    if (pop) pop.hidden = true;
  }

  /** 弹层开启时消化导航键与 Tab；Enter 仅在有明确预选/方向键选中项时接受补全，否则交由外层提交搜索 */
  function whereCmpKeydown(g, ev) {
    const cmp = g.whereCmp;
    if (!cmp || !cmp.open) return false;
    const input = g.el.querySelector(".dbg-where");
    if (!input || cmp.snapshotValue !== input.value || cmp.snapshotPos !== input.selectionStart) {
      closeWhereCmp(g);
      return false;
    }
    if (ev.key === "ArrowDown") moveWhereCmp(g, 1);
    else if (ev.key === "ArrowUp") moveWhereCmp(g, -1);
    else if (ev.key === "Tab") acceptWhereCmp(g);
    else if (ev.key === "Enter") {
      if (cmp.index < 0) return false;
      acceptWhereCmp(g);
    } else if (ev.key === "Escape") closeWhereCmp(g);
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
    const hasFilter = !!needle || g.localFilters.size > 0;
    const cols = hasFilter ? visibleColumns(tab) : [];
    const matches = ri => matchesLocalFilters(tab, ri, g.localFilters)
      && (!needle || cols.some(col => cellRawText(tab, ri, col.name).toLowerCase().includes(needle)));
    if (g.rowWindow) {
      const view = g.rowWindow;
      view.indices = hasFilter ? [] : null;
      if (hasFilter) {
        for (let ri = 0; ri < tab.rows.length; ri++) if (matches(ri)) view.indices.push(ri);
      }
      drawRowWindow(g, true);
      renderLocalFilterBar(g, view.indices?.length ?? tab.rows.length);
      return;
    }
    if (!hasFilter) {
      if (g.hadRowFilter) {
        g.hadRowFilter = false;
        for (const tr of g.el.querySelectorAll("tr[data-row], tr[data-new]")) {
          if (tr.hidden) tr.hidden = false;
        }
      }
      renderLocalFilterBar(g, (tab.rows || []).length);
      return;
    }
    flushPendingRows(g);
    g.hadRowFilter = true;
    let visible = 0;
    for (const tr of g.el.querySelectorAll("tr[data-row]")) {
      const ri = Number(tr.dataset.row);
      const show = matches(ri);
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
    if (ctx.api.dbPickImportFile) {
      g.transferBusy = true;
      try {
        if (!window.DbImport && window.LazyPanels && typeof window.LazyPanels.loadScript === "function") {
          try {
            await window.LazyPanels.loadScript("db-import.js");
          } catch {
            // 加载失败时回退到简易直导路径
          }
        }
        if (window.DbImport) {
          const r = await window.DbImport.open({ ctx, tab, host: g.el.closest("#db-panel") || document.body });
          if (r) load(g);
          return;
        }
      } finally {
        g.transferBusy = false;
      }
    }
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
  // 选区统计（DataGrip 状态栏的 SUM / AVG / COUNT）：多选行 × 当前列
  // ---------------------------------------------------------------------------

  const numberFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });

  function aggregateOf(tab, rows, col) {
    const values = rows.map((ri) => cellRawText(tab, ri, col));
    const filled = values.filter((v) => v !== "");
    const out = { col, count: rows.length, filled: filled.length };
    const nums = filled.map((v) => Number(v));
    if (filled.length && nums.every((n) => Number.isFinite(n))) {
      const sum = nums.reduce((a, b) => a + b, 0);
      Object.assign(out, { numeric: true, sum, avg: sum / nums.length, min: Math.min(...nums), max: Math.max(...nums) });
    } else {
      out.distinct = new Set(filled).size;
    }
    return out;
  }

  function renderAgg(g) {
    const el = g.el.querySelector(".dbg-agg");
    if (!el) return;
    const col = g.activeCell && g.activeCell.ri != null ? g.activeCell.col : null;
    const rows = [...g.selectedRows].filter((ri) => g.tab.rows && g.tab.rows[ri]).sort((a, b) => a - b);
    if (!col || rows.length < 2) {
      el.innerHTML = "";
      return;
    }
    const a = aggregateOf(g.tab, rows, col);
    const chip = (label, value) => `<button class="dbg-agg-item" data-agg-copy="${escapeHtml(String(value))}" data-tip="点击复制">${label} <b>${escapeHtml(typeof value === "number" ? numberFmt.format(value) : String(value))}</b></button>`;
    const items = [`<span class="dbg-agg-col">${escapeHtml(col)}</span>`, chip("计数", a.count)];
    if (a.numeric) items.push(chip("合计", a.sum), chip("平均", a.avg), chip("最小", a.min), chip("最大", a.max));
    else items.push(chip("非空", a.filled), chip("去重", a.distinct));
    el.innerHTML = items.join("");
  }

  // ---------------------------------------------------------------------------
  // 记录视图（Navicat 表单视图 / DataGrip 转置）：右侧竖排当前行全部字段，可直接改
  // ---------------------------------------------------------------------------

  function recordRowRef(g) {
    const { tab } = g;
    if (g.activeCell && g.activeCell.ni != null && tab.newRows[g.activeCell.ni]) return { ni: g.activeCell.ni, ri: null };
    if (g.activeCell && g.activeCell.ri != null && tab.rows && tab.rows[g.activeCell.ri]) return { ri: g.activeCell.ri, ni: null };
    const first = [...g.selectedRows].sort((a, b) => a - b)[0];
    if (first != null && tab.rows && tab.rows[first]) return { ri: first, ni: null };
    return tab.rows && tab.rows.length ? { ri: 0, ni: null } : null;
  }

  function recordValue(tab, ref, col) {
    if (ref.ni != null) {
      const values = tab.newRows[ref.ni].values;
      return col in values ? { value: values[col], isNull: values[col] === null, unset: false } : { value: null, isNull: false, unset: true };
    }
    const change = tab.edits.get(ref.ri) && tab.edits.get(ref.ri)[col];
    const value = change ? (change.isNull ? null : change.value) : tab.rows[ref.ri][col];
    return { value, isNull: value === null || value === undefined, unset: false, edited: !!change };
  }

  function prettyValue(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    const s = String(value);
    if (looksLikeJson(s)) {
      try { return JSON.stringify(JSON.parse(s), null, 2); } catch { /* 原样 */ }
    }
    return s;
  }

  function renderRecord(g) {
    const aside = g.el.querySelector(".dbg-record");
    const btn = g.el.querySelector(".dbg-record-btn");
    if (btn) btn.classList.toggle("active", !!g.recordOpen);
    if (!aside) return;
    if (!g.recordOpen) {
      aside.hidden = true;
      aside.innerHTML = "";
      return;
    }
    aside.hidden = false;
    const { tab } = g;
    const ref = recordRowRef(g);
    if (!ref || !tab.columns) {
      aside.innerHTML = `<div class="dbg-rec-head"><span class="dbg-rec-title">记录</span><span class="db-flex-spacer"></span><button class="db-icon-btn sm" data-gaction="record" data-tip="关闭记录视图">${DbViews.icon("close")}</button></div><div class="dbg-rec-empty">没有数据</div>`;
      return;
    }
    // 正在编辑的字段不重绘（避免打字时被刷新打断）
    const focused = aside.contains(document.activeElement) ? document.activeElement.closest("[data-rec-col]") : null;
    if (focused && g.recordRef && g.recordRef.ri === ref.ri && g.recordRef.ni === ref.ni) return;
    g.recordRef = ref;
    const total = (tab.rows || []).length;
    const pos = ref.ni != null ? `新行 ${ref.ni + 1}` : `第 ${ref.ri + 1 + (tab.mode === "result" ? 0 : tab.page * tab.pageSize)} 行`;
    const readonlyRow = tab.readonly && ref.ni == null;
    const fields = visibleColumns(tab).map((c) => {
      const meta = tab.colMetaMap ? tab.colMetaMap.get(c.name) : null;
      const v = recordValue(tab, ref, c.name);
      const text = v.isNull || v.unset ? "" : prettyValue(v.value);
      const pk = (tab.pk || []).includes(c.name);
      const fk = fkTargetOf(g, c.name);
      const type = (meta && meta.type) || c.type || "";
      const jump = fk && !v.isNull && !v.unset && ref.ni == null
        ? `<button class="dbg-rec-jump" data-rec-jump="${escapeHtml(c.name)}" data-tip="打开 ${escapeHtml(fk.refTable)} 中的关联行">${DbViews.icon("jump")}<span>${escapeHtml(fk.refTable)}</span></button>`
        : "";
      return `<label class="dbg-rec-field${v.edited ? " edited" : ""}" data-rec-col="${escapeHtml(c.name)}">
        <span class="dbg-rec-label">
          ${pk ? `<span class="dbg-pk">${DbViews.icon("pk")}</span>` : ""}${fk ? `<span class="dbg-fk">${DbViews.icon("link")}</span>` : ""}
          <span class="dbg-rec-name">${escapeHtml(c.name)}</span>
          <span class="dbg-rec-type">${escapeHtml(type)}</span>
          ${meta && meta.comment ? `<span class="dbg-rec-comment" data-tip="${escapeHtml(meta.comment)}">${escapeHtml(meta.comment)}</span>` : ""}
          ${jump}
        </span>
        <textarea class="dbg-rec-input" rows="1" spellcheck="false" data-rec-input="${escapeHtml(c.name)}"
          placeholder="${v.unset ? "<默认>" : "<null>"}" ${readonlyRow ? "readonly" : ""}>${escapeHtml(text)}</textarea>
      </label>`;
    }).join("");
    aside.innerHTML = `
      <div class="dbg-rec-head">
        <span class="dbg-rec-title">${escapeHtml(pos)}</span>
        <span class="dbg-rec-total">${ref.ni != null ? "" : `/ ${total}`}</span>
        <span class="db-flex-spacer"></span>
        <button class="db-icon-btn sm" data-rec-step="-1" data-tip="上一行" aria-label="上一行" ${ref.ni == null && ref.ri <= 0 ? "disabled" : ""}>${DbViews.icon("prev")}</button>
        <button class="db-icon-btn sm" data-rec-step="1" data-tip="下一行" aria-label="下一行" ${ref.ni == null && ref.ri >= total - 1 ? "disabled" : ""}>${DbViews.icon("next")}</button>
        <button class="db-icon-btn sm" data-gaction="record" data-tip="关闭记录视图" aria-label="关闭记录视图">${DbViews.icon("close")}</button>
      </div>
      <div class="dbg-rec-hint">${readonlyRow ? escapeHtml(tab.readonlyHint || "只读") : "改完点别处即记入待提交；留空 = NULL"}</div>
      <div class="dbg-rec-fields">${fields}</div>`;
    for (const ta of aside.querySelectorAll(".dbg-rec-input")) ta.dataset.initial = ta.value;
  }

  function toggleRecord(g) {
    g.recordOpen = !g.recordOpen;
    try { localStorage.setItem(RECORD_KEY, g.recordOpen ? "1" : "0"); } catch { /* ignore */ }
    renderRecord(g);
  }

  /** 记录视图字段失焦：值有变化才记入（JSON 原值是紧凑格式时写回紧凑格式） */
  async function commitRecordField(g, ta) {
    const ref = g.recordRef;
    if (!ref || ta.readOnly || ta.value === ta.dataset.initial) return;
    const col = ta.dataset.recInput;
    let value = ta.value;
    const before = recordValue(g.tab, ref, col);
    if (value && before.value != null && typeof before.value === "string" && looksLikeJson(before.value) && !before.value.includes("\n")) {
      try { value = JSON.stringify(JSON.parse(value)); } catch { /* 用户写成非 JSON，原样提交 */ }
    }
    ta.dataset.initial = ta.value;
    if (ref.ni != null && value === "") {
      delete g.tab.newRows[ref.ni].values[col];
      if (!patchCellDom(g, null, ref.ni, col)) renderTable(g);
      renderEditBar(g);
      return;
    }
    await applyEdit(g, ref.ri, ref.ni, col, value === "" ? null : value, value === "");
  }

  function stepRecord(g, delta) {
    const ref = recordRowRef(g);
    const total = (g.tab.rows || []).length;
    if (!ref || ref.ni != null || !total) return;
    const ri = Math.max(0, Math.min(total - 1, ref.ri + delta));
    focusCell(g, ri, (g.activeCell && g.activeCell.col) || (visibleColumns(g.tab)[0] || {}).name);
  }

  function bindRecord(g) {
    const aside = g.el.querySelector(".dbg-record");
    if (!aside) return;
    aside.addEventListener("click", (ev) => {
      const step = ev.target.closest("[data-rec-step]");
      if (step) return stepRecord(g, Number(step.dataset.recStep));
      const jump = ev.target.closest("[data-rec-jump]");
      if (jump && g.recordRef && g.recordRef.ri != null) {
        ev.preventDefault();
        jumpToReferenced(g, g.recordRef.ri, jump.dataset.recJump);
      }
    });
    aside.addEventListener("focusout", (ev) => {
      const ta = ev.target.closest(".dbg-rec-input");
      if (ta) commitRecordField(g, ta);
    });
    aside.addEventListener("keydown", (ev) => {
      const ta = ev.target.closest(".dbg-rec-input");
      if (!ta) return;
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ta.value = ta.dataset.initial;
        ta.blur();
      } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        ta.blur();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 键盘移动（↑↓←→ / Enter / F2）与外键跳转
  // ---------------------------------------------------------------------------

  function focusCell(g, ri, col) {
    const tab = g.tab;
    if (!tab.rows || !tab.rows[ri] || !col) return;
    ensureResultRow(g, ri);
    g.selectionMode = "cell";
    g.selectedRows.clear();
    g.selectedRows.add(ri);
    g.anchorRow = ri;
    g.activeCell = { ri, ni: null, col };
    g.el.querySelectorAll("td.dbg-cell.active-cell").forEach((cell) => cell.classList.remove("active-cell"));
    const td = g.el.querySelector(`td[data-ri="${ri}"][data-col="${CSS.escape(col)}"]`);
    if (td) {
      td.classList.add("active-cell");
      td.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    applySelection(g);
    renderEditBar(g);
    g.el.focus({ preventScroll: true });
  }

  function moveActive(g, dRow, dCol) {
    const cols = visibleColumns(g.tab).map((c) => c.name);
    const total = (g.tab.rows || []).length;
    if (!cols.length || !total) return;
    const cur = g.activeCell && g.activeCell.ri != null ? g.activeCell : { ri: dRow > 0 ? -1 : total, col: cols[0] };
    let ri = cur.ri + dRow;
    // 跳过本地过滤 / 查找隐藏的行
    const indices = g.rowWindow?.indices;
    if (indices) {
      if (!indices.length) return;
      ri = dRow < 0 ? indices.findLast(i => i <= ri) ?? indices[0] : indices.find(i => i >= ri) ?? indices.at(-1);
    } else if (g.hadRowFilter) {
      while (ri >= 0 && ri < total) {
        const tr = g.el.querySelector(`tr[data-row="${ri}"]`);
        if (!tr || !tr.hidden) break;
        ri += dRow || 1;
      }
    }
    ri = Math.max(0, Math.min(total - 1, ri));
    const ci = Math.max(0, Math.min(cols.length - 1, Math.max(0, cols.indexOf(cur.col)) + dCol));
    focusCell(g, ri, cols[ci]);
  }

  function jumpToReferenced(g, ri, col) {
    const fk = fkTargetOf(g, col);
    if (!fk) return;
    const raw = cellRawText(g.tab, ri, col);
    if (raw === "") return;
    openRelated(g, fk.refGroup || "", fk.refTable, `${fk.refColumn} = ${quoteForDialect(g.tab.dialect, raw)}`);
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------

  function bindEvents(g) {
    bindRecord(g);
    const { el } = g;

    const scrollWrap = el.querySelector(".dbg-scroll");
    if (scrollWrap) {
      scrollWrap.addEventListener("scroll", () => {
        if (g.rowWindow) return drawRowWindow(g);
        if (g.chunkState && scrollWrap.scrollTop + scrollWrap.clientHeight >= scrollWrap.scrollHeight - 400) {
          flushPendingRows(g);
        }
      }, { passive: true });
    }

    el.addEventListener("click", (ev) => {
      const sortTh = ev.target.closest("th[data-col]");
      if (sortTh) {
        toggleSort(g, sortTh.dataset.col);
        return;
      }
      const aggItem = ev.target.closest("[data-agg-copy]");
      if (aggItem) {
        copyText(aggItem.dataset.aggCopy, "已复制", 1200);
        return;
      }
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
          renderAgg(g);
          renderRecord(g);
        }
        if (ev.target.closest('[data-json="1"]')) showCellDetail(g, td);
        return;
      }
      // 点空白处（末行下方 / 空结果提示 / 底部栏空隙）清空选择；表头、工具栏、弹层不管这里
      if (
        !ev.target.closest(
          "tr[data-row], tr[data-new], thead, input, textarea, select, button, a, .dbg-editor, .dbg-toolbar, .dbg-filterbar, .db-ctx-wrap, .db-ddl-wrap, .dbg-where-pop, .dbg-sort-pop, .dbg-export-pop, .dbg-cols-pop, [data-gaction]"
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

    const where = el.querySelector(".dbg-where"); // 结果模式没有 WHERE 框
    if (where) {
      where.addEventListener("keydown", (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if ((ev.ctrlKey || ev.metaKey) && (ev.code === "Space" || ev.key === " ")) {
          ev.preventDefault();
          ev.stopPropagation();
          recomputeWhereCmp(g, { manual: true });
          return;
        }
        if (whereCmpKeydown(g, ev)) return;
        if (ev.key === "Enter") {
          closeWhereCmp(g);
          applyWhere(g, where.value);
        }
        ev.stopPropagation();
      });
      where.addEventListener("input", () => {
        syncWhereUi(g, where.value);
        recomputeWhereCmp(g);
      });
      where.addEventListener("focus", () => {
        if (g.whereCmpBlurTimer) { clearTimeout(g.whereCmpBlurTimer); g.whereCmpBlurTimer = null; }
        if (!where.value.trim()) recomputeWhereCmp(g);
      });
      where.addEventListener("blur", () => {
        if (g.whereCmpBlurTimer) clearTimeout(g.whereCmpBlurTimer);
        g.whereCmpBlurTimer = setTimeout(() => closeWhereCmp(g), 120);
      });
      where.addEventListener("click", () => {
        if (g.whereCmp && g.whereCmp.open) recomputeWhereCmp(g);
        else if (!where.value.trim()) recomputeWhereCmp(g);
      });
    }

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
      } else if (!ev.altKey && !ev.ctrlKey && !ev.metaKey && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(ev.key)) {
        ev.preventDefault();
        if (ev.shiftKey && (ev.key === "ArrowUp" || ev.key === "ArrowDown") && g.activeCell && g.activeCell.ri != null) {
          // Shift+↑↓：扩展行选区（同列合计跟着变）
          const total = (g.tab.rows || []).length;
          const ri = Math.max(0, Math.min(total - 1, g.activeCell.ri + (ev.key === "ArrowUp" ? -1 : 1)));
          ensureResultRow(g, ri);
          g.activeCell = { ...g.activeCell, ri };
          rangeSelect(g, g.anchorRow >= 0 ? g.anchorRow : ri, ri);
          const td = g.el.querySelector(`td[data-ri="${ri}"][data-col="${CSS.escape(g.activeCell.col)}"]`);
          if (td) td.scrollIntoView({ block: "nearest" });
          renderAgg(g);
          return;
        }
        moveActive(g, ev.key === "ArrowUp" ? -1 : ev.key === "ArrowDown" ? 1 : 0, ev.key === "ArrowLeft" ? -1 : ev.key === "ArrowRight" ? 1 : 0);
      } else if ((ev.key === "Enter" || ev.key === "F2") && g.activeCell && g.activeCell.col) {
        const ac = g.activeCell;
        if (ac.ri != null) ensureResultRow(g, ac.ri);
        const td = ac.ni != null
          ? g.el.querySelector(`td[data-ni="${ac.ni}"][data-col="${CSS.escape(ac.col)}"]`)
          : g.el.querySelector(`td[data-ri="${ac.ri}"][data-col="${CSS.escape(ac.col)}"]`);
        if (td) {
          ev.preventDefault();
          openEditor(g, td);
        }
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
      case "clear-where":
        closeWhereCmp(g);
        if (tab.where) applyWhere(g, "");
        else {
          syncWhereUi(g, "");
          const input = g.el.querySelector(".dbg-where");
          if (input) input.focus();
        }
        break;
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
      case "record": toggleRecord(g); break;
      case "fk-jump": {
        const td = act.closest("td.dbg-cell");
        if (td && td.dataset.ri !== undefined) jumpToReferenced(g, Number(td.dataset.ri), td.dataset.col);
        break;
      }
      case "close-ddl": closeDdl(g); break;
      case "copy-ddl": copyDdl(g); break;
      case "tx-mode": break;
    }
  }

  return { create, _where: { tokenizeWherePrefix, whereContext, whereItems } };
})();
