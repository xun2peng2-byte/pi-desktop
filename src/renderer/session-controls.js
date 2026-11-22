"use strict";

// ---------------------------------------------------------------------------
// 会话控制：供应商、模型与思考强度选择器
// ---------------------------------------------------------------------------

const LEVEL_LABELS = { default: "默认", off: "关闭", auto: "自动", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
const LEVEL_DESCS = {
  off: "不思考，直接回答",
  minimal: "极少量推理",
  low: "适合简单任务",
  medium: "速度与质量平衡",
  high: "适合复杂任务",
  xhigh: "更深入的推理",
  max: "最深的推理强度",
};

let openPopoverEl = null;
let openPopoverTrigger = null;
let openPickerPane = null; // 已展开的抽屉："model" | "effort" | null
const lastModelByProvider = new Map();

function closeAllPopovers({ restoreFocus = false } = {}) {
  const trigger = openPopoverTrigger;
  for (const pop of [els.modelPopover, els.modelDrawer, els.themePopover, els.providerPickerList, els.projectSwitcher].filter(Boolean)) {
    pop.classList.add("hidden");
  }
  setPickerPaneState(null);
  for (const btn of [els.modelPicker, els.btnTheme, els.btnProvider, els.sessionProjectPicker].filter(Boolean)) {
    btn.classList.remove("open");
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "false");
  }
  openPopoverEl = null;
  openPopoverTrigger = null;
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

function providerDisplayName(provider) {
  return state.providerNames[provider] || provider;
}

function providerFamilyId(provider) {
  const meta = state.providerMeta && state.providerMeta[provider];
  return (meta && meta.family) || provider;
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

function currentModelLabel() {
  const key = currentModelKey();
  const current =
    state.models.find((m) => `${m.provider}/${m.id}` === key) ||
    (state.session && state.session.model);
  const label = current ? current.name || current.id : "";
  return isUnknownIdentity(label) ? "" : label;
}

function modelsForProvider(provider) {
  return state.models.filter((model) => model.provider === provider);
}

function preferredModelForProvider(provider) {
  const models = modelsForProvider(provider);
  const rememberedId = lastModelByProvider.get(provider) || lastModelByProvider.get(providerFamilyId(provider));
  return models.find((model) => model.id === rememberedId) || models[0] || null;
}

function updateSessionIdentity() {
  if (!els.sessionProjectLabel) return;
  els.sessionProjectLabel.textContent = projectName(state.cwd || "");
  PiTooltip.setText(els.sessionProjectLabel, projectLocationLabel(state.cwd || ""));
  els.sessionProjectPicker.setAttribute("aria-label", `切换项目（当前：${projectName(state.cwd || "")}）`);
  const entry = state.sessions.find((session) => session.file === state.activeFile);
  els.sessionName.placeholder = entry && entry.title ? entry.title : "未命名会话";
}

/** 只刷新选择器标签（轻量）；弹层 DOM 在点击时才重建 */
function updatePickerLabels() {
  updateSessionIdentity();
  const key = currentModelKey();
  const current =
    state.models.find((m) => `${m.provider}/${m.id}` === key) ||
    (state.session && state.session.model);
  if (current && current.provider && current.id) {
    lastModelByProvider.set(current.provider, current.id);
    lastModelByProvider.set(providerFamilyId(current.provider), current.id);
  }
  const modelLabel = currentModelLabel();
  const routed = state.session?.integration?.routedModel;
  els.modelPickerLabel.textContent = routed ? `${modelLabel || "虚拟模型"} → ${routed.id}` : modelLabel || "选择模型";
  const provider = currentProviderId();
  const providerName = providerSwitchLabel(provider);
  els.providerPickerLabel.textContent = providerName || "未选择";
  PiTooltip.setText(els.btnProvider, provider ? `选择供应商（当前：${providerName}）` : "选择供应商");
  const level = currentThinkingLevel();
  const levelLabel = supportsThinking() ? LEVEL_LABELS[level] || level : "";
  els.modelPickerEffort.textContent = levelLabel;
  PiTooltip.setText(
    els.modelPicker,
    levelLabel ? `选择模型与推理等级（当前：${modelLabel} · ${levelLabel}）` : `选择模型（当前：${modelLabel}）`
  );
  updateCodexFastToggle();
  if (window.PlanMode) PlanMode.sync();
  if (window.Worktrees) Worktrees.refresh();
}

/** 根面板：模型 / 推理等级两行，行尾显示当前值与抽屉入口箭头 */
function pickerRootHtml() {
  const cell = (pane, label, value) =>
    `<button type="button" class="picker-cell${openPickerPane === pane ? " active" : ""}" data-pane="${pane}" aria-expanded="${openPickerPane === pane}">` +
    `<span class="cell-label">${label}</span>` +
    `<span class="cell-value">${escapeHtml(value)}</span>` +
    '<svg class="cell-chevron" viewBox="0 0 16 16"><path d="M6.5 4l4 4-4 4"/></svg></button>';
  const level = currentThinkingLevel();
  return (
    cell("model", "模型", currentModelLabel() || "选择模型") +
    (supportsThinking() ? cell("effort", "推理等级", LEVEL_LABELS[level] || level) : "")
  );
}

function pickerModelPaneHtml() {
  const key = currentModelKey();
  const currentProvider = currentProviderId();
  const currentModels = modelsForProvider(currentProvider);
  const otherModels = state.models.filter((model) => model.provider !== currentProvider);
  const renderRow = (model, showProvider) => {
    const k = `${model.provider}/${model.id}`;
    const ctx = model.contextWindow ? fmtTokens(model.contextWindow) : "";
    const pName = providerSwitchLabel(model.provider);
    const searchName = `${model.name || ""} ${model.id} ${pName} ${model.provider}`.trim().toLowerCase();
    return (
      `<button type="button" class="picker-row ${k === key ? "active" : ""}${showProvider ? " picker-row-cross" : ""}" aria-pressed="${k === key}" data-provider="${escapeHtml(model.provider)}" data-id="${escapeHtml(model.id)}" data-name="${escapeHtml(searchName)}" data-cross="${showProvider ? "1" : ""}"${showProvider ? ' style="display:none"' : ""}>` +
      `<div class="row-main"><div class="row-title">${escapeHtml(model.name || model.id)}${model.reasoning ? '<span class="reasoning-mark" data-tip="支持思考"><svg viewBox="0 0 16 16"><path d="M8 2.2c-2.5 0-4.4 1.8-4.4 4.1 0 1.2.5 2.2 1.3 3 .5.5.8 1.2.9 1.9l.1.8h4.2l.1-.8c.1-.7.4-1.4.9-1.9.8-.8 1.3-1.8 1.3-3 0-2.3-1.9-4.1-4.4-4.1z" stroke-linejoin="round"/><path d="M6.3 13.8h3.4" stroke-linecap="round"/></svg></span>' : ""}</div>` +
      (showProvider && pName ? `<div class="row-desc">${escapeHtml(pName)}</div>` : "") +
      `</div>` +
      (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
      `<span class="check">✓</span></button>`
    );
  };
  let html = '<input class="picker-search" type="text" aria-label="搜索模型" placeholder="搜索模型（支持跨供应商）…">';
  for (const model of currentModels) html += renderRow(model, false);
  for (const model of otherModels) html += renderRow(model, true);
  html += `<div class="picker-empty" data-picker-search-empty style="${currentModels.length ? "display:none" : ""}">没有匹配的模型</div>`;
  return html;
}

function pickerEffortPaneHtml() {
  const cur = currentThinkingLevel();
  const autoRow =
    `<button type="button" class="picker-row ${cur === "auto" ? "active" : ""}" aria-pressed="${cur === "auto"}" data-level="auto">` +
    `<div class="row-main"><div class="row-title">自动 <span class="row-meta">auto</span></div>` +
    `<div class="row-desc">按消息复杂度自动选择思考强度</div></div>` +
    `<span class="check">✓</span></button>`;
  return (
    autoRow +
    state.thinkingLevels
      .map(
        (level) =>
          `<button type="button" class="picker-row ${level === cur ? "active" : ""}" aria-pressed="${level === cur}" data-level="${level}">` +
          `<div class="row-main"><div class="row-title">${LEVEL_LABELS[level] || level} <span class="row-meta">${level}</span></div>` +
          `<div class="row-desc">${LEVEL_DESCS[level] || ""}</div></div>` +
          `<span class="check">✓</span></button>`
      )
      .join("") +
    (state.thinkingLevels.length ? "" : '<div class="picker-empty">当前模型不支持推理等级</div>')
  );
}

/** 列表从两行右侧滑出（两行不动）；右侧放不下翻到左侧；两侧都放不下（小窗）堆到两行上方 */
function placePickerDrawer() {
  const drawer = els.modelDrawer;
  const root = els.modelPopover;
  const anchor = root.parentElement;
  const gap = 8;
  drawer.style.left = "";
  drawer.style.right = "";
  drawer.style.bottom = "";
  const anchorRect = anchor.getBoundingClientRect();
  if (anchorRect.right + gap + drawer.offsetWidth <= window.innerWidth - gap) {
    drawer.style.left = `${anchor.offsetWidth + gap}px`;
    return;
  }
  const leftSlot = root.offsetLeft - gap - drawer.offsetWidth;
  if (anchorRect.right - root.offsetWidth + leftSlot >= gap) {
    drawer.style.left = `${leftSlot}px`;
    return;
  }
  drawer.style.left = "0px";
  drawer.style.bottom = `${anchor.offsetHeight + root.offsetHeight + gap * 2}px`;
}

function bindPickerRows(scope) {
  scope.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () =>
      row.dataset.level ? chooseThinkingLevel(row.dataset.level) : chooseModel(row.dataset.provider, row.dataset.id)
    );
  });
  const search = scope.querySelector(".picker-search");
  if (!search) return;
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    let visible = 0;
    scope.querySelectorAll(".picker-row").forEach((row) => {
      const isCross = row.dataset.cross === "1";
      const match = q ? row.dataset.name.includes(q) : !isCross;
      row.style.display = match ? "" : "none";
      if (match) visible += 1;
    });
    const empty = scope.querySelector("[data-picker-search-empty]");
    if (empty) empty.style.display = visible ? "none" : "";
  });
}

