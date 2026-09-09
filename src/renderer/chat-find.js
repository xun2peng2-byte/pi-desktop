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
    input.addEventListener("input", () => scheduleScan(80));
    input.addEventListener("keydown", (e) => {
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
    bar.hidden = false;
    // 显式指定搜索词优先；否则用输入框选中文本
    if (typeof options.query === "string") input.value = options.query;
    else {
      const sel = String(window.getSelection() || "").trim();
      if (sel && sel.length <= 120) input.value = sel;
    }
    input.focus();
    input.select();
    scan();
    startObserver();
  }

  function close() {
    if (!bar) return;
    bar.hidden = true;
    stopObserver();
    clearTimeout(rescanTimer);
    ranges = [];
    activeIndex = -1;
    paint();
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(() => scheduleScan(RESCAN_MS));
    observer.observe(els.chat, { childList: true, subtree: true, characterData: true });
  }

  function stopObserver() {
    if (observer) { observer.disconnect(); observer = null; }
  }

  function scheduleScan(ms) {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(scan, ms);
  }

  /** 收集用户消息与助手正文的文本节点 */
  function* searchRoots() {
    yield* els.chat.querySelectorAll(".msg-user-line .user-text, .msg-assistant .assistant-body");
  }

  function scan() {
    if (!isOpen()) return;
    const query = input.value;
    const previousActiveText = activeIndex >= 0 && ranges[activeIndex] ? ranges[activeIndex].toString() : null;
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
    // 重扫后尽量停留在原来的匹配上（流式期间 DOM 被重建）
    activeIndex = ranges.length ? 0 : -1;
    if (previousActiveText != null) {
      const again = ranges.findIndex((r) => r.toString() === previousActiveText);
      if (again !== -1) activeIndex = again;
    }
    paint();
  }

  function paint() {
    if (!("highlights" in CSS)) {
      countEl.textContent = ranges.length ? `${ranges.length} 个结果` : "";
      return;
    }
    CSS.highlights.delete(HIGHLIGHT_ALL);
    CSS.highlights.delete(HIGHLIGHT_ACTIVE);
    if (ranges.length) CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
    if (activeIndex >= 0 && ranges[activeIndex]) {
      CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(ranges[activeIndex]));
    }
    countEl.textContent = input.value
      ? ranges.length ? `${activeIndex + 1}/${ranges.length}` : "无结果"
      : "";
  }

  function navigate(delta) {
    if (!ranges.length) return;
    activeIndex = (activeIndex + delta + ranges.length) % ranges.length;
    paint();
    const range = ranges[activeIndex];
    const el = range.startContainer.parentElement;
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  return { open, close, isOpen };
})();

window.ChatFind = ChatFind;
