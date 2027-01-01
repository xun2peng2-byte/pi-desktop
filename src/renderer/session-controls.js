"use strict";

// ---------------------------------------------------------------------------
// 会话控制：模型（按供应商分组）与思考强度选择器、顶栏「更多」菜单
// ---------------------------------------------------------------------------

const LEVEL_LABELS = { default: "默认", off: "关闭", auto: "自动", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大", ultra: "超高", persistent: "持续" };
const LEVEL_DESCS = {
  off: "不思考，直接回答",
  minimal: "极少量推理",
  low: "适合简单任务",
  medium: "速度与质量平衡",
  high: "适合复杂任务",
  xhigh: "更深入的推理",
  max: "最深的推理强度",
  ultra: "超高推理强度",
  persistent: "持续模式，适合长时间任务",
};

let openPopoverEl = null;
let openPopoverTrigger = null;
let pendingPickerMode = null;
let kernelProbe = null;

function closeAllPopovers({ restoreFocus = false } = {}) {
  const trigger = openPopoverTrigger;
  for (const pop of [els.modelPopover, els.themePopover, els.projectSwitcher, els.sidebarToolsPopover].filter(Boolean)) {
    pop.classList.add("hidden");
  }
  for (const btn of [els.modelPicker, els.btnTheme, els.sessionProjectPicker, els.btnCustomizeTools].filter(Boolean)) {
    btn.classList.remove("open");
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "false");
  }
  if (window.AcpOrchestrator && typeof AcpOrchestrator.closeSubview === "function") {
    AcpOrchestrator.closeSubview();
  }
  if (window.UiMenu) {
    UiMenu.close(els.topbarMoreMenu);
    UiMenu.close(els.composeAddMenu);
    UiMenu.close(els.permissionMenu);
    UiMenu.close(document.getElementById("acp-mode-menu"));
  }
  openPopoverEl = null;
  openPopoverTrigger = null;
  pendingPickerMode = null;
  kernelProbe = null;
  if (restoreFocus) trigger?.focus();
}

function togglePopover(pop, btn) {
  const willOpen = pop.classList.contains("hidden");
  closeAllPopovers();
  if (willOpen) {
    pop.classList.remove("hidden");
    btn.classList.add("open");
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "true");
    openPopoverEl = pop;
    openPopoverTrigger = btn;
    const search = pop.querySelector(".picker-search");
    search?.focus();
  }
}

document.addEventListener("click", (e) => {
  if (openPopoverEl && !e.target.closest(".picker-anchor") && !e.target.closest(".theme-anchor") && !e.target.closest(".global-theme-popover")) {
    closeAllPopovers();
  }
});

function currentModelKey() {
  const m = state.session && state.session.model;
  return m ? `${m.provider}/${m.id}` : "";
}

function currentProviderId() {
  const model = state.session && state.session.model;
  return model && model.provider ? model.provider : (state.models[0] && state.models[0].provider) || "";
}

const BUILTIN_PROVIDER_NAMES = {
  "pi-chatgpt": "ChatGPT · 订阅",
  "codex-app-server": "ChatGPT · Codex",
  "antigravity-acp": "Google Antigravity",
  "google-ai-ultra": "Google AI Ultra",
};

const CHAT_KERNEL_LABELS = { auto: "自动", pi: "Pi", codex: "Codex", "antigravity-acp": "Google" };

function modelKernel(model) {
  if (model?.provider === "codex-app-server") return "codex";
  if (model?.provider === "antigravity-acp") return "antigravity-acp";
  return "pi";
}

function activeKernel() {
  return state.session?.backend || modelKernel(state.session?.model);
}

function kernelModels(mode) {
  if (mode !== "auto") return state.models.filter(model => modelKernel(model) === mode);
  // Both subscription logins can offer the same model. In automatic mode
  // show its actual destination once. Pi's own catalog remains selectable.
  const native = new Set(state.models.map(model => model.provider + "/" + model.id));
  return state.models.filter(model => {
    if (model.provider === "pi-chatgpt" && state.kernels?.codex?.sameAccount) return !native.has("codex-app-server/" + model.id);
    if (model.provider === "google-ai-ultra") return !native.has("antigravity-acp/" + model.id);
    return true;
  });
}

function kernelPickerHtml() {
  const mode = pendingPickerMode || state.kernels?.mode || "auto";
  const current = CHAT_KERNEL_LABELS[activeKernel()];
  const labels = {
    auto: "按登录来源匹配，API 模型使用 Pi",
    pi: "使用 Pi 的订阅和 API 模型",
    codex: "使用本机 Codex CLI 的 ChatGPT 账号",
    "antigravity-acp": "使用本机 Google Antigravity 账号",
  };
  const buttons = Object.entries(CHAT_KERNEL_LABELS).map(([id, label]) =>
    `<button type="button" data-kernel="${id}" aria-pressed="${mode === id}" data-tip="${labels[id]}">${label}</button>`).join("");
  let hint = mode === "auto" ? "按登录来源自动选择" : "已固定为 " + CHAT_KERNEL_LABELS[mode];
  if (state.activeMsgCount && mode !== "auto" && mode !== activeKernel()) hint = "历史会话保留原内核";
  const model = state.session?.model;
  if (mode === "auto" && activeKernel() === "pi" && model?.provider === "pi-chatgpt") {
    const status = state.kernels?.codex;
    hint = status?.sameAccount && state.models.some(m => m.provider === "codex-app-server" && m.id === model.id)
      ? "选「自动」可用 Codex 新开会话" : status?.connected && !status.sameAccount ? "Codex 账号不同，使用 Pi" : "Codex 暂不可用，使用 Pi";
  }
  if (mode === "auto" && activeKernel() === "pi" && model?.provider === "google-ai-ultra") {
    hint = state.models.some(m => m.provider === "antigravity-acp" && m.id === model.id)
      ? "选「自动」可用 Google 新开会话" : "Google 内核无匹配模型，使用 Pi";
  }
  if (pendingPickerMode) hint = "请选择要使用的模型";
  if (kernelProbe) hint = `正在读取 ${CHAT_KERNEL_LABELS[kernelProbe.mode]} 模型…`;
  return '<div class="kernel-picker"><div class="kernel-picker-heading"><strong>会话内核</strong>' +
    '<span role="status">' + escapeHtml(hint) + ' · ' + escapeHtml(current) + '</span></div>' +
    '<div class="ui-seg" role="group" aria-label="会话内核">' + buttons + '</div></div>';
}

function applyCodexCatalog(status) {
  if (!status?.ok || !Array.isArray(status.models)) return;
  const { installed, connected, version, sameAccount, error } = status;
  const codex = { installed, connected, version, sameAccount, error };
  const current = state.models.filter(m => m.provider === "codex-app-server");
  if (JSON.stringify(current) === JSON.stringify(status.models) && JSON.stringify(state.kernels?.codex) === JSON.stringify(codex)) return;
  state.kernels = { ...state.kernels, codex };
  state.models = [...state.models.filter(m => m.provider !== "codex-app-server"), ...status.models];
  rebuildModelPicker();
}

async function refreshKernelCatalog(refresh = false) {
  if (typeof api.getCodexKernelStatus !== "function") return;
  const file = state.activeFile;
  const status = await api.getCodexKernelStatus(refresh).catch(() => null);
  if (state.activeFile === file) applyCodexCatalog(status);
  return status;
}

async function chooseKernelMode(mode) {
  if (state.switchingKernel || !Object.hasOwn(CHAT_KERNEL_LABELS, mode)) return;
  if (state.isStreaming || state.sendPreparing) return toast("请等本轮完成后再切换内核", "info");
  const file = state.activeFile;
  const current = state.session?.model;
  kernelProbe = null;
  if ((mode === "codex" || mode === "antigravity-acp") && !kernelModels(mode).length) {
    const probe = { mode };
    kernelProbe = probe;
    renderModelPopover();
    const result = mode === "codex" ? await refreshKernelCatalog(true)
      : await api.getAntigravityAcpStatus({ allowStale: false }).catch(() => null);
    if (kernelProbe !== probe) return;
    kernelProbe = null;
    if (file !== state.activeFile || state.isStreaming || state.sendPreparing) {
      rebuildModelPicker();
      return;
    }
    if (mode === "antigravity-acp" && result?.ok && result.connected) {
      handleEvent({ type: "__models_updated__", providerId: mode, models: result.models });
    }
  }
  const models = kernelModels(mode);
  const fromCurrent = models.find(m => m.provider === current?.provider && m.id === current?.id);
  const counterpart = activeKernel() === "codex" ? "pi-chatgpt" : "google-ai-ultra";
  const matching = models.find(m => m.id === current?.id && (mode !== "pi" || m.provider === counterpart));
  if (mode === "pi" && !fromCurrent && !matching && models.length) {
    pendingPickerMode = mode;
    renderModelPopover();
    els.modelPopover.querySelector(".picker-search")?.focus();
    return;
  }
  const target = mode === "auto" && current ? current : fromCurrent || matching || models.find(m => m.isDefault) || models[0];
  if (!target) {
    closeAllPopovers();
    toast("请先连接 " + CHAT_KERNEL_LABELS[mode] + " 可用的账号或模型", "info");
    return openProviderManager({ page: "accounts" });
  }
  return chooseModel(target.provider, target.id, { kernelMode: mode, status: "正在切换会话内核…" });
}

