"use strict";

// ---------------------------------------------------------------------------
// 侧边栏：折叠 / 展开 + 自定义宽度拖拽
// ---------------------------------------------------------------------------

const SIDEBAR_DEFAULT_W = 280;
const SIDEBAR_MIN_W = 200;
const SIDEBAR_MAX_W = 480;
const SIDEBAR_SNAP_COLLAPSE = 140; // 拖到该宽度以下松手 → 自动折叠
const SIDEBAR_COLLAPSED_W = 56;
const SIDEBAR_DRAG_THRESHOLD = 3;

let sidebarTransitionCleanup = null;

// 高采样鼠标在同一帧可产生多次 pointermove。松手前提交最后的位置，不留跨拖拽的过期回调。
function frameResizeHandler(apply) {
  let frame = 0, latest;
  const run = () => {
    frame = 0;
    apply(latest);
  };
  const move = event => {
    latest = event;
    if (!frame) frame = requestAnimationFrame(run);
  };
  move.flush = () => {
    if (!frame) return;
    cancelAnimationFrame(frame);
    run();
  };
  return move;
}

function notifyLayoutResizeCommit(source) {
  window.dispatchEvent(new CustomEvent("pi:layout-resize-commit", { detail: { source } }));
}

function parseMaxDurationMs(raw) {
  let maxMs = 0;
  for (const part of String(raw || "").split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.endsWith("ms")) maxMs = Math.max(maxMs, parseFloat(token) || 0);
    else if (token.endsWith("s")) maxMs = Math.max(maxMs, (parseFloat(token) || 0) * 1000);
  }
  return maxMs;
}

function trackSidebarWidthTransition(source) {
  if (sidebarTransitionCleanup) {
    sidebarTransitionCleanup();
    sidebarTransitionCleanup = null;
  }
  const durationMs = els.sidebar.classList.contains("no-anim")
    ? 0
    : parseMaxDurationMs(getComputedStyle(els.sidebar).transitionDuration);
  if (durationMs <= 16) {
    notifyLayoutResizeCommit(source);
    return;
  }
  els.sidebar.classList.add("sidebar-transitioning");
  let timer = 0;
  const cleanup = () => {
    els.sidebar.removeEventListener("transitionend", onEnd);
    els.sidebar.removeEventListener("transitioncancel", onEnd);
    clearTimeout(timer);
    timer = 0;
    els.sidebar.classList.remove("sidebar-transitioning");
  };
  const onEnd = (ev) => {
    if (ev && (ev.target !== els.sidebar || ev.propertyName !== "width")) return;
    cleanup();
    if (sidebarTransitionCleanup === cleanup) sidebarTransitionCleanup = null;
    notifyLayoutResizeCommit(source);
  };
  sidebarTransitionCleanup = cleanup;
  els.sidebar.addEventListener("transitionend", onEnd);
  els.sidebar.addEventListener("transitioncancel", onEnd);
  timer = setTimeout(() => onEnd(null), Math.ceil(durationMs) + 60);
}

function applySidebarWidth(w, save) {
  const width = Math.round(Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, w)));
  const px = width + "px";
  if (els.sidebar.style.width !== px) els.sidebar.style.width = px;
  // 标题栏品牌区与侧栏对齐；仅值真正变化时写入，避免无意义触发 documentElement[style] MutationObserver
  if (document.documentElement.style.getPropertyValue("--sidebar-w") !== px) {
    document.documentElement.style.setProperty("--sidebar-w", px);
  }
  if (save) {
    try { localStorage.setItem("piDesktop.sidebarWidth", String(width)); } catch (e) { /* ignore */ }
  }
}

