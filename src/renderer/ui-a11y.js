"use strict";

// ---------------------------------------------------------------------------
// 无障碍小工具：
//   PiFocusTrap —— 所有 .modal-overlay 共用一个 Tab 焦点陷阱，背景不再被键盘操作
//   PiResizer   —— 拖拽分隔条的键盘等价操作（role=separator + 方向键）
// ---------------------------------------------------------------------------

const PiFocusTrap = (() => {
  const FOCUSABLE = [
    "button:not(:disabled)", "a[href]", "input:not(:disabled)", "select:not(:disabled)",
    "textarea:not(:disabled)", "[tabindex]:not([tabindex='-1'])",
  ].join(",");

  /** 最上层的弹层：z-index 相同按 DOM 顺序取最后一个。 */
  function topOverlay() {
    const zIndex = (node) => Number(getComputedStyle(node).zIndex) || 0;
    return [...document.querySelectorAll(".modal-overlay")]
      .filter((el) => !el.hidden && !el.classList.contains("hidden") && el.getClientRects().length)
      .reduce((top, el) => (!top || zIndex(el) >= zIndex(top) ? el : top), null);
  }

  function focusables(overlay) {
    return [...overlay.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length);
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const overlay = topOverlay();
    if (!overlay) return;
    const items = focusables(overlay);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!overlay.contains(active)) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  }, true);

  return { topOverlay };
})();

const PiResizer = (() => {
  const DEFAULT_STEP = 16;
  const DIRECTIONS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 };

  /**
   * 给分隔条补上键盘操作：方向键按 step 调整，Home 恢复默认。
   * @param {HTMLElement} handle 分隔条元素
   * @param {{axis: "x"|"y", label: string, step?: number, value?: () => number,
   *          onStep: (delta: number) => void, onReset: () => void}} options
   *   axis：x = 左右拖（调宽度），y = 上下拖（调高度）；value 用于 aria-valuenow。
   */
  function bind(handle, options) {
    if (!handle) return;
    const sync = () => {
      if (options.value) handle.setAttribute("aria-valuenow", String(Math.round(options.value())));
    };
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", options.axis === "y" ? "horizontal" : "vertical");
    handle.setAttribute("aria-label", options.label);
    handle.tabIndex = 0;
    sync();
    handle.addEventListener("keydown", (event) => {
      const direction = DIRECTIONS[event.key];
      if (event.key === "Home") options.onReset();
      else if (direction) options.onStep(direction * (options.step || DEFAULT_STEP));
      else return;
      event.preventDefault();
      event.stopPropagation();
      sync();
    });
  }

  return { bind };
})();
