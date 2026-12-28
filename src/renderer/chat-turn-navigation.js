"use strict";

// Compact outline of user prompts. A user message is the stable start of a turn,
// so navigation remains valid while assistant/tool blocks stream underneath it.
let turnNavOpen = false;
let activeTurnBlockId = null;
let turnNavScrollFrame = 0;
let turnLocateTimer = null;

// 滚动时只查找已挂载的提问，详细列表在用户打开时才创建。
let mountedTurns = [];
const turnEntries = new Map();
const turnTimeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

function turnPromptText(block) {
  const text = String(block.text || "").replace(/\s+/g, " ").trim();
  if (text) return text;
  if (block.images?.length) return `[图片 ${block.images.length} 张]`;
  const refs = [...(block.contextRefs || []), ...(block.databaseRefs || [])];
  return refs.map(ref => ref.label).filter(Boolean).join("、") || "[空白提问]";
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
  const time = turnTimeFormatter.format(date);
  return sameDay ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function setTurnNavigatorOpen(open) {
  turnNavOpen = !!open && !els.chatTurnNavToggle.hidden;
  els.chatTurnNav.hidden = !turnNavOpen;
  els.chatTurnNavToggle.classList.toggle("open", turnNavOpen);
  els.chatTurnNavToggle.setAttribute("aria-expanded", String(turnNavOpen));
  if (turnNavOpen) {
    renderTurnList();
    updateActiveTurnFromScroll({ reveal: true });
    els.chatTurnQuery.focus();
    els.chatTurnQuery.select();
  } else {
    els.chatTurnQuery.value = "";
    els.chatTurnNavList.replaceChildren();
    for (const entry of turnEntries.values()) entry.button = null;
  }
}

function resetTurnNavigator() {
  setTurnNavigatorOpen(false);
  activeTurnBlockId = null;
  if (turnNavScrollFrame) cancelAnimationFrame(turnNavScrollFrame);
  turnNavScrollFrame = 0;
  clearTimeout(turnLocateTimer);
  turnLocateTimer = null;
}

function markActiveTurn(entry, active) {
  for (const el of [entry?.button, entry?.marker]) {
    if (!el) continue;
    el.classList.toggle("active", active);
    if (active) el.setAttribute("aria-current", "true");
    else el.removeAttribute("aria-current");
  }
}

function setActiveTurn(blockId, options = {}) {
  const entry = turnEntries.get(blockId);
  if (blockId !== activeTurnBlockId) {
    markActiveTurn(turnEntries.get(activeTurnBlockId), false);
    activeTurnBlockId = blockId;
    markActiveTurn(entry, true);
    if (entry?.marker && !els.chatTurnRail.matches(":hover")) entry.marker.scrollIntoView({ block: "nearest" });
  }
  if (options.reveal && turnNavOpen) entry?.button?.scrollIntoView({ block: "nearest" });
}

function renderTurnList() {
  const query = els.chatTurnQuery.value.trim().toLowerCase();
  const fragment = document.createDocumentFragment();
  let count = 0;
  for (const [id, entry] of turnEntries) {
    entry.button = null;
    const { text, order, block } = entry;
    const index = query ? text.toLowerCase().indexOf(query) : 0;
    if (index < 0) continue;
    // 长提问也搜全文，摘要围绕实际命中的位置截取。
    const from = Math.max(0, index - 15);
    const to = Math.min(text.length, from + 92);
    const matchEnd = Math.min(index + query.length, to);
    const snippet = (from ? "…" : "") + escapeHtml(text.slice(from, index)) +
      (query ? `<mark>${escapeHtml(text.slice(index, matchEnd))}</mark>` : "") +
      escapeHtml(text.slice(matchEnd, to)) + (to < text.length ? "…" : "");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-turn-nav-item";
    button.dataset.turnTarget = id;
    button.innerHTML =
      '<span class="chat-turn-nav-marker" aria-hidden="true"></span>' +
      '<span class="chat-turn-nav-copy">' +
        `<span class="chat-turn-nav-meta"><span>${order}</span><time>${turnTimeLabel(block.ts)}</time></span>` +
        `<span class="chat-turn-nav-prompt">${snippet}</span>` +
      "</span>";
    entry.button = button;
    if (id === activeTurnBlockId) markActiveTurn(entry, true);
    fragment.appendChild(button);
    count++;
  }
  els.chatTurnNavList.replaceChildren(fragment);
  els.chatTurnNoMatch.hidden = count > 0;
  els.chatTurnNavCount.textContent = query ? `匹配 ${count} 轮` : `${state.history.hasMore ? "已加载" : "共"} ${count} 轮`;
}

function syncTurnNavigation(options = {}) {
  const turns = state.blocks.filter(block => block.kind === "user");
  const complete = !state.history.hasMore && !state.history.partialStart;
  const hasTurns = turns.length > 1 || state.history.hasMore;
  els.chatTurnNavToggle.hidden = !hasTurns;
  els.chatTurnNavBadge.textContent = turns.length + (state.history.hasMore ? "+" : "");
  els.chatTurnNavOlder.hidden = !state.history.hasMore;
  els.chatTurnRail.hidden = turns.length < 2;
  if (!hasTurns && turnNavOpen) setTurnNavigatorOpen(false);

  mountedTurns = [];
  const fresh = !turnEntries.size || !turns.some(block => turnEntries.has(block.id));
  const oldEntries = fresh ? null : new Map(turnEntries);
  turnEntries.clear();
  const rail = fresh ? document.createDocumentFragment() : els.chatTurnRail;
  let cursor = rail.firstElementChild;
  // 只增删变动的标记。历史前插或最新一轮确认时保持其它轮次的节点及悬停状态。
  turns.forEach((block, index) => {
    if (block.el?.isConnected) {
      block.el.classList.toggle("chat-turn-start", index > 0 || !complete);
      mountedTurns.push(block);
    }
    const text = turnPromptText(block);
    const order = complete ? `第 ${index + 1} 轮` : "提问";
    const old = oldEntries?.get(block.id);
    const marker = old?.marker || document.createElement("button");
    if (!old) {
      marker.type = "button";
      marker.tabIndex = -1; // 键盘走可搜索的同一份提问列表。
      marker.dataset.turnTarget = block.id;
    }
    if (!old || old.order !== order || old.text !== text) {
      const label = order + " · " + (text.length > 92 ? text.slice(0, 92) + "…" : text);
      marker.setAttribute("aria-label", label);
      PiTooltip.setText(marker, label);
    }
    if (cursor === marker) cursor = cursor.nextElementSibling;
    else rail.insertBefore(marker, cursor);
    turnEntries.set(block.id, { block, text, order, marker });
  });
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
  if (fresh) els.chatTurnRail.replaceChildren(rail);
  if (fresh || !turnEntries.has(activeTurnBlockId)) activeTurnBlockId = null;
  if (turnNavOpen) renderTurnList();
  scheduleActiveTurnUpdate(options);
}

function turnAtHeight(threshold) {
  let lo = 0, hi = mountedTurns.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (mountedTurns[mid].el.getBoundingClientRect().top <= threshold) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function updateActiveTurnFromScroll(options = {}) {
  if (!mountedTurns.length) return;
  // 贴底时，即使最后一轮很短，也应定位到最后一条提问。
  let index = mountedTurns.length - 1;
  if (!stickToBottom && chatBottomDistance() > 1) {
    const threshold = els.chat.getBoundingClientRect().top + Math.min(150, els.chat.clientHeight * 0.28);
    index = turnAtHeight(threshold);
  }
  setActiveTurn(mountedTurns[index].id, options);
}

function scheduleActiveTurnUpdate(options = {}) {
  if ((mountedTurns.length < 2 && !turnNavOpen) || turnNavScrollFrame) return;
  turnNavScrollFrame = requestAnimationFrame(() => {
    turnNavScrollFrame = 0;
    updateActiveTurnFromScroll({ reveal: !!options.revealActive });
  });
}

function jumpToTurn(blockId) {
  const index = state.blocks.findIndex((block) => block.kind === "user" && block.id === blockId);
  if (index < 0) return false;
  const block = state.blocks[index];
  if (!block.el?.isConnected && state.renderStart > index) insertEarlierBlocks(index);
  if (!block.el?.isConnected) return false;
  cancelReadingRestore();
  releaseBottomStick();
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

function closeTurnNavigator() {
  setTurnNavigatorOpen(false);
  els.chatTurnNavToggle.focus({ preventScroll: true });
}

function selectTurn(event) {
  const button = event.target.closest("button[data-turn-target]");
  if (button && jumpToTurn(button.dataset.turnTarget) && turnNavOpen) closeTurnNavigator();
}

els.chatTurnNavToggle.addEventListener("click", () => setTurnNavigatorOpen(!turnNavOpen));
els.chatTurnNavClose.addEventListener("click", closeTurnNavigator);
els.chatTurnNavList.addEventListener("click", selectTurn);
els.chatTurnRail.addEventListener("click", selectTurn);
els.chatTurnQuery.addEventListener("input", () => {
  renderTurnList();
  els.chatTurnNavList.scrollTop = 0;
});
els.chatTurnNav.addEventListener("keydown", event => {
  if (PiPlatform.isImeKey(event)) return;
  const list = els.chatTurnNavList;
  const search = event.target === els.chatTurnQuery;
  if (search && event.key === "Enter") {
    event.preventDefault();
    list.firstElementChild?.click();
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const down = event.key === "ArrowDown";
    const target = search ? (down ? list.firstElementChild : list.lastElementChild)
      : (down ? event.target.nextElementSibling : event.target.previousElementSibling);
    event.preventDefault();
    (target || els.chatTurnQuery).focus();
  }
});
document.addEventListener("pointerdown", event => {
  if (turnNavOpen && !els.chatTurnNav.contains(event.target) && !els.chatTurnNavToggle.contains(event.target)) {
    setTurnNavigatorOpen(false);
  }
});
Shortcuts.register({
  keys: "Ctrl+Shift+H", group: "会话与导航", desc: "查找本会话的提问",
  when: event => !!els.chatTurnNavToggle.getClientRects().length && !Shortcuts.dialogOpen() &&
    !Shortcuts.inTerminalWorkspace(event) && !PiPlatform.isImeKey(event),
  run: () => setTurnNavigatorOpen(true),
});
els.chatTurnNavOlder.addEventListener("click", async () => {
  if (state.history.loading) return;
  els.chatTurnNavOlder.disabled = true;
  els.chatTurnNav.setAttribute("aria-busy", "true");
  try {
    await loadEarlierHistoryPage();
  } catch (error) {
    toast(`加载更早消息失败：${errorText(error)}`, "error");
  } finally {
    els.chatTurnNavOlder.disabled = false;
    els.chatTurnNav.removeAttribute("aria-busy");
  }
});
els.chat.addEventListener("scroll", scheduleActiveTurnUpdate, { passive: true });
window.addEventListener("resize", scheduleActiveTurnUpdate);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !turnNavOpen || PiPlatform.isImeKey(event)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closeTurnNavigator();
});