function setSidebarCollapsed(collapsed, save = true) {
  if (!collapsed && window.innerWidth <= 1050 && state.inspectorOpen) {
    setSessionInspectorOpen(false);
  }
  const changed = els.sidebar.classList.contains("collapsed") !== collapsed;
  if (collapsed && els.btnCustomizeTools?.classList.contains("open")) closeAllPopovers();
  state.sidebarCollapsed = collapsed;
  els.sidebar.classList.toggle("collapsed", collapsed);
  els.btnSidebar.classList.toggle("active", collapsed);
  els.btnSidebar.setAttribute("aria-expanded", String(!collapsed));
  els.btnSidebar.setAttribute("aria-label", collapsed ? "展开侧边栏" : "收起侧边栏");
  PiTooltip.setText(els.btnSidebar, collapsed ? "展开侧边栏（Ctrl+B）" : "收起侧边栏（Ctrl+B）");
  if (save) {
    try { localStorage.setItem("piDesktop.sidebarCollapsed", collapsed ? "1" : "0"); } catch (e) { /* ignore */ }
  }
  if (changed && !document.body.classList.contains("col-resizing")) {
    trackSidebarWidthTransition("sidebar-toggle");
  }
}

(function initSidebar() {
  let savedW = SIDEBAR_DEFAULT_W;
  let collapsed = false;
  try {
    savedW = parseInt(localStorage.getItem("piDesktop.sidebarWidth"), 10) || SIDEBAR_DEFAULT_W;
    const savedCollapsed = localStorage.getItem("piDesktop.sidebarCollapsed");
    collapsed = savedCollapsed == null ? window.innerWidth <= 980 : savedCollapsed === "1";
  } catch (e) { /* ignore */ }
  if (window.innerWidth <= 1050 && state.inspectorOpen) collapsed = true;
  els.sidebar.classList.add("no-anim"); // 初始化时跳过过渡动画
  applySidebarWidth(savedW, false);
  setSidebarCollapsed(collapsed, false);
  requestAnimationFrame(() => requestAnimationFrame(() => els.sidebar.classList.remove("no-anim")));
})();

els.btnSidebar.addEventListener("click", () => setSidebarCollapsed(!state.sidebarCollapsed));