function providerDisplayName(provider) {
  return state.providerNames[provider] || BUILTIN_PROVIDER_NAMES[provider] || provider;
}

function providerKeyLabel(provider) {
  const meta = state.providerMeta && state.providerMeta[provider];
  return (meta && meta.keyLabel) || "";
}

// usage 记录里 "unknown" 是占位符，不作为真实供应商/模型名展示
function isUnknownIdentity(value) {
  return !value || String(value).toLowerCase() === "unknown";
}

function providerSwitchLabel(provider) {
  if (isUnknownIdentity(provider)) return "";
  const name = providerDisplayName(provider);
  const keyLabel = providerKeyLabel(provider);
  return keyLabel ? `${name} · ${keyLabel}` : name;
}

function currentThinkingLevel() {
  return state.autoThinking ? "auto" : (state.session && state.session.thinkingLevel) || "off";
}

/** 模型不支持思考时不显示推理等级行（与 pi 的 get_available_thinking_levels 一致） */
function supportsThinking() {
  return !!(state.session && state.session.model && state.session.model.reasoning);
}

function currentModelObject() {
  const key = currentModelKey();
  return (
    state.models.find((m) => `${m.provider}/${m.id}` === key) ||
    (state.session && state.session.model) ||
    null
  );
}

function currentModelLabel() {
  const current = currentModelObject();
  const label = current ? current.name || current.id : "";
  return isUnknownIdentity(label) ? "" : label;
}

function updateSessionIdentity() {
  if (!els.sessionProjectLabel) return;
  els.sessionProjectLabel.textContent = projectName(state.cwd || "");
  PiTooltip.setText(els.sessionProjectLabel, projectLocationLabel(state.cwd || ""));
  els.sessionProjectPicker.setAttribute("aria-label", `切换项目（当前：${projectName(state.cwd || "")}）`);
  const entry = findSessionByFile(state.activeFile);
  els.sessionName.placeholder = entry?.title || (state.activeMsgCount ? "未命名会话" : "新会话");
}

/** 只刷新选择器标签（轻量）；弹层 DOM 在打开时才重建 */
function updatePickerLabels() {
  updateSessionIdentity();
  window.SideChat?.sync();
  syncModelSetup();
  const modelLabel = currentModelLabel();
  const kernel = activeKernel();
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.chatKernel = kernel;
  }
  const badge = document.getElementById("model-picker-kernel");
  if (badge) {
    badge.hidden = !state.session?.model;
    badge.textContent = kernel === "antigravity-acp" ? "Antigravity" : CHAT_KERNEL_LABELS[kernel];
    badge.dataset.kernel = kernel;
  }
  const routed = state.session?.integration?.routedModel;
  const collab = window.AcpOrchestrator && typeof AcpOrchestrator.getToolbarState === "function"
    ? AcpOrchestrator.getToolbarState()
    : null;
  const collabOn = !!(collab && collab.enabled);
  const collabTarget = collabOn ? (collab.modelName || "协作中") : "";

  if (routed) {
    els.modelPickerLabel.textContent = `${modelLabel || "虚拟模型"} → ${routed.id}`;
  } else if (collabOn) {
    els.modelPickerLabel.innerHTML =
      `${escapeHtml(modelLabel || "选择模型")}` +
      '<span class="picker-collab-sep" aria-hidden="true"> → </span>' +
      `<span class="picker-collab-model">${escapeHtml(collabTarget)}</span>`;
  } else {
    els.modelPickerLabel.textContent = modelLabel || "选择模型";
  }

  els.modelPicker.classList.toggle("has-collab", collabOn);
  const running = collabOn ? (collab.running || 0) : 0;
  const collabBadge = document.getElementById("model-picker-collab-badge");
  if (collabBadge) {
    collabBadge.classList.toggle("hidden", running === 0);
    collabBadge.textContent = running > 0 ? String(running) : "";
  }

  const providerName = providerSwitchLabel(currentProviderId());
  const currentModelObj = currentModelObject();
  const modelIdText = currentModelObj && currentModelObj.id && !isUnknownIdentity(currentModelObj.id) ? currentModelObj.id : "";
  const idSuffix = modelIdText && modelIdText !== modelLabel ? ` [${modelIdText}]` : "";
  const level = currentThinkingLevel();
  const levelLabel = supportsThinking() ? LEVEL_LABELS[level] || level : "";
  els.modelPickerEffort.textContent = levelLabel;
  const currentText = [CHAT_KERNEL_LABELS[activeKernel()] + " 内核", providerName, modelLabel ? `${modelLabel}${idSuffix}` : modelIdText, levelLabel].filter(Boolean).join(" · ");
  const collabTip = collabOn
    ? ` · 协作执行：${collab.modelName || "未选择"}${running ? `（${running} 个任务运行中）` : ""}`
    : "";
  PiTooltip.setText(els.modelPicker, currentText ? `模型与推理等级（当前：${currentText}${collabTip}）` : "选择模型");
  syncEffortSegment();
  updateChatGPTFastToggle();
  updateAcpSwarmToggle();
  updateAcpModePicker();
  updateCodexPermissions();
  if (window.PlanMode) PlanMode.sync();
  if (window.Worktrees) Worktrees.refresh();
  refreshRunMetrics();
}

// --- 模型选择器：一个面板 = 搜索 + 按供应商分组的模型 + 推理等级 + 管理入口 ----------
// 顶栏不再有单独的供应商按钮：切供应商就是选它下面的模型。

const REASONING_MARK =
  '<span class="reasoning-mark" data-tip="支持思考"><svg viewBox="0 0 16 16"><path d="M8 2.2c-2.5 0-4.4 1.8-4.4 4.1 0 1.2.5 2.2 1.3 3 .5.5.8 1.2.9 1.9l.1.8h4.2l.1-.8c.1-.7.4-1.4.9-1.9.8-.8 1.3-1.8 1.3-3 0-2.3-1.9-4.1-4.4-4.1z" stroke-linejoin="round"/><path d="M6.3 13.8h3.4" stroke-linecap="round"/></svg></span>';
const MANAGE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/></svg>';

/** 按供应商分组：当前供应商排最前，其余保持配置顺序 */
function modelPickerGroups() {
  const current = currentProviderId();
  const groups = new Map();
  for (const model of kernelModels(pendingPickerMode || state.kernels?.mode || "auto")) {
    if (!groups.has(model.provider)) groups.set(model.provider, []);
    groups.get(model.provider).push(model);
  }
  return [...groups.entries()].sort((a, b) => (b[0] === current) - (a[0] === current));
}