function pickerKeyAction(event, scope) {
  if (event.key === "Escape") return "close";
  if (scope === els.modelDrawer && event.key === "ArrowLeft") return "close";
  if (scope === els.modelPopover && event.key === "ArrowRight") return "select";
  if (event.key === "Enter" && event.target.matches(".picker-search")) return "select";
  if (event.target.matches("input") && ["Home", "End"].includes(event.key)) return "ignore";
  return "move";
}

function pickerNavigationIndex(key, index, count) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key) || !count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (index < 0) return key === "ArrowUp" ? count - 1 : 0;
  return (index + (key === "ArrowUp" ? -1 : 1) + count) % count;
}

function handlePickerNavigation(event, scope) {
  const action = pickerKeyAction(event, scope);
  if (action === "ignore") return;
  if (action === "close") {
    event.preventDefault(); event.stopPropagation();
    if (scope === els.modelDrawer) togglePickerDrawer(openPickerPane);
    else closeAllPopovers({ restoreFocus: true });
    return;
  }
  const rows = [...scope.querySelectorAll(".picker-row, .picker-cell")].filter((row) => !row.hidden && row.style.display !== "none");
  const index = rows.indexOf(document.activeElement);
  if (action === "select") {
    event.preventDefault(); event.stopPropagation();
    (rows[index] || rows[0])?.click();
    return;
  }
  const next = pickerNavigationIndex(event.key, index, rows.length);
  if (next < 0) return;
  event.preventDefault(); event.stopPropagation();
  rows[next].focus();
}