/** 工具组的折叠状态与入口的显隐、排序分别保存。 */
(function initSidebarTools() {
  const collapseKey = "piDesktop.sidebarToolsCollapsed";
  const toolsKey = "piDesktop.sidebarTools";
  const nav = document.querySelector(".sidebar-nav");
  const toggle = document.getElementById("btn-sidebar-tools");
  const trigger = els.btnCustomizeTools;
  const popover = els.sidebarToolsPopover;
  const setCollapsed = (collapsed) => {
    nav.classList.toggle("tools-collapsed", collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
  };
  let collapsed = true;
  let saved;
  try {
    collapsed = localStorage.getItem(collapseKey) !== "0";
    saved = JSON.parse(localStorage.getItem(toolsKey));
  } catch { /* 配置不可用时采用默认布局 */ }
  setCollapsed(collapsed);
  toggle.addEventListener("click", (event) => {
    if (nav.classList.contains("tools-empty")) {
      event.stopPropagation();
      trigger.click();
      return;
    }
    const next = !nav.classList.contains("tools-collapsed");
    setCollapsed(next);
    try { localStorage.setItem(collapseKey, next ? "1" : "0"); } catch { /* ignore */ }
  });
  if (!trigger || !popover) return;

  const hint = toggle.querySelector(".sidebar-tools-hint");
  const list = popover.querySelector(".sidebar-tools-list");
  const template = popover.querySelector("template");
  const tools = new Map();
  for (const button of nav.querySelectorAll("[data-nav-view]")) {
    const id = button.dataset.navView;
    const label = button.querySelector(".sidebar-label").textContent.trim();
    const row = template.content.firstElementChild.cloneNode(true);
    row.dataset.tool = id;
    row.querySelector("span").textContent = label;
    const input = row.querySelector("input");
    const up = row.querySelector('[data-move="up"]');
    const down = row.querySelector('[data-move="down"]');
    up.setAttribute("aria-label", "上移 " + label);
    down.setAttribute("aria-label", "下移 " + label);
    tools.set(id, { button, label, row, input, up, down, defaultVisible: !button.hidden });
  }

  // 保留原导航节点及其选中状态，DOM 顺序同时决定显示顺序与 Tab 顺序。
  function apply(save = true) {
    const visible = [];
    const prefs = [];
    let previous = nav.querySelector(".sidebar-tools-head");
    for (const row of list.children) {
      const id = row.dataset.tool;
      const { button, label, input, up, down } = tools.get(id);
      up.disabled = !row.previousElementSibling;
      down.disabled = !row.nextElementSibling;
      button.hidden = !input.checked;
      if (previous.nextElementSibling !== button) previous.after(button);
      previous = button;
      if (input.checked) visible.push(label);
      prefs.push({ id, visible: input.checked });
    }
    nav.classList.toggle("tools-empty", visible.length === 0);
    hint.textContent = visible.length
      ? visible.slice(0, 3).join(" · ") + (visible.length > 3 ? " …" : "")
      : "选择要显示的工具";
    if (save) {
      try { localStorage.setItem(toolsKey, JSON.stringify(prefs)); }
      catch { toast("无法保存工具布局，本次更改仅在当前窗口生效", "info"); }
    }
  }

  function restore(prefs, save) {
    // 忽略过期与重复的 ID，新工具沿用 HTML 中的默认显隐。
    const remaining = new Map(tools);
    for (const entry of Array.isArray(prefs) ? prefs : []) {
      const tool = remaining.get(entry?.id);
      if (!tool || typeof entry.visible !== "boolean") continue;
      remaining.delete(entry.id);
      tool.input.checked = entry.visible;
      list.append(tool.row);
    }
    for (const tool of remaining.values()) {
      tool.input.checked = tool.defaultVisible;
      list.append(tool.row);
    }
    apply(save);
  }
  restore(saved, false);
  trigger.addEventListener("click", () => {
    togglePopover(popover, trigger);
    if (trigger.classList.contains("open")) list.querySelector("input")?.focus();
  });
  trigger.parentElement.addEventListener("focusout", (event) => {
    if (trigger.classList.contains("open") && event.relatedTarget && !trigger.parentElement.contains(event.relatedTarget)) {
      closeAllPopovers();
    }
  });
  popover.querySelector("[data-reset]").addEventListener("click", () => restore(null, true));
  list.addEventListener("change", () => apply());
  list.addEventListener("click", (event) => {
    const move = event.target.closest("[data-move]");
    if (!move || move.disabled) return;
    const row = move.closest("[data-tool]");
    if (move.dataset.move === "up") row.previousElementSibling.before(row);
    else row.nextElementSibling.after(row);
    apply();
    (move.disabled ? row.querySelector("input") : move).focus();
  });

  let dragging = null;
  function clearDropMark() {
    list.querySelector(".drop-before, .drop-after")?.classList.remove("drop-before", "drop-after");
  }
  list.addEventListener("dragstart", (event) => {
    dragging = event.target.closest("[data-tool]");
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-pi-sidebar-tool", dragging.dataset.tool);
    dragging.classList.add("dragging");
  });
  list.addEventListener("dragover", (event) => {
    if (!dragging) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    clearDropMark();
    const row = event.target.closest("[data-tool]");
    if (!row || row === dragging) return;
    const rect = row.getBoundingClientRect();
    row.classList.add(event.clientY < rect.top + rect.height / 2 ? "drop-before" : "drop-after");
  });
  list.addEventListener("dragleave", (event) => {
    if (!list.contains(event.relatedTarget)) clearDropMark();
  });
  list.addEventListener("drop", (event) => {
    if (!dragging) return;
    event.preventDefault();
    const row = list.querySelector(".drop-before, .drop-after");
    if (!row) return;
    list.insertBefore(dragging, row.classList.contains("drop-before") ? row : row.nextElementSibling);
    apply();
  });
  list.addEventListener("dragend", () => {
    clearDropMark();
    dragging?.classList.remove("dragging");
    dragging = null;
  });
})();

// 拖拽手柄：pointer capture 保证拖出窗口也不丢事件；仅超过拖拽阈值才改宽，单击边框不触发无意义重排
els.sidebarResizer.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const startX = e.clientX;
  const resizer = els.sidebarResizer;
  const wasCollapsed = !!state.sidebarCollapsed;
  const startW = wasCollapsed ? SIDEBAR_COLLAPSED_W : els.sidebar.getBoundingClientRect().width;
  let moved = false;
  let expandedDuringDrag = false;
  els.sidebar.classList.add("no-anim"); // 先禁用过渡，避免拖拽中产生 CSS 宽度补间
  resizer.setPointerCapture(e.pointerId);
  resizer.classList.add("dragging");
  document.body.classList.add("col-resizing");

  const onMove = frameResizeHandler((ev) => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) < SIDEBAR_DRAG_THRESHOLD) return;
    if (wasCollapsed && !expandedDuringDrag && dx <= 0) return;
    moved = true;
    if (wasCollapsed && !expandedDuringDrag) {
      expandedDuringDrag = true;
      setSidebarCollapsed(false, false);
    }
    applySidebarWidth(startW + dx, false);
  });
  const onUp = (ev) => {
    onMove.flush();
    resizer.removeEventListener("pointermove", onMove);
    resizer.removeEventListener("pointerup", onUp);
    resizer.removeEventListener("pointercancel", onUp);
    resizer.classList.remove("dragging");
    if (moved) {
      const w = startW + ev.clientX - startX;
      if (w < SIDEBAR_SNAP_COLLAPSE) setSidebarCollapsed(true);
      else {
        if (state.sidebarCollapsed) setSidebarCollapsed(false);
        applySidebarWidth(w, true);
      }
    }
    document.body.classList.remove("col-resizing");
    // 下一帧再恢复过渡类，避免松手吸附折叠瞬间触发宽度动画
    requestAnimationFrame(() => els.sidebar.classList.remove("no-anim"));
    if (moved) notifyLayoutResizeCommit("sidebar-resizer");
  };
  resizer.addEventListener("pointermove", onMove);
  resizer.addEventListener("pointerup", onUp);
  resizer.addEventListener("pointercancel", onUp);
});