function modelRowHtml(model, key) {
  const k = `${model.provider}/${model.id}`;
  const ctx = model.contextWindow ? fmtTokens(model.contextWindow) : "";
  const aliases = model.provider === "codex-app-server" ? "ChatGPT 订阅" : model.provider === "antigravity-acp" ? "Google AI Ultra" : "";
  const searchName = `${model.name || ""} ${model.id} ${providerSwitchLabel(model.provider)} ${model.provider} ${aliases} ${CHAT_KERNEL_LABELS[modelKernel(model)]}`.trim().toLowerCase();
  const equivalentName = value => String(value || "").trim().toLowerCase().replace(/[-_\s]+/g, "-");
  const showSubId = !!(model.name && model.id && equivalentName(model.name) !== equivalentName(model.id));
  return (
    `<button type="button" class="picker-row${k === key ? " active" : ""}" role="option" aria-selected="${k === key}" data-provider="${escapeHtml(model.provider)}" data-id="${escapeHtml(model.id)}" data-name="${escapeHtml(searchName)}">` +
    `<span class="row-main"><span class="row-title">${escapeHtml(model.name || model.id)}${model.reasoning ? REASONING_MARK : ""}</span>` +
    (showSubId ? `<span class="row-sub-id">${escapeHtml(model.id)}</span>` : "") +
    "</span>" +
    (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
    '<span class="check" aria-hidden="true">✓</span></button>'
  );
}

function effortSegmentHtml() {
  if (!supportsThinking()) return "";
  const cur = currentThinkingLevel();
  const levels = ["auto", ...state.thinkingLevels.filter((level) => level !== "auto")];
  const buttons = levels
    .map((level) => {
      const tip = level === "auto" ? "按消息复杂度自动选择思考强度" : LEVEL_DESCS[level] || level;
      return `<button type="button" data-level="${escapeHtml(level)}" aria-pressed="${level === cur}" data-tip="${escapeHtml(tip)}">${escapeHtml(LEVEL_LABELS[level] || level)}</button>`;
    })
    .join("");
  return `<div class="model-popover-effort"><div class="model-popover-caption">推理等级</div><div class="ui-seg" role="group" aria-label="推理等级">${buttons}</div></div>`;
}

function modelPopoverHtml() {
  const key = currentModelKey();
  let list = "";
  for (const [provider, models] of modelPickerGroups()) {
    list +=
      `<div class="model-group" role="group" aria-label="${escapeHtml(providerSwitchLabel(provider) || provider)}">` +
      `<div class="model-popover-caption">${escapeHtml(providerSwitchLabel(provider) || provider)}</div>` +
      models.map((model) => modelRowHtml(model, key)).join("") +
      "</div>";
  }
  const empty = list ? "没有匹配的模型" : "当前内核没有可用模型，请连接账号或切回自动";
  const collabSection = window.AcpOrchestrator && typeof AcpOrchestrator.renderModelPopoverSectionHtml === "function"
    ? AcpOrchestrator.renderModelPopoverSectionHtml()
    : "";
  return (
    kernelPickerHtml() +
    '<input class="picker-search" type="text" aria-label="搜索模型或供应商" placeholder="搜索模型或供应商…" spellcheck="false" autocomplete="off">' +
    `<div class="model-list" role="listbox" aria-label="模型">${list}` +
    `<div class="model-popover-empty" data-picker-search-empty${list ? " hidden" : ""}>${empty}</div></div>` +
    effortSegmentHtml() +
    collabSection +
    `<button type="button" class="model-popover-manage" data-act="manage">${MANAGE_ICON}<span>管理模型与供应商</span></button>`
  );
}

/** 多个关键词同时命中才显示；组里一个都不剩就把组标题一起藏起来 */
function filterModelRows(query) {
  const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  let visible = 0;
  for (const group of els.modelPopover.querySelectorAll(".model-group")) {
    let shown = 0;
    for (const row of group.querySelectorAll(".picker-row")) {
      const match = terms.every((term) => row.dataset.name.includes(term));
      row.hidden = !match;
      if (match) shown += 1;
    }
    group.hidden = !shown;
    visible += shown;
  }
  const empty = els.modelPopover.querySelector("[data-picker-search-empty]");
  if (empty) empty.hidden = visible > 0;
}

function renderModelPopover() {
  const prevView = els.modelPopover.dataset.view || "models";
  const inCollab = !!(window.AcpOrchestrator && AcpOrchestrator.isSubviewOpen());
  const nextView = inCollab ? "collab" : "models";
  const sameView = prevView === nextView;
  const prevSearch = sameView ? els.modelPopover.querySelector(".picker-search") : null;
  const query = prevSearch ? prevSearch.value : "";
  const searchFocused = !!prevSearch && document.activeElement === prevSearch;
  const selStart = searchFocused ? prevSearch.selectionStart : null;
  const selEnd = searchFocused ? prevSearch.selectionEnd : null;
  const listScroll = sameView ? (els.modelPopover.querySelector(".model-list")?.scrollTop || 0) : 0;
  const workersScroll = sameView ? (els.modelPopover.querySelector(".acp-orch-workers")?.scrollTop || 0) : 0;

  els.modelPopover.dataset.view = nextView;
  els.modelPopover.setAttribute("aria-label", inCollab ? "协作模式" : "选择模型");
  els.modelPopover.innerHTML = inCollab ? AcpOrchestrator.renderSubviewHtml() : modelPopoverHtml();

  const nextSearch = els.modelPopover.querySelector(".picker-search");
  if (nextSearch && query) {
    nextSearch.value = query;
    filterModelRows(query);
  }
  if (sameView) {
    const nextList = els.modelPopover.querySelector(".model-list");
    if (nextList && listScroll) nextList.scrollTop = listScroll;
    const nextWorkers = els.modelPopover.querySelector(".acp-orch-workers");
    if (nextWorkers && workersScroll) nextWorkers.scrollTop = workersScroll;
    if (nextSearch && searchFocused) {
      nextSearch.focus({ preventScroll: true });
      if (selStart != null && selEnd != null) {
        try { nextSearch.setSelectionRange(selStart, selEnd); } catch { /* ignore unsupported selection */ }
      }
    }
  }
  if (!els.modelPopover.classList.contains("hidden")) fitModelPopover();
}

function syncEffortSegment() {
  const cur = currentThinkingLevel();
  els.modelPopover.querySelectorAll(".ui-seg [data-level]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.level === cur));
  });
}

function pickerNavigationIndex(key, index, count) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key) || !count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (index < 0) return key === "ArrowUp" ? count - 1 : 0;
  return (index + (key === "ArrowUp" ? -1 : 1) + count) % count;
}

function visibleModelRows() {
  return [...els.modelPopover.querySelectorAll(".picker-row")].filter((row) => !row.hidden && !row.closest(".model-group[hidden]"));
}

els.modelPopover.addEventListener("input", (event) => {
  if (event.target.matches(".picker-search")) filterModelRows(event.target.value);
});

els.modelPopover.addEventListener("click", (event) => {
  event.stopPropagation();
  if (window.AcpOrchestrator && AcpOrchestrator.handlePopoverClick(event)) return;
  const kernel = event.target.closest("[data-kernel]");
  if (kernel) return chooseKernelMode(kernel.dataset.kernel);
  const row = event.target.closest(".picker-row[data-provider][data-id]");
  if (row) return chooseModel(row.dataset.provider, row.dataset.id, { kernelMode: pendingPickerMode });
  const level = event.target.closest("[data-level]");
  if (level) return chooseThinkingLevel(level.dataset.level, { keepOpen: true });
  if (event.target.closest('[data-act="manage"]')) {
    closeAllPopovers();
    openProviderManager();
  }
});

els.modelPopover.addEventListener("keydown", (event) => {
  if (PiPlatform.isImeKey(event)) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (window.AcpOrchestrator && AcpOrchestrator.returnToModels()) return;
    closeAllPopovers({ restoreFocus: true });
    return;
  }
  const segment = event.target.closest(".ui-seg");
  if (segment && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    const buttons = [...segment.querySelectorAll("button")];
    const next = (buttons.indexOf(event.target) + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
    event.preventDefault();
    buttons[next].focus();
    return;
  }
  const rows = visibleModelRows();
  const inSearch = event.target.matches(".picker-search");
  if (event.key === "Enter" && inSearch) {
    event.preventDefault();
    const typed = event.target.value.trim();
    (typed ? rows[0] : rows.find((row) => row.classList.contains("active")) || rows[0])?.click();
    return;
  }
  if (inSearch && (event.key === "Home" || event.key === "End")) return;
  const next = pickerNavigationIndex(event.key, rows.indexOf(document.activeElement), rows.length);
  if (next < 0) return;
  event.preventDefault();
  event.stopPropagation();
  rows[next].focus();
  rows[next].scrollIntoView({ block: "nearest" });
});

els.modelPicker.parentElement.addEventListener("focusout", (event) => {
  if (event.relatedTarget && !els.modelPicker.parentElement.contains(event.relatedTarget)) closeAllPopovers();
});

/** 模型列表变化（供应商管理保存、登录后）：刷新标签，弹层开着就原地重建 */
function rebuildModelPicker() {
  updatePickerLabels();
  if (!els.modelPopover.classList.contains("hidden")) renderModelPopover();
}

/** 面板向上弹出：高度不超过触发器上方到顶栏之间的空间（首页输入框居中时也不被裁掉） */
function fitModelPopover() {
  const top = document.getElementById("topbar")?.getBoundingClientRect().bottom || 0;
  const anchor = els.modelPicker.getBoundingClientRect();
  const room = anchor.top - top - 16;
  const shift = Math.min(Math.max(0, 330 - room), Math.max(0, window.innerHeight - anchor.bottom - 14));
  els.modelPopover.style.maxHeight = `${Math.max(150, Math.min(580, room + shift))}px`;
  els.modelPopover.style.marginBottom = `${-shift}px`;
  const width = Math.min(340, window.innerWidth - 32);
  els.modelPopover.style.marginRight = `${Math.min(0, anchor.right - width - 10)}px`;
}

