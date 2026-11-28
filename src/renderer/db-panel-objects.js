// 表清单页（Navicat 的对象列表）：一个库 / schema 下所有表和视图，带行数、注释，
// 可多选后打开数据、设计、清空、删除；SQLite 本地库自动数精确行数，其它库用统计估算值。
"use strict";

/* global escapeHtml, DbViews, DbDdl */

window.DbObjects = (() => {
  const COUNT_LIMIT = 80;

  function create({ ctx, panel, tab }) {
    const o = {
      ctx, panel, tab,
      el: document.createElement("div"),
      rows: [],
      selected: new Set(),
      anchor: null,
      filter: "",
      sort: { key: "name", dir: 1 },
      counts: new Map(),
      seq: 0,
    };
    o.el.className = "dbo";
    o.el.tabIndex = -1;
    o.el.innerHTML = shell(o);
    bind(o);
    load(o);
    return {
      el: o.el,
      refresh: () => load(o),
      dispose: () => {},
      isDirty: () => false,
      focus: () => o.el.querySelector(".dbo-search input")?.focus(),
    };
  }

  function shell(o) {
    const ro = o.tab.sourceReadOnly;
    const designable = !!DbDdl.caps(o.tab.dialect) && !ro;
    return `
      <div class="dbo-toolbar">
        <div class="dbg-find dbo-search">${DbViews.icon("search")}<input class="dbg-find-input" placeholder="筛选表名或注释" spellcheck="false" /></div>
        <span class="dbo-summary"></span>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-oact="open" disabled>${DbViews.icon("table")}<span>打开数据</span></button>
        <button class="db-btn sm" data-oact="design" disabled>${DbViews.icon("edit")}<span>${designable ? "设计表" : "查看结构"}</span></button>
        ${designable ? `<button class="db-btn sm" data-oact="new">${DbViews.icon("plus")}<span>新建表</span></button>` : ""}
        ${ro ? "" : `<span class="dbg-tool-sep" aria-hidden="true"></span>
        <button class="db-icon-btn danger-hover" data-oact="truncate" disabled data-tip="清空选中表的数据（保留表结构）">${DbViews.icon("revert")}</button>
        <button class="db-icon-btn danger-hover" data-oact="drop" disabled data-tip="删除选中的表 / 视图">${DbViews.icon("trash")}</button>`}
        <span class="dbg-tool-sep" aria-hidden="true"></span>
        <button class="db-icon-btn" data-oact="er" data-tip="ER 图：按外键画出表关系">${DbViews.icon("er")}</button>
        ${designable ? `<button class="db-icon-btn" data-oact="compare" data-tip="结构对比 / 同步到另一个库">${DbViews.icon("compare")}</button>` : ""}
        <button class="db-icon-btn" data-oact="refresh" data-tip="刷新">${DbViews.icon("refresh")}</button>
      </div>
      <div class="dbo-scroll"><table class="dbo-table"></table><div class="dbo-empty" hidden></div></div>
      <div class="dbo-foot"><span class="dbo-sel"></span><span class="db-flex-spacer"></span><span class="dbo-hint">双击打开数据 · Enter 打开 · ${escapeHtml(PiPlatform.shortcut("Ctrl+A"))} 全选 · 右键更多</span></div>`;
  }

  async function load(o) {
    const { ctx, tab } = o;
    const seq = ++o.seq;
    o.el.querySelector(".dbo-empty").hidden = false;
    o.el.querySelector(".dbo-empty").textContent = "读取表清单…";
    const res = await ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema).catch((error) => ({ ok: false, error: error.message }));
    if (seq !== o.seq) return;
    if (!res || !res.ok) {
      o.el.querySelector(".dbo-empty").textContent = `读取失败：${(res && res.error) || "未知错误"}`;
      return;
    }
    o.rows = res.tables.map((t) => ({ name: t.name, kind: t.kind === "view" ? "view" : "table", rows: t.rows, comment: t.comment || "" }));
    const names = new Set(o.rows.map((r) => r.name));
    for (const n of [...o.selected]) if (!names.has(n)) o.selected.delete(n);
    render(o);
    if (tab.dialect === "sqlite") countRows(o, seq);
  }

  /** SQLite 本地库：精确数行（只数表，最多 COUNT_LIMIT 张，并发 4） */
  async function countRows(o, seq) {
    const queue = o.rows.filter((r) => r.kind === "table").slice(0, COUNT_LIMIT);
    const worker = async () => {
      while (queue.length && seq === o.seq) {
        const row = queue.shift();
        const sql = `SELECT COUNT(*) AS n FROM ${DbDdl.q("sqlite", row.name)}`;
        const r = await o.ctx.api.dbQuery(o.tab.sourceId, sql, o.tab.db, o.tab.schema, 1, { timeoutMs: 15000 }).catch(() => null);
        if (r && r.ok && r.rows && r.rows[0]) {
          row.rows = Number(r.rows[0].n);
          row.exact = true;
          const cell = o.el.querySelector(`tr[data-name="${CSS.escape(row.name)}"] .dbo-rows`);
          if (cell) cell.textContent = formatRows(row);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (seq === o.seq && o.sort.key === "rows") render(o);
  }

  function formatRows(row) {
    if (row.kind === "view") return "—";
    if (row.rows == null) return "";
    const n = Number(row.rows);
    const text = n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万` : n.toLocaleString();
    return row.exact ? text : `≈ ${text}`;
  }

  function visibleRows(o) {
    const f = o.filter.trim().toLowerCase();
    const rows = o.rows.filter((r) => !f || r.name.toLowerCase().includes(f) || r.comment.toLowerCase().includes(f));
    const { key, dir } = o.sort;
    return rows.sort((a, b) => {
      if (key === "rows") return ((a.rows ?? -1) - (b.rows ?? -1)) * dir || a.name.localeCompare(b.name);
      if (key === "kind") return a.kind.localeCompare(b.kind) * dir || a.name.localeCompare(b.name);
      if (key === "comment") return a.comment.localeCompare(b.comment, "zh-CN") * dir || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name) * dir;
    });
  }

  function render(o) {
    const rows = visibleRows(o);
    const arrow = (k) => (o.sort.key === k ? (o.sort.dir > 0 ? " ↑" : " ↓") : "");
    const table = o.el.querySelector(".dbo-table");
    table.innerHTML = `<thead><tr>
        <th data-sort="name">名称${arrow("name")}</th><th data-sort="kind" class="kind">类型${arrow("kind")}</th>
        <th data-sort="rows" class="num">行数${arrow("rows")}</th><th data-sort="comment">注释${arrow("comment")}</th>
      </tr></thead><tbody>${rows.map((r) => `
        <tr data-name="${escapeHtml(r.name)}" class="${o.selected.has(r.name) ? "selected" : ""}">
          <td class="name"><span class="dbo-name">${DbViews.icon(r.kind === "view" ? "view" : "table")}<span>${escapeHtml(r.name)}</span></span></td>
          <td class="kind">${r.kind === "view" ? "视图" : "表"}</td>
          <td class="num dbo-rows">${escapeHtml(formatRows(r))}</td>
          <td class="comment">${escapeHtml(r.comment)}</td>
        </tr>`).join("")}</tbody>`;
    const empty = o.el.querySelector(".dbo-empty");
    empty.hidden = rows.length > 0;
    empty.textContent = o.rows.length ? "没有匹配的表" : "这个库里还没有表";
    const tables = o.rows.filter((r) => r.kind === "table").length;
    const views = o.rows.length - tables;
    o.el.querySelector(".dbo-summary").textContent = `${tables} 张表${views ? ` · ${views} 个视图` : ""}`;
    updateButtons(o);
  }

  function selection(o) {
    return o.rows.filter((r) => o.selected.has(r.name));
  }

  function updateButtons(o) {
    const sel = selection(o);
    const one = sel.length === 1;
    const set = (act, enabled) => { const b = o.el.querySelector(`[data-oact="${act}"]`); if (b) b.disabled = !enabled; };
    set("open", one);
    set("design", one);
    set("truncate", sel.length > 0 && sel.every((r) => r.kind === "table"));
    set("drop", sel.length > 0);
    o.el.querySelector(".dbo-sel").textContent = sel.length ? `已选 ${sel.length} 个` : "";
    o.el.querySelectorAll("tbody tr").forEach((tr) => tr.classList.toggle("selected", o.selected.has(tr.dataset.name)));
  }

  function select(o, name, ev) {
    const names = visibleRows(o).map((r) => r.name);
    if (ev && ev.shiftKey && o.anchor && names.includes(o.anchor)) {
      const a = names.indexOf(o.anchor);
      const b = names.indexOf(name);
      o.selected = new Set(names.slice(Math.min(a, b), Math.max(a, b) + 1));
    } else if (ev && (ev.metaKey || ev.ctrlKey)) {
      o.selected.has(name) ? o.selected.delete(name) : o.selected.add(name);
      o.anchor = name;
    } else {
      o.selected = new Set([name]);
      o.anchor = name;
    }
    updateButtons(o);
  }

  function bind(o) {
    const search = o.el.querySelector(".dbo-search input");
    search.addEventListener("input", () => { o.filter = search.value; render(o); });
    search.addEventListener("keydown", (ev) => ev.stopPropagation());
    o.el.addEventListener("click", (ev) => {
      const th = ev.target.closest("th[data-sort]");
      if (th) {
        const key = th.dataset.sort;
        o.sort = { key, dir: o.sort.key === key ? -o.sort.dir : key === "rows" ? -1 : 1 };
        render(o);
        return;
      }
      const btn = ev.target.closest("[data-oact]");
      if (btn) return action(o, btn.dataset.oact);
      const tr = ev.target.closest("tbody tr[data-name]");
      if (tr) {
        select(o, tr.dataset.name, ev);
        o.el.focus({ preventScroll: true });
      }
    });
    o.el.addEventListener("dblclick", (ev) => {
      const tr = ev.target.closest("tbody tr[data-name]");
      if (!tr) return;
      o.selected = new Set([tr.dataset.name]);
      action(o, "open");
    });
    o.el.addEventListener("keydown", (ev) => {
      if (ev.target.closest("input")) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") {
        ev.preventDefault();
        o.selected = new Set(visibleRows(o).map((r) => r.name));
        updateButtons(o);
      } else if (ev.key === "Enter" && selection(o).length === 1) {
        ev.preventDefault();
        action(o, "open");
      } else if ((ev.key === "Delete" || ev.key === "Backspace") && selection(o).length && !o.tab.sourceReadOnly) {
        ev.preventDefault();
        action(o, "drop");
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const names = visibleRows(o).map((r) => r.name);
        const cur = names.indexOf(o.anchor);
        const next = names[Math.max(0, Math.min(names.length - 1, cur + (ev.key === "ArrowDown" ? 1 : -1)))];
        if (next) {
          select(o, next, ev.shiftKey ? { shiftKey: true } : null);
          if (!ev.shiftKey) o.anchor = next;
          o.el.querySelector(`tr[data-name="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
        }
      }
    });
    o.el.addEventListener("contextmenu", (ev) => {
      const tr = ev.target.closest("tbody tr[data-name]");
      if (!tr) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!o.selected.has(tr.dataset.name)) select(o, tr.dataset.name, null);
      showMenu(o, ev.clientX, ev.clientY);
    });
  }

  function showMenu(o, x, y) {
    document.querySelectorAll(".db-ctx-wrap").forEach((m) => m.remove());
    const sel = selection(o);
    const one = sel.length === 1;
    const ro = o.tab.sourceReadOnly;
    const items = [];
    if (one) {
      items.push({ id: "open", label: "打开数据", icon: "table" });
      items.push({ id: "design", label: DbDdl.caps(o.tab.dialect) && !ro ? "设计表" : "查看结构", icon: "edit" });
      items.push({ id: "console", label: "在控制台中查询", icon: "console" });
      items.push({ id: "copy", label: "复制表名", icon: "copy" });
    } else {
      items.push({ id: "copy", label: `复制 ${sel.length} 个表名`, icon: "copy" });
    }
    if (!ro) {
      items.push("-");
      if (sel.every((r) => r.kind === "table")) items.push({ id: "truncate", label: one ? "清空数据…" : `清空 ${sel.length} 张表的数据…`, icon: "revert", danger: true });
      items.push({ id: "drop", label: one ? `删除${sel[0].kind === "view" ? "视图" : "表"}…` : `删除 ${sel.length} 个对象…`, icon: "trash", danger: true });
    }
    const menu = document.createElement("div");
    menu.className = "db-ctx-wrap";
    menu.innerHTML = DbViews.contextMenu(items);
    document.body.appendChild(menu);
    const rect = menu.firstElementChild.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
    menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
    menu.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-ctx]");
      if (!b) return;
      menu.remove();
      action(o, b.dataset.ctx);
    });
    setTimeout(() => document.addEventListener("pointerdown", (ev) => { if (!menu.contains(ev.target)) menu.remove(); }, { once: true }), 0);
  }

  async function action(o, act) {
    const sel = selection(o);
    const { panel, tab } = o;
    if (act === "refresh") return load(o);
    if (act === "new") return panel.openDesignTab(tab.sourceId, tab.group, null);
    if (act === "er") return panel.openErTab(tab.sourceId, tab.group);
    if (act === "compare") return panel.openCompareTab(tab.sourceId, tab.group);
    if (!sel.length) return;
    if (act === "open") return panel.openTableTab(tab.sourceId, tab.group, sel[0].name, sel[0].kind);
    if (act === "design") return panel.openDesignTab(tab.sourceId, tab.group, sel[0].name);
    if (act === "console") return panel.openSqlInConsole(tab, `SELECT * FROM ${DbDdl.q(tab.dialect, sel[0].name)};`);
    if (act === "copy") return copyText(sel.map((r) => r.name).join("\n"), sel.length > 1 ? `已复制 ${sel.length} 个表名` : "表名已复制", 1400);
    if (act === "truncate" || act === "drop") {
      const done = await panel.dropOrTruncate(tab, sel, act);
      if (done) {
        o.selected.clear();
        load(o);
      }
    }
  }

  /** 清空 / 删除（表清单页、资源树右键共用）：确认后逐个执行，返回是否有成功的 */
  async function dropOrTruncate(ctx, tab, items, act) {
    const names = items.map((r) => r.name);
    const list = names.slice(0, 8).join("、") + (names.length > 8 ? ` 等 ${names.length} 个` : "");
    const ok = await ctx.confirmDialog({
      title: act === "drop" ? "删除表" : "清空数据",
      message: act === "drop"
        ? `将永久删除：${list}\n\n表里的数据会一起删除，不能恢复。确认删除？`
        : `将删除 ${list} 里的全部数据，表结构保留。不能恢复，确认清空？`,
      okText: act === "drop" ? "删除" : "清空", danger: true,
    });
    if (!ok) return false;
    const scope = { db: tab.db, schema: tab.schema };
    let okCount = 0;
    for (const item of items) {
      const ref = DbDdl.tableRef(tab.dialect, scope, item.name);
      const sql = act === "drop"
        ? `DROP ${item.kind === "view" ? "VIEW" : "TABLE"} ${ref}`
        : tab.dialect === "sqlite" ? `DELETE FROM ${ref}` : `TRUNCATE TABLE ${ref}`;
      const res = await ctx.api.dbQuery(tab.sourceId, sql, tab.db, tab.schema, 1, { timeoutMs: 120000 }).catch((error) => ({ ok: false, error: error.message }));
      if (res && res.ok) okCount++;
      else ctx.showErrorToast(`${act === "drop" ? "删除" : "清空"} ${item.name} 失败：${(res && res.error) || "未知错误"}`);
    }
    if (okCount) ctx.toast(`${act === "drop" ? "已删除" : "已清空"} ${okCount} 个${act === "drop" ? "对象" : "表"}`, "success", 2200);
    return okCount > 0;
  }

  return { create, dropOrTruncate };
})();