for (const scope of [els.modelPopover, els.modelDrawer]) {
  scope.addEventListener("keydown", (event) => handlePickerNavigation(event, scope));
}
els.modelPicker.parentElement.addEventListener("focusout", (event) => {
  if (event.relatedTarget && !els.modelPicker.parentElement.contains(event.relatedTarget)) closeAllPopovers();
});

function renderPickerRoot() {
  els.modelPopover.innerHTML = pickerRootHtml();
  els.modelPopover.querySelectorAll(".picker-cell").forEach((cell) => {
    cell.addEventListener("click", (event) => {
      event.stopPropagation();
      togglePickerDrawer(cell.dataset.pane);
    });
  });
}

/** 抽屉开关状态：openPickerPane + 列表显隐（两行面板本身不动） */
function setPickerPaneState(pane) {
  openPickerPane = pane;
  els.modelDrawer.classList.toggle("hidden", !pane);
}

/** 模型 / 推理等级列表以抽屉形式出现在两行右侧，再点同一行收起 */
function togglePickerDrawer(pane) {
  setPickerPaneState(openPickerPane === pane ? null : pane);
  if (openPickerPane) {
    els.modelDrawer.innerHTML = openPickerPane === "model" ? pickerModelPaneHtml() : pickerEffortPaneHtml();
    bindPickerRows(els.modelDrawer);
  }
  renderPickerRoot();
  if (openPickerPane) {
    placePickerDrawer(); // 根面板高度已确定后再定位
    (els.modelDrawer.querySelector(".picker-search, .picker-row.active") || els.modelDrawer.querySelector(".picker-row"))?.focus();
  } else els.modelPopover.querySelector(`[data-pane="${pane}"]`)?.focus();
}