// 双击手柄恢复默认宽度
els.sidebarResizer.addEventListener("dblclick", () => {
  setSidebarCollapsed(false);
  applySidebarWidth(SIDEBAR_DEFAULT_W, true);
  notifyLayoutResizeCommit("sidebar-resizer");
});

PiResizer.bind(els.sidebarResizer, {
  axis: "x",
  label: "调整侧边栏宽度",
  value: () => els.sidebar.getBoundingClientRect().width,
  onStep: (delta) => {
    applySidebarWidth(els.sidebar.getBoundingClientRect().width + delta, true);
    notifyLayoutResizeCommit("sidebar-resizer");
  },
  onReset: () => {
    setSidebarCollapsed(false);
    applySidebarWidth(SIDEBAR_DEFAULT_W, true);
    notifyLayoutResizeCommit("sidebar-resizer");
  },
});

// --- 快捷键速查面板（Ctrl+/） --------------------------------------------------

// 输入框、终端、预览栏里的按键没有统一的全局处理器，说明仍写在这里；全局快捷键来自 Shortcuts 注册表。
const LOCAL_SHORTCUT_GROUPS = [
  {
    label: "会话与导航",
    items: [["Ctrl+W", "关闭当前文件预览标签（预览栏聚焦时）"]],
  },
  {
    label: "输入",
    items: [
      ["Enter", "发送（繁忙时按设置排队或插话）"],
      ["Ctrl+Enter", "繁忙时切换为另一种发送方式（排队 / 插话）"],
      ["Shift+Enter", "换行"],
      ["↑ / ↓", "召回已发送的消息（光标在开头）"],
      ["/", "斜杠命令（skills / 模板）"],
      ["@", "引用文件 / 会话 / 项目 / skill"],
      ["Ctrl+V", "粘贴截图 / 文件"],
    ],
  },
  {
    label: "运行与终端",
    items: [
      ["Esc", "中断当前回复 / 关闭弹窗"],
      ["Ctrl+Shift+Space", "终端内手动呼出命令补全"],
    ],
  },
];
const SHORTCUT_GROUP_ORDER = ["会话与导航", "输入", "运行与终端", "界面"];