async function refreshPickerChatGPTModels() {
  if (!state.chatGPTAccountConnected || typeof api.getChatGPTModels !== "function") return;
  const { activeFile, models } = state;
  try {
    const res = await api.getChatGPTModels(activeFile);
    // 切换会话、退出或重新登录时，不让旧请求覆盖新的目录。
    if (!res?.ok || !Array.isArray(res.models) || !state.chatGPTAccountConnected ||
        activeFile !== state.activeFile || models !== state.models) return;
    const isChatGPT = (model) => model.provider === "pi-chatgpt";
    const current = models.filter(isChatGPT);
    if (JSON.stringify(current) === JSON.stringify(res.models)) return;
    const index = models.findIndex(isChatGPT);
    const next = models.filter((model) => !isChatGPT(model));
    next.splice(index < 0 ? next.length : index, 0, ...res.models);
    state.models = next;
    rebuildModelPicker();
  } catch {
    // 会话切换或 RPC 暂时不可用时，保留上次可用的列表。
  }
}

function openModelPicker() {
  if (window.AcpOrchestrator && typeof AcpOrchestrator.closeSubview === "function") {
    AcpOrchestrator.closeSubview();
  }
  updatePickerLabels();
  els.modelPopover.innerHTML = "";
  renderModelPopover();
  fitModelPopover();
  togglePopover(els.modelPopover, els.modelPicker);
  void refreshPickerChatGPTModels();
  void refreshKernelCatalog();
  els.modelPopover.querySelector(".picker-row.active")?.scrollIntoView({ block: "center" });
  if (window.AcpOrchestrator && AcpOrchestrator.getToolbarState().visible) {
    AcpOrchestrator.refresh();
  }
}

async function chooseModel(provider, modelId, options = {}) {
  if (state.switchingKernel) return;
  closeAllPopovers({ restoreFocus: true });
  if (state.isStreaming || state.sendPreparing) return toast("请等本轮完成后再切换模型或内核", "info");
  const targetCwd = options.targetCwd !== undefined ? options.targetCwd : state.cwd;
  let targetFile = options.targetFile !== undefined ? options.targetFile : state.activeFile;
  const pendingTarget = !targetFile || String(targetFile).startsWith("ephemeral-ui-new-");
  const startPrepareSeq = typeof sessionPrepareSeq === "number" ? sessionPrepareSeq : null;
  const startConnectSeq = typeof projectConnectSeq === "number" ? projectConnectSeq : null;
  const matchedModel = Array.isArray(state.models)
    ? state.models.find((item) => item && item.provider === provider && item.id === modelId)
    : null;
  const optimisticModel = matchedModel ? { ...matchedModel } : { provider, id: modelId, name: modelId };
  if (pendingTarget) {
    state.preferredModel = optimisticModel;
    state.session = { ...(state.session || {}), model: optimisticModel };
    if (typeof updatePickerLabels === "function") updatePickerLabels();
  }
  if (!(await ensureConversationReady())) return;
  const sameNavigation = pendingTarget
    ? targetCwd === state.cwd
      && !!state.activeFile
      && !String(state.activeFile).startsWith("ephemeral-ui-new-")
      && (startPrepareSeq === null || sessionPrepareSeq === startPrepareSeq)
      && (startConnectSeq === null || projectConnectSeq === startConnectSeq)
    : targetCwd === state.cwd && targetFile === state.activeFile;
  if (!sameNavigation) return;
  targetFile = state.activeFile;
  setStatusEntry("model", options.status || "正在切换模型…");
  state.switchingKernel = true;
  updateSendEnabled();
  if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
  els.modelPicker.disabled = true;
  els.modelPicker.setAttribute("aria-busy", "true");
  let res;
  try {
    res = await api.command({ type: "set_model", provider, modelId, kernelMode: options.kernelMode || state.kernels?.mode || "auto", __sessionFile: targetFile });
  } catch (error) {
    res = { success: false, error: errorText(error) };
  } finally {
    state.switchingKernel = false;
    updateSendEnabled();
    if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
    els.modelPicker.disabled = false;
    els.modelPicker.removeAttribute("aria-busy");
    setStatusEntry("model", null);
  }
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  if (res && res.success) {
    if (res.kernels) state.kernels = res.kernels;
    if (res.switchedBackend && res.bundle) {
      const stayInPlace = !res.openedNewSession && !state.blocks.length;
      if (res.data && res.data.id) state.preferredModel = res.data;
      applyConnectData(res.bundle, { retainConversation: stayInPlace, adoptDraft: true });
      rebuildModelPicker();
      if (res.openedNewSession) {
        toast(`已用 ${CHAT_KERNEL_LABELS[res.backend]} 新建会话，原对话保留在侧栏`, "info", 3500);
      }
      if (typeof refreshSessionsDebounced === "function") refreshSessionsDebounced();
      return;
    }
    if (res.data && res.data.id) state.preferredModel = res.data;
    state.session = { ...state.session, model: res.data, selectionError: null };
    const levels = await api.command({ type: "get_available_thinking_levels", __sessionFile: targetFile });
    if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
    if (levels && levels.success && levels.data) {
      if (Array.isArray(levels.data.levels)) state.thinkingLevels = levels.data.levels;
      if (typeof levels.data.currentLevel === "string" && levels.data.currentLevel) {
        state.session = { ...state.session, thinkingLevel: levels.data.currentLevel };
        state.preferredThinkingLevel = levels.data.currentLevel;
      }
    }
    rebuildModelPicker();
    if (typeof refreshStats === "function") refreshStats();
  } else if (!res || (!res.cancelled && !res.stale)) {
    if (pendingTarget) state.preferredModel = state.session?.model || null;
    toast((res && res.error) || "模型切换失败", "error");
  }
}

async function chooseThinkingLevel(level, { keepOpen = false } = {}) {
  if (!keepOpen) closeAllPopovers({ restoreFocus: true });
  const targetCwd = state.cwd;
  let targetFile = state.activeFile;
  const pendingTarget = !targetFile || String(targetFile).startsWith("ephemeral-ui-new-");
  const startPrepareSeq = typeof sessionPrepareSeq === "number" ? sessionPrepareSeq : null;
  const startConnectSeq = typeof projectConnectSeq === "number" ? projectConnectSeq : null;
  if (level !== "auto") state.preferredThinkingLevel = level;
  if (pendingTarget) {
    if (level === "auto") state.autoThinking = true;
    else {
      state.autoThinking = false;
      state.session = { ...(state.session || {}), thinkingLevel: level };
    }
    if (typeof updatePickerLabels === "function") updatePickerLabels();
  }
  if (!(await ensureConversationReady())) return;
  const sameNavigation = pendingTarget
    ? targetCwd === state.cwd
      && !!state.activeFile
      && !String(state.activeFile).startsWith("ephemeral-ui-new-")
      && (startPrepareSeq === null || sessionPrepareSeq === startPrepareSeq)
      && (startConnectSeq === null || projectConnectSeq === startConnectSeq)
    : targetCwd === state.cwd && targetFile === state.activeFile;
  if (!sameNavigation) return;
  targetFile = state.activeFile;
  if (level === "auto") {
    state.autoThinking = true;
    updatePickerLabels();
    return;
  }
  if (pendingTarget && state.session?.thinkingLevel === level) {
    state.autoThinking = false;
    updatePickerLabels();
    return;
  }
  const res = await api.command({ type: "set_thinking_level", level, __sessionFile: targetFile });
  if (res && res.success) {
    if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
    state.autoThinking = false;
    state.preferredThinkingLevel = level;
    state.session = { ...state.session, thinkingLevel: level };
    updatePickerLabels();
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "思考强度设置失败", "error");
  }
}

els.modelPicker.addEventListener("click", (event) => {
  event.stopPropagation();
  if (els.modelPopover.classList.contains("hidden")) openModelPicker();
  else closeAllPopovers();
});

let nameTimer = null;
let sessionNameBeforeEdit = "";

async function commitSessionName(targetFile = state.activeFile) {
  clearTimeout(nameTimer);
  nameTimer = null;
  if (targetFile && targetFile !== state.activeFile) return;
  const name = els.sessionName.value.trim();
  if (!(await ensureProjectReady())) return;
  if (targetFile && targetFile !== state.activeFile) return;
  const res = await api.command({ type: "set_session_name", name, __sessionFile: state.activeFile });
  if (res && res.success) {
    const entry = findSessionByFile(targetFile);
    if (entry && name) entry.title = name;
    if (targetFile === state.activeFile) updateSessionIdentity();
    renderSessionList();
    refreshSessionsDebounced();
    if (window.WorkspaceTabs) WorkspaceTabs.render(); // 标签标题即时更新
  }
}

