// SQL 控制台 —— 高亮编辑 / 补全 / 多语句执行 / 结果卡片 / 历史 / EXPLAIN / AI
"use strict";

/* global escapeHtml, DbViews, DbSql, DbAi, DbGrid */

window.DbConsole = (() => {
  const HIST_LIMIT = 100;
  const COMPLETION_LIMIT = 60;
  const MAX_RESULTS = 12;
  const QUERY_TIMEOUT_MS = 120000;
  const LARGE_SQL_DEBOUNCE_CHARS = 8000;
  const EDITOR_H_KEY = "piDesktop.dbConsoleEditorH";
  const DDL_RE = /^\s*(?:CREATE|DROP|ALTER|RENAME|TRUNCATE)\b/i;

  function create({ ctx, panel, tab }) {
    const c = {
      ctx, panel, tab,
      el: document.createElement("div"),
      results: [],
      activeResult: 0,
      running: false,
      completion: null, // { items, index, mode }
      tables: [], // 上下文表（补全用）
      knownTables: new Set(), // 小写表名：未知表标记用（加载成功后才启用）
      columnsCache: new Map(), // table -> columns
      fkCache: new Map(), // table -> { out, in }（JOIN / ON 推荐用）
      seq: 0,
      disposed: false,
      completionTimer: null,
      highlightFrame: 0,
      diagTimer: null,
    };
    c.el.className = "dbc";
    c.el.innerHTML = DbViews.consoleShell(tab);
    c.input = c.el.querySelector(".dbc-input");
    c.hl = c.el.querySelector(".dbc-hl code");
    c.pre = c.el.querySelector(".dbc-hl");
    c.resultsEl = c.el.querySelector(".dbc-results");
    c.completionEl = c.el.querySelector(".dbc-completion");
    c.findIndex = 0;
    c.el.querySelector(".dbc-dialect").textContent = dialectLabel(tab);
    bindEditor(c);
    bindToolbar(c);
    bindFind(c);
    bindSplit(c);
    refreshHighlight(c);
    loadCompletionTables(c);
    setupScopeSelect(c);
    updateTransactionControls(c);
    setTimeout(() => c.input.focus(), 50);
    return {
      el: c.el, focus: () => c.input.focus(),
      isDirty: () => !!tab.transactionId || !!c.txBusy || c.results.some((r) => r.grid && r.grid.isDirty()),
      dispose: async () => {
        c.disposed = true;
        clearTimeout(c.completionTimer);
        c.completionTimer = null;
        if (c.highlightFrame) {
          cancelAnimationFrame(c.highlightFrame);
          c.highlightFrame = 0;
        }
        clearTimeout(c.diagTimer);
        c.diagTimer = null;
        if (c.running && c.activeQueryId) {
          c.cancelRequested = true;
          Promise.resolve(c.ctx.api.dbCancelQuery?.(c.activeQueryId)).catch(() => {});
        }
        if (c.txOperation) await c.txOperation;
        for (const r of c.results) if (r.grid) r.grid.dispose();
        c.results.length = 0;
        return tab.transactionId ? finishTransaction(c, "rollback", true) : true;
      },
    };
  }

  function dialectLabel(tab) {
    const map = { mysql: "MySQL", postgres: "PostgreSQL", mssql: "SQL Server", sqlite: "SQLite", pglite: "PGlite", oracle: "Oracle", clickhouse: "ClickHouse" };
    return map[tab.dialect] || tab.dialect;
  }

  /** 库 / schema 列表 → 统一下拉选项（供测试与 UI 共用） */
  function scopeOptionsFrom(data) {
    if (Array.isArray(data)) {
      return { kind: "db", options: data.map((entry) => ({ value: String((entry && entry.name) || entry || ""), label: String((entry && entry.name) || entry || "") })).filter((o) => o.value) };
    }
    const schemas = data && Array.isArray(data.schemas) ? data.schemas : [];
    return { kind: "schema", options: schemas.map((name) => ({ value: String(name), label: String(name) })).filter((o) => o.value) };
  }

  // ---------------------------------------------------------------------------
  // 编辑器：高亮 + 缩进 + 状态
  // ---------------------------------------------------------------------------

  function bindEditor(c) {
    const ta = c.input;
    ta.addEventListener("input", () => {
      scheduleHighlight(c);
      updateCaretStatus(c);
      maybeComplete(c);
      notifyChange(c);
    });
    ta.addEventListener("scroll", () => {
      c.pre.scrollTop = ta.scrollTop;
      c.pre.scrollLeft = ta.scrollLeft;
    });
    ta.addEventListener("click", () => {
      closeCompletion(c);
      updateCaretStatus(c);
    });
    ta.addEventListener("keydown", (ev) => onEditorKeydown(c, ev));
  }

  /** 编辑器 / 结果之间的拖拽分隔条（高度记住）；没有结果时编辑器占满 */
  function bindSplit(c) {
    const split = c.el.querySelector(".dbc-split");
    const editor = c.el.querySelector(".dbc-editor");
    if (!split || !editor) return;
    let saved = 0;
    try { saved = Number(localStorage.getItem(EDITOR_H_KEY)) || 0; } catch { /* ignore */ }
    if (saved >= 80) editor.style.setProperty("--dbc-editor-h", saved + "px");
    split.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const startY = ev.clientY;
      const startH = editor.getBoundingClientRect().height;
      const max = Math.max(120, c.el.getBoundingClientRect().height - 160);
      split.setPointerCapture(ev.pointerId);
      const move = (e) => {
        const h = Math.max(80, Math.min(max, startH + e.clientY - startY));
        editor.style.setProperty("--dbc-editor-h", h + "px");
      };
      const up = () => {
        split.removeEventListener("pointermove", move);
        split.removeEventListener("pointerup", up);
        const h = Math.round(editor.getBoundingClientRect().height);
        try { localStorage.setItem(EDITOR_H_KEY, String(h)); } catch { /* ignore */ }
      };
      split.addEventListener("pointermove", move);
      split.addEventListener("pointerup", up);
    });
    split.addEventListener("dblclick", () => {
      editor.style.removeProperty("--dbc-editor-h");
      try { localStorage.removeItem(EDITOR_H_KEY); } catch { /* ignore */ }
    });
  }

  function updateDiagBar(c, unknown) {
    const diag = c.el.querySelector(".dbc-diag");
    if (!diag) return;
    const names = [...new Set(unknown.map((t) => t.name))];
    diag.hidden = !names.length;
    diag.textContent = names.length ? `未找到表：${names.slice(0, 3).join("、")}${names.length > 3 ? ` 等 ${names.length} 个` : ""}` : "";
    diag.dataset.tip = names.length ? `当前库 / schema 里没有：${names.join("、")}。若刚建表，运行后会自动刷新表清单` : "";
  }

  function refreshHighlight(c, { skipDiag = false } = {}) {
    if (c.disposed) return;
    const sql = c.input.value;
    const unknown = [];
    const knownTables = !skipDiag && c.knownTables.size ? c.knownTables : null;
    c.hl.innerHTML = DbSql.highlight(sql, c.tab.dialect, knownTables ? { knownTables, outUnknown: unknown } : null) + "\n";
    if (!skipDiag) updateDiagBar(c, unknown);
  }

  function scheduleHighlight(c) {
    if (c.disposed) return;
    const isLarge = c.input.value.length >= LARGE_SQL_DEBOUNCE_CHARS;
    if (!isLarge && typeof requestAnimationFrame !== "function") {
      refreshHighlight(c);
      return;
    }
    if (!c.highlightFrame && typeof requestAnimationFrame === "function") {
      c.highlightFrame = requestAnimationFrame(() => {
        c.highlightFrame = 0;
        refreshHighlight(c, { skipDiag: isLarge });
      });
    }
    if (isLarge && c.knownTables.size) {
      clearTimeout(c.diagTimer);
      c.diagTimer = setTimeout(() => {
        c.diagTimer = null;
        refreshHighlight(c, { skipDiag: false });
      }, 220);
    }
  }

  function updateCaretStatus(c) {
    const ta = c.input;
    const upto = ta.value.slice(0, ta.selectionStart);
    const line = upto.split("\n").length;
    const col = upto.length - upto.lastIndexOf("\n");
    c.el.querySelector(".dbc-caret-pos").textContent = `${line}:${col}`;
  }

  function onEditorKeydown(c, ev) {
    if (c.completion && c.completion.items.length && handleCompletionKey(c, ev)) return;
    const mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      ev.stopPropagation();
      openFind(c);
      return;
    }
    if (mod && ev.key === "Enter" && ev.shiftKey) {
      ev.preventDefault();
      runAll(c);
    } else if (mod && ev.key === "Enter") {
      ev.preventDefault();
      if (c.input.selectionStart !== c.input.selectionEnd) runSelected(c);
      else runCurrent(c);
    } else if (mod && ev.key === " " ) {
      ev.preventDefault();
      openCompletion(c, true);
    } else if (ev.key === "Tab") {
      ev.preventDefault();
      insertAt(c.input, "  ");
    } else if (ev.key === "Escape" && c.completion) {
      closeCompletion(c);
      ev.stopPropagation();
    }
  }

  function insertAt(ta, text) {
    ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, "end");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // ---------------------------------------------------------------------------
  // 补全
  // ---------------------------------------------------------------------------

  async function loadCompletionTables(c) {
    const { tab } = c;
    const res = await c.ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema);
    if (c.disposed) return;
    if (res.ok) {
      c.tables = res.tables.map((t) => t.name);
      c.knownTables = new Set(c.tables.map((t) => String(t).toLowerCase()));
      refreshHighlight(c);
    }
  }

  async function foreignKeysOf(c, table) {
    const key = String(table).toLowerCase();
    if (c.fkCache.has(key)) return c.fkCache.get(key);
    const real = c.tables.find((t) => String(t).toLowerCase() === key);
    if (!real || typeof c.ctx.api.dbForeignKeys !== "function") return { out: [], in: [] };
    let data = { out: [], in: [] };
    try {
      const r = await c.ctx.api.dbForeignKeys(c.tab.sourceId, c.tab.db, c.tab.schema, real);
      if (r && r.ok && r.data) data = r.data;
    } catch { /* 无外键信息不影响补全 */ }
    c.fkCache.set(key, data);
    return data;
  }

  /** 当前语句里的表引用（含别名），用于 JOIN / ON / 列补全 */
  function scopeRefs(c) {
    const stmt = DbSql.statementAt(c.input.value, c.input.selectionStart, c.tab.dialect);
    if (!stmt) return [];
    const known = c.knownTables;
    return DbSql.tableList(stmt.text, c.tab.dialect)
      .filter((r) => !r.qualifier && (!known.size || known.has(r.table.toLowerCase())))
      .map((r) => ({ ...r, ref: r.alias || r.table, relIndex: stmt.start + r.index }));
  }

  /**
   * JOIN 后：按外键推荐「表 别名 ON 条件」整段（DataGrip 的 JOIN 补全）；
   * ON 后：推荐刚 JOIN 的表与前面各表之间的外键条件。
   */
  async function relationItems(c, mode, prefix) {
    const pos = c.input.selectionStart;
    const refs = scopeRefs(c);
    const items = [];
    if (mode === "join") {
      const before = refs.filter((r) => r.relIndex < pos);
      const used = new Set(refs.map((r) => r.ref));
      const seen = new Set();
      for (const ref of before) {
        const fks = await foreignKeysOf(c, ref.table);
        const add = (table, cond) => {
          const alias = DbSql.makeAlias(table, used);
          const text = `${table} ${alias} ON ${cond(alias)}`;
          if (seen.has(text)) return;
          seen.add(text);
          items.push({ label: text, insert: text, kind: "join", dim: "外键", match: table });
        };
        for (const fk of fks.out || []) {
          if (fk.refGroup && c.tab.schema && fk.refGroup !== c.tab.schema && fk.refGroup !== c.tab.db && fk.refGroup !== "main") continue;
          add(fk.refTable, (a) => `${a}.${fk.refColumn} = ${ref.ref}.${fk.column}`);
        }
        for (const fk of fks.in || []) {
          if (fk.group && c.tab.schema && fk.group !== c.tab.schema && fk.group !== c.tab.db && fk.group !== "main") continue;
          add(fk.table, (a) => `${a}.${fk.column} = ${ref.ref}.${fk.refColumn}`);
        }
      }
    } else if (mode === "on") {
      const before = refs.filter((r) => r.relIndex < pos);
      const last = before[before.length - 1];
      if (!last) return items;
      const others = before.slice(0, -1);
      const lastFks = await foreignKeysOf(c, last.table);
      for (const other of others) {
        for (const fk of lastFks.out || []) {
          if (fk.refTable.toLowerCase() === other.table.toLowerCase()) {
            const text = `${last.ref}.${fk.column} = ${other.ref}.${fk.refColumn}`;
            items.push({ label: text, insert: text, kind: "join", dim: "外键", match: last.ref });
          }
        }
        for (const fk of lastFks.in || []) {
          if (fk.table.toLowerCase() === other.table.toLowerCase()) {
            const text = `${other.ref}.${fk.column} = ${last.ref}.${fk.refColumn}`;
            items.push({ label: text, insert: text, kind: "join", dim: "外键", match: other.ref });
          }
        }
      }
    }
    const p = (prefix || "").toLowerCase();
    return items.filter((it) => !p || String(it.match).toLowerCase().startsWith(p) || it.label.toLowerCase().startsWith(p));
  }

  /** 不带「别名.」时：语句里各表的列（多表同名列给出 别名.列） */
  async function scopeColumnItems(c) {
    const refs = scopeRefs(c);
    if (!refs.length) return [];
    const lists = await Promise.all(refs.slice(0, 6).map(async (r) => ({ r, cols: await columnsOf(c, r.table) })));
    const counts = new Map();
    for (const { cols } of lists) for (const col of cols) counts.set(col.name.toLowerCase(), (counts.get(col.name.toLowerCase()) || 0) + 1);
    const items = [];
    for (const { r, cols } of lists) {
      for (const col of cols) {
        const ambiguous = counts.get(col.name.toLowerCase()) > 1;
        const label = ambiguous ? `${r.ref}.${col.name}` : col.name;
        items.push({ label, insert: label, kind: "col", dim: col.comment || r.table, match: col.name });
      }
    }
    return items;
  }

  async function columnsOf(c, table) {
    if (c.columnsCache.has(table)) return c.columnsCache.get(table);
    const { tab } = c;
    const res = await c.ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, table);
    const cols = res.ok ? res.columns.map((x) => ({ name: x.name, comment: x.comment || "" })) : [];
    c.columnsCache.set(table, cols);
    return cols;
  }

  function maybeComplete(c) {
    clearTimeout(c.completionTimer);
    c.completionTimer = setTimeout(() => {
      c.completionTimer = null;
      if (c.disposed) return;
      const ctxx = DbSql.completionContext(c.input.value, c.input.selectionStart);
      if (!ctxx.prefix && ctxx.mode === "any") return closeCompletion(c);
      openCompletion(c, false);
    }, 180);
  }

  async function openCompletion(c, explicit) {
    if (c.disposed) return;
    const ta = c.input;
    const ctxx = DbSql.completionContext(ta.value, ta.selectionStart);
    const items = [];
    const kws = DbSql.keywordsFor(c.tab.dialect);
    if (ctxx.mode === "column" && ctxx.table) {
      const cols = await columnsOf(c, ctxx.table);
      if (c.disposed) return;
      for (const col of cols) items.push({ label: col.name, kind: "col", dim: col.comment });
    } else {
      if (ctxx.mode === "join" || ctxx.mode === "on") items.push(...await relationItems(c, ctxx.mode, ctxx.prefix));
      if (c.disposed) return;
      if (ctxx.mode === "table" || ctxx.mode === "join" || ctxx.mode === "any") {
        for (const t of c.tables) items.push({ label: t, kind: "table" });
      }
      if (ctxx.mode === "any" || ctxx.mode === "on") items.push(...await scopeColumnItems(c));
      if (c.disposed) return;
      if (ctxx.mode !== "on") {
        for (const kw of kws) items.push({ label: kw, kind: "kw" });
      }
    }
    // 补全异步期间光标可能已移动：以最新上下文为准
    const now = DbSql.completionContext(ta.value, ta.selectionStart);
    if (now.prefix !== ctxx.prefix || now.mode !== ctxx.mode) return;
    const prefix = (ctxx.prefix || "").toLowerCase();
    const seen = new Set();
    const filtered = items
      .filter((it) => {
        if (it.kind === "join") return true; // 已按表名前缀过滤
        const hit = !prefix || it.label.toLowerCase().startsWith(prefix) || (it.match && String(it.match).toLowerCase().startsWith(prefix));
        if (!hit) return false;
        const key = it.kind + "|" + it.label;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => rank(a, ctxx.mode) - rank(b, ctxx.mode) || (a.kind === "join" ? 0 : a.label.localeCompare(b.label)))
      .slice(0, COMPLETION_LIMIT);
    if (!filtered.length || (!explicit && filtered.length === 1 && filtered[0].label.toLowerCase() === prefix)) {
      return closeCompletion(c);
    }
    c.completion = { items: filtered, index: 0, prefix: ctxx.prefix || "" };
    renderCompletion(c);
  }

  function rank(it, mode) {
    if (it.kind === "join") return 0;
    if (mode === "any" || mode === "on") return it.kind === "col" ? 1 : it.kind === "table" ? 2 : 3;
    return it.kind === "table" ? 1 : it.kind === "col" ? 2 : 3;
  }

  function renderCompletion(c) {
    const { items, index } = c.completion;
    c.completionEl.innerHTML = items
      .map(
        (it, i) => `
      <div class="dbc-cmp-item${i === index ? " active" : ""}" data-i="${i}">
        <span class="dbc-cmp-kind ${it.kind}">${it.kind === "table" ? "表" : it.kind === "col" ? "列" : it.kind === "join" ? "关联" : "词"}</span>
        <span>${escapeHtml(it.label)}</span>
        ${it.dim ? `<span class="dbc-cmp-dim" data-tip="${escapeHtml(it.dim)}">${escapeHtml(it.dim)}</span>` : ""}
      </div>`
      )
      .join("");
    positionCompletion(c);
    c.completionEl.hidden = false;
    const active = c.completionEl.querySelector(".active");
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  /** 用镜像 div 计算光标像素坐标 */
  function positionCompletion(c) {
    const ta = c.input;
    const mirror = document.createElement("div");
    const style = getComputedStyle(ta);
    for (const p of ["fontFamily", "fontSize", "lineHeight", "padding", "border", "width", "whiteSpace", "wordWrap"]) {
      mirror.style[p] = style[p];
    }
    mirror.style.cssText += ";position:absolute;visibility:hidden;white-space:pre-wrap;word-wrap:break-word;";
    mirror.textContent = ta.value.slice(0, ta.selectionStart);
    const marker = document.createElement("span");
    marker.textContent = "\u200b";
    mirror.appendChild(marker);
    document.body.appendChild(mirror);
    const top = marker.offsetTop - ta.scrollTop;
    const left = Math.min(marker.offsetLeft - ta.scrollLeft, ta.clientWidth - 200);
    mirror.remove();
    c.completionEl.style.top = top + 22 + "px";
    c.completionEl.style.left = Math.max(8, left) + "px";
  }

  function handleCompletionKey(c, ev) {
    const cmp = c.completion;
    if (ev.key === "ArrowDown") {
      cmp.index = (cmp.index + 1) % cmp.items.length;
    } else if (ev.key === "ArrowUp") {
      cmp.index = (cmp.index - 1 + cmp.items.length) % cmp.items.length;
    } else if (ev.key === "Enter" || ev.key === "Tab") {
      acceptCompletion(c);
    } else if (ev.key === "Escape") {
      closeCompletion(c);
      ev.stopPropagation();
      ev.preventDefault();
      return true;
    } else {
      return false;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") renderCompletion(c);
    return true;
  }

  function acceptCompletion(c) {
    const cmp = c.completion;
    if (!cmp) return;
    const item = cmp.items[cmp.index];
    const ta = c.input;
    const start = ta.selectionStart - cmp.prefix.length;
    ta.setRangeText(item.insert || item.label, start, ta.selectionStart, "end");
    closeCompletion(c);
    refreshHighlight(c);
    notifyChange(c);
    if (typeof updateCaretStatus === "function") updateCaretStatus(c);
    ta.focus();
  }

  function closeCompletion(c) {
    c.completion = null;
    c.completionEl.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // 工具栏
  // ---------------------------------------------------------------------------

  function bindToolbar(c) {
    c.el.addEventListener("click", (ev) => {
      const cmpItem = ev.target.closest(".dbc-cmp-item");
      if (cmpItem) {
        c.completion.index = Number(cmpItem.dataset.i);
        acceptCompletion(c);
        return;
      }
      const closeBtn = ev.target.closest('[data-caction="close-result"]');
      if (closeBtn) return closeResult(c, Number(closeBtn.dataset.card));
      const tabNode = ev.target.closest(".dbr-tab");
      if (tabNode) return activateResult(c, Number(tabNode.dataset.card));
      const btn = ev.target.closest("[data-caction]");
      if (!btn) return;
      const action = btn.dataset.caction;
      if (action === "run") c.input.selectionStart !== c.input.selectionEnd ? runSelected(c) : runCurrent(c);
      else if (action === "run-selected") runSelected(c);
      else if (action === "run-all") runAll(c);
      else if (action === "cancel") cancelQuery(c);
      else if (action === "tx-begin") c.txOperation = beginTransaction(c);
      else if (action === "tx-commit") c.txOperation = finishTransaction(c, "commit");
      else if (action === "tx-rollback") c.txOperation = finishTransaction(c, "rollback");
      else if (action === "explain") explainCurrent(c);
      else if (action === "format") formatSql(c);
      else if (action === "history") toggleHistory(c, btn);
      else if (action === "open-file") openSqlFile(c);
      else if (action === "save-file") saveSqlFile(c);
      else if (action === "find") openFind(c);
      else if (action === "find-next") runFind(c, 1);
      else if (action === "find-prev") runFind(c, -1);
      else if (action === "find-close") closeFind(c);
      else if (action === "ai") DbAi.open(c, { mode: "ask" });
      else if (action === "ai-fix") {
        const card = c.results[Number(btn.dataset.card)];
        if (card) DbAi.open(c, { mode: "fix", sql: card.sql, error: card.error });
      } else if (action === "export-result") {
        exportResult(c, Number(btn.dataset.card));
      }
    });
  }

  function formatSql(c) {
    const ta = c.input;
    ta.value = DbSql.format(ta.value, c.tab.dialect);
    refreshHighlight(c);
    notifyChange(c);
  }

  // ---------------------------------------------------------------------------
  // 默认库 / schema 切换（PyCharm 控制台工具栏的 schema 下拉）
  // ---------------------------------------------------------------------------

  function setupScopeSelect(c) {
    const host = c.el.querySelector(".dbc-scope");
    if (!host || !window.UiSelect || typeof window.UiSelect.markup !== "function") return;
    const { tab } = c;
    return c.ctx.api
      .dbListDatabases(tab.sourceId)
      .then((res) => {
        if (!res || !res.ok) return;
        const { kind, options } = scopeOptionsFrom(res.data);
        if (!options.length) return;
        const current = (kind === "db" ? tab.db : tab.schema) || "";
        if (current && !options.some((o) => o.value === current)) options.unshift({ value: current, label: current });
        host.innerHTML = window.UiSelect.markup({
          className: "dbc-scope-select",
          name: "console-scope",
          value: current,
          tip: tab.dialect === "mssql" ? "当前 Schema（浏览与补全；SQL 请显式指定 [schema].[table]）" : kind === "db" ? "当前数据库（执行与补全上下文）" : "当前 Schema（执行与补全上下文）",
          ariaLabel: kind === "db" ? "切换数据库" : "切换 Schema",
          options,
        });
        updateTransactionControls(c);
        host.addEventListener("ui-select:change", (e) => {
          if (kind === "db") tab.db = e.detail.value || null;
          else tab.schema = e.detail.value || null;
          const scopeLabel = e.detail.value || "";
          const baseName = tab.sourceName || String(tab.title || "").split(" · ")[0] || "控制台";
          tab.title = scopeLabel ? `${baseName} · ${scopeLabel} · 控制台` : `${baseName} · 控制台`;
          c.columnsCache.clear();
          loadCompletionTables(c);
          if (typeof tab.onChange === "function") tab.onChange();
          if (c.panel && typeof c.panel.renderTabs === "function") c.panel.renderTabs();
          c.ctx.toast(`已切换到 ${e.detail.label}`, "info", 1600);
        });
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // 持久化钩子 / 编辑器内查找 / SQL 文件打开与另存
  // ---------------------------------------------------------------------------

  /** 内容变化 → 交给面板做视图持久化（控制台内容不再随标签关闭/重启丢失） */
  function notifyChange(c) {
    if (typeof c.tab.onChange === "function") c.tab.onChange();
  }

  function bindFind(c) {
    c.findbar = c.el.querySelector(".dbc-findbar");
    c.findInput = c.el.querySelector(".dbc-find-input");
    if (!c.findInput) return;
    c.findInput.addEventListener("input", () => {
      c.findIndex = 0;
      runFind(c, 0, { focusEditor: false });
    });
    c.findInput.addEventListener("keydown", (ev) => {
      if (typeof PiPlatform !== "undefined" && PiPlatform.isImeKey && PiPlatform.isImeKey(ev)) return;
      if (ev.key === "Enter") {
        ev.preventDefault();
        runFind(c, ev.shiftKey ? -1 : 1, { focusEditor: false });
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closeFind(c);
      }
      ev.stopPropagation();
    });
  }

  function openFind(c) {
    if (!c.findbar) return;
    c.findbar.hidden = false;
    c.findInput.focus();
    c.findInput.select();
  }

  function closeFind(c) {
    if (!c.findbar) return;
    c.findbar.hidden = true;
    const count = c.el.querySelector(".dbc-find-count");
    if (count) count.textContent = "";
    c.input.focus();
  }

  /** 全部匹配位置（大小写不敏感，无正则） */
  function findMatches(text, query) {
    const out = [];
    const needle = String(query || "").toLowerCase();
    if (!needle) return out;
    const hay = String(text || "").toLowerCase();
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i);
    return out;
  }

  function runFind(c, delta, { focusEditor = true } = {}) {
    if (!c.findInput) return;
    const query = c.findInput.value;
    const matches = findMatches(c.input.value, query);
    const count = c.el.querySelector(".dbc-find-count");
    if (!matches.length) {
      if (count) count.textContent = query ? "0/0" : "";
      return;
    }
    c.findIndex = (Number(c.findIndex) || 0) % matches.length;
    if (delta) c.findIndex = (c.findIndex + delta + matches.length) % matches.length;
    const start = matches[c.findIndex];
    // 增量查找时不从查找框抢走焦点，避免用户输入第二个字符直接打进 SQL 编辑器
    const wasFindFocused = document.activeElement === c.findInput;
    c.input.setSelectionRange(start, start + query.length);
    // 滚动编辑器大致到匹配行位置
    const lineNo = c.input.value.slice(0, start).split("\n").length - 1;
    const lineHeight = parseFloat(getComputedStyle(c.input).lineHeight) || 20;
    c.input.scrollTop = Math.max(0, lineNo * lineHeight - c.input.clientHeight / 3);
    if (focusEditor && !wasFindFocused) c.input.focus();
    if (count) count.textContent = `${c.findIndex + 1}/${matches.length}`;
  }

  async function openSqlFile(c) {
    const paths = await c.ctx.api.pickFiles();
    if (!paths || !paths.length) return;
    const res = await c.ctx.api.readFileBase64(paths[0]);
    if (!res || !res.ok) return c.ctx.showErrorToast(`读取失败：${(res && res.error) || "未知错误"}`);
    const bytes = Uint8Array.from(atob(res.data || ""), (ch) => ch.charCodeAt(0));
    c.input.value = new TextDecoder("utf-8").decode(bytes);
    c.input.dispatchEvent(new Event("input", { bubbles: true }));
    c.ctx.toast(`已载入 ${String(paths[0]).split(/[\\/]/).pop()}`, "info", 2200);
  }

  async function saveSqlFile(c) {
    const name = String(c.tab.title || "query").replace(/[\\/:*?"<>|]+/g, "_") + ".sql";
    const r = await c.ctx.api.dbSaveExport({
      content: c.input.value,
      defaultName: name,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (r && r.ok && !r.canceled) c.ctx.toast(`已保存到 ${r.filePath}`, "info", 3000);
    else if (r && !r.ok) c.ctx.showErrorToast(`保存失败：${r.error}`);
  }

  // ---------------------------------------------------------------------------
  // 执行
  // ---------------------------------------------------------------------------

  function updateTransactionControls(c) {
    const active = !!c.tab.transactionId;
    const supported = ["mysql", "postgres", "mssql", "sqlite", "oracle"].includes(c.tab.dialect);
    c.el.querySelector('[data-caction="tx-begin"]').disabled = active || !supported || c.txBusy;
    for (const action of ["tx-commit", "tx-rollback"]) {
      c.el.querySelector(`[data-caction="${action}"]`).disabled = !active || c.running || c.txBusy;
    }
    c.el.querySelector(".dbc-tx-status").textContent = active ? "● 手动事务未提交" : "自动提交";
    c.el.classList.toggle("tx-active", active);
    c.el.querySelector(".dbc-tx").hidden = !supported;
    c.el.querySelectorAll(".dbc-scope button, .dbc-scope input").forEach((element) => { element.disabled = active; });
  }

  async function beginTransaction(c) {
    if (c.running || c.confirming || c.txBusy || c.tab.transactionId) return;
    c.txBusy = true;
    updateTransactionControls(c);
    try {
      const result = await c.ctx.api.dbBeginTransaction(c.tab.sourceId, c.tab.db, c.tab.schema);
      if (!result?.ok) throw new Error(result?.error || "开始事务失败");
      c.tab.transactionId = result.transactionId;
      c.ctx.toast("已开始手动事务，仅此控制台可见未提交修改", "info");
    } catch (error) { c.ctx.showErrorToast("开始事务失败", error.message || String(error)); }
    finally { c.txBusy = false; updateTransactionControls(c); }
  }

  async function finishTransaction(c, action, silent = false) {
    if (!c.tab.transactionId) return true;
    if (c.txBusy) return false;
    c.txBusy = true;
    let finished = false;
    updateTransactionControls(c);
    try {
      if (c.running && c.activeQueryId) await c.ctx.api.dbCancelQuery(c.activeQueryId);
      const result = await (action === "commit"
        ? c.ctx.api.dbCommitTransaction(c.tab.sourceId, c.tab.transactionId)
        : c.ctx.api.dbRollbackTransaction(c.tab.sourceId, c.tab.transactionId));
      finished = !!result;
      if (!result?.ok) throw new Error(result?.error || "事务结束失败");
      if (!silent) c.ctx.toast(action === "commit" ? "事务已提交" : "事务已回滚", "info");
    } catch (error) { c.ctx.showErrorToast("事务结束失败", error.message || String(error)); }
    finally {
      if (finished) c.tab.transactionId = null; // 服务端有响应时连接已关闭；IPC 断线则允许重试
      c.txBusy = false;
      updateTransactionControls(c);
    }
    return finished;
  }

  function runCurrent(c) {
    const stmt = DbSql.statementAt(c.input.value, c.input.selectionStart, c.tab.dialect);
    if (!stmt) return c.ctx.toast("没有可运行的语句", "warning", 2000);
    runStatements(c, [stmt.text]);
  }

  /** 运行选中文本（可含多条语句，出错即停） */
  function runSelected(c) {
    const ta = c.input;
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    const stmts = DbSql.splitStatements(sel, c.tab.dialect).map((s) => s.text);
    if (!stmts.length) return c.ctx.toast("请先选中要运行的 SQL", "warning", 2000);
    runStatements(c, stmts);
  }

  function runAll(c) {
    const stmts = DbSql.splitStatements(c.input.value, c.tab.dialect).map((s) => s.text);
    if (!stmts.length) return c.ctx.toast("没有可运行的语句", "warning", 2000);
    runStatements(c, stmts);
  }

  async function runStatements(c, sqlList) {
    if (c.running || c.confirming || c.txBusy) return;
    c.confirming = true;
    try {
      for (const sql of sqlList) {
        const danger = DbSql.dangerousStatement(sql, c.tab.dialect);
        if (!danger) continue;
        const source = String(c.tab.title || c.tab.sourceId).split(" · ")[0];
        const approved = await c.ctx.confirmDialog({
          title: "确认执行危险 SQL",
          message: `数据源「${source}」(${c.tab.sourceId})：${danger} 可能影响大量数据或不可恢复。\n\n${sql.slice(0, 240)}${sql.length > 240 ? "…" : ""}\n\n确认执行？`,
          okText: "仍要执行", danger: true,
        });
        if (!approved) return;
      }
    } catch (error) {
      c.ctx.showErrorToast(`确认失败：${error.message || error}`);
      return;
    } finally {
      c.confirming = false;
    }
    c.running = true;
    updateTransactionControls(c);
    c.cancelRequested = false;
    c.activeQueryId = `${Date.now()}-${Math.random()}`;
    c.el.classList.add("running");
    let schemaChanged = false;
    try {
      for (const sql of sqlList) {
        if (c.disposed) break;
        const started = Date.now();
        const res = await c.ctx.api.dbQuery(c.tab.sourceId, sql, c.tab.db, c.tab.schema, 1000, {
          queryId: c.activeQueryId,
          timeoutMs: QUERY_TIMEOUT_MS,
          transactionId: c.tab.transactionId || undefined,
        });
        if (c.disposed) break;
        if (res && res.cancelled) {
          c.ctx.toast("查询已停止", "info", 1800);
          break;
        }
        const rec = { sql, durationMs: Date.now() - started, ...(res.ok ? res : { error: res.error }) };
        if (res.ok && res.resultSets?.length) {
          for (const result of res.resultSets) addResult(c, { ...rec, ...result });
        } else addResult(c, rec);
        recordHistory(c, sql, !res.ok);
        if (res.ok && DDL_RE.test(sql)) schemaChanged = true;
        if (!res.ok && /事务已结束|事务连接已断开/.test(res.error || "")) c.tab.transactionId = null;
        if (!res.ok) break; // 出错即停（与 PyCharm 默认一致）
      }
    } catch (error) {
      if (!c.disposed) c.ctx.showErrorToast("查询失败", error.message || String(error));
    } finally {
      c.running = false;
      c.activeQueryId = null;
      c.cancelRequested = false;
      if (!c.disposed) {
        c.el.classList.remove("running");
        updateTransactionControls(c);
        if (schemaChanged) {
          // 建表 / 改表后刷新补全与未知表判断用的表清单
          c.columnsCache.clear();
          c.fkCache.clear();
          loadCompletionTables(c);
        }
      }
    }
  }

  async function cancelQuery(c) {
    if (!c.running || !c.activeQueryId) return;
    c.cancelRequested = true;
    try {
      const res = await c.ctx.api.dbCancelQuery(c.activeQueryId);
      if (res?.transactionEnded) { c.tab.transactionId = null; updateTransactionControls(c); }
      if (!res || !res.ok || !res.cancelled) c.ctx.toast("查询已结束", "info", 1800);
    } catch (error) {
      c.cancelRequested = false;
      c.ctx.showErrorToast("停止查询失败", error.message || String(error));
    }
  }

  // ---------------------------------------------------------------------------
  // 结果标签页：新结果插到最左并激活；可切换 / 关闭
  // ---------------------------------------------------------------------------

  function evictOldResults(c) {
    while (c.results.length > MAX_RESULTS) {
      let evictIdx = -1;
      for (let i = c.results.length - 1; i >= 0; i--) {
        if (!(c.results[i].grid && c.results[i].grid.isDirty())) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx < 0) break; // 全部有未提交修改时不强行丢弃
      const [evicted] = c.results.splice(evictIdx, 1);
      if (evicted.grid) evicted.grid.dispose();
      const tNodes = tabsEl(c).querySelectorAll(".dbr-tab");
      const pNodes = panesEl(c).querySelectorAll(".dbr-pane");
      if (tNodes[evictIdx]) tNodes[evictIdx].remove();
      if (pNodes[evictIdx]) pNodes[evictIdx].remove();
    }
  }

  function addResult(c, rec) {
    if (c.disposed) return;
    c.results.unshift(rec);
    c.activeResult = 0;
    c.resultsEl.hidden = false;
    const tab = document.createElement("div");
    tab.innerHTML = DbViews.resultTab(rec, 0, false);
    tabsEl(c).prepend(tab.firstElementChild);
    const pane = document.createElement("div");
    pane.innerHTML = DbViews.resultPane(rec, 0, false);
    const pnode = pane.firstElementChild;
    panesEl(c).prepend(pnode);
    const body = pnode.querySelector(".dbr-body");
    if (body && rec.columns && rec.columns.length) {
      if (typeof DbGrid !== "undefined" && DbGrid.create) {
        const gtab = {
          mode: "result", sql: rec.sql, sourceId: c.tab.sourceId, db: c.tab.db, schema: c.tab.schema, dialect: c.tab.dialect,
          title: rec.sql, transactionId: c.tab.transactionId || null, noRerun: !!rec.noRerun,
          sourceReadOnly: !!(c.panel.sourceReadOnly && c.panel.sourceReadOnly(c.tab.sourceId)),
        };
        rec.grid = DbGrid.create({ ctx: c.ctx, panel: resultPanel(c), tab: gtab, result: rec });
        body.appendChild(rec.grid.el);
      } else {
        body.innerHTML = miniGrid(rec);
      }
    }
    evictOldResults(c);
    c.el.querySelector(".dbc-wrap").classList.add("has-results");
    renumberResults(c);
    activateResult(c, 0);
  }

  /** 结果网格的面板适配：脏标记汇总到控制台标签，外键跳转交给数据库面板 */
  function resultPanel(c) {
    return {
      updateTabDirty: () => {
        const dirty = c.results.some((r) => r.grid && r.grid.isDirty());
        if (c.panel.updateTabDirty) c.panel.updateTabDirty(c.tab, dirty || !!c.tab.transactionId);
        tabsEl(c).querySelectorAll(".dbr-tab").forEach((node) => {
          const r = c.results[Number(node.dataset.card)];
          node.classList.toggle("dirty", !!(r && r.grid && r.grid.isDirty()));
        });
      },
      openTableWithFilter: (...args) => (c.panel.openTableWithFilter ? c.panel.openTableWithFilter(...args) : false),
    };
  }

  function activateResult(c, idx) {
    if (idx < 0 || idx >= c.results.length) return;
    c.activeResult = idx;
    tabsEl(c).querySelectorAll(".dbr-tab").forEach((n) => n.classList.toggle("active", Number(n.dataset.card) === idx));
    panesEl(c).querySelectorAll(".dbr-pane").forEach((n) => n.classList.toggle("active", Number(n.dataset.pane) === idx));
    scrollTabIntoView(c);
  }

  async function closeResult(c, idx) {
    if (idx < 0 || idx >= c.results.length) return;
    const rec = c.results[idx];
    if (rec.grid && rec.grid.isDirty()) {
      const ok = await c.ctx.confirmDialog({ title: "关闭结果", message: "这个结果里有还没提交的修改，关闭会丢弃它们。确认关闭？", okText: "丢弃并关闭", danger: true });
      if (!ok) return;
    }
    if (rec.grid) rec.grid.dispose();
    idx = c.results.indexOf(rec);
    if (idx < 0) return;
    c.results.splice(idx, 1);
    tabsEl(c).querySelectorAll(".dbr-tab").forEach((n) => { if (Number(n.dataset.card) === idx) n.remove(); });
    panesEl(c).querySelectorAll(".dbr-pane").forEach((n) => { if (Number(n.dataset.pane) === idx) n.remove(); });
    if (!c.results.length) {
      c.resultsEl.hidden = true;
      c.activeResult = 0;
      c.el.querySelector(".dbc-wrap").classList.remove("has-results");
      resultPanel(c).updateTabDirty();
      return;
    }
    if (c.activeResult > idx) c.activeResult -= 1;
    else if (c.activeResult === idx) c.activeResult = Math.min(idx, c.results.length - 1);
    renumberResults(c);
    activateResult(c, c.activeResult);
    resultPanel(c).updateTabDirty();
  }

  function renumberResults(c) {
    tabsEl(c).querySelectorAll(".dbr-tab").forEach((node, i) => {
      node.dataset.card = i;
      node.querySelectorAll("[data-card]").forEach((b) => (b.dataset.card = i));
    });
    panesEl(c).querySelectorAll(".dbr-pane").forEach((node, i) => {
      node.dataset.pane = i;
      node.querySelectorAll("[data-card]").forEach((b) => (b.dataset.card = i));
    });
  }

  function scrollTabIntoView(c) {
    const active = tabsEl(c).querySelector(".dbr-tab.active");
    if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function tabsEl(c) { return c.resultsEl.querySelector(".dbr-tabs"); }
  function panesEl(c) { return c.resultsEl.querySelector(".dbr-panes"); }

  /** 结果小表格（只读，行数 ≤ 1000 由主进程截断） */
  function miniGrid(res) {
    const cols = res.columns;
    const head = `<thead><tr><th class="dbg-rn">#</th>${cols.map((col) => `<th data-tip="${escapeHtml(col.type || "")}">${escapeHtml(col.name)}</th>`).join("")}</tr></thead>`;
    const body = res.rows
      .map(
        (row, i) =>
          `<tr><td class="dbg-rn">${i + 1}</td>${cols.map((col) => `<td>${cellText(row[col.name])}</td>`).join("")}</tr>`
      )
      .join("");
    return `<div class="dbr-scroll"><table class="dbg-table small">${head}<tbody>${body}</tbody></table></div>`;
  }

  function cellText(v) {
    if (v === null || v === undefined) return '<span class="dbv-null">&lt;null&gt;</span>';
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    const t = s.length > 120 ? s.slice(0, 120) + "…" : s;
    return `<span class="dbv-text" data-tip="${escapeHtml(s)}">${escapeHtml(t)}</span>`;
  }

  function explainCurrent(c) {
    const stmt = DbSql.statementAt(c.input.value, c.input.selectionStart, c.tab.dialect);
    if (!stmt) return c.ctx.toast("没有可解释的语句", "warning", 2000);
    explainSql(c, stmt.text);
  }

  async function explainSql(c, sql) {
    const res = await c.ctx.api.dbExplain(c.tab.sourceId, sql, c.tab.db, c.tab.schema);
    const rec = res.ok
      ? { sql: "EXPLAIN " + sql, columns: res.data.columns, rows: res.data.rows, durationMs: 0, noRerun: true }
      : { sql: "EXPLAIN " + sql, error: res.error, durationMs: 0 };
    addResult(c, rec);
  }

  // ---------------------------------------------------------------------------
  // 历史
  // ---------------------------------------------------------------------------

  function histKey(c) {
    return "piDesktop.dbHist." + c.tab.sourceId;
  }

  function recordHistory(c, sql, failed) {
    try {
      const list = JSON.parse(localStorage.getItem(histKey(c)) || "[]");
      list.unshift({ sql, at: Date.now(), ok: !failed });
      localStorage.setItem(histKey(c), JSON.stringify(list.slice(0, HIST_LIMIT)));
    } catch { /* ignore */ }
  }

  function toggleHistory(c, anchor) {
    const old = c.el.querySelector(".db-hist-pop");
    if (old) return old.remove();
    let list = [];
    try {
      list = JSON.parse(localStorage.getItem(histKey(c)) || "[]");
    } catch { /* ignore */ }
    const pop = document.createElement("div");
    pop.className = "db-hist-pop";
    pop.innerHTML = `<div class="db-pop-title">历史记录</div>` + (list.length
      ? list
          .map(
            (h, i) => `<button class="db-hist-item" data-i="${i}" data-tip="${escapeHtml(h.sql)}">
              <span class="db-hist-dot ${h.ok ? "ok" : "err"}"></span>
              <span class="db-hist-sql">${escapeHtml(h.sql.replace(/\s+/g, " ").slice(0, 90))}</span>
              <span class="db-hist-time">${timeAgo(h.at)}</span>
            </button>`
          )
          .join("")
      : `<div class="db-pop-dim db-hist-empty">暂无历史</div>`);
    c.el.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const cr = c.el.getBoundingClientRect();
    pop.style.top = r.bottom - cr.top + 6 + "px";
    pop.style.left = Math.max(8, r.left - cr.left - 200) + "px";
    pop.addEventListener("click", (ev) => {
      const item = ev.target.closest(".db-hist-item");
      if (!item) return;
      const h = list[Number(item.dataset.i)];
      if (h) {
        const ta = c.input;
        ta.value = ta.value.trimEnd() + (ta.value.trim() ? "\n" : "") + h.sql + ";\n";
        refreshHighlight(c);
        ta.focus();
      }
      pop.remove();
    });
    pop.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    setTimeout(() => document.addEventListener("pointerdown", () => pop.remove(), { once: true }), 0);
  }

  function timeAgo(at) {
    const s = Math.floor((Date.now() - at) / 1000);
    if (s < 60) return "刚刚";
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
    return `${Math.floor(s / 86400)} 天前`;
  }

  // ---------------------------------------------------------------------------
  // 结果导出
  // ---------------------------------------------------------------------------

  function exportResult(c, idx) {
    const rec = c.results[idx];
    if (!rec || !rec.columns || !rec.columns.length) return;
    const escCsv = (v) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = rec.columns.map((col) => escCsv(col.name)).join(",");
    const body = rec.rows.map((r) => rec.columns.map((col) => escCsv(r[col.name])).join(",")).join("\n");
    c.ctx.api.dbSaveExport({
      content: "\uFEFF" + head + "\n" + body,
      defaultName: "result.csv",
      filters: [{ name: "CSV", extensions: ["csv"] }],
    }).then((r) => {
      if (r && r.ok && !r.canceled) c.ctx.toast(`已导出到 ${r.filePath}`, "info", 3000);
    });
  }

  return { create, scopeOptionsFrom };
})();
