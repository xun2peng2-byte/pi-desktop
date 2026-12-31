"use strict";

// ---------------------------------------------------------------------------
// 自定义 tooltip：替代原生 title（快出现、可带 kbd 快捷键标签）。
// 用法：data-tip="提示文本"，可选 data-kbd="Ctrl+N" / data-tip-kbd-class。
// 纯事件委托 + 单个浮层复用，无逐元素监听。
// ---------------------------------------------------------------------------

const PiTooltip = (() => {
  const SHOW_DELAY = 450; // 原生 title 约 1s，这里更快
  const HIDE_DELAY = 80;
  const EDGE = 8;
  const AUTO_LABEL = "data-pi-tooltip-label";

  const el = document.createElement("div");
  el.className = "pi-tooltip";
  el.setAttribute("role", "tooltip");
  el.style.display = "none";
  let initialized = false;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    initialize();
  }

  let current = null; // 当前悬停目标
  let scheduled = null; // 等待显示的目标
  let lastPointerTarget = null;
  let showTimer = null;
  let hideTimer = null;
  const pendingSyncNodes = new Set();
  let syncRaf = 0;

  function textOf(node) {
    const tip = node.getAttribute("data-tip");
    return typeof tip === "string" ? PiPlatform.shortcutText(tip.trim()) : "";
  }

  function target(node) {
    if (!node.closest) return null;
    // 菜单项已用 data-tip 生成行内文字，不再重复弹 tooltip
    return node.closest("[data-tip]");
  }

  function syncAccessibleName(node) {
    if (!node || node.tagName !== "BUTTON" || !node.hasAttribute("data-tip") || node.hasAttribute("aria-labelledby")) return;
    const tip = textOf(node);
    if (!tip) return;
    if (node.getAttribute(AUTO_LABEL) === "true" || !node.hasAttribute("aria-label")) {
      if (!node.textContent.trim()) {
        node.setAttribute("aria-label", tip);
        node.setAttribute(AUTO_LABEL, "true");
      }
    }
  }

  function syncAccessibleNames(root) {
    if (!root) return;
    if (root.nodeType === Node.ELEMENT_NODE) {
      if (root.classList && root.classList.contains("xterm")) return;
      if (root.tagName === "BUTTON") {
        syncAccessibleName(root);
        return;
      }
      if (!root.childElementCount) return;
    } else if (root.nodeType !== Node.DOCUMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
      return;
    }
    if (root.querySelectorAll) {
      const buttons = root.querySelectorAll(`button[data-tip]:not([aria-label]), button[data-tip][${AUTO_LABEL}="true"]`);
      for (let i = 0; i < buttons.length; i++) syncAccessibleName(buttons[i]);
    }
  }

  function flushPendingSync() {
    syncRaf = 0;
    if (!pendingSyncNodes.size) return;
    const batch = [...pendingSyncNodes];
    pendingSyncNodes.clear();
    for (let i = 0; i < batch.length; i++) {
      const node = batch[i];
      if (!node.isConnected) continue;
      // 跳过已挂在 xterm 终端画布下的高频渲染行
      if (node.closest && node.closest(".xterm")) continue;
      syncAccessibleNames(node);
    }
  }

  const SKIP_MUTATION_SELECTOR = ".xterm, .cm-editor, .tool-output, .diff, .reasoning-body, .assistant-body > .md";

  function scheduleSyncAccessibleNames(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.classList && node.classList.contains("xterm")) return;
    if (node.tagName === "BUTTON") {
      syncAccessibleName(node);
      return;
    }
    if (!node.childElementCount) return;
    pendingSyncNodes.add(node);
    if (!syncRaf) {
      syncRaf = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(flushPendingSync)
        : setTimeout(flushPendingSync, 0);
    }
  }

  function initialize() {
    if (initialized || !document.body) return;
    initialized = true;
    document.body.appendChild(el);
    syncAccessibleNames(document);
    new MutationObserver((records) => {
      let hadRemoval = false;
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (record.removedNodes && record.removedNodes.length) hadRemoval = true;
        const added = record.addedNodes;
        if (!added || !added.length) continue;
        const container = record.target;
        // 终端画布与流式聊天正文等高频变更区在记录级直接跳过，不向 pendingSyncNodes 排队也不触发 rAF。
        if (container && container.nodeType === Node.ELEMENT_NODE && container.closest && container.closest(SKIP_MUTATION_SELECTOR)) {
          continue;
        }
        for (let j = 0; j < added.length; j++) scheduleSyncAccessibleNames(added[j]);
      }
      if (hadRemoval) {
        if (lastPointerTarget && !lastPointerTarget.isConnected) lastPointerTarget = null;
        if ((current && !current.isConnected) || (scheduled && !scheduled.isConnected)) hide();
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  function clearTimers() {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    scheduled = null;
    showTimer = null;
    hideTimer = null;
  }

  function cancelScheduled() {
    clearTimeout(showTimer);
    scheduled = null;
    showTimer = null;
    lastPointerTarget = null;
  }

  function hide() {
    clearTimers();
    current = null;
    lastPointerTarget = null;
    el.style.display = "none";
    el.textContent = "";
  }

  /** 左栏按钮的文字已经可见时，提示里只留快捷键；没有快捷键就不弹。 */
  function visibleTip(node) {
    const label = node.querySelector(".sidebar-label");
    return label && label.offsetWidth ? "" : textOf(node);
  }

  function render(node) {
    const kbd = node.getAttribute("data-kbd");
    const text = visibleTip(node);
    if (!text && !kbd) return hide();
    el.textContent = "";
    el.append(text);
    el.classList.toggle("kbd-only", !text);
    const reference = node.matches(".file-chip, .external-link, .code-link, .file-ref-candidate");
    el.classList.toggle("reference-tip", reference);
    if (kbd) {
      const tag = document.createElement("kbd");
      tag.className = "pi-tooltip-kbd";
      tag.textContent = PiPlatform.shortcutText(kbd);
      el.append(tag);
    }
    el.style.display = "block";
    // 先渲染再测量，再夹到视口内
    const r = node.getBoundingClientRect();
    const tw = el.offsetWidth;
    const th = el.offsetHeight;
    let x = r.left + r.width / 2 - tw / 2;
    let y = r.bottom + 6;
    if ((reference && r.top - th - 6 >= EDGE) || y + th > window.innerHeight - EDGE) y = r.top - th - 6;
    if (y < EDGE) y = EDGE;
    if (node.closest('[data-tip-side="right"]')) {
      // 竖排导航：放右侧，不盖住下一项
      x = r.right + 8;
      y = r.top + (r.height - th) / 2;
    }
    x = Math.max(EDGE, Math.min(x, window.innerWidth - tw - EDGE));
    el.style.left = x + "px";
    el.style.top = y + "px";
  }

  function scheduleShow(node) {
    clearTimers();
    const delay = current && !el.style.display.includes("none") ? 60 : SHOW_DELAY;
    scheduled = node;
    showTimer = setTimeout(() => {
      scheduled = null;
      // 等待期间目标被隐藏（如下拉选完后菜单收起）：尺寸为 0，别把提示画到视口左上角
      const box = node.getBoundingClientRect();
      if (!box.width && !box.height) return hide();
      current = node;
      render(node);
    }, delay);
  }

  function scheduleHide() {
    clearTimers();
    hideTimer = setTimeout(hide, HIDE_DELAY);
  }

  function onPointerMove(event) {
    const rawTarget = event.target;
    if (rawTarget === lastPointerTarget) return;
    lastPointerTarget = rawTarget;
    if (el.style.display !== "none" && rawTarget === el) return; // 极端情况：浮层自身
    const node = target(rawTarget);
    if (!node || !textOf(node)) {
      if (current) scheduleHide();
      else clearTimers();
      return;
    }
    if (node === current) {
      clearTimers();
      return;
    }
    if (node === scheduled) return;
    scheduleShow(node);
  }

  function onClick(event) {
    // 点击即隐藏，避免遮挡后续浮层；按钮多在点击后打开弹层
    lastPointerTarget = null;
    if (current) hide();
  }

  function onFocusIn(event) {
    const node = target(event.target);
    if (!node || !textOf(node)) return;
    if (typeof node.matches === "function" && !node.matches(":focus-visible")) return;
    scheduleShow(node);
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && (current || scheduled)) hide();
  }

  function onFocusOut(event) {
    const node = target(event.target);
    if (!node) return;
    if (node === current) scheduleHide();
    else if (node === scheduled) {
      cancelScheduled();
      if (current) scheduleHide();
    }
  }

  function onLeave() {
    lastPointerTarget = null;
    if (current) scheduleHide();
    else clearTimers();
  }

  function onScroll() {
    lastPointerTarget = null;
    if (current) hide(); // 滚动时原位 tooltip 会漂移，直接隐藏
  }

  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerdown", onClick, true);
  document.addEventListener("pointerleave", onLeave);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", hide);
  document.addEventListener("scroll", onScroll, true);

  /** 动态内容：更新当前目标（或指定元素）的提示文本 */
  function setText(node, text) {
    if (!node) return;
    if (text) node.setAttribute("data-tip", text);
    else node.removeAttribute("data-tip");
    if (lastPointerTarget && (lastPointerTarget === node || (node.contains && node.contains(lastPointerTarget)))) {
      lastPointerTarget = null;
    }
    if (text) syncAccessibleName(node);
    if (node === current && text) render(node);
    else if (node === current) hide();
  }

  return { setText, hide };
})();