els.sessionName.addEventListener("focus", () => {
  sessionNameBeforeEdit = els.sessionName.value;
});
els.sessionName.addEventListener("input", () => {
  const file = state.activeFile;
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => commitSessionName(file), 700);
});
els.sessionName.addEventListener("blur", () => {
  if (nameTimer) commitSessionName(state.activeFile);
});
els.sessionName.addEventListener("keydown", (event) => {
  if (PiPlatform.isImeKey(event)) return;
  if (event.key === "Enter") {
    event.preventDefault();
    commitSessionName(state.activeFile);
    els.sessionName.blur();
  } else if (event.key === "Escape") {
    event.preventDefault();
    clearTimeout(nameTimer);
    nameTimer = null;
    els.sessionName.value = sessionNameBeforeEdit;
    els.sessionName.blur();
  }
});

// --- 顶栏「更多」：会话分支 / 导出 HTML·Markdown / SSH 连接 / 模型与供应商 ----------

function sessionHasHistory() {
  return !!state.activeFile && !String(state.activeFile).startsWith("ephemeral-");
}

async function exportSessionMarkdown() {
  if (!sessionHasHistory()) {
    toast("会话还没有消息，无法导出", "warning");
    return;
  }
  const res = await api.exportSessionMarkdown(state.activeFile);
  if (res && res.ok && res.path) {
    toast("已导出 Markdown 会话文件", "info", 4000);
    api.showItem(res.path);
  } else if (res && !res.canceled) {
    toast((res && res.error) || "导出失败", "error");
  }
}

async function exportSessionHtml() {
  if (!(await ensureProjectReady())) return;
  const res = await api.command({ type: "export_html" });
  if (res && res.success && res.data && res.data.path) {
    toast("已导出 HTML 会话文件", "info", 4000);
    api.showItem(res.data.path);
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "导出失败", "error");
  }
}

UiMenu.bind(els.btnTopbarMore, els.topbarMoreMenu, {
  onOpen() {
    closeAllPopovers();
    const ready = sessionHasHistory();
    const saved = !!(state.activeFile && !String(state.activeFile).startsWith("ephemeral-"));
    const canToggle = saved && (ready || (state.activeMsgCount || 0) > 0 || state.sessions.some((s) => s.file === state.activeFile));
    const pinned = !!(state.activeFile && state.pinned?.has(state.activeFile));
    const archived = !!(state.activeFile && state.archived?.has(state.activeFile));
    const pinBtn = document.getElementById("topbar-act-pin");
    const pinLabel = document.getElementById("topbar-act-pin-label");
    const pinHint = document.getElementById("topbar-act-pin-hint");
    if (pinBtn) pinBtn.disabled = !canToggle;
    if (pinLabel) pinLabel.textContent = pinned ? "取消置顶" : "置顶会话";
    if (pinHint) pinHint.textContent = PiPlatform.shortcut("Ctrl+Alt+P");
    const archiveBtn = document.getElementById("topbar-act-archive");
    const archiveLabel = document.getElementById("topbar-act-archive-label");
    const archiveHint = document.getElementById("topbar-act-archive-hint");
    if (archiveBtn) archiveBtn.disabled = !canToggle;
    if (archiveLabel) archiveLabel.textContent = archived ? "取消归档" : "归档会话";
    if (archiveHint) archiveHint.textContent = PiPlatform.shortcut("Ctrl+Alt+A");
    els.topbarMoreMenu.querySelectorAll('[data-act="branches"], [data-act="html"], [data-act="markdown"]').forEach((item) => {
      item.disabled = !ready || (item.dataset.act === "branches" && activeKernel() !== "pi");
    });
  },
  onSelect(act) {
    if (act === "pin") return typeof togglePinActiveSession === "function" && togglePinActiveSession();
    if (act === "archive") return typeof archiveActiveSession === "function" && archiveActiveSession();
    if (act === "branches") return openSessionBranches();
    if (act === "html") return exportSessionHtml();
    if (act === "markdown") return exportSessionMarkdown();
    if (act === "providers") return openProviderManager();
  },
});

let statsRefreshPromise = null;
async function openSessionBranches() {
  const file = state.activeFile;
  if (!file) return;
  const overlay = els.appModalOverlay;
  const modal = els.appModal;
  let cursor = 0;
  const entries = [];
  let busy = false;
  const closeModal = openAppModal({ canClose: () => !busy });
  const load = async () => {
    if (busy) return;
    busy = true;
    const page = await api.piBranchPage(file, cursor).catch((error) => ({ ok: false, error: error.message }));
    busy = false;
    if (file !== state.activeFile || overlay.classList.contains("hidden")) return;
    if (!page.ok) { modal.textContent = page.error || "读取分支失败"; const close = document.createElement("button"); close.className = "btn"; close.textContent = "关闭"; close.onclick = closeModal; modal.appendChild(close); return; }
    cursor = page.cursor; entries.push(...page.entries);
    modal.innerHTML = `<div class="ui-dialog-row-head"><h3>会话分支</h3><button class="ui-dialog-close" type="button" id="branch-close" aria-label="关闭"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div><p class="modal-message">叶子：${escapeHtml(page.leafId || "空")} · ${entries.length}/${page.total} 条目。切换不生成付费摘要、不删除原历史或回退文件。</p><div class="session-branch-list"></div>${page.hasMore ? '<div class="modal-buttons"><button class="btn" id="branch-more">加载更多</button></div>' : ""}`;
    const list = modal.querySelector(".session-branch-list");
    let pendingBranchId = null;
    const renderRows = () => {
      list.innerHTML = "";
      for (const entry of entries) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn session-branch-row" + (pendingBranchId === entry.id ? " active" : "");
        button.textContent = `${entry.id === page.leafId ? "●" : entry.active ? "│" : "◇"} ${entry.role || entry.type} · ${entry.preview || entry.label || entry.id}`;
        button.title = `${entry.id} ← ${entry.parentId || "root"}`;
        button.disabled = state.isStreaming || busy;
        button.onclick = () => {
          if (file !== state.activeFile || busy) return;
          pendingBranchId = pendingBranchId === entry.id ? null : entry.id;
          renderRows();
        };
        list.appendChild(button);
        if (pendingBranchId === entry.id) {
          const confirmBar = document.createElement("div");
          confirmBar.className = "modal-buttons";
          confirmBar.style.margin = "4px 0 8px";
          confirmBar.innerHTML = '<span style="font-size:12px;color:var(--text-dim);margin-right:auto">从此条目继续对话（旧分支保留，工作区文件不回退）</span>' +
            '<button type="button" class="btn" data-branch-cancel>取消</button>' +
            '<button type="button" class="btn btn-send" data-branch-go>确认切换</button>';
          confirmBar.querySelector("[data-branch-cancel]").onclick = () => { pendingBranchId = null; renderRows(); };
          confirmBar.querySelector("[data-branch-go]").onclick = async () => {
            if (file !== state.activeFile || busy) return;
            busy = true;
            renderRows();
            try {
              const result = await api.piNavigateBranch(file, entry.id);
              if (!result.ok) throw new Error(result.error);
              if (file === state.activeFile) applyConnectData(result.bundle);
              busy = false;
              closeModal();
              return;
            } catch (error) {
              toast(error.message || "分支切换失败", "error");
            } finally {
              busy = false;
              if (!overlay.classList.contains("hidden")) renderRows();
            }
          };
          list.appendChild(confirmBar);
        }
      }
    };
    renderRows();
    modal.querySelector("#branch-more")?.addEventListener("click", load);
    modal.querySelector("#branch-close").onclick = closeModal;
  };
  modal.textContent = "正在读取分支元数据…";
  await load();
}

let statsRefreshQueued = false;

function refreshStats() {
  if (statsRefreshPromise) {
    statsRefreshQueued = true;
    return statsRefreshPromise;
  }
  const cwd = state.cwd;
  const file = state.activeFile;
  statsRefreshPromise = (async () => {
    const res = await api.command({ type: "get_session_stats" });
    if (!res || !res.success) return;
    if (cwd !== state.cwd || file !== state.activeFile) return;
    applyStats(res.data);
  })().finally(() => {
    statsRefreshPromise = null;
    if (statsRefreshQueued) {
      statsRefreshQueued = false;
      refreshStats();
    }
  });
  return statsRefreshPromise;
}

// --- 运行指标（输入框下方一行） ------------------------------------------------
// 轮/步、tokens、缓存命中率、上下文占用都在这里汇总；tok/s 按本进程实测的
// 每步窗口累加成整段会话速度（与 dsh 同口径），按会话文件记住，切回来仍显示。

const LIVE_RATE_REFRESH_MS = 350;
const CHARS_PER_TOKEN_ESTIMATE = 3.2;

const runMetricsState = {
  byFile: new Map(), // sessionFile -> { llmMs, decodeMs, decodeTokens, ttftMs, ttftSteps }
  lastStepByFile: new Map(), // sessionFile -> { tps, outputTokens, decodeMs, ttftMs, modelId, history, updatedAt }
  stepStartedAt: null,
  firstDeltaAt: null,
  liveChars: 0,
  liveTps: null,
  lastLiveRenderAt: 0,
  streamingFile: null,
};

