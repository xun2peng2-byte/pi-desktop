// Git 面板头部的项目切换：Git 视图全局只有一个，在这里切换要管理的仓库，
// 不必先在侧栏切到项目再进 Git。各仓库的视图状态由 GitPanel 按 cwd 快照保留。
"use strict";

/* global escapeHtml, projectName, isEmptyProjectCwd, pickAndAddProject, PROJ_MENU_SVGS */

window.GitProjectPicker = {
  create({ ctx, gp, repoCwd, choose, clone }) {
    const CARET = '<svg class="gp-caret" viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const OPEN_ICON = PROJ_MENU_SVGS.folder;
    const CLONE_ICON = '<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>';
    let open = false;
    let query = "";

    const isEmpty = (cwd) => !cwd || isEmptyProjectCwd(cwd);

    /** 侧栏项目顺序（置顶在前）保持稳定，便于肌肉记忆；当前仓库不在列表里时补在末尾 */
    function projects() {
      const list = (ctx.state.projects || []).filter((cwd) => !isEmpty(cwd));
      const cur = repoCwd();
      if (!isEmpty(cur) && !list.includes(cur)) list.push(cur);
      return list;
    }

    function chipHtml() {
      const cwd = repoCwd();
      const empty = isEmpty(cwd);
      const tip = empty ? "选择要管理的项目" : cwd;
      return (
        `<button class="gp-proj-chip" id="gp-proj-btn" type="button" aria-haspopup="listbox" aria-expanded="${open}" data-tip="${escapeHtml(tip)}">` +
        PROJ_MENU_SVGS.folder +
        `<span class="gp-proj-name">${escapeHtml(empty ? "选择项目" : projectName(cwd))}</span>${CARET}</button>`
      );
    }

    function popHtml() {
      return `<div class="gp-proj-pop hidden" id="gp-proj-pop"></div>`;
    }

    /** 搜索框焦点快照：renderHeader 重建头部会连弹窗一起销毁，须在重建前取 */
    function focusState() {
      const active = document.activeElement;
      return active && active.id === "gp-proj-q" ? { caret: active.selectionStart } : null;
    }

    /** 整体渲染（renderHeader 重建头部后调用；按快照恢复搜索框焦点与光标） */
    function render(focus = focusState()) {
      const pop = document.getElementById("gp-proj-pop");
      if (!pop) return;
      pop.classList.toggle("hidden", !open);
      if (!open) return;
      // 与 PyCharm 项目菜单一致：顶部是「打开…」「克隆仓库…」，下面是可搜索的项目列表
      pop.innerHTML =
        `<div class="gp-proj-acts">` +
        `<button class="gp-pop-act" type="button" data-proj-act="browse">${OPEN_ICON}<span class="gp-pop-act-label">打开…</span></button>` +
        (clone ? `<button class="gp-pop-act" type="button" data-proj-act="clone">${CLONE_ICON}<span class="gp-pop-act-label">克隆仓库…</span></button>` : "") +
        `</div>` +
        `<div class="gp-pop-search">` +
        `<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>` +
        `<input id="gp-proj-q" type="text" placeholder="搜索项目…" value="${escapeHtml(query)}" spellcheck="false" autocomplete="off" />` +
        `</div>` +
        `<div class="gp-pop-body" id="gp-proj-list" role="listbox"></div>`;
      renderList();
      if (focus) {
        const q = document.getElementById("gp-proj-q");
        q.focus();
        q.setSelectionRange(focus.caret, focus.caret);
      }
    }

    function renderList() {
      const box = document.getElementById("gp-proj-list");
      if (!box) return;
      const q = query.trim().toLowerCase();
      const cur = repoCwd();
      const items = projects().filter((cwd) => !q || cwd.toLowerCase().includes(q) || projectName(cwd).toLowerCase().includes(q));
      box.innerHTML =
        items
          .map((cwd) => {
            const on = cwd === cur;
            return (
              `<button class="gp-proj-item${on ? " cur" : ""}" type="button" role="option" aria-selected="${on}" data-cwd="${escapeHtml(cwd)}">` +
              `<span class="gp-pop-check">${on ? "✓" : ""}</span>` +
              `<span class="gp-proj-item-main"><span class="gp-proj-item-name">${escapeHtml(projectName(cwd))}</span>` +
              `<span class="gp-proj-item-path">&lrm;${escapeHtml(cwd)}&lrm;</span></span>` +
              (cwd === ctx.state.cwd ? `<span class="gp-proj-item-tag">当前会话</span>` : "") +
              `</button>`
            );
          })
          .join("") || `<div class="gp-proj-empty">没有匹配的项目</div>`;
    }

    function toggle() {
      if (open) return close();
      // 提交 / 推送等操作的收尾按当前上下文刷新，进行中切仓库会串台
      if (gp.busy || gp.committing) {
        ctx.toast("有 Git 操作正在进行，完成后再切换项目", "info", 2500);
        return;
      }
      open = true;
      query = "";
      syncExpanded();
      render();
      const q = document.getElementById("gp-proj-q");
      if (q) q.focus();
    }

    function close({ focusChip = false } = {}) {
      if (!open) return;
      open = false;
      syncExpanded();
      const pop = document.getElementById("gp-proj-pop");
      if (pop) pop.classList.add("hidden");
      if (focusChip) document.getElementById("gp-proj-btn")?.focus();
    }

    function syncExpanded() {
      document.getElementById("gp-proj-btn")?.setAttribute("aria-expanded", String(open));
    }

    function pick(cwd) {
      close();
      if (cwd && cwd !== repoCwd()) choose(cwd);
    }

    function browse() {
      close();
      pickAndAddProject(async (dir) => choose(dir)).catch((error) => ctx.toast(`打开目录失败：${error.message || error}`, "error"));
    }

    function onClick(e) {
      const btn = e.target.closest("#gp-proj-btn, .gp-proj-item, [data-proj-act]");
      if (!btn) return;
      if (btn.id === "gp-proj-btn") return toggle();
      if (btn.dataset.projAct === "browse") return browse();
      if (btn.dataset.projAct === "clone") {
        close();
        return clone();
      }
      pick(btn.dataset.cwd);
    }

    function onInput(e) {
      if (e.target.id !== "gp-proj-q") return;
      query = e.target.value;
      renderList();
    }

    function onKeydown(e) {
      if (!open || e.isComposing) return;
      const pop = document.getElementById("gp-proj-pop");
      if (!pop || !pop.contains(e.target)) return;
      if (e.key === "Escape") {
        // 列表项获得焦点时 Esc 不能冒泡到工作区，否则会直接退出 Git 视图
        e.preventDefault();
        e.stopPropagation();
        return close({ focusChip: true });
      }
      if (e.key === "Enter" && e.target.id === "gp-proj-q") {
        e.preventDefault();
        const first = pop.querySelector(".gp-proj-item:not(.cur)") || pop.querySelector(".gp-proj-item");
        if (first) pick(first.dataset.cwd);
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const buttons = [...pop.querySelectorAll(".gp-proj-item, [data-proj-act]")];
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement);
      const down = e.key === "ArrowDown";
      const next = index < 0 ? (down ? 0 : buttons.length - 1) : (index + (down ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    }

    function onDocumentClick(e) {
      if (!open) return;
      // 同分支弹窗：用 composedPath 判定，弹窗内重渲染不会被误判为外部点击
      const path = e.composedPath ? e.composedPath() : [];
      if (path.some((el) => el && (el.id === "gp-proj-pop" || el.id === "gp-proj-btn"))) return;
      close();
    }

    function bind(panel) {
      panel.addEventListener("click", onClick);
      panel.addEventListener("input", onInput);
      panel.addEventListener("keydown", onKeydown);
      document.addEventListener("click", onDocumentClick);
    }

    return { bind, chipHtml, popHtml, focusState, render, close, isOpen: () => open };
  },
};