/** 全局快捷键（注册表） + 局部按键说明，按固定组序合并。 */
function shortcutGroups() {
  const merged = Shortcuts.groups().map((group) => ({ label: group.label, items: [...group.items] }));
  for (const group of LOCAL_SHORTCUT_GROUPS) {
    const target = merged.find((item) => item.label === group.label);
    if (target) target.items.push(...group.items);
    else merged.push({ label: group.label, items: [...group.items] });
  }
  return merged.sort((a, b) => SHORTCUT_GROUP_ORDER.indexOf(a.label) - SHORTCUT_GROUP_ORDER.indexOf(b.label));
}

let shortcutsPreviousFocus = null;

function renderShortcutsDialog() {
  els.shortcutsModal.innerHTML =
    '<div class="ui-dialog-row-head"><h3>快捷键</h3><button class="ui-dialog-close" type="button" data-shortcuts-close aria-label="关闭"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
    shortcutGroups().map((group) =>
      `<div class="shortcuts-group"><div class="shortcuts-group-label">${group.label}</div>` +
      group.items.map(([keys, desc]) =>
        `<div class="shortcuts-row"><span class="shortcuts-desc">${desc}</span><span class="shortcuts-keys">${PiPlatform.shortcutKeys(keys).map((k) => `<kbd>${k}</kbd>`).join(PiPlatform.isMac ? "" : "<i>+</i>")}</span></div>`
      ).join("") + "</div>"
    ).join("");
  els.shortcutsModal.querySelector("[data-shortcuts-close]").addEventListener("click", closeShortcutsDialog);
}

function openShortcutsDialog() {
  shortcutsPreviousFocus = document.activeElement;
  renderShortcutsDialog();
  els.shortcutsOverlay.classList.remove("hidden");
}

function closeShortcutsDialog() {
  els.shortcutsOverlay.classList.add("hidden");
  if (shortcutsPreviousFocus && document.contains(shortcutsPreviousFocus)) shortcutsPreviousFocus.focus();
  shortcutsPreviousFocus = null;
}

els.shortcutsOverlay.addEventListener("click", (e) => {
  if (e.target === els.shortcutsOverlay) closeShortcutsDialog();
});

Shortcuts.register({
  keys: "Ctrl+/",
  group: "运行与终端",
  desc: "打开本面板",
  run: () => {
    if (els.shortcutsOverlay.classList.contains("hidden")) openShortcutsDialog();
    else closeShortcutsDialog();
  },
});

function closeTopModalOnEscape(e) {
  if (e.defaultPrevented) return;
  // 顶层应用确认弹窗 / 扩展弹窗由各自处理，绝不穿透关闭底层窗口
  if (!els.appModalOverlay.classList.contains("hidden") || !els.modalOverlay.classList.contains("hidden")) return;
  if (typeof openPopoverEl !== "undefined" && openPopoverEl) {
    e.preventDefault();
    e.stopPropagation();
    closeAllPopovers({ restoreFocus: true });
    return;
  }
  const closers = [
    [els.shortcutsOverlay, closeShortcutsDialog],
    [els.updateOverlay, () => typeof closeUpdateDialog === "function" && closeUpdateDialog()],
    [els.aboutOverlay, () => typeof closeAboutDialog === "function" && closeAboutDialog()],
    [els.remoteControlOverlay, () => typeof closeRemoteControl === "function" && closeRemoteControl()],
    [els.appearanceOverlay, () => typeof closeAppearanceManager === "function" && closeAppearanceManager()],
    [els.sessionManagerOverlay, () => typeof closeSessionManager === "function" && closeSessionManager()],
    [els.providersOverlay, () => typeof closeProviderManager === "function" && closeProviderManager()],
    [els.extensionsOverlay, () => typeof closeExtensionManager === "function" && closeExtensionManager()],
  ];
  for (const [overlay, close] of closers) {
    if (overlay && !overlay.classList.contains("hidden")) {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
  }
  closeAllPopovers();
}

Shortcuts.register({
  keys: "Ctrl+N",
  group: "会话与导航",
  desc: "在当前项目新建会话",
  run: () => (els.btnNewChat || els.btnNewSession).click(),
});

Shortcuts.register({
  keys: "Ctrl+B",
  group: "会话与导航",
  desc: "折叠 / 展开侧边栏",
  run: () => setSidebarCollapsed(!state.sidebarCollapsed),
});

Shortcuts.register({
  keys: "Ctrl+F",
  group: "会话与导航",
  desc: "会话内查找（空会话时搜索会话）",
  when: (event) => !Shortcuts.inTerminalWorkspace(event),
  run: () => {
    const dbHandled =
      window.DbPanel && typeof window.DbPanel.focusSearch === "function" && window.DbPanel.focusSearch();
    if (dbHandled) return;
    // 有会话内容时优先会话内查找；空会话退回侧边栏会话搜索
    if (window.ChatFind && state.activeMsgCount > 0) window.ChatFind.open();
    else focusSessionSearch();
  },
});

Shortcuts.register({
  keys: "Ctrl+Shift+F",
  group: "会话与导航",
  desc: "搜索会话列表",
  run: () => focusSessionSearch(),
});

Shortcuts.register({
  keys: "Ctrl+G",
  group: "会话与导航",
  desc: "Git 管理",
  when: (event) => !Shortcuts.inTerminalWorkspace(event),
  run: () => {
    if (window.WorkspaceTabs) WorkspaceTabs.togglePanel("git");
    else if (window.GitPanel) window.GitPanel.isOpen() ? window.GitPanel.close() : window.GitPanel.open();
  },
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || isImeKey(e)) return;
  closeTopModalOnEscape(e);
  if (e.defaultPrevented || e.repeat || Shortcuts.dialogOpen() || !(state.isStreaming || state.request?.status === "sending")) return;
  if (e.target !== els.input && !els.input.contains(e.target) &&
      e.target.closest?.("input, textarea, select, [contenteditable=true], .xterm, .cm-editor, [role=menu], [role=dialog]")) return;
  if (!els.chat.getClientRects().length || Shortcuts.inTerminalWorkspace(e)) return;
  e.preventDefault();
  abortCurrentRun();
});

