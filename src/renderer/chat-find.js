"use strict";

// ---------------------------------------------------------------------------
// 会话内查找（Ctrl+F）：CSS Custom Highlight API 高亮，不改写消息 DOM，
// 流式增量渲染 / 分页重建都不受干扰；聊天区变更后防抖重扫。
// ponytail: 只搜用户消息与助手正文，折叠的工具输出不搜（要搜先展开）。
// ---------------------------------------------------------------------------

const ChatFind = (() => {
  const HIGHLIGHT_ALL = "pi-chat-find";
  const HIGHLIGHT_ACTIVE = "pi-chat-find-active";
  const RESCAN_MS = 200;

  let bar = null;
  let input = null;
  let countEl = null;
  let ranges = [];
  let activeIndex = -1;
  let observer = null;
  let rescanTimer = null;
  let lastScannedQuery = "";
  let globalEscBound = false;

  function ensureBar() {
    if (bar) return bar;
    bar = document.createElement("div");
    bar.id = "chat-find-bar";
    bar.hidden = true;
    bar.innerHTML =
      '<input id="chat-find-input" type="text" placeholder="在会话中查找…" aria-label="在会话中查找" spellcheck="false" />' +
      '<span id="chat-find-count" class="chat-find-count"></span>' +
      '<button type="button" data-find="prev" data-tip="上一个（Shift+Enter）" aria-label="上一个">' +
        '<svg viewBox="0 0 16 16"><path d="M8 4.5v7M4.5 8L8 4.5 11.5 8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '<button type="button" data-find="next" data-tip="下一个（Enter）" aria-label="下一个">' +
        '<svg viewBox="0 0 16 16"><path d="M8 4.5v7M4.5 8L8 11.5 11.5 8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '<button type="button" data-find="close" data-tip="关闭（Esc）" aria-label="关闭查找">' +
        '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>';
    document.querySelector(".chat-scroll-region").appendChild(bar);
    input = bar.querySelector("#chat-find-input");
    countEl = bar.querySelector("#chat-find-count");
    input.addEventListener("input", () => scheduleScan(80, { scrollToFirst: true }));
    input.addEventListener("keydown", (e) => {
      if (PiPlatform.isImeKey(e)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        navigate(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        els.input.focus();
      }
    });
    if (!globalEscBound) {
      globalEscBound = true;
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && isOpen() && !e.defaultPrevented) {
          e.preventDefault();
          e.stopPropagation();
          close();
          els.input.focus();
        }
      });
    }
    bar.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-find]");
      if (!btn) return;
      if (btn.dataset.find === "close") { close(); els.input.focus(); }
      else navigate(btn.dataset.find === "next" ? 1 : -1);
    });
    return bar;
  }

  function isOpen() {
    return !!(bar && !bar.hidden);
  }

  function open(options = {}) {
    ensureBar();
    // 避让右上角轮次导航浮层，防止物理重叠
    if (els.chatTurnNav && !els.chatTurnNav.hidden && typeof els.chatTurnNavClose?.click === "function") {
      els.chatTurnNavClose.click();
    }
    bar.hidden = false;
    // 显式指定搜索词优先；否则用输入框选中文本
    if (typeof options.query === "string") input.value = options.query;
    else {
      const sel = String(window.getSelection() || "").trim();
      if (sel && sel.length <= 120) input.value = sel;
    }
    input.focus();
    input.select();
    scan({ scrollToFirst: true });
    startObserver();
  }

  function close() {
    if (!bar) return;
    bar.hidden = true;
    stopObserver();
    clearTimeout(rescanTimer);
    ranges = [];
    activeIndex = -1;
    lastScannedQuery = "";
    paint();
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(() => scheduleScan(RESCAN_MS, { scrollToFirst: false }));
    observer.observe(els.chat, { childList: true, subtree: true, characterData: true });
  }

  function stopObserver() {
    if (observer) { observer.disconnect(); observer = null; }
  }

  function scheduleScan(ms, opts = {}) {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => scan(opts), ms);
  }

  /** 收集可见的用户消息与助手正文容器（过滤被折叠隐藏的节点） */
  function* searchRoots() {
    for (const root of els.chat.querySelectorAll(".msg-user-line .user-text, .msg-assistant .assistant-body")) {
      if (root.closest("[hidden]") || root.offsetParent === null) continue;
      yield root;
    }
  }

  function scrollRangeIntoView(range) {
    if (!range) return;
    if (typeof cancelBottomSettle === "function") cancelBottomSettle();
    if (typeof stickToBottom !== "undefined") stickToBottom = false;
    if (typeof updateChatScrollButton === "function") updateChatScrollButton();
    const el = range.startContainer.parentElement;
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function scan({ scrollToFirst = false } = {}) {
    if (!isOpen()) return;
    const query = input.value;
    const queryChanged = query !== lastScannedQuery;
    const prevIndex = activeIndex;
    lastScannedQuery = query;
    ranges = [];
    if (query) {
      const needle = query.toLowerCase();
      for (const root of searchRoots()) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const hay = node.nodeValue.toLowerCase();
          let from = 0;
          let at = hay.indexOf(needle, from);
          while (at !== -1) {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + needle.length);
            ranges.push(range);
            from = at + needle.length;
            at = hay.indexOf(needle, from);
          }
        }
      }
    }
    if (!ranges.length) {
      activeIndex = -1;
    } else if (queryChanged || prevIndex < 0) {
      activeIndex = 0;
    } else {
      // 流式期间保持原索引位置（越界时夹到末尾），避免每次重扫弹回第 1 条
      activeIndex = Math.min(prevIndex, ranges.length - 1);
    }
    paint();
    if (scrollToFirst && activeIndex >= 0 && ranges[activeIndex]) {
      scrollRangeIntoView(ranges[activeIndex]);
    }
  }

  function paint() {
    const partialSuffix = state.history && state.history.hasMore ? "（已载入）" : "";
    if (!("highlights" in CSS)) {
      countEl.textContent = ranges.length ? `${ranges.length} 个结果${partialSuffix}` : "";
      return;
    }
    CSS.highlights.delete(HIGHLIGHT_ALL);
    CSS.highlights.delete(HIGHLIGHT_ACTIVE);
    if (ranges.length) CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
    if (activeIndex >= 0 && ranges[activeIndex]) {
      CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(ranges[activeIndex]));
    }
    countEl.textContent = input.value
      ? ranges.length ? `${activeIndex + 1}/${ranges.length}${partialSuffix}` : `无结果${partialSuffix}`
      : "";
  }

  function navigate(delta) {
    if (!ranges.length) return;
    activeIndex = (activeIndex + delta + ranges.length) % ranges.length;
    paint();
    scrollRangeIntoView(ranges[activeIndex]);
  }

  return { open, close, isOpen };
})();

window.ChatFind = ChatFind;