function metricsFileKey() {
  return state.activeFile || "__pending__";
}

function pruneSessionRunMetrics(file) {
  if (!file) return;
  runMetricsState.byFile.delete(file);
  runMetricsState.lastStepByFile.delete(file);
}

/** 新的助手步开始（message_start）：起计时，等首个增量。 */
function noteRunStepStart() {
  runMetricsState.stepStartedAt = Date.now();
  runMetricsState.firstDeltaAt = null;
  runMetricsState.liveChars = 0;
  runMetricsState.liveTps = null;
  runMetricsState.lastLiveRenderAt = 0;
  runMetricsState.streamingFile = metricsFileKey();
}

/** 首个流式增量到达：tok/s 的窗口从这里开始（不含首字等待），并按字符增量节流刷新实时估算速率。 */
function noteRunStepDelta(deltaChars = 0) {
  const now = Date.now();
  if (runMetricsState.stepStartedAt && !runMetricsState.firstDeltaAt) {
    runMetricsState.firstDeltaAt = now;
  }
  const chars = Number(deltaChars);
  if (Number.isFinite(chars) && chars > 0) runMetricsState.liveChars += chars;
  if (runMetricsState.firstDeltaAt && runMetricsState.liveChars > 0) {
    const elapsedMs = now - runMetricsState.firstDeltaAt;
    if (elapsedMs >= 300) {
      const estTokens = runMetricsState.liveChars / CHARS_PER_TOKEN_ESTIMATE;
      runMetricsState.liveTps = (estTokens * 1000) / elapsedMs;
      if (now - runMetricsState.lastLiveRenderAt >= LIVE_RATE_REFRESH_MS) {
        runMetricsState.lastLiveRenderAt = now;
        refreshRunMetrics();
      }
    }
  }
}

/** 一步结束（message_end）：把本步用时与输出 token 累加进会话总计并刷新指标行。 */
function noteRunStepEnd(usage, meta = {}) {
  const key = metricsFileKey();
  const endedAt = Date.now();
  const next = PiRunMetrics.addStep(runMetricsState.byFile.get(key), {
    outputTokens: usage && usage.output,
    startedAt: runMetricsState.stepStartedAt,
    firstDeltaAt: runMetricsState.firstDeltaAt,
    endedAt,
  });
  if (next) runMetricsState.byFile.set(key, next);
  if (typeof PiRunMetrics.recordStepRate === "function") {
    const stepRate = PiRunMetrics.recordStepRate(runMetricsState.lastStepByFile.get(key), {
      outputTokens: usage && usage.output,
      startedAt: runMetricsState.stepStartedAt,
      firstDeltaAt: runMetricsState.firstDeltaAt,
      endedAt,
      firstTokenMs: meta && meta.firstTokenMs,
      totalDurationMs: meta && meta.totalDurationMs,
      modelId: meta && meta.modelId,
    });
    if (stepRate) runMetricsState.lastStepByFile.set(key, stepRate);
  }
  runMetricsState.stepStartedAt = null;
  runMetricsState.firstDeltaAt = null;
  runMetricsState.liveChars = 0;
  runMetricsState.liveTps = null;
  runMetricsState.lastLiveRenderAt = 0;
  runMetricsState.streamingFile = null;
  refreshRunMetrics();
}

/** 重算并渲染指标行；没有可展示的数据时整行隐藏。 */
function refreshRunMetrics() {
  if (!els.composerMetrics || !window.PiRunMetrics) return false;
  const key = metricsFileKey();
  const lastStep = runMetricsState.lastStepByFile.get(key) || null;
  const isCurrentStreaming = !!(runMetricsState.stepStartedAt && runMetricsState.streamingFile === key);
  const summary = PiRunMetrics.summarize({
    stats: state.stats,
    blocks: state.blocks,
    timing: runMetricsState.byFile.get(key) || null,
    model: { id: currentModelObject()?.id, routedId: state.session?.integration?.routedModel?.id },
    lastStep,
    liveRate: isCurrentStreaming ? { tps: runMetricsState.liveTps, streaming: true } : null,
  });
  return PiRunMetrics.renderInto(els.composerMetrics, summary, { breakdown: state.contextBreakdown });
}

function contextPercentOf(stats) {
  const cu = (stats && stats.contextUsage) || {};
  return cu.percent != null && isFinite(cu.percent) ? cu.percent : null;
}

/** 内置扩展上报的上下文构成（{systemTokens, toolsTokens, messageTokens} 或 null） */
function applyContextBreakdown(payload) {
  state.contextBreakdown = payload && typeof payload === "object" ? payload : null;
  refreshRunMetrics();
}

// 上下文占用提醒：≥85% 提示一次（按会话去重），回落到 70% 以下后允许再次提醒
let contextWarnedFor = null;

function maybeWarnContextUsage(percent) {
  if (percent == null || !isFinite(percent)) return;
  if (percent < 70) {
    contextWarnedFor = null;
    return;
  }
  if (percent < 85 || state.isStreaming || contextWarnedFor === state.activeFile) return;
  contextWarnedFor = state.activeFile || "unknown";
  appendBlock({
    kind: "notice",
    level: "warn",
    text: `上下文已占用 ${Math.round(percent)}%，继续对话可能触发自动压缩或报错`,
    action: { label: "立即压缩上下文", command: { type: "compact" } },
  });
}

function applyStats(data) {
  state.stats = data && typeof data === "object" ? data : null;
  refreshRunMetrics();
  maybeWarnContextUsage(contextPercentOf(state.stats));
}

// ---------------------------------------------------------------------------
// Codex 的权限跟随会话，切换内核或打开其他会话时从主进程重新读取。
// ---------------------------------------------------------------------------

const fullAccessSettings = document.getElementById("full-access-settings");
fullAccessSettings.addEventListener("click", () => openGeneralSettings("workspace"));

function updateCodexPermissions() {
  const trigger = els.permissionPicker;
  const menu = els.permissionMenu;
  const session = state.session;
  fullAccessSettings.classList.toggle("hidden", !state.fullAccess);
  if (typeof updateAcpModePicker === "function") updateAcpModePicker();
  const visible = !state.fullAccess && session?.backend === "codex" && session.model?.provider === "codex-app-server"
    && !!session.sessionId && session.sessionFile === state.activeFile;
  els.codexPermissions.classList.toggle("hidden", !visible);
  if (!visible || trigger.dataset.session !== session.sessionId) UiMenu.close(menu);
  if (!visible) return;
  trigger.dataset.session = session.sessionId;
  trigger.dataset.mode = session.permissionMode || "workspace-write";
  const busy = state.isStreaming || state.sendPreparing || state.request?.status === "sending" || state.runPhase === "compacting";
  menu.querySelector(".ui-menu-label").textContent = busy ? "本轮结束后可切换权限" : "当前会话权限";
  for (const item of menu.querySelectorAll("[data-act]")) {
    const selected = item.dataset.act === trigger.dataset.mode;
    item.setAttribute("aria-checked", String(selected));
    item.disabled = !!busy;
    if (selected) {
      const label = item.querySelector(".ui-menu-text > span").textContent;
      trigger.querySelector(".picker-label").textContent = label;
      trigger.setAttribute("aria-label", "Codex 权限，" + label);
    }
  }
}

UiMenu.bind(els.permissionPicker, els.permissionMenu, {
  onOpen() {
    closeAllPopovers();
    updateCodexPermissions();
  },
  async onSelect(mode) {
    const file = state.activeFile;
    const sessionId = state.session?.sessionId;
    const current = () => file === state.activeFile && sessionId === state.session?.sessionId && activeKernel() === "codex";
    if (!file || !sessionId || !current() || mode === state.session.permissionMode || state.switchingKernel) return;
    const full = mode === "danger-full-access";
    if (full && !await confirmDialog({
      title: "允许 Codex 完全访问？",
      message: "Codex 可以在当前系统账号的权限范围内读写项目外文件、运行命令和联网，无需逐次确认。此选择会保存在本机，对本会话后续任务生效，包括已配对设备发来的任务。",
      okText: "开启完全访问", danger: true,
    })) return;
    if (!current() || state.switchingKernel) return;
    state.switchingKernel = true;
    els.permissionPicker.disabled = true;
    updateSendEnabled();
    try {
      const result = await api.command({ type: "set_codex_permission", mode, confirmed: full, sessionId, __sessionFile: file });
      if (!current()) return;
      if (!result?.success || result.data?.permissionMode !== mode) throw new Error(result?.error || "权限设置未生效");
      state.session = { ...state.session, permissionMode: mode };
    } catch (error) {
      if (current()) showErrorToast("无法切换 Codex 权限", errorText(error));
    } finally {
      state.switchingKernel = false;
      els.permissionPicker.disabled = false;
      updateSendEnabled();
      updateCodexPermissions();
      if (current()) els.input.focus({ preventScroll: true });
    }
  },
});