// ---------------------------------------------------------------------------
// Chat file references stay as inert inline code until the main process confirms
// one exact on-disk target. Missing or ambiguous references never get click behavior.
// ---------------------------------------------------------------------------

const FILE_REF_CACHE_LIMIT = 512;
const filePathCache = new PiMemoryCache.LruCache(FILE_REF_CACHE_LIMIT);
const unresolvedFileRefs = new PiMemoryCache.LruCache(FILE_REF_CACHE_LIMIT);
const FILE_MISS_TTL = 8000; // Missing results are short-lived because a file may be created later.

function setFileRefContext(ref, context) {
  ref.__fileContext = context || "";
  ref.__fileContextKey = PiMemoryCache.textFingerprint(ref.__fileContext);
}

function fileRefCacheKey(cwd, raw, contextKey) {
  return cwd + "\n" + raw + "\n" + contextKey;
}

function replaceFileRefElement(ref, tagName) {
  if (ref.tagName.toLowerCase() === tagName) return ref;
  const replacement = document.createElement(tagName);
  replacement.className = tagName === "button" ? "file-chip" : "file-ref-candidate";
  if (tagName === "button") replacement.type = "button";
  replacement.setAttribute("data-file-path", ref.getAttribute("data-file-path") || "");
  replacement.__fileContext = ref.__fileContext || "";
  replacement.__fileContextKey = ref.__fileContextKey || PiMemoryCache.textFingerprint(replacement.__fileContext);
  while (ref.firstChild) replacement.appendChild(ref.firstChild);
  ref.replaceWith(replacement);
  return replacement;
}

