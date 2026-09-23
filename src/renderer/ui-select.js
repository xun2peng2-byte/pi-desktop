// 全应用统一下拉组件 —— 唯一实现（.pv-select 结构 + 点击 / 键盘 / 关闭行为）
//
// 用法：
  //   markup({ value, options, className, triggerId, valueId, menuId, inputId, field, inputClass,
//            name, tip, ariaLabel, labelledBy, disabled, valueTip, groups, triggerAttrs, menuAttrs })
//   UiSelect.bind(root)              // 在容器上委托事件（只需一次）
//   UiSelect.open(trigger) / closeAll()
//
// 选择后：更新触发器标签与高亮、回写隐藏输入 input[data-select-input] 的 value，
// 依次派发 change（冒泡，兼容既有表单/面板 change 逻辑）与 ui-select:change
// （detail: { name, value, label, trigger, option }）。
"use strict";

window.UiSelect = (() => {
  const CHEVRON =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3L12.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const esc = (value) =>
    window.escapeHtml ? escapeHtml(value == null ? "" : value) : String(value == null ? "" : value);

  let menuSeq = 0;

  /** 缺省菜单 id：优先用 name/inputId 等稳定种子，保证同一下拉重复渲染时 markup 完全一致 */
  function autoMenuId(opts) {
    const seed = opts.name || opts.inputId || opts.field || opts.inputClass || opts.triggerId;
    return seed ? `pv-select-menu-${String(seed).replace(/[^A-Za-z0-9_-]+/g, "-")}` : `pv-select-menu-${++menuSeq}`;
  }

  function attrString(attrs) {
    return Object.entries(attrs || {})
      .filter(([, value]) => value !== false && value != null && value !== "")
      .map(([key, value]) => (value === true ? ` ${key}` : ` ${key}="${esc(value)}"`))
      .join("");
  }

  function optionHtml(option, selected) {
    return (
      `<button type="button" tabindex="-1" class="pv-select-option${selected ? " active" : ""}" role="option"` +
      ` data-value="${esc(option.value)}" data-label="${esc(option.label)}"${attrString(option.attrs)} aria-selected="${selected}">` +
      `<span data-tip="${esc(option.label)}">${esc(option.label)}</span>` +
      `<span class="pv-select-check">${CHECK}</span>` +
      `</button>`
    );
  }

  function markup(opts = {}) {
    const groups = Array.isArray(opts.groups) ? opts.groups.filter((g) => (g.options || []).length) : null;
    const plain = Array.isArray(opts.options) ? opts.options : [];
    const options = [...plain, ...(groups ? groups.flatMap((g) => g.options) : [])];
    const value = String(opts.value == null ? "" : opts.value);
    const current = options.find((option) => String(option.value) === value) || options[0] || { value: "", label: "" };
    // 菜单 id 缺省时自动生成：保证 aria-controls 始终指向真实菜单，且重复渲染保持稳定
    const menuId = opts.menuId || autoMenuId(opts);
    const menuBody = [
      opts.searchPlaceholder ? `<input type="search" class="pv-select-search" aria-label="${esc(opts.searchPlaceholder)}" placeholder="${esc(opts.searchPlaceholder)}" autocomplete="off">` : "",
      plain.map((o) => optionHtml(o, String(o.value) === value)).join(""),
      groups
        ? groups
            .map((group) => `<div class="pv-select-group">${esc(group.label)}</div>${group.options.map((o) => optionHtml(o, String(o.value) === value)).join("")}`)
            .join("")
        : "",
      opts.searchPlaceholder ? '<div class="pv-select-no-results" hidden>没有匹配的供应商</div>' : "",
    ].join("");
    return (
      `<div class="pv-select${opts.className ? " " + opts.className : ""}"${opts.tip ? ` data-tip="${esc(opts.tip)}"` : ""}${attrString(opts.wrapAttrs)}>` +
      `<button type="button" class="pv-select-trigger"${opts.triggerId ? ` id="${esc(opts.triggerId)}"` : ""}` +
      ` aria-haspopup="listbox" aria-expanded="false" aria-controls="${esc(menuId)}"` +
      `${opts.labelledBy ? ` aria-labelledby="${esc(opts.labelledBy)}"` : ""}${opts.ariaLabel ? ` aria-label="${esc(opts.ariaLabel)}"` : ""}` +
      `${opts.disabled ? " disabled" : ""}${attrString(opts.triggerAttrs)}>` +
      `<span class="pv-select-value"${opts.valueId ? ` id="${esc(opts.valueId)}"` : ""}${opts.valueTip ? ` data-tip="${esc(current.label)}"` : ""}>${esc(current.label)}</span>` +
      `<span class="pv-select-caret">${CHEVRON}</span>` +
      `</button>` +
      `<div id="${esc(menuId)}" class="pv-select-menu hidden" role="listbox"${opts.ariaLabel ? ` aria-label="${esc(opts.ariaLabel)}"` : ""}${attrString(opts.menuAttrs)}>${menuBody}</div>` +
      `<input type="hidden" data-select-input${opts.inputId ? ` id="${esc(opts.inputId)}"` : ""}${opts.field ? ` data-field="${esc(opts.field)}"` : ""}` +
      `${opts.inputClass ? ` class="${esc(opts.inputClass)}"` : ""} value="${esc(value)}"${opts.name ? ` data-select-name="${esc(opts.name)}"` : ""} />` +
      `</div>`
    );
  }

  function closeAll(root = document) {
    const open = [...root.querySelectorAll('.pv-select-trigger[aria-expanded="true"]')];
    for (const trigger of open) {
      trigger.setAttribute("aria-expanded", "false");
      const menu = trigger.closest(".pv-select") && trigger.closest(".pv-select").querySelector(".pv-select-menu");
      if (menu) menu.classList.add("hidden");
    }
    return open.length > 0;
  }

  function openMenu(trigger, focusTarget = "selected") {
    if (!trigger || trigger.disabled) return;
    const wrap = trigger.closest(".pv-select");
    const menu = wrap && wrap.querySelector(".pv-select-menu");
    if (!menu) return;
    closeAll(wrap.ownerDocument || document);
    trigger.setAttribute("aria-expanded", "true");
    menu.classList.remove("hidden");
    const search = menu.querySelector(".pv-select-search");
    if (search) {
      search.value = "";
      filterSearch(search);
      if (focusTarget === "search") {
        search.focus();
        return;
      }
    }
    const options = [...menu.querySelectorAll(".pv-select-option")];
    const target =
      focusTarget === "last" ? options.at(-1)
        : focusTarget === "first" ? options[0]
          : menu.querySelector(".pv-select-option.active") || options[0];
    if (target) target.focus();
  }

  function closeMenu(trigger, restoreFocus = false) {
    if (!trigger || trigger.getAttribute("aria-expanded") !== "true") return false;
    trigger.setAttribute("aria-expanded", "false");
    const wrap = trigger.closest(".pv-select");
    const menu = wrap && wrap.querySelector(".pv-select-menu");
    if (menu) menu.classList.add("hidden");
    if (restoreFocus) trigger.focus();
    return true;
  }

  function choose(option) {
    const wrap = option.closest(".pv-select");
    if (!wrap) return;
    const trigger = wrap.querySelector(".pv-select-trigger");
    const value = option.dataset.value != null ? option.dataset.value : "";
    const label = option.dataset.label || option.textContent.trim();
    for (const item of wrap.querySelectorAll(".pv-select-option")) {
      const active = item === option;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
    }
    const valueEl = trigger && trigger.querySelector(".pv-select-value");
    if (valueEl) {
      valueEl.textContent = label;
      if (window.PiTooltip) PiTooltip.setText(valueEl, label);
    }
    closeAll(wrap.ownerDocument || document);
    if (trigger) trigger.focus();
    const hidden = wrap.querySelector("input[data-select-input]");
    if (hidden) {
      hidden.value = value;
      hidden.dispatchEvent(new Event("change", { bubbles: true }));
    }
    wrap.dispatchEvent(
      new CustomEvent("ui-select:change", {
        bubbles: true,
        detail: { name: (hidden && hidden.dataset.selectName) || "", value, label, trigger, option },
      })
    );
  }

  function onClick(e) {
    const option = e.target.closest(".pv-select-option");
    if (option) {
      choose(option);
      return;
    }
    const trigger = e.target.closest(".pv-select-trigger");
    if (!trigger) return;
    if (trigger.getAttribute("aria-expanded") === "true") closeMenu(trigger);
    else openMenu(trigger, "search");
  }

  function filterSearch(search) {
    const menu = search.closest(".pv-select-menu");
    const query = search.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const option of menu.querySelectorAll(".pv-select-option")) {
      option.hidden = !!query && (option.dataset.value === "all" || !`${option.dataset.label} ${option.dataset.value}`.toLocaleLowerCase().includes(query));
      if (!option.hidden) visible++;
    }
    menu.querySelector(".pv-select-no-results").hidden = visible > 0;
  }

  function onInput(e) {
    if (e.target.matches(".pv-select-search")) filterSearch(e.target);
  }

  function onSearchKeydown(e) {
    const trigger = e.target.closest(".pv-select").querySelector(".pv-select-trigger");
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(trigger, true);
    } else if (e.key === "ArrowDown" || e.key === "Enter") {
      const first = [...e.target.closest(".pv-select-menu").querySelectorAll(".pv-select-option")].find((item) => !item.hidden);
      if (first) {
        e.preventDefault();
        if (e.key === "Enter") choose(first);
        else first.focus();
      }
    }
  }

  function onKeydown(e) {
    if (e.target.matches(".pv-select-search")) return onSearchKeydown(e);
    const option = e.target.closest(".pv-select-option");
    if (option) {
      const options = [...option.closest(".pv-select-menu").querySelectorAll(".pv-select-option")].filter((item) => !item.hidden);
      const index = options.indexOf(option);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        options[(index + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus();
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        options[e.key === "Home" ? 0 : options.length - 1].focus();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        choose(option);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(option.closest(".pv-select").querySelector(".pv-select-trigger"), true);
      } else if (e.key === "Tab") {
        closeMenu(option.closest(".pv-select").querySelector(".pv-select-trigger"));
      }
      return;
    }

    const trigger = e.target.closest(".pv-select-trigger");
    if (!trigger) return;
    if (["Enter", " "].includes(e.key)) {
      e.preventDefault();
      if (trigger.getAttribute("aria-expanded") === "true") closeMenu(trigger);
      else openMenu(trigger);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      const focusTarget = e.key === "ArrowUp" || e.key === "End" ? "last" : e.key === "Home" ? "first" : "selected";
      openMenu(trigger, focusTarget);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(trigger, true);
    }
  }

  /** 在容器上委托事件（幂等：同一容器只绑定一次） */
  function bind(root) {
    if (!root || root.dataset.uiSelectBound === "1") return;
    root.dataset.uiSelectBound = "1";
    root.addEventListener("click", onClick);
    root.addEventListener("input", onInput);
    root.addEventListener("keydown", onKeydown);
    document.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".pv-select")) closeAll(root);
    });
    document.addEventListener("click", (e) => {
      if (root.isConnected === false) return;
      if (!e.target.closest(".pv-select")) closeAll(root);
    });
  }

  return { markup, bind, open: openMenu, close: closeMenu, closeAll, choose };
})();