/** 重新打开选择器：回到根面板并收起抽屉 */
function rebuildModelPicker() {
  updatePickerLabels();
  setPickerPaneState(null);
  renderPickerRoot();
}

function providerOptionHtml(provider, name, count, active, isKey) {
  return (
    `<button class="global-provider-option${isKey ? " global-provider-key" : ""}${active ? " active" : ""}" type="button" role="option" aria-selected="${active}" data-provider="${escapeHtml(provider)}">` +
    `<span class="global-provider-name">${escapeHtml(name)}</span>` +
    (count != null ? `<span class="global-provider-count">${count} 个模型</span>` : "") +
    `<span class="global-provider-check">✓</span></button>`
  );
}

function rebuildProviderSwitcher() {
  updatePickerLabels();
  const current = currentProviderId();
  const groups = [];
  const index = new Map();
  for (const model of state.models) {
    const provider = model.provider;
    const family = providerFamilyId(provider);
    let group = index.get(family);
    if (!group) {
      group = { family, name: providerDisplayName(provider), keys: new Map() };
      index.set(family, group);
      groups.push(group);
    }
    if (!group.keys.has(provider)) group.keys.set(provider, []);
    group.keys.get(provider).push(model);
  }
  // 内核只在顶栏三段开关（及 Ctrl+Shift+K）切换，供应商列表不再重复列出。
  let html = "";
  for (const group of groups) {
    const keys = [...group.keys.entries()];
    if (keys.length === 1) {
      const [provider, models] = keys[0];
      html += providerOptionHtml(provider, group.name, models.length, provider === current, false);
      continue;
    }
    html += '<div class="global-provider-group">';
    html +=
      `<div class="global-provider-group-head">` +
      `<span class="global-provider-name">${escapeHtml(group.name)}</span>` +
      `<span class="global-provider-count">${keys[0][1].length} 个模型</span></div>`;
    for (const [provider] of keys) {
      html += providerOptionHtml(provider, providerKeyLabel(provider) || provider, null, provider === current, true);
    }
    html += "</div>";
  }
  if (!groups.length) html += '<div class="global-provider-empty">没有可用供应商</div>';
  html +=
    '<button id="provider-picker-manage" class="global-provider-manage" type="button">' +
    '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>' +
    '<span>管理供应商与模型…</span></button>';
  els.providerPickerList.innerHTML = html;
  els.providerPickerList.querySelectorAll(".global-provider-option").forEach((row) => {
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      chooseProvider(row.dataset.provider);
    });
  });
  els.providerPickerList.querySelector("#provider-picker-manage").addEventListener("click", (event) => {
    event.stopPropagation();
    closeAllPopovers();
    openProviderManager();
  });
}

function toggleProviderSwitcher() {
  const willOpen = els.providerPickerList.classList.contains("hidden");
  if (willOpen) rebuildProviderSwitcher();
  togglePopover(els.providerPickerList, els.btnProvider);
}

async function chooseProvider(provider) {
  const targetCwd = state.cwd;
  const targetFile = state.activeFile;
  if (!(await ensureConversationReady())) return;
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  if (provider === currentProviderId()) {
    closeAllPopovers();
    return;
  }
  const model = preferredModelForProvider(provider);
  const providerName = providerSwitchLabel(provider);
  if (!model) {
    toast(`供应商「${providerName}」没有可用模型`, "warning");
    return;
  }
  await chooseModel(provider, model.id, {
    status: "正在切换供应商…",
    targetCwd,
    targetFile,
    success: (selected) => `已切换供应商：${providerName} · ${selected.name || selected.id}`,
  });
}

async function chooseModel(provider, modelId, options = {}) {
  closeAllPopovers({ restoreFocus: true });
  const targetCwd = options.targetCwd !== undefined ? options.targetCwd : state.cwd;
  const targetFile = options.targetFile !== undefined ? options.targetFile : state.activeFile;
  if (!(await ensureConversationReady())) return;
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  setStatusEntry("model", options.status || "正在切换模型…");
  const res = await api.command({ type: "set_model", provider, modelId, __sessionFile: targetFile });
  setStatusEntry("model", null);
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  if (res && res.success) {
    state.session = { ...state.session, model: res.data };
    lastModelByProvider.set(res.data.provider, res.data.id);
    const levels = await api.command({ type: "get_available_thinking_levels", __sessionFile: targetFile });
    if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
    if (levels && levels.success) state.thinkingLevels = levels.data.levels;
    rebuildModelPicker();
    refreshStats();
    toast(options.success ? options.success(res.data) : `已切换模型：${res.data.name || res.data.id}`, "info", 2500);
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "模型切换失败", "error");
  }
}