// ChatGPT Fast 模式开关
let chatGPTAccountStatus = { connected: false, fastMode: false };

async function refreshChatGPTStatus() {
  try {
    const result = await api.getChatGPTStatus();
    if (result && result.ok) {
      chatGPTAccountStatus = result;
      state.chatGPTAccountConnected = result.connected === true;
      state.chatGPTFastMode = result.fastMode === true;
      updateChatGPTFastToggle();
    }
  } catch (error) {
    console.error("[chatGPT status]", error);
  }
}

function updateChatGPTFastToggle() {
  const toggle = els.chatGPTFastToggle;
  if (!toggle) return;

  const connected = state.chatGPTAccountConnected === true;
  const model = state.session?.model;
  const native = model?.provider === "codex-app-server";
  const fastMode = native ? state.session.fastMode === true : state.chatGPTFastMode === true;
  const available = native ? !!model.fastTier && !!state.activeFile : connected && model?.provider === "pi-chatgpt" &&
    chatGPTAccountStatus.models?.some(m => m.id === model.id && m.fastTier);

  toggle.classList.toggle("hidden", !available);
  toggle.disabled = !available;
  toggle.setAttribute("aria-checked", fastMode ? "true" : "false");
  toggle.classList.toggle("active", fastMode);
  toggle.setAttribute("data-tip", fastMode ? "关闭 Fast 模式" : "开启 Fast 模式");
}

els.chatGPTFastToggle.addEventListener("click", async (e) => {
  e.stopPropagation();
  const toggle = els.chatGPTFastToggle;
  const native = state.session?.model?.provider === "codex-app-server";
  const enabled = native ? !state.session.fastMode : !state.chatGPTFastMode;
  toggle.disabled = true;

  try {
    if (native) {
      const file = state.activeFile;
      const result = await api.command({ type: "set_fast_mode", enabled, modelId: state.session.model.id, __sessionFile: file });
      if (file !== state.activeFile) return;
      if (!result?.success) throw new Error(result?.error || "设置 Fast 模式失败");
      state.session = { ...state.session, ...result.data };
      toast(result.data.fastMode ? "此会话已开启 Fast 请求" : "此会话已切换到标准速度", "info", 2000);
      return;
    }
    const result = await api.setChatGPTFastMode(enabled);
    if (result && result.ok) {
      chatGPTAccountStatus.fastMode = result.fastMode === true;
      state.chatGPTFastMode = result.fastMode === true;
      updateChatGPTFastToggle();
      toast(
        state.chatGPTFastMode ? "已开启 Fast 请求" : "已关闭 Fast 模式",
        "info",
        2000
      );
    } else {
      throw new Error((result && result.error) || "设置 Fast 模式失败");
    }
  } catch (error) {
    showErrorToast("设置 Fast 模式失败", errorText(error));
  } finally {
    updateChatGPTFastToggle();
  }
});

// 初始加载时检查 ChatGPT 状态
refreshChatGPTStatus();

// Antigravity ACP 蜂群模式开关（仅在 antigravity-acp 会话显示）
let acpSwarmPending = false;
const ACP_SWARM_TIP_DESC = "多代理并行协作，额度消耗较高；与 Plan 模式同时开启时仅做只读调研";

function isAcpSwarmAvailable() {
  return activeKernel() === "antigravity-acp" && !!state.activeFile;
}

function isAcpSwarmBusy() {
  return !!(
    state.isStreaming
    || state.sendPreparing
    || state.sessionPreparing
    || state.switchingKernel
    || state.request?.status === "sending"
    || state.request?.status === "streaming"
    || state.runPhase === "compacting"
  );
}

function updateAcpSwarmToggle() {
  const toggle = els.acpSwarmToggle;
  if (!toggle) return;

  const available = isAcpSwarmAvailable();
  const swarmMode = available && state.session?.swarmMode === true;
  const runningBusy = available && isAcpSwarmBusy();
  const disabled = !available || runningBusy || acpSwarmPending;
  const tip = runningBusy
    ? `蜂群模式${swarmMode ? "已开启" : "已关闭"}（本轮结束后可切换）：${ACP_SWARM_TIP_DESC}`
    : swarmMode
      ? `蜂群模式已开启（点击关闭）：${ACP_SWARM_TIP_DESC}`
      : `开启蜂群模式（当前关闭）：${ACP_SWARM_TIP_DESC}`;

  toggle.classList.toggle("hidden", !available);
  toggle.disabled = disabled;
  toggle.setAttribute("aria-checked", swarmMode ? "true" : "false");
  toggle.classList.toggle("active", swarmMode);
  toggle.setAttribute("aria-label", swarmMode ? "Antigravity 蜂群模式：已开启" : "Antigravity 蜂群模式：已关闭");
  if (typeof PiTooltip !== "undefined" && typeof PiTooltip.setText === "function") {
    PiTooltip.setText(toggle, tip);
  } else {
    toggle.setAttribute("data-tip", tip);
  }
}

async function toggleAcpSwarmMode(force) {
  if (!isAcpSwarmAvailable()) return false;
  if (acpSwarmPending) return state.session?.swarmMode === true;
  if (isAcpSwarmBusy()) {
    toast("请等本轮完成后再切换蜂群模式", "info");
    return state.session?.swarmMode === true;
  }

  const file = state.activeFile;
  const prev = state.session?.swarmMode === true;
  const enabled = typeof force === "boolean" ? force : !prev;
  if (enabled === prev) return prev;

  acpSwarmPending = true;
  state.session = { ...(state.session || {}), swarmMode: enabled };
  updateAcpSwarmToggle();

  try {
    const result = await api.command({ type: "set_acp_swarm_mode", enabled, __sessionFile: file });
    if (file !== state.activeFile) return false;
    if (!result?.success) {
      if (result && (result.cancelled || result.stale)) {
        state.session = { ...(state.session || {}), swarmMode: prev };
        return prev;
      }
      throw new Error((result && result.error) || "设置蜂群模式失败");
    }
    const confirmed = typeof result.data?.swarmMode === "boolean"
      ? result.data.swarmMode
      : typeof result.data?.enabled === "boolean"
        ? result.data.enabled
        : enabled;
    state.session = { ...(state.session || {}), swarmMode: confirmed };
    toast(
      confirmed ? "此会话已开启蜂群模式（Antigravity 多代理协作）" : "此会话已关闭蜂群模式",
      "info",
      2400
    );
    return confirmed;
  } catch (error) {
    if (file === state.activeFile) {
      state.session = { ...(state.session || {}), swarmMode: prev };
      showErrorToast("设置蜂群模式失败", errorText(error));
    }
    return prev;
  } finally {
    acpSwarmPending = false;
    updateAcpSwarmToggle();
  }
}

els.acpSwarmToggle?.addEventListener("click", (e) => {
  e.stopPropagation();
  void toggleAcpSwarmMode();
});

const acpSwarmComposerEl = typeof document !== "undefined" ? document.getElementById("composer") : null;
if (acpSwarmComposerEl && typeof MutationObserver === "function") {
  new MutationObserver(() => {
    updateAcpSwarmToggle();
    updateAcpModePicker();
  }).observe(acpSwarmComposerEl, {
    attributes: true,
    attributeFilter: ["class", "data-request-status"],
  });
}

// ---------------------------------------------------------------------------
// Antigravity ACP 执行模式选择器（与 Codex 权限选择器并列，仅 ACP 会话展示）
// ---------------------------------------------------------------------------

const ACP_MODE_META = Object.freeze({
  default: {
    label: "默认模式",
    desc: "操作前按安全策略确认，适合日常开发",
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 13.5 4v3.5c0 3.2-2.8 5.6-5.5 7-2.7-1.4-5.5-3.8-5.5-7V4Z"/><path d="m5.7 7.8 1.5 1.5 3.2-3.2"/></svg>',
  },
  "accept-edits": {
    label: "自动编辑",
    desc: "自动批准文件修改，终端命令仍需确认",
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 2.5l3 3-8 8H2.5v-3z" stroke-linejoin="round"/></svg>',
  },
  auto: {
    label: "自动执行",
    desc: "自动批准文件修改与命令执行，需谨慎开启",
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.4 1.8L3.7 8.2h3.5l-.6 6 5.7-7.4H8.8l.6-5z" stroke-linejoin="round"/></svg>',
  },
  plan: {
    label: "计划模式",
    desc: "仅只读调研并制定方案，不修改文件",
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2.6h6.2a1.2 1.2 0 011.2 1.2v9.4a1.2 1.2 0 01-1.2 1.2H4.8a1.2 1.2 0 01-1.2-1.2V4" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.2 6.2h4M6.2 8.7h4M6.2 11.2h2.4" stroke-linecap="round"/></svg>',
  },
});

