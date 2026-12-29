// ER 图：按外键自动生成并排版（被引用的主表在左、引用它的明细表在右；没有关系的表排在最后）。
// 可拖动表、拖动画布、缩放、悬停高亮关联、双击打开数据；手动挪过的位置按库记住；可导出 SVG。
"use strict";

/* global escapeHtml, DbViews */

window.DbEr = (() => {
  const MAX_TABLES = 150;
  const MAX_COLS = 14;
  const ROW_H = 20;
  const HEAD_H = 30;
  const COL_GAP = 110;
  const ROW_GAP = 28;
  const LAYOUT_KEY = "piDesktop.dbErLayout.";

  function create({ ctx, panel, tab }) {
    const er = {
      ctx, panel, tab: { ...tab },
      el: document.createElement("div"),
      tables: [], // { name, columns, fks, x, y, w, h }
      edges: [], // { from, fromCol, to, toCol, name }
      view: { x: 0, y: 0, k: 1 },
      hover: null,
      selected: null,
      seq: 0,
    };
    er.el.className = "dber";
    er.el.innerHTML = `
      <div class="dber-toolbar">
        <div class="dbg-find dber-find">${DbViews.icon("search")}<input class="dbg-find-input" placeholder="定位表" spellcheck="false" /></div>
        <select class="dber-scope" aria-label="选择 Schema"></select>
        <label class="dber-infer" data-tip="按 user_id、userId 等命名推断。虚线仅作参考，不修改数据库。"><input type="checkbox"> 推断关联</label>
        <span class="dber-summary"></span>
        <span class="db-flex-spacer"></span>
        <button class="db-icon-btn" data-eact="zoom-out" data-tip="缩小" aria-label="缩小">${DbViews.icon("minus")}</button>
        <span class="dber-zoom">100%</span>
        <button class="db-icon-btn" data-eact="zoom-in" data-tip="放大" aria-label="放大">${DbViews.icon("plus")}</button>
        <button class="db-btn sm" data-eact="fit" data-tip="缩放到能看到全部">适应窗口</button>
        <button class="db-btn sm" data-eact="relayout" data-tip="放弃手动调整，重新自动排版">重新排版</button>
        <span class="dbg-tool-sep" aria-hidden="true"></span>
        <button class="db-icon-btn" data-eact="refresh" data-tip="重新读取结构" aria-label="刷新">${DbViews.icon("refresh")}</button>
        <button class="db-btn sm" data-eact="export">${DbViews.icon("export")}<span>SVG</span></button>
        <button class="db-btn sm" data-eact="png">PNG</button>
        <button class="db-btn sm" data-eact="mermaid">Mermaid</button>
      </div>
      <div class="dber-canvas"><svg class="dber-svg" xmlns="http://www.w3.org/2000/svg"><g class="dber-root"></g></svg>
        <div class="dber-status"></div></div>
      <div class="dber-foot">拖动表头移动 · 拖动空白处平移 · ${escapeHtml(PiPlatform.shortcut("Ctrl"))}+滚轮或双指缩放 · 悬停看关联 · 双击打开数据</div>`;
    bind(er);
    const scope = er.el.querySelector(".dber-scope");
    scope.append(new Option(tab.group || "当前 Schema", tab.group || ""));
    panel.groupsOf(tab.sourceId).then(groups => {
      if (!groups?.length) return;
      scope.replaceChildren(...groups.map(group => new Option(group.name, group.name, false, group.name === er.tab.group)));
      scope.onchange = () => {
        const group = groups.find(g => g.name === scope.value);
        if (!group) return;
        Object.assign(er.tab, { group: group.name, db: group.kind === "db" ? group.name : null,
          schema: group.kind === "schema" ? group.name : null });
        er.tables = []; er.edges = [];
        render(er);
        load(er);
      };
    }).catch(() => {});
    er.el.querySelector(".dber-infer input").onchange = () => refreshRelations(er);
    load(er);
    // 页签不在前台时画布宽高为 0，没法「适应窗口」：等切到前台再补做
    const focus = () => { if (er.needFit) requestAnimationFrame(() => fit(er)); };
    return { el: er.el, refresh: () => load(er), dispose: () => {}, isDirty: () => false, focus };
  }

  // ---------------------------------------------------------------------------
  // 读取结构
  // ---------------------------------------------------------------------------

  async function load(er) {
    const { ctx, tab } = er;
    const seq = ++er.seq;
    setStatus(er, "读取表结构…");
    const res = await ctx.api.dbListTables(tab.sourceId, tab.db, tab.schema).catch((error) => ({ ok: false, error: error.message }));
    if (seq !== er.seq) return;
    if (!res || !res.ok) return setStatus(er, `读取失败：${(res && res.error) || "未知错误"}`);
    const names = res.tables.filter((t) => t.kind !== "view").map((t) => t.name);
    er.truncated = names.length > MAX_TABLES;
    const list = names.slice(0, MAX_TABLES);
    const tables = [];
    let done = 0;
    const queue = list.slice();
    const worker = async () => {
      while (queue.length && seq === er.seq) {
        const name = queue.shift();
        const [cols, fks] = await Promise.all([
          ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, name).catch(() => null),
          ctx.api.dbForeignKeys(tab.sourceId, tab.db, tab.schema, name).catch(() => null),
        ]);
        tables.push({ name, columns: cols && cols.ok ? cols.columns : [], fks: fks && fks.ok && fks.data ? fks.data.out || [] : [] });
        done++;
        if (done % 8 === 0) setStatus(er, `读取表结构… ${done}/${list.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length || 1) }, worker));
    if (seq !== er.seq) return;
    tables.sort((a, b) => list.indexOf(a.name) - list.indexOf(b.name));
    er.tables = tables;
    await refreshRelations(er);
  }

  async function refreshRelations(er) {
    const mod = await import("./workbench/relations.mjs");
    const tables = er.tables;
    buildEdges(er);
    if (er.el.querySelector(".dber-infer input").checked) er.edges.push(...mod.infer(tables, er.edges));
    layout(er, false);
    render(er);
    fit(er);
    const fkCount = er.edges.length;
    er.el.querySelector(".dber-summary").textContent = `${tables.length} 张表 · ${fkCount} 条关系（推断 ${er.edges.filter(e => e.virtual).length}）${er.truncated ? `（表太多，只画前 ${MAX_TABLES} 张）` : ""}`;
    setStatus(er, tables.length ? (fkCount ? "" : "这些表之间没有声明外键，只按表排列") : "这个库里没有表");
  }

  function setStatus(er, text) {
    const s = er.el.querySelector(".dber-status");
    s.textContent = text || "";
    s.hidden = !text;
  }

  function buildEdges(er) {
    const byName = new Map(er.tables.map((t) => [t.name, t]));
    er.edges = [];
    for (const t of er.tables) {
      const seen = new Set();
      for (const fk of t.fks) {
        if (!byName.has(fk.refTable) || (fk.refGroup && er.tab.group && fk.refGroup !== er.tab.group)) continue;
        const key = `${fk.constraint || fk.column}|${fk.column}`;
        if (seen.has(key)) continue;
        seen.add(key);
        er.edges.push({ from: t.name, fromCol: fk.column, to: fk.refTable, toCol: fk.refColumn, name: fk.constraint || "" });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 自动排版：按引用深度分列（被引用的在左），列内按相邻列的重心排序减少交叉
  // ---------------------------------------------------------------------------

  function boxSize(t) {
    const shown = t.columns.slice(0, MAX_COLS);
    const longest = Math.max(t.name.length * 7.6 + 30, ...shown.map((c) => (c.name.length + String(c.type || "").length) * 6.6 + 54));
    const rows = shown.length + (t.columns.length > MAX_COLS ? 1 : 0);
    return { w: Math.round(Math.min(300, Math.max(170, longest))), h: HEAD_H + Math.max(1, rows) * ROW_H + 8 };
  }

  function layoutKey(er) {
    return LAYOUT_KEY + [er.tab.sourceId, er.tab.db || "", er.tab.schema || ""].join("|");
  }

  function layout(er, ignoreSaved) {
    let saved = {};
    if (!ignoreSaved) {
      try { saved = JSON.parse(localStorage.getItem(layoutKey(er)) || "{}") || {}; } catch { saved = {}; }
    }
    for (const t of er.tables) Object.assign(t, boxSize(t));
    const refs = new Map(er.tables.map((t) => [t.name, new Set()]));
    const linked = new Set();
    for (const e of er.edges) {
      if (e.from !== e.to) refs.get(e.from).add(e.to);
      linked.add(e.from);
      linked.add(e.to);
    }
    const rank = new Map();
    const visiting = new Set();
    const rankOf = (name) => {
      if (rank.has(name)) return rank.get(name);
      if (visiting.has(name)) return 0; // 环：截断
      visiting.add(name);
      let r = 0;
      for (const parent of refs.get(name) || []) r = Math.max(r, rankOf(parent) + 1);
      visiting.delete(name);
      rank.set(name, r);
      return r;
    };
    const columns = [];
    for (const t of er.tables) {
      if (!linked.has(t.name)) continue;
      const r = rankOf(t.name);
      (columns[r] = columns[r] || []).push(t);
    }
    // 重心排序：每列按与前一列相连表的平均位置排
    const neighbors = (name) => er.edges.filter((e) => e.from === name || e.to === name).map((e) => (e.from === name ? e.to : e.from));
    for (let pass = 0; pass < 2; pass++) {
      for (let c = 1; c < columns.length; c++) {
        if (!columns[c]) continue;
        const prev = new Map((columns[c - 1] || []).map((t, i) => [t.name, i]));
        const center = (t) => {
          const idx = neighbors(t.name).filter((n) => prev.has(n)).map((n) => prev.get(n));
          return idx.length ? idx.reduce((a, b) => a + b, 0) / idx.length : Number.MAX_SAFE_INTEGER;
        };
        columns[c].sort((a, b) => center(a) - center(b));
      }
    }
    let x = 0;
    let maxY = 0;
    for (const col of columns.filter(Boolean)) {
      let y = 0;
      const w = Math.max(...col.map((t) => t.w));
      for (const t of col) {
        t.x = x;
        t.y = y;
        y += t.h + ROW_GAP;
      }
      maxY = Math.max(maxY, y);
      x += w + COL_GAP;
    }
    // 没有关系的表：在下方铺成网格
    const lonely = er.tables.filter((t) => !linked.has(t.name));
    if (lonely.length) {
      const startY = columns.length ? maxY + 60 : 0;
      const perRow = Math.max(3, Math.ceil(Math.sqrt(lonely.length * 1.6)));
      let rowY = startY;
      for (let i = 0; i < lonely.length; i += perRow) {
        const row = lonely.slice(i, i + perRow);
        let cx = 0;
        for (const t of row) {
          t.x = cx;
          t.y = rowY;
          cx += t.w + 40;
        }
        rowY += Math.max(...row.map((t) => t.h)) + 40;
      }
    }
    for (const t of er.tables) {
      const p = saved[t.name];
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        t.x = p.x;
        t.y = p.y;
      }
    }
  }

  function saveLayout(er) {
    const data = {};
    for (const t of er.tables) data[t.name] = { x: Math.round(t.x), y: Math.round(t.y) };
    try { localStorage.setItem(layoutKey(er), JSON.stringify(data)); } catch { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // 绘制
  // ---------------------------------------------------------------------------

  function colY(t, colName) {
    const i = t.columns.slice(0, MAX_COLS).findIndex((c) => c.name === colName);
    return t.y + HEAD_H + (i < 0 ? 0 : i) * ROW_H + ROW_H / 2 + 4;
  }

  function edgePath(er, e) {
    const a = er.tables.find((t) => t.name === e.from);
    const b = er.tables.find((t) => t.name === e.to);
    if (!a || !b) return "";
    const y1 = colY(a, e.fromCol);
    const y2 = colY(b, e.toCol);
    if (a === b) {
      const x = a.x + a.w;
      return `M${x},${y1} C${x + 50},${y1} ${x + 50},${y2} ${x},${y2}`;
    }
    // 从明细表靠近主表的一侧连到主表靠近的一侧
    const aRight = a.x + a.w;
    const bRight = b.x + b.w;
    let x1; let x2; let d1; let d2;
    if (b.x + b.w / 2 < a.x + a.w / 2) { x1 = a.x; x2 = bRight; d1 = -1; d2 = 1; } else { x1 = aRight; x2 = b.x; d1 = 1; d2 = -1; }
    const bend = Math.max(36, Math.abs(x2 - x1) / 2.4);
    return { d: `M${x1},${y1} C${x1 + d1 * bend},${y1} ${x2 + d2 * bend},${y2} ${x2},${y2}`, x1, y1, x2, y2, d1, d2 };
  }

  function render(er) {
    const root = er.el.querySelector(".dber-root");
    const parts = [];
    for (const [i, e] of er.edges.entries()) {
      const p = edgePath(er, e);
      const d = typeof p === "string" ? p : p.d;
      if (!d) continue;
      const fork = typeof p === "string" ? "" : `<path class="dber-fork" d="M${p.x1 + p.d1 * 10},${p.y1} L${p.x1},${p.y1 - 5} M${p.x1 + p.d1 * 10},${p.y1} L${p.x1},${p.y1 + 5}"/><circle class="dber-one" cx="${p.x2 + p.d2 * 6}" cy="${p.y2}" r="2.6"/>`;
      parts.push(`<g class="dber-edge${e.virtual ? " dber-virtual" : ""}" data-edge="${i}" data-from="${escapeHtml(e.from)}" data-to="${escapeHtml(e.to)}"><path class="dber-line" d="${d}"/>${fork}<title>${escapeHtml(`${e.virtual ? "推断 · " : ""}${e.from}.${e.fromCol} → ${e.to}.${e.toCol}`)}</title></g>`);
    }
    for (const t of er.tables) {
      const fkCols = new Set(er.edges.filter((e) => e.from === t.name).map((e) => e.fromCol));
      const shown = t.columns.slice(0, MAX_COLS);
      const rows = shown.map((c, i) => {
        const y = HEAD_H + i * ROW_H + 18;
        const mark = c.isPk ? `<text class="dber-pk" x="10" y="${y}">PK</text>` : fkCols.has(c.name) ? `<text class="dber-fkmark" x="10" y="${y}">FK</text>` : "";
        return `${mark}<text class="dber-col${c.isPk ? " pk" : ""}" x="32" y="${y}">${escapeHtml(c.name)}</text><text class="dber-type" x="${t.w - 10}" y="${y}" text-anchor="end">${escapeHtml(String(c.type || "").toLowerCase().slice(0, 22))}</text>`;
      }).join("");
      const more = t.columns.length > MAX_COLS ? `<text class="dber-type" x="32" y="${HEAD_H + shown.length * ROW_H + 18}">… 还有 ${t.columns.length - MAX_COLS} 列</text>` : "";
      parts.push(`<g class="dber-table${er.selected === t.name ? " selected" : ""}" data-table="${escapeHtml(t.name)}" transform="translate(${t.x},${t.y})">
        <rect class="dber-box" width="${t.w}" height="${t.h}" rx="9"/>
        <path class="dber-head" d="M0,9 a9,9 0 0 1 9,-9 h${t.w - 18} a9,9 0 0 1 9,9 v${HEAD_H - 9} h-${t.w} z"/>
        <text class="dber-name" x="12" y="20">${escapeHtml(t.name)}</text>
        ${rows}${more}
      </g>`);
    }
    root.innerHTML = parts.join("");
    applyView(er);
    applyHighlight(er);
  }

  function updateEdges(er, tableName) {
    er.edges.forEach((e, i) => {
      if (tableName && e.from !== tableName && e.to !== tableName) return;
      const g = er.el.querySelector(`.dber-edge[data-edge="${i}"]`);
      if (!g) return;
      const p = edgePath(er, e);
      const d = typeof p === "string" ? p : p.d;
      g.querySelector(".dber-line").setAttribute("d", d);
      if (typeof p !== "string") {
        g.querySelector(".dber-fork")?.setAttribute("d", `M${p.x1 + p.d1 * 10},${p.y1} L${p.x1},${p.y1 - 5} M${p.x1 + p.d1 * 10},${p.y1} L${p.x1},${p.y1 + 5}`);
        const c = g.querySelector(".dber-one");
        if (c) { c.setAttribute("cx", p.x2 + p.d2 * 6); c.setAttribute("cy", p.y2); }
      }
    });
  }

  function applyView(er) {
    er.el.querySelector(".dber-root").setAttribute("transform", `translate(${er.view.x},${er.view.y}) scale(${er.view.k})`);
    er.el.querySelector(".dber-zoom").textContent = `${Math.round(er.view.k * 100)}%`;
  }

  function applyHighlight(er) {
    const focus = er.hover || er.selected;
    const svg = er.el.querySelector(".dber-svg");
    svg.classList.toggle("focusing", !!focus);
    if (!focus) {
      er.el.querySelectorAll(".dber-table.lit, .dber-edge.lit").forEach((n) => n.classList.remove("lit"));
      return;
    }
    const related = new Set([focus]);
    er.el.querySelectorAll(".dber-edge").forEach((g) => {
      const lit = g.dataset.from === focus || g.dataset.to === focus;
      g.classList.toggle("lit", lit);
      if (lit) { related.add(g.dataset.from); related.add(g.dataset.to); }
    });
    er.el.querySelectorAll(".dber-table").forEach((g) => g.classList.toggle("lit", related.has(g.dataset.table)));
  }

  function bounds(er) {
    if (!er.tables.length) return { x: 0, y: 0, w: 100, h: 100 };
    const minX = Math.min(...er.tables.map((t) => t.x));
    const minY = Math.min(...er.tables.map((t) => t.y));
    const maxX = Math.max(...er.tables.map((t) => t.x + t.w));
    const maxY = Math.max(...er.tables.map((t) => t.y + t.h));
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  function fit(er) {
    const canvas = er.el.querySelector(".dber-canvas");
    const rect = canvas.getBoundingClientRect();
    er.needFit = !rect.width || !rect.height;
    if (er.needFit) return;
    const b = bounds(er);
    const k = Math.max(0.2, Math.min(1.2, Math.min((rect.width - 60) / b.w, (rect.height - 60) / b.h)));
    er.view = { k, x: (rect.width - b.w * k) / 2 - b.x * k, y: Math.max(24, (rect.height - b.h * k) / 2) - b.y * k };
    applyView(er);
  }

  function zoomAt(er, factor, cx, cy) {
    const k = Math.max(0.15, Math.min(2.5, er.view.k * factor));
    const ratio = k / er.view.k;
    er.view = { k, x: cx - (cx - er.view.x) * ratio, y: cy - (cy - er.view.y) * ratio };
    applyView(er);
  }

  function centerOn(er, name) {
    const t = er.tables.find((x) => x.name === name);
    if (!t) return;
    const rect = er.el.querySelector(".dber-canvas").getBoundingClientRect();
    er.view.x = rect.width / 2 - (t.x + t.w / 2) * er.view.k;
    er.view.y = rect.height / 2 - (t.y + t.h / 2) * er.view.k;
    er.selected = name;
    applyView(er);
    render(er);
  }

  // ---------------------------------------------------------------------------
  // 交互
  // ---------------------------------------------------------------------------

  function bind(er) {
    const canvas = er.el.querySelector(".dber-canvas");
    let drag = null;
    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      const g = ev.target.closest(".dber-table");
      if (g) {
        const t = er.tables.find((x) => x.name === g.dataset.table);
        drag = { kind: "table", t, sx: ev.clientX, sy: ev.clientY, ox: t.x, oy: t.y, moved: false };
        er.selected = t.name;
        applyHighlight(er);
        er.el.querySelectorAll(".dber-table.selected").forEach((n) => n.classList.remove("selected"));
        g.classList.add("selected");
      } else {
        drag = { kind: "pan", sx: ev.clientX, sy: ev.clientY, ox: er.view.x, oy: er.view.y, moved: false };
        canvas.classList.add("panning");
      }
      canvas.setPointerCapture(ev.pointerId);
    });
    canvas.addEventListener("pointermove", (ev) => {
      if (!drag) {
        const g = ev.target.closest(".dber-table");
        const name = g ? g.dataset.table : null;
        if (name !== er.hover) { er.hover = name; applyHighlight(er); }
        return;
      }
      const dx = ev.clientX - drag.sx;
      const dy = ev.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.kind === "pan") {
        er.view.x = drag.ox + dx;
        er.view.y = drag.oy + dy;
        applyView(er);
      } else {
        drag.t.x = drag.ox + dx / er.view.k;
        drag.t.y = drag.oy + dy / er.view.k;
        const g = er.el.querySelector(`.dber-table[data-table="${CSS.escape(drag.t.name)}"]`);
        if (g) g.setAttribute("transform", `translate(${drag.t.x},${drag.t.y})`);
        updateEdges(er, drag.t.name);
      }
    });
    const end = () => {
      if (drag && drag.kind === "table" && drag.moved) saveLayout(er);
      if (drag && drag.kind === "pan" && !drag.moved) { er.selected = null; applyHighlight(er); render(er); }
      drag = null;
      canvas.classList.remove("panning");
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => { if (!drag && er.hover) { er.hover = null; applyHighlight(er); } });
    canvas.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const rect = canvas.getBoundingClientRect();
      if (ev.ctrlKey || ev.metaKey) zoomAt(er, Math.exp(-ev.deltaY * 0.01), ev.clientX - rect.left, ev.clientY - rect.top);
      else {
        er.view.x -= ev.deltaX;
        er.view.y -= ev.deltaY;
        applyView(er);
      }
    }, { passive: false });
    canvas.addEventListener("dblclick", (ev) => {
      // pointerdown 设了 pointer capture，click / dblclick 的 target 会变成画布：按坐标找表
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      const g = hit && hit.closest(".dber-table");
      if (g) er.panel.openTableTab(er.tab.sourceId, er.tab.group, g.dataset.table, "table");
    });
    er.el.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-eact]");
      if (!btn) return;
      const rect = canvas.getBoundingClientRect();
      const act = btn.dataset.eact;
      if (act === "zoom-in") zoomAt(er, 1.2, rect.width / 2, rect.height / 2);
      else if (act === "zoom-out") zoomAt(er, 1 / 1.2, rect.width / 2, rect.height / 2);
      else if (act === "fit") fit(er);
      else if (act === "relayout") {
        try { localStorage.removeItem(layoutKey(er)); } catch { /* ignore */ }
        layout(er, true);
        render(er);
        fit(er);
      } else if (act === "refresh") load(er);
      else if (["export", "png", "mermaid"].includes(act) && er.tables.length)
        exportSvg(er, act).catch(error => er.ctx.toast(error.message, "error"));
    });
    const find = er.el.querySelector(".dber-find input");
    find.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key !== "Enter") return;
      const q = find.value.trim().toLowerCase();
      const hit = er.tables.find((t) => t.name.toLowerCase() === q) || er.tables.find((t) => t.name.toLowerCase().startsWith(q)) || er.tables.find((t) => t.name.toLowerCase().includes(q));
      if (hit) centerOn(er, hit.name);
      else er.ctx.toast("没有这张表", "info", 1600);
    });
  }

  /** 导出：把当前主题下的计算样式写成属性，得到能单独打开的 SVG 文件 */
  async function exportSvg(er, format) {
    const svg = er.el.querySelector(".dber-svg");
    const clone = svg.cloneNode(true);
    const live = svg.querySelectorAll("*");
    const copies = clone.querySelectorAll("*");
    live.forEach((node, i) => {
      const cs = getComputedStyle(node);
      const target = copies[i];
      for (const prop of ["fill", "stroke", "stroke-width", "font-size", "font-family", "font-weight", "opacity", "stroke-dasharray"]) {
        const v = cs.getPropertyValue(prop);
        if (v) target.setAttribute(prop, v);
      }
    });
    const b = bounds(er);
    const pad = 24;
    clone.querySelector(".dber-root").setAttribute("transform", `translate(${pad - b.x},${pad - b.y})`);
    clone.setAttribute("width", Math.ceil(b.w + pad * 2));
    clone.setAttribute("height", Math.ceil(b.h + pad * 2));
    clone.setAttribute("viewBox", `0 0 ${Math.ceil(b.w + pad * 2)} ${Math.ceil(b.h + pad * 2)}`);
    clone.classList.remove("focusing");
    const bg = getComputedStyle(er.el.querySelector(".dber-canvas")).backgroundColor;
    clone.insertAdjacentHTML("afterbegin", `<rect width="100%" height="100%" fill="${bg}"/>`);
    const content = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
    const mod = await import("./workbench/relations.mjs");
    const ext = format === "mermaid" ? "mmd" : format === "png" ? "png" : "svg";
    const name = (er.tab.group || "er") + "-er." + ext;
    const output = ext === "mmd" ? mod.mermaid(er.tables, er.edges)
      : ext === "png" ? await mod.rasterize(content, b.w + pad * 2, b.h + pad * 2) : content;
    const result = await er.ctx.api.dbSaveExport({ content: output, defaultName: name,
      filters: [{ name: format === "mermaid" ? "Mermaid" : ext.toUpperCase(), extensions: [ext] }] });
    if (!result?.ok) throw new Error(result?.error || "导出失败");
    if (!result.canceled) er.ctx.toast("已导出到 " + result.filePath, "info", 3000);
  }

  return { create };
})();