async function chooseThinkingLevel(level) {
  closeAllPopovers({ restoreFocus: true });
  const targetCwd = state.cwd;
  const targetFile = state.activeFile;
  if (!(await ensureConversationReady())) return;
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  if (level === "auto") {
    state.autoThinking = true;
    updatePickerLabels();
    return;
  }
  const res = await api.command({ type: "set_thinking_level", level, __sessionFile: targetFile });
  if (res && res.success) {
    if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
    state.autoThinking = false;
    state.session = { ...state.session, thinkingLevel: level };
    updatePickerLabels();
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "思考强度设置失败", "error");
  }
}

els.modelPicker.addEventListener("click", (e) => {
  e.stopPropagation();
  const willOpen = els.modelPopover.classList.contains("hidden");
  togglePopover(els.modelPopover, els.modelPicker);
  if (willOpen) {
    rebuildModelPicker();
    // 直接滑出模型列表并聚焦搜索框，减少一次点击；左侧仍可一键切换推理等级
    togglePickerDrawer("model");
  }
});
els.btnProvider.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleProviderSwitcher();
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
    const entry = state.sessions.find((s) => s.file === state.activeFile);
    if (entry && name) entry.title = name;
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

// --- 导出会话：HTML（pi 内置）/ Markdown（主进程序列化） ----------------------

let exportMenuEl = null;

function closeExportMenu() {
  if (exportMenuEl) {
    exportMenuEl.remove();
    exportMenuEl = null;
    document.removeEventListener("click", closeExportMenuOnOutside, true);
  }
}

function closeExportMenuOnOutside(e) {
  if (exportMenuEl && !exportMenuEl.contains(e.target) && e.target !== els.btnExport) closeExportMenu();
}