const ACP_DEFAULT_MODES = Object.freeze(["default", "accept-edits", "auto", "plan"].map((id) => ({
  id,
  name: ACP_MODE_META[id].label,
  description: ACP_MODE_META[id].desc,
})));

let acpModePending = false;

function acpAvailableModes() {
  const listed = Array.isArray(state.session?.acpModes) && state.session.acpModes.length
    ? state.session.acpModes
    : ACP_DEFAULT_MODES;
  const normalized = listed
    .map((item) => {
      if (typeof item === "string") {
        const id = item.trim();
        if (!id) return null;
        const preset = ACP_MODE_META[id];
        return {
          id,
          label: preset ? preset.label : id,
          desc: preset ? preset.desc : "",
          icon: preset ? preset.icon : ACP_MODE_META.default.icon,
        };
      }
      if (!item || typeof item !== "object") return null;
      const id = String(item.id || item.value || "").trim();
      if (!id) return null;
      const preset = ACP_MODE_META[id];
      return {
        id,
        label: preset ? preset.label : String(item.name || item.label || id),
        desc: preset ? preset.desc : String(item.description || item.desc || ""),
        icon: preset ? preset.icon : ACP_MODE_META.default.icon,
      };
    })
    .filter(Boolean);
  if (normalized.length) return normalized;
  return ACP_DEFAULT_MODES.map((item) => ({
    id: item.id,
    label: ACP_MODE_META[item.id].label,
    desc: ACP_MODE_META[item.id].desc,
    icon: ACP_MODE_META[item.id].icon,
  }));
}

function updateAcpModePicker() {
  const wrap = typeof document !== "undefined" ? document.getElementById("acp-mode-picker-wrap") : null;
  const trigger = typeof document !== "undefined" ? document.getElementById("acp-mode-picker") : null;
  const menu = typeof document !== "undefined" ? document.getElementById("acp-mode-menu") : null;
  if (!wrap || !trigger || !menu) return;

  const visible = !state.fullAccess && activeKernel() === "antigravity-acp" && !!state.activeFile;
  wrap.classList.toggle("hidden", !visible);
  if (!visible) {
    if (window.UiMenu) UiMenu.close(menu);
    return;
  }
  const modes = acpAvailableModes();
  const planOn = !!(window.PlanMode && typeof PlanMode.isOn === "function" && PlanMode.isOn());
  const current = String(state.session?.acpMode || (planOn ? "plan" : "default"));
  const busy = isAcpSwarmBusy() || acpModePending;
  const currentPreset = ACP_MODE_META[current];
  const currentMeta = modes.find((m) => m.id === current)
    || (currentPreset ? { id: current, label: currentPreset.label, desc: currentPreset.desc } : null)
    || modes[0]
    || { id: current, label: current, desc: "" };

  trigger.dataset.mode = current;
  trigger.disabled = acpModePending;
  const labelEl = trigger.querySelector(".picker-label");
  if (labelEl && labelEl.textContent !== currentMeta.label) labelEl.textContent = currentMeta.label;
  const tip = busy
    ? `Antigravity 模式：${currentMeta.label}（本轮结束后可切换）`
    : `Antigravity 模式：${currentMeta.label}${currentMeta.desc ? ` · ${currentMeta.desc}` : ""}`;
  trigger.setAttribute("aria-label", `Antigravity 模式，${currentMeta.label}`);
  if (typeof PiTooltip !== "undefined" && typeof PiTooltip.setText === "function") PiTooltip.setText(trigger, tip);
  else trigger.setAttribute("data-tip", tip);

  const menuSig = `${busy ? 1 : 0}|${current}|${modes.map((m) => m.id).join(",")}`;
  if (menu.dataset.sig !== menuSig) {
    menu.dataset.sig = menuSig;
    menu.innerHTML =
      `<div class="ui-menu-label">${busy ? "本轮结束后可切换模式" : "Antigravity 执行模式"}</div>` +
      modes.map((mode) => {
        const selected = mode.id === current;
        return `<button type="button" class="ui-menu-item" role="menuitemradio" data-act="${escapeHtml(mode.id)}" aria-checked="${selected}"${busy ? " disabled" : ""}>` +
          mode.icon +
          `<span class="ui-menu-text"><span>${escapeHtml(mode.label)}</span>` +
          (mode.desc ? `<small>${escapeHtml(mode.desc)}</small>` : "") +
          "</span></button>";
      }).join("");
  }
}

async function selectAcpMode(mode) {
  const file = state.activeFile;
  if (!file || activeKernel() !== "antigravity-acp" || acpModePending || state.switchingKernel) return;
  if (isAcpSwarmBusy()) {
    toast("请等本轮完成后再切换执行模式", "info");
    return;
  }
  const prev = String(state.session?.acpMode || "default");
  if (mode === prev) return;
  const high = mode === "auto";
  if (high && typeof confirmDialog === "function") {
    const ok = await confirmDialog({
      title: "允许 Antigravity 自动执行？",
      message: "自动执行模式将自动批准绝大多数文件修改与命令执行，无需逐次确认。确定在当前会话开启？",
      okText: "开启自动执行",
      danger: true,
    });
    if (!ok || file !== state.activeFile || activeKernel() !== "antigravity-acp") return;
  }
  acpModePending = true;
  state.session = { ...(state.session || {}), acpMode: mode };
  updateAcpModePicker();
  try {
    const result = await api.command({ type: "set_acp_mode", mode, confirmed: high, __sessionFile: file });
    if (file !== state.activeFile) return;
    if (!result?.success) {
      if (result && (result.cancelled || result.stale)) {
        state.session = { ...(state.session || {}), acpMode: prev };
        return;
      }
      throw new Error((result && result.error) || "切换模式失败");
    }
    const effective = result.data?.effectiveMode || result.data?.mode || mode;
    state.session = { ...(state.session || {}), acpMode: effective };
    if (window.PlanMode && typeof PlanMode.toggle === "function" && (effective === "plan" || prev === "plan")) {
      const wantPlan = effective === "plan";
      if (PlanMode.isOn() !== wantPlan) void PlanMode.toggle(wantPlan);
    }
    const meta = acpAvailableModes().find((m) => m.id === effective);
    toast(`已切换为 ${meta ? meta.label : effective}`, "info", 2000);
  } catch (error) {
    if (file === state.activeFile) {
      state.session = { ...(state.session || {}), acpMode: prev };
      showErrorToast("切换 Antigravity 模式失败", errorText(error));
    }
  } finally {
    acpModePending = false;
    updateAcpModePicker();
    if (file === state.activeFile) els.input?.focus({ preventScroll: true });
  }
}

if (typeof document !== "undefined" && window.UiMenu) {
  const acpModePickerEl = document.getElementById("acp-mode-picker");
  const acpModeMenuEl = document.getElementById("acp-mode-menu");
  if (acpModePickerEl && acpModeMenuEl) {
    UiMenu.bind(acpModePickerEl, acpModeMenuEl, {
      onOpen() {
        closeAllPopovers();
        updateAcpModePicker();
      },
      onSelect(mode) {
        void selectAcpMode(mode);
      },
    });
  }
}

/** 实时通道：ACP available_commands_update 推送斜杠命令（含参数提示）时更新自动补全。 */
function updateAcpCommands(commands) {
  if (!Array.isArray(commands)) return;
  const incoming = commands
    .filter((item) => item && typeof item.name === "string" && item.name.trim())
    .map((item) => {
      const name = item.name.trim().replace(/^\/+/, "");
      const hint = typeof item.inputHint === "string" && item.inputHint.trim() ? item.inputHint.trim() : "";
      const baseDesc = typeof item.description === "string" ? item.description.trim() : "";
      const description = hint && !baseDesc.includes(hint)
        ? (baseDesc ? `${baseDesc} · ${hint}` : hint)
        : baseDesc;
      return {
        name,
        description,
        inputHint: hint,
        source: item.source || "acp",
      };
    });
  const preserved = (Array.isArray(state.commands) ? state.commands : [])
    .filter((cmd) => cmd && cmd.source === "skill");
  const seen = new Set(preserved.map((c) => c.name));
  const merged = [...preserved];
  for (const cmd of incoming) {
    if (seen.has(cmd.name)) continue;
    seen.add(cmd.name);
    merged.push(cmd);
  }
  state.commands = merged;
  if (typeof slashVisible === "function" && slashVisible() && typeof updateSlashPopup === "function") {
    updateSlashPopup();
  }
}

if (typeof window !== "undefined") {
  window.updateAcpModePicker = updateAcpModePicker;
  window.updateAcpCommands = updateAcpCommands;
}

updateAcpSwarmToggle();
updateAcpModePicker();