function applyFileRefInfo(ref, info) {
  unresolvedFileRefs.delete(ref);
  if (info.exists) {
    const chip = replaceFileRefElement(ref, "button");
    unresolvedFileRefs.delete(chip);
    chip.dataset.resolved = info.resolved || "";
    if (info.line) chip.dataset.line = String(info.line);
    const label = chip.querySelector(".file-chip-name");
    const raw = chip.dataset.filePath;
    if (label && label.textContent === raw && !chip.closest("pre") && /^(?:[a-z]:[\\/]|\/|file:\/\/)/i.test(raw)) {
      label.textContent = baseName(info.resolved) + (info.line ? `:${info.line}` : "");
    }
    chip.classList.toggle("file-chip--dir", !!info.isDir);
    const icon = chip.querySelector("svg");
    if (icon && info.isDir) {
      icon.innerHTML = '<path d="M1.4 4a1.6 1.6 0 0 1 1.6-1.6h3l1.6 1.7H13A1.6 1.6 0 0 1 14.6 5.7v6A1.6 1.6 0 0 1 13 13.3H3a1.6 1.6 0 0 1-1.6-1.6zM1.4 6.4h13.2"/>';
    } else if (icon && /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i.test(info.resolved)) {
      icon.innerHTML = '<rect x="1.6" y="1.6" width="12.8" height="12.8" rx="2.6"/><circle cx="10.6" cy="5.4" r="1.3"/><path d="m2 10.2 2.6-2.6a1.5 1.5 0 0 1 2.1 0l6.2 6.2"/>';
    }
    const location = info.line ? (raw.match(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/i)?.[0] || `:${info.line}`) : "";
    PiTooltip.setText(chip, (info.resolved || raw) + location);
    chip.setAttribute("aria-description", info.isDir ? "点击打开，右键查看更多操作" :
      PiPlatform.shortcutText("点击在侧栏预览，Ctrl+点击用默认应用打开，右键可引用到下一条消息"));
    chip.setAttribute("aria-label", `打开${info.isDir ? "文件夹" : "文件"}：${chip.textContent || info.resolved || ""}`);
    return chip;
  }
  const candidate = replaceFileRefElement(ref, "code");
  candidate.removeAttribute("title");
  PiTooltip.setText(candidate, (candidate.dataset.filePath || "") + (info.ambiguous ? "\n路径对应多个文件" : "\n未找到文件"));
  delete candidate.dataset.resolved;
  unresolvedFileRefs.set(candidate, true);
  return candidate;
}

function resolveFileRefs(refs, { recheck = false, sourceText } = {}) {
  if (!refs || !refs.length) return;
  const cwd = state.cwd || "";
  const pending = [];
  const sourceKey = typeof sourceText === "string" ? PiMemoryCache.textFingerprint(sourceText) : null;
  refs.forEach((ref) => {
    if (typeof sourceText === "string") {
      ref.__fileContext = sourceText;
      ref.__fileContextKey = sourceKey;
    }
    const raw = ref.getAttribute("data-file-path");
    const context = ref.__fileContext || "";
    const contextKey = ref.__fileContextKey || PiMemoryCache.textFingerprint(context);
    ref.__fileContextKey = contextKey;
    const key = fileRefCacheKey(cwd, raw, contextKey);
    const hit = filePathCache.get(key);
    if (hit && !recheck && (hit.exists || Date.now() - hit.t < FILE_MISS_TTL)) {
      applyFileRefInfo(ref, hit);
      return;
    }
    pending.push({ ref, raw, context, key });
  });
  if (!pending.length) return;
  api
    .resolvePaths(
      pending.map((item) => ({ path: item.raw, context: item.context })),
      cwd
    )
    .then((results) => {
      if (!Array.isArray(results)) return;
      const now = Date.now();
      pending.forEach(({ ref, key }, index) => {
        const result = results[index];
        if (!result) return;
        const info = {
          t: now,
          exists: !!result.exists,
          resolved: result.resolved,
          isDir: !!result.isDir,
          line: result.line,
          ambiguous: result.ambiguous,
        };
        filePathCache.set(key, info);
        if (ref.isConnected) applyFileRefInfo(ref, info);
      });
    })
    .catch(() => {});
}

function processFileChips(root, options = {}) {
  if (!root || !root.querySelectorAll) return;
  const refs = [...root.querySelectorAll("[data-file-path].file-ref-candidate, .file-chip[data-file-path]")];
  resolveFileRefs(refs, options);
}

function recheckUnresolvedFileChips() {
  const refs = [];
  for (const ref of unresolvedFileRefs.keys()) {
    if (ref.isConnected) refs.push(ref);
    else unresolvedFileRefs.delete(ref);
  }
  resolveFileRefs(refs, { recheck: true });
}
