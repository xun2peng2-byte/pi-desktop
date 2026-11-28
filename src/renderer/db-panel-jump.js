// 数据库面板 —— ⌘O 跳到表（DataGrip 的 Go to Table）
// 在所有已连接数据源的表 / 视图里模糊搜索：表名、首字母缩写（oi → order_items）、表注释都能命中。
// 已连接但没展开过的库会在后台补拉表清单；未连接的数据源不主动连接，只在底部提示。
"use strict";

/* global escapeHtml, DbViews */

window.DbJump = (() => {
  const MAX_ITEMS = 60;
  const LOAD_CONCURRENCY = 4;

  function create(env) {
    let jump = null; // { el, input, list, items, index, query }

    function isOpen() {
      return !!jump;
    }

    function close() {
      if (!jump) return false;
      jump.el.remove();
      document.removeEventListener("pointerdown", jump.onOutside, true);
      jump = null;
      return true;
    }

    /** 名称匹配分：完全相同 > 前缀 > 首字母缩写 > 包含 > 子序列；注释命中兜底 */
    function score(name, comment, q) {
      if (!q) return 1;
      const n = String(name).toLowerCase();
      if (n === q) return 100;
      if (n.startsWith(q)) return 85 - n.length / 100;
      const words = n.split(/[_\-.\s]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
      const initials = words.map((w) => w[0]).join("");
      if (initials.startsWith(q)) return 70;
      if (words.some((w) => w.startsWith(q))) return 60;
      const at = n.indexOf(q);
      if (at >= 0) return 45 - at / 100;
      if (comment && String(comment).toLowerCase().includes(q)) return 35;
      let j = 0;
      for (const ch of n) if (ch === q[j]) j++;
      return j === q.length ? 20 : 0;
    }

    function candidates() {
      const out = [];
      for (const src of env.dp.sources) {
        const node = env.dp.nodes.get(src.id);
        out.push({ kind: "source", src, name: src.name, connected: !!(src.runtime && src.runtime.connected) });
        if (!node || !node.children) continue;
        for (const grp of env.visibleGroups(src, node)) {
          for (const t of grp.children || []) out.push({ kind: t.kind === "view" ? "view" : "table", src, grp, table: t, name: t.name, comment: t.comment || "" });
        }
      }
      return out;
    }

    function compute() {
      if (!jump) return;
      const q = jump.input.value.trim().toLowerCase();
      const multiSource = env.dp.sources.length > 1;
      const scored = [];
      for (const c of candidates()) {
        // 空查询：只列表（数据源项太多会干扰）；有查询时数据源也参与匹配
        if (c.kind === "source" && !q) continue;
        const s = score(c.name, c.comment, q);
        if (s > 0) scored.push({ ...c, score: s + (c.kind === "source" ? -5 : 0) });
      }
      scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      jump.items = scored.slice(0, MAX_ITEMS);
      jump.index = Math.min(jump.index, Math.max(0, jump.items.length - 1));
      jump.multiSource = multiSource;
      render();
    }

    function highlight(name, q) {
      const n = String(name);
      const at = q ? n.toLowerCase().indexOf(q) : -1;
      if (at < 0) return escapeHtml(n);
      return `${escapeHtml(n.slice(0, at))}<mark>${escapeHtml(n.slice(at, at + q.length))}</mark>${escapeHtml(n.slice(at + q.length))}`;
    }

    function render() {
      const q = jump.input.value.trim().toLowerCase();
      const rows = jump.items.map((it, i) => {
        const active = i === jump.index ? " active" : "";
        if (it.kind === "source") {
          return `<button class="db-jump-item${active}" data-i="${i}">
            ${DbViews.typeBadge(it.src.type)}
            <span class="db-jump-name">${highlight(it.name, q)}</span>
            <span class="db-jump-where">数据源${it.connected ? "" : " · 未连接"}</span>
          </button>`;
        }
        const where = jump.multiSource ? `${it.src.name} · ${it.grp.name}` : it.grp.name;
        return `<button class="db-jump-item${active}" data-i="${i}">
          ${DbViews.icon(it.kind === "view" ? "view" : "table", "db-jump-ic")}
          <span class="db-jump-name">${highlight(it.name, q)}</span>
          ${it.comment ? `<span class="db-jump-comment">${escapeHtml(it.comment)}</span>` : ""}
          <span class="db-jump-where">${escapeHtml(where)}</span>
        </button>`;
      });
      const idle = env.dp.sources.filter((s) => !(s.runtime && s.runtime.connected)).length;
      let empty = "";
      if (!rows.length) {
        empty = env.dp.sources.length
          ? `<div class="db-jump-empty">${jump.loading ? "正在读取表清单…" : q ? "没有匹配的表" : "还没有已连接的数据源"}</div>`
          : `<div class="db-jump-empty">还没有数据源</div>`;
      }
      jump.list.innerHTML = rows.join("") + empty;
      const foot = [];
      if (jump.loading) foot.push('<span class="db-mini-spinner"></span><span>读取表清单…</span>');
      if (idle) foot.push(`<span>${idle} 个数据源未连接，不在搜索范围（输入名称可直接连接）</span>`);
      foot.push(`<span class="db-flex-spacer"></span><span>↵ 打开数据 · ${escapeHtml(PiPlatform.shortcut("Ctrl+Enter"))} 在控制台查询 · Esc 关闭</span>`);
      jump.foot.innerHTML = foot.join("");
      const activeEl = jump.list.querySelector(".db-jump-item.active");
      if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
    }

    /** 已连接数据源：补拉库列表与可见库的表清单（不改树的展开状态） */
    async function preload() {
      const tasks = [];
      for (const src of env.dp.sources) {
        if (!(src.runtime && src.runtime.connected)) continue;
        tasks.push(async () => {
          const node = env.dp.nodes.get(src.id);
          if (!node) return;
          if (!node.children) await env.ensureSourceGroups(src, node);
          if (!node.children) return;
          await Promise.all(env.visibleGroups(src, node).map((grp) => env.ensureGroupTables(src, grp)));
        });
      }
      if (!tasks.length) return;
      jump.loading = true;
      render();
      const queue = tasks.slice();
      const worker = async () => {
        while (queue.length && jump) {
          try { await queue.shift()(); } catch { /* 单个数据源失败不影响其它 */ }
          if (jump) compute();
        }
      };
      await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, queue.length) }, worker));
      if (jump) {
        jump.loading = false;
        compute();
      }
    }

    function choose(i, withConsole) {
      const it = jump && jump.items[i];
      if (!it) return;
      close();
      if (it.kind === "source") {
        env.revealSource(it.src);
        return;
      }
      env.revealTable(it.src, it.grp, it.table);
      if (withConsole) {
        const tab = env.openConsoleTab(it.src, it.grp.name);
        const input = tab && tab.controller.el.querySelector(".dbc-input");
        if (input) {
          input.value = `SELECT * FROM ${it.table.name};`;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.setSelectionRange(input.value.length - 1, input.value.length - 1);
          input.focus();
        }
      } else {
        env.openTableTab(it.src, it.grp.name, it.table.name, it.kind);
      }
    }

    function open() {
      if (jump) {
        jump.input.select();
        return;
      }
      const el = document.createElement("div");
      el.className = "db-jump";
      el.innerHTML = `
        <div class="db-jump-box" role="dialog" aria-label="跳到表">
          <div class="db-jump-search">
            ${DbViews.icon("search")}
            <input class="db-jump-input" placeholder="跳到表或视图：名称、缩写（oi → order_items）、注释" spellcheck="false" autocomplete="off" />
          </div>
          <div class="db-jump-list"></div>
          <div class="db-jump-foot"></div>
        </div>`;
      env.panelEl().appendChild(el);
      jump = {
        el, input: el.querySelector(".db-jump-input"), list: el.querySelector(".db-jump-list"), foot: el.querySelector(".db-jump-foot"),
        items: [], index: 0, loading: false,
        onOutside: (ev) => { if (jump && !ev.target.closest(".db-jump-box")) close(); },
      };
      jump.input.addEventListener("input", () => { jump.index = 0; compute(); });
      jump.input.addEventListener("keydown", (ev) => {
        if (!jump) return;
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault();
          const n = jump.items.length;
          if (n) jump.index = (jump.index + (ev.key === "ArrowDown" ? 1 : -1) + n) % n;
          render();
        } else if (ev.key === "Enter") {
          ev.preventDefault();
          choose(jump.index, ev.metaKey || ev.ctrlKey);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          close();
        }
      });
      jump.list.addEventListener("click", (ev) => {
        const item = ev.target.closest(".db-jump-item");
        if (item) choose(Number(item.dataset.i), ev.metaKey || ev.ctrlKey);
      });
      document.addEventListener("pointerdown", jump.onOutside, true);
      compute();
      jump.input.focus();
      preload();
    }

    return { open, close, isOpen };
  }

  return { create };
})();
