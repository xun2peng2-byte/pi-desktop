"use strict";

// 顶栏只负责选择项目；频道恢复、草稿及并发导航继续走侧边栏的同一入口。
(() => {
  const trigger = els.sessionProjectPicker;
  const popover = els.projectSwitcher;
  const search = $("project-switcher-search");
  const list = $("project-switcher-list");
  const unscoped = popover.querySelector('[data-action="unscoped"]');

  function renderList() {
    const query = search.value.trim().toLowerCase();
    const projects = [...new Set([state.cwd, ...state.projects])]
      .filter((cwd) => cwd && !isEmptyProjectCwd(cwd) && cwd.toLowerCase().includes(query));
    list.innerHTML = projects.map((cwd) => {
      const current = cwd === state.cwd;
      return `<button class="project-switcher-item" type="button" data-cwd="${escapeHtml(cwd)}" data-tip="${escapeHtml(cwd)}" aria-current="${current}">` +
        PROJ_MENU_SVGS.folder +
        `<span class="project-switcher-name"><span>${escapeHtml(projectName(cwd))}</span>` +
        `<small>${escapeHtml(cwd)}</small></span>` +
        '<span class="project-switcher-check" aria-hidden="true">✓</span></button>';
    }).join("") || '<div class="side-empty" role="status">没有匹配的项目</div>';
    unscoped.setAttribute("aria-current", String(isEmptyProjectCwd(state.cwd)));
    unscoped.disabled = !state.emptyProjectCwd;
  }

  function toggle() {
    if (popover.classList.contains("hidden")) {
      search.value = "";
      renderList();
    }
    togglePopover(popover, trigger);
    if (!popover.classList.contains("hidden")) search.focus();
  }

  function close() {
    closeAllPopovers();
    trigger.focus();
  }

  async function choose(event) {
    const button = event.target.closest(".project-switcher-item");
    if (!button || button.disabled) return;
    close();
    try {
      if (button.dataset.action === "add") await pickAndAddProject(switchCurrentSessionProject);
      else await switchCurrentSessionProject(button.dataset.cwd || state.emptyProjectCwd);
    } catch (error) {
      toast(`切换项目失败：${error.message}`, "error");
    }
  }

  function onKeydown(event) {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      list.querySelector("button")?.click();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...popover.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement);
    const next = index < 0
      ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
      : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  }

  trigger.addEventListener("click", toggle);
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    if (popover.classList.contains("hidden")) toggle();
    else search.focus();
  });
  search.addEventListener("input", renderList);
  popover.addEventListener("click", choose);
  popover.addEventListener("keydown", onKeydown);
  trigger.parentElement.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !trigger.parentElement.contains(event.relatedTarget)) closeAllPopovers();
  });
})();
