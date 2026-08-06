"use strict";

// Compact outline of user prompts. A user message is the stable start of a turn,
// so navigation remains valid while assistant/tool blocks stream underneath it.
const TURN_NAV_OPEN_KEY = "pi-desktop:chat-turn-nav-open";
let turnNavOpen = false;
let turnNavPreferenceReady = false;
let activeTurnBlockId = null;
let turnNavScrollFrame = 0;
let turnLocateTimer = null;

function turnBlocks() {
  return state.blocks.filter((block) => block.kind === "user");
}

function turnPromptSummary(block) {
  const text = String(block.text || "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 92 ? `${text.slice(0, 92)}…` : text;
  if (block.images && block.images.length) return `[图片 ${block.images.length} 张]`;
  if (block.contextRefs && block.contextRefs.length) return `[上下文引用 ${block.contextRefs.length} 项]`;
  if (block.databaseRefs && block.databaseRefs.length) return `[数据库引用 ${block.databaseRefs.length} 项]`;
  return "[空白提问]";
}

function turnTimeLabel(value) {
  const ms = timestampMs(value);
  if (ms == null) return "";
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return sameDay ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function readTurnNavPreference() {
  if (turnNavPreferenceReady) return;
  turnNavPreferenceReady = true;
  let saved = null;
  try {
    saved = localStorage.getItem(TURN_NAV_OPEN_KEY);
  } catch {
    // Storage can be unavailable in hardened renderer environments.
  }
  turnNavOpen = saved == null ? els.chat.clientWidth >= 1280 : saved === "true";
}

function setTurnNavigatorOpen(open, options = {}) {
  readTurnNavPreference();
  turnNavOpen = !!open;
  const hasTurns = turnBlocks().length > 1 || state.history.hasMore;
  els.chatTurnNav.hidden = !turnNavOpen || !hasTurns;
  els.chatTurnNavToggle.hidden = turnNavOpen || !hasTurns;
  els.chatTurnNavToggle.setAttribute("aria-expanded", String(turnNavOpen && hasTurns));
  if (options.persist !== false) {
    try {
      localStorage.setItem(TURN_NAV_OPEN_KEY, String(turnNavOpen));
    } catch {
      // Keep the in-memory preference when storage is unavailable.
    }
  }
  if (turnNavOpen && hasTurns) updateActiveTurnFromScroll({ reveal: true });
}

function setActiveTurn(blockId, options = {}) {
  activeTurnBlockId = blockId || null;
  let activeButton = null;
  for (const button of els.chatTurnNavList.querySelectorAll(".chat-turn-nav-item")) {
    const active = button.dataset.turnTarget === activeTurnBlockId;
    button.classList.toggle("active", active);
    if (active) {
      button.setAttribute("aria-current", "true");
      activeButton = button;
    } else {
      button.removeAttribute("aria-current");
    }
  }
  if (options.reveal && activeButton && turnNavOpen) activeButton.scrollIntoView({ block: "nearest" });
}

function syncTurnNavigation(options = {}) {
  readTurnNavPreference();
  const turns = turnBlocks();
  const historyComplete = !state.history.hasMore && !state.history.partialStart;
  const mountedFirst = turns.find((block) => block.el && block.el.isConnected) || null;

  turns.forEach((block, index) => {
    if (!block.el || !block.el.isConnected) return;
    const isFirstConversationTurn = historyComplete && index === 0;
    block.el.dataset.turnAnchor = block.id;
    block.el.dataset.turnDivider = historyComplete ? `第 ${index + 1} 轮` : "新一轮";
    block.el.classList.toggle("chat-turn-start", !isFirstConversationTurn);
    block.el.classList.toggle("chat-turn-first", isFirstConversationTurn);
  });

  const countLabel = state.history.hasMore ? `已载入 ${turns.length} 轮` : `共 ${turns.length} 轮`;
  els.chatTurnNavCount.textContent = countLabel;
  els.chatTurnNavBadge.textContent = state.history.hasMore ? `${turns.length}+` : String(turns.length);
  els.chatTurnNavList.replaceChildren();

  const fragment = document.createDocumentFragment();
  turns.forEach((block, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-turn-nav-item";
    button.dataset.turnTarget = block.id;
    const order = historyComplete ? `第 ${index + 1} 轮` : "提问";
    const time = turnTimeLabel(block.ts);
    button.innerHTML =
      '<span class="chat-turn-nav-marker" aria-hidden="true"></span>' +
      '<span class="chat-turn-nav-copy">' +
        `<span class="chat-turn-nav-meta"><span>${escapeHtml(order)}</span><time>${escapeHtml(time)}</time></span>` +
        `<span class="chat-turn-nav-prompt">${escapeHtml(turnPromptSummary(block))}</span>` +
      "</span>";
    button.title = turnPromptSummary(block);
    fragment.appendChild(button);
  });
  els.chatTurnNavList.appendChild(fragment);

  const hasTurns = turns.length > 1 || state.history.hasMore;
  els.chatTurnNavOlder.hidden = !state.history.hasMore;
  els.chatTurnNav.hidden = !hasTurns || !turnNavOpen;
  els.chatTurnNavToggle.hidden = !hasTurns || turnNavOpen;
  els.chatTurnNavToggle.setAttribute("aria-expanded", String(hasTurns && turnNavOpen));

  if (!hasTurns) activeTurnBlockId = null;
  else if (!turns.some((block) => block.id === activeTurnBlockId)) {
    activeTurnBlockId = (mountedFirst || turns[turns.length - 1]).id;
  }
  setActiveTurn(activeTurnBlockId, { reveal: !!options.revealActive });
  scheduleActiveTurnUpdate();
}

function updateActiveTurnFromScroll(options = {}) {
  const mounted = turnBlocks().filter((block) => block.el && block.el.isConnected);
  if (!mounted.length) {
    setActiveTurn(null);
    return;
  }
  const chatTop = els.chat.getBoundingClientRect().top;
  const threshold = chatTop + Math.min(150, els.chat.clientHeight * 0.28);
  let active = mounted[0];
  for (const block of mounted) {
    if (block.el.getBoundingClientRect().top > threshold) break;
    active = block;
  }
  setActiveTurn(active.id, options);
}

function scheduleActiveTurnUpdate() {
  if (turnNavScrollFrame) return;
  turnNavScrollFrame = requestAnimationFrame(() => {
    turnNavScrollFrame = 0;
    updateActiveTurnFromScroll();
  });
}

function jumpToTurn(blockId) {
  const index = state.blocks.findIndex((block) => block.kind === "user" && block.id === blockId);
  if (index < 0) return false;
  const block = state.blocks[index];
  while ((!block.el || !block.el.isConnected) && state.renderStart > index) insertEarlierBlocks();
  if (!block.el || !block.el.isConnected) return false;
  stickToBottom = false;
  const chatRect = els.chat.getBoundingClientRect();
  const blockRect = block.el.getBoundingClientRect();
  els.chat.scrollTop = Math.max(0, els.chat.scrollTop + blockRect.top - chatRect.top - 12);
  setActiveTurn(block.id, { reveal: true });
  block.el.classList.remove("turn-located");
  void block.el.offsetWidth;
  block.el.classList.add("turn-located");
  clearTimeout(turnLocateTimer);
  turnLocateTimer = setTimeout(() => block.el && block.el.classList.remove("turn-located"), 1100);
  scheduleActiveTurnUpdate();
  updateChatScrollButton();
  return true;
}

els.chatTurnNavToggle.addEventListener("click", () => setTurnNavigatorOpen(true));
els.chatTurnNavClose.addEventListener("click", () => {
  setTurnNavigatorOpen(false);
  els.chatTurnNavToggle.focus();
});
els.chatTurnNavList.addEventListener("click", (event) => {
  const button = event.target.closest(".chat-turn-nav-item");
  if (button) jumpToTurn(button.dataset.turnTarget);
});
els.chatTurnNavOlder.addEventListener("click", async () => {
  if (state.history.loading) return;
  els.chatTurnNavOlder.disabled = true;
  els.chatTurnNav.setAttribute("aria-busy", "true");
  try {
    await loadEarlierHistoryPage();
    syncTurnNavigation({ revealActive: true });
  } catch (error) {
    toast(`加载更早消息失败：${String(error && error.message ? error.message : error)}`, "error");
  } finally {
    els.chatTurnNavOlder.disabled = false;
    els.chatTurnNav.removeAttribute("aria-busy");
  }
});
els.chat.addEventListener("scroll", scheduleActiveTurnUpdate, { passive: true });
window.addEventListener("resize", scheduleActiveTurnUpdate);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || els.chatTurnNav.hidden) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  setTurnNavigatorOpen(false);
  els.chatTurnNavToggle.focus();
});
