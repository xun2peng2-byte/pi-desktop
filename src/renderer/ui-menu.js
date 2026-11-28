// 共享菜单行为（配合 styles-kit.css 的 .ui-menu）——顶栏「更多」、输入框「+」等。
//
// 用法：
//   UiMenu.bind(trigger, menu, { onSelect(act, item, event), onOpen() })
//   UiMenu.close(menu)
//
// 行为：点触发器开合；点菜单项先收起菜单（捕获阶段，早于菜单项自己的处理与懒加载重放），
// 带 data-act 的项再交给 onSelect；点外面（pointerdown，不受其它组件 stopPropagation 影响）
// 收起；Esc 收起并把焦点还给触发器；上下 / Home / End 在可用项之间移动。
"use strict";

window.UiMenu = (() => {
  const bound = new Map(); // menu -> trigger

  function items(menu) {
    return [...menu.querySelectorAll(".ui-menu-item")].filter((el) => !el.disabled && !el.hidden && el.offsetParent !== null);
  }

  function setOpen(trigger, menu, open) {
    menu.classList.toggle("hidden", !open);
    trigger.classList.toggle("open", open);
    trigger.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function close(menu) {
    const trigger = bound.get(menu);
    if (trigger) setOpen(trigger, menu, false);
  }

  function isOpen(menu) {
    return !!menu && !menu.classList.contains("hidden");
  }

  function moveFocus(menu, key) {
    const list = items(menu);
    if (!list.length) return;
    const index = list.indexOf(document.activeElement);
    let next;
    if (key === "Home") next = 0;
    else if (key === "End") next = list.length - 1;
    else if (index < 0) next = key === "ArrowUp" ? list.length - 1 : 0;
    else next = (index + (key === "ArrowUp" ? -1 : 1) + list.length) % list.length;
    list[next].focus();
  }

  function bind(trigger, menu, options = {}) {
    if (!trigger || !menu || bound.has(menu)) return;
    bound.set(menu, trigger);
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = !isOpen(menu);
      if (willOpen && typeof options.onOpen === "function") options.onOpen();
      setOpen(trigger, menu, willOpen);
      if (willOpen) items(menu)[0]?.focus({ preventScroll: true });
    });
    menu.addEventListener(
      "click",
      (event) => {
        const item = event.target.closest(".ui-menu-item");
        if (!item || item.disabled || !menu.contains(item)) return;
        setOpen(trigger, menu, false);
        if (item.dataset.act && typeof options.onSelect === "function") options.onSelect(item.dataset.act, item, event);
      },
      true
    );
    menu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(trigger, menu, false);
        trigger.focus();
        return;
      }
      if (event.key === "Tab") {
        setOpen(trigger, menu, false);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      moveFocus(menu, event.key);
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!isOpen(menu)) return;
        if (menu.contains(event.target) || trigger.contains(event.target)) return;
        setOpen(trigger, menu, false);
      },
      true
    );
  }

  return { bind, close, isOpen };
})();