async function exportSessionMarkdown() {
  if (!state.activeFile || state.activeFile.startsWith("ephemeral-")) {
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

els.btnExport.addEventListener("click", async () => {
  if (exportMenuEl) return closeExportMenu();
  const menu = document.createElement("div");
  menu.className = "wtab-menu export-menu";
  menu.innerHTML = TabsView.ctxMenuHtml([
    { act: "branches", label: "浏览会话分支（不生成摘要）" },
    { act: "html", label: "导出 HTML（含样式与代码高亮）" },
    { act: "markdown", label: "导出 Markdown（纯文本，便于归档）" },
  ]);
  document.body.appendChild(menu);
  const rect = els.btnExport.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = rect.bottom + 6 + "px";
  exportMenuEl = menu;
  document.addEventListener("click", closeExportMenuOnOutside, true);
  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    closeExportMenu();
    if (act === "branches") return openSessionBranches();
    if (act === "markdown") return exportSessionMarkdown();
    if (!(await ensureProjectReady())) return;
    const res = await api.command({ type: "export_html" });
    if (res && res.success && res.data && res.data.path) {
      toast("已导出 HTML 会话文件", "info", 4000);
      api.showItem(res.data.path);
    } else if (!res || (!res.cancelled && !res.stale)) {
      toast((res && res.error) || "导出失败", "error");
    }
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && exportMenuEl) {
    e.preventDefault();
    e.stopPropagation();
    closeExportMenu();
  }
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
  overlay.classList.remove("hidden");
  overlay.onclick = (event) => { if (event.target === overlay && !busy) overlay.classList.add("hidden"); };
  const load = async () => {
    if (busy) return;
    busy = true;
    const page = await api.piBranchPage(file, cursor).catch((error) => ({ ok: false, error: error.message }));
    busy = false;
    if (file !== state.activeFile || overlay.classList.contains("hidden")) return;
    if (!page.ok) { modal.textContent = page.error || "读取分支失败"; const close = document.createElement("button"); close.className = "btn"; close.textContent = "关闭"; close.onclick = () => overlay.classList.add("hidden"); modal.appendChild(close); return; }
    cursor = page.cursor; entries.push(...page.entries);
    modal.innerHTML = `<h3>会话分支</h3><p class="modal-message">叶子：${escapeHtml(page.leafId || "空")} · ${entries.length}/${page.total} 条目。切换不生成付费摘要、不删除原历史或回退文件。</p><div class="session-branch-list"></div><div class="modal-buttons">${page.hasMore ? '<button class="btn" id="branch-more">加载更多</button>' : ""}<button class="btn" id="branch-close">关闭</button></div>`;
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
              overlay.classList.add("hidden");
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
    modal.querySelector("#branch-close").onclick = () => overlay.classList.add("hidden");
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

const runMetricsState = {
  byFile: new Map(), // sessionFile -> { llmMs, decodeMs, decodeTokens, ttftMs, ttftSteps }
  stepStartedAt: null,
  firstDeltaAt: null,
};

function metricsFileKey() {
  return state.activeFile || "__pending__";
}

/** 新的助手步开始（message_start）：起计时，等首个增量。 */
function noteRunStepStart() {
  runMetricsState.stepStartedAt = Date.now();
  runMetricsState.firstDeltaAt = null;
}

/** 首个流式增量到达：tok/s 的窗口从这里开始（不含首字等待）。 */
function noteRunStepDelta() {
  if (runMetricsState.stepStartedAt && !runMetricsState.firstDeltaAt) runMetricsState.firstDeltaAt = Date.now();
}

/** 一步结束（message_end）：把本步用时与输出 token 累加进会话总计并刷新指标行。 */
function noteRunStepEnd(usage) {
  const next = PiRunMetrics.addStep(runMetricsState.byFile.get(metricsFileKey()), {
    outputTokens: usage && usage.output,
    startedAt: runMetricsState.stepStartedAt,
    firstDeltaAt: runMetricsState.firstDeltaAt,
    endedAt: Date.now(),
  });
  if (next) runMetricsState.byFile.set(metricsFileKey(), next);
  runMetricsState.stepStartedAt = null;
  runMetricsState.firstDeltaAt = null;
  refreshRunMetrics();
}

/** 重算并渲染指标行；没有可展示的数据时整行隐藏。 */
function refreshRunMetrics() {
  if (!els.composerMetrics || !window.PiRunMetrics) return false;
  const summary = PiRunMetrics.summarize({
    stats: state.stats,
    blocks: state.blocks,
    timing: runMetricsState.byFile.get(metricsFileKey()) || null,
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
// Codex Fast 模式开关
// ---------------------------------------------------------------------------

let codexAccountStatus = { connected: false, fastMode: false };

async function refreshCodexStatus() {
  try {
    const result = await api.getCodexAccountStatus();
    if (result && result.ok) {
      codexAccountStatus = result;
      state.codexAccountConnected = result.connected === true;
      state.codexFastMode = result.fastMode === true;
      updateCodexFastToggle();
    }
  } catch (error) {
    console.error("[codex status]", error);
  }
}

function updateCodexFastToggle() {
  const toggle = els.codexFastToggle;
  if (!toggle) return;

  const connected = state.codexAccountConnected === true;
  const fastMode = state.codexFastMode === true;
  // 只有 Codex 官方 OAuth 模型支持 Fast；API Key 模型不显示。
  const model = state.session && state.session.model;
  const available = connected && !!model && model.provider === "openai-codex" && model.api === "openai-codex-responses";

  toggle.classList.toggle("hidden", !available);
  toggle.disabled = !available;
  toggle.setAttribute("aria-checked", fastMode ? "true" : "false");
  toggle.classList.toggle("active", fastMode);
  toggle.setAttribute("data-tip", fastMode ? "关闭 Fast 模式" : "开启 Fast 模式");
}

els.codexFastToggle.addEventListener("click", async (e) => {
  e.stopPropagation();
  const toggle = els.codexFastToggle;
  const enabled = state.codexFastMode !== true;
  toggle.disabled = true;

  try {
    const result = await api.setCodexFastMode(enabled);
    if (result && result.ok) {
      codexAccountStatus.fastMode = result.fastMode === true;
      state.codexFastMode = result.fastMode === true;
      updateCodexFastToggle();
      toast(
        state.codexFastMode ? "已开启 Fast 模式" : "已关闭 Fast 模式",
        "info",
        2000
      );
    } else {
      throw new Error((result && result.error) || "设置 Fast 模式失败");
    }
  } catch (error) {
    const message = errorText(error);
    if (message.includes("CODEX_FAST_REQUIRES_OAUTH")) {
      toast("只有已登录 Codex 官方账户才能使用 Fast 模式", "error");
    } else {
      showErrorToast("设置 Fast 模式失败", message);
    }
  } finally {
    updateCodexFastToggle();
  }
});

// 初始加载时检查 Codex 状态
refreshCodexStatus();

