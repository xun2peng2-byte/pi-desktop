"use strict";

// ---------------------------------------------------------------------------
// 会话控制：供应商、模型与思考强度选择器
// ---------------------------------------------------------------------------

const LEVEL_LABELS = { off: "关闭", auto: "自动", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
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
let openPickerPane = null; // 已展开的抽屉："model" | "effort" | null
const lastModelByProvider = new Map();

function closeAllPopovers() {
  for (const pop of [els.modelPopover, els.modelDrawer, els.permissionPopover, els.themePopover, els.statsPopover, els.providerPickerList, els.projectSwitcher].filter(Boolean)) {
    pop.classList.add("hidden");
  }
  setPickerPaneState(null);
  for (const btn of [els.modelPicker, els.permissionPicker, els.btnTheme, els.stats, els.btnProvider, els.sessionProjectPicker].filter(Boolean)) {
    btn.classList.remove("open");
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "false");
  }
  openPopoverEl = null;
}

function togglePopover(pop, btn) {
  const willOpen = pop.classList.contains("hidden");
  closeAllPopovers();
  if (willOpen) {
    pop.classList.remove("hidden");
    btn.classList.add("open");
    if (btn.hasAttribute("aria-expanded")) btn.setAttribute("aria-expanded", "true");
    openPopoverEl = pop;
    const search = pop.querySelector(".picker-search");
    if (search) setTimeout(() => search.focus(), 30);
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
  const models = modelsForProvider(currentProviderId());
  let html = '<input class="picker-search" type="text" placeholder="搜索模型…">';
  for (const model of models) {
    const k = `${model.provider}/${model.id}`;
    const ctx = model.contextWindow ? fmtTokens(model.contextWindow) : "";
    const searchName = `${model.name || ""} ${model.id}`.trim().toLowerCase();
    html +=
      `<div class="picker-row ${k === key ? "active" : ""}" data-provider="${escapeHtml(model.provider)}" data-id="${escapeHtml(model.id)}" data-name="${escapeHtml(searchName)}">` +
      `<div class="row-main"><div class="row-title">${escapeHtml(model.name || model.id)}${model.reasoning ? '<span class="reasoning-mark" data-tip="支持思考"><svg viewBox="0 0 16 16"><path d="M8 2.2c-2.5 0-4.4 1.8-4.4 4.1 0 1.2.5 2.2 1.3 3 .5.5.8 1.2.9 1.9l.1.8h4.2l.1-.8c.1-.7.4-1.4.9-1.9.8-.8 1.3-1.8 1.3-3 0-2.3-1.9-4.1-4.4-4.1z" stroke-linejoin="round"/><path d="M6.3 13.8h3.4" stroke-linecap="round"/></svg></span>' : ""}</div></div>` +
      (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
      `<span class="check">✓</span></div>`;
  }
  if (!models.length) html += '<div class="picker-empty">当前供应商没有可用模型</div>';
  return html;
}

function pickerEffortPaneHtml() {
  const cur = currentThinkingLevel();
  const autoRow =
    `<div class="picker-row ${cur === "auto" ? "active" : ""}" data-level="auto">` +
    `<div class="row-main"><div class="row-title">自动 <span class="row-meta">auto</span></div>` +
    `<div class="row-desc">按消息复杂度自动选择思考强度</div></div>` +
    `<span class="check">✓</span></div>`;
  return (
    autoRow +
    state.thinkingLevels
      .map(
        (level) =>
          `<div class="picker-row ${level === cur ? "active" : ""}" data-level="${level}">` +
          `<div class="row-main"><div class="row-title">${LEVEL_LABELS[level] || level} <span class="row-meta">${level}</span></div>` +
          `<div class="row-desc">${LEVEL_DESCS[level] || ""}</div></div>` +
          `<span class="check">✓</span></div>`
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
    scope.querySelectorAll(".picker-row").forEach((row) => {
      row.style.display = !q || row.dataset.name.includes(q) ? "" : "none";
    });
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
  setTimeout(() => search.focus(), 30);
}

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
  if (openPickerPane) placePickerDrawer(); // 根面板高度已确定后再定位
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
  let html = "";
  // 内核是模型之外的另一层选择：列在最上面，点一下切内核并新开会话。
  if (typeof KernelSwitch !== "undefined") {
    const activeKernel = KernelSwitch.currentId();
    html += '<div class="global-provider-group kernel-group">' +
      '<div class="global-provider-group-head"><span class="global-provider-name">内核</span></div>' +
      KernelSwitch.KERNELS.map((kernel) =>
        `<button class="global-provider-option kernel-option${kernel.id === activeKernel ? " active" : ""}" type="button" role="option" aria-selected="${kernel.id === activeKernel}" data-kernel="${kernel.id}">` +
        `<span class="global-provider-name">${escapeHtml(kernel.title)}</span><span class="global-provider-check">✓</span></button>`
      ).join("") +
      "</div>";
  }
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
  els.providerPickerList.querySelectorAll(".kernel-option").forEach((row) => {
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      closeAllPopovers();
      KernelSwitch.select(row.dataset.kernel);
    });
  });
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
  closeAllPopovers();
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
    updateStatusRight();
    refreshStats();
    toast(options.success ? options.success(res.data) : `已切换模型：${res.data.name || res.data.id}`, "info", 2500);
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "模型切换失败", "error");
  }
}

async function chooseThinkingLevel(level) {
  closeAllPopovers();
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
  if (willOpen) rebuildModelPicker();
});
els.btnProvider.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleProviderSwitcher();
});

let nameTimer = null;
els.sessionName.addEventListener("input", () => {
  clearTimeout(nameTimer);
  nameTimer = setTimeout(async () => {
    const name = els.sessionName.value.trim();
    if (!(await ensureProjectReady())) return;
    const res = await api.command({ type: "set_session_name", name });
    if (res && res.success) {
      refreshSessionsDebounced();
      if (window.WorkspaceTabs) WorkspaceTabs.render(); // 标签标题即时更新
    }
  }, 700);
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
  if (e.key === "Escape" && exportMenuEl) closeExportMenu();
});

let statsRefreshPromise = null;
async function openSessionBranches() {
  const file = state.activeFile;
  if (!file || (state.session?.kernel || "pi") !== "pi") { toast("仅 Pi 会话支持分支浏览", "warning"); return; }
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
    for (const entry of entries) {
      const button = document.createElement("button"); button.className = "btn session-branch-row";
      button.textContent = `${entry.id === page.leafId ? "●" : entry.active ? "│" : "◇"} ${entry.id} ← ${entry.parentId || "root"} · ${entry.role || entry.type} · ${entry.preview || entry.label || ""}`;
      button.disabled = state.isStreaming;
      button.onclick = async () => {
        if (file !== state.activeFile || busy) return;
        if (!await confirmDialog({ title: "切换会话分支", message: "从此条目继续对话；旧分支仍保留，工作区文件不会自动回退。", okText: "切换" })) return;
        busy = true;
        try { const result = await api.piNavigateBranch(file, entry.id); if (!result.ok) throw new Error(result.error);
          if (file === state.activeFile) applyConnectData(result.bundle); overlay.classList.add("hidden"); }
        catch (error) { toast(error.message || "分支切换失败", "error"); }
        finally { busy = false; }
      };
      list.appendChild(button);
    }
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
    if (!els.statsPopover.classList.contains("hidden")) renderStatsPopover();
  })().finally(() => {
    statsRefreshPromise = null;
    if (statsRefreshQueued) {
      statsRefreshQueued = false;
      refreshStats();
    }
  });
  return statsRefreshPromise;
}

// --- 上下文占用环 + 构成面板（对齐 dsh 的 composer 占用指示） -------------------

/** 环几何：14px viewBox、2px 描边，与 dsh 的占用环一致 */
const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 面板图例行：数组顺序即分段条的颜色顺序 */
const CONTEXT_ROWS = [
  { key: "systemTokens", label: "系统提示词", cls: "ctx-system" },
  { key: "toolsTokens", label: "工具定义", cls: "ctx-tools" },
  { key: "messageTokens", label: "对话消息", cls: "ctx-messages" },
];

els.stats.innerHTML =
  '<svg class="ctx-ring" viewBox="0 0 14 14" aria-hidden="true">' +
  `<circle class="ctx-ring-track" cx="7" cy="7" r="${RING_RADIUS}"/>` +
  `<circle class="ctx-ring-fill" cx="7" cy="7" r="${RING_RADIUS}" transform="rotate(-90 7 7)"/>` +
  "</svg>";

function contextPercent() {
  const cu = (state.stats && state.stats.contextUsage) || {};
  return cu.percent != null && isFinite(cu.percent) ? cu.percent : null;
}

function renderContextRing(percent) {
  const clamped = percent == null ? 0 : Math.max(0, Math.min(100, percent));
  const fill = els.stats.querySelector(".ctx-ring-fill");
  if (fill) fill.style.strokeDasharray = `${(RING_CIRCUMFERENCE * clamped) / 100} ${RING_CIRCUMFERENCE}`;
  els.stats.classList.toggle("warn", percent != null && percent >= 70);
  els.stats.classList.toggle("danger", percent != null && percent >= 90);
  els.stats.classList.toggle("idle", percent == null);
  PiTooltip.setText(els.stats, percent == null ? "上下文占用（压缩后暂无数据）" : `上下文已用 ${fmtPercent(percent)}%`);
}

/** 上下文构成总量；扩展未上报（如 Codex 通道）时为 0 */
function contextBreakdownTotal() {
  const bd = state.contextBreakdown;
  if (!bd) return 0;
  return CONTEXT_ROWS.reduce((sum, row) => sum + (Number(bd[row.key]) || 0), 0);
}

function statsRow(label, value, strong) {
  return `<div class="stats-row"><span class="stats-label">${escapeHtml(label)}</span>` +
    `<span class="stats-value${strong ? " strong" : ""}">${escapeHtml(value)}</span></div>`;
}

/** 占用条：有构成数据时按构成比例切段，否则退化为单段总量 */
function contextBarHtml(percent) {
  const bd = state.contextBreakdown;
  const total = contextBreakdownTotal();
  const segments = total > 0
    ? CONTEXT_ROWS.map((row) => ({ cls: row.cls, width: (percent * (Number(bd[row.key]) || 0)) / total }))
    : [{ cls: "", width: percent }];
  return segments
    .filter((segment) => segment.width > 0)
    .map((segment) => `<span class="ctx-seg ${segment.cls}" style="width:${segment.width}%"></span>`)
    .join("");
}

function contextSectionHtml() {
  const pct = contextPercent();
  if (pct == null) return '<div class="popover-title">上下文</div><div class="stats-empty">压缩后暂无占用数据</div>';
  const cu = state.stats.contextUsage;
  const total = contextBreakdownTotal();
  let html =
    '<div class="ctx-head"><span class="ctx-headline">上下文已用</span>' +
    `<span class="ctx-pct">${fmtPercent(pct)}%</span>` +
    `<span class="ctx-figures">~${fmtTokens(cu.tokens)} / ${fmtTokens(cu.contextWindow)}</span></div>` +
    `<div class="ctx-bar">${contextBarHtml(pct)}</div>`;
  if (total > 0) {
    html += '<p class="stats-empty">构成分段为估算；总量以 Pi 报告为准。</p>';
    html += '<div class="ctx-legend">' + CONTEXT_ROWS.map((row) =>
      `<div class="ctx-legend-row"><span class="ctx-swatch ${row.cls}"></span>` +
      `<span class="ctx-legend-label">${row.label}</span>` +
      `<span class="ctx-legend-value">~${fmtTokens(state.contextBreakdown[row.key])}</span></div>`).join("") + "</div>";
  }
  return html;
}

function renderStatsPopover() {
  const d = state.stats;
  if (!d) {
    els.statsPopover.innerHTML = '<div class="stats-empty">暂无统计数据</div>';
    return;
  }
  const t = d.tokens || {};

  let html = contextSectionHtml();

  html += '<div class="popover-title">Token 明细</div><div class="stats-grid">';
  html += statsRow("输入", fmtTokens(t.input));
  html += statsRow("输出", fmtTokens(t.output));
  html += statsRow("缓存读取", fmtTokens(t.cacheRead));
  html += statsRow("缓存写入", fmtTokens(t.cacheWrite));
  html += statsRow("总计", fmtTokens(t.total), true);
  html += "</div>";

  html += '<div class="popover-title">会话</div><div class="stats-grid">';
  html += statsRow("用户消息", String(d.userMessages ?? 0));
  html += statsRow("助手消息", String(d.assistantMessages ?? 0));
  html += statsRow("工具调用", String(d.toolCalls ?? 0));
  html += statsRow("总消息数", String(d.totalMessages ?? 0));
  html += "</div>";

  if (typeof d.cost === "number") {
    html += '<div class="popover-title">成本</div>';
    html += `<div class="stats-cost">$${d.cost.toFixed(4)}</div>`;
  }
  els.statsPopover.innerHTML = html;
}

/** 内置扩展上报的上下文构成（{systemTokens, toolsTokens, messageTokens} 或 null） */
function applyContextBreakdown(payload) {
  state.contextBreakdown = payload && typeof payload === "object" ? payload : null;
  if (!els.statsPopover.classList.contains("hidden")) renderStatsPopover();
}

els.stats.addEventListener("click", (e) => {
  e.stopPropagation();
  renderStatsPopover();
  togglePopover(els.statsPopover, els.stats);
  if (!els.statsPopover.classList.contains("hidden")) refreshStats();
});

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
  state.stats = data;
  const percent = data.contextUsage && data.contextUsage.percent != null && isFinite(data.contextUsage.percent)
    ? data.contextUsage.percent
    : null;
  renderContextRing(percent);
  if (typeof updateStatusRight === "function") updateStatusRight();
  maybeWarnContextUsage(percent);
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
  // Codex 内核与 Pi 内核的官方 OAuth 模型共用 Fast；API Key / 其他内核不显示。
  const kernelId = (state.session && state.session.kernel) || (state.agentKernel && state.agentKernel.id) || "pi";
  const model = state.session && state.session.model;
  const available = connected && (kernelId === "codex" ||
    (kernelId === "pi" && model && model.provider === "openai-codex" && model.api === "openai-codex-responses"));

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
    const message = error && error.message ? error.message : String(error);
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

// ---------------------------------------------------------------------------
// Agent 权限档位选择器（Codex / DeepSeek Harness）
//
// 权限是内核级设置，不是会话设置：
//   - dsh 的 ACP profile 不暴露沙箱切换，沙箱预设由 dsh 自己的 permission-presets 决定，
//     桌面端只能选「request_permission 转给用户」还是「自动放行」，所以不提供只读档位；
//   - codex 三档都能映射到 app-server 的 sandbox / approvalPolicy。
// 切换不重启内核：新档位热下发给在跑的适配器（dsh 立即生效，codex 下一轮生效）。
// ---------------------------------------------------------------------------

const PERMISSION_MODES = Object.freeze({
  codex: Object.freeze([
    Object.freeze({ id: "read-only", label: "只读", desc: "沙箱只读：只能读文件，禁止写入与有副作用的命令" }),
    Object.freeze({ id: "workspace", label: "工作区", desc: "只能修改当前工作区，越权操作先询问" }),
    Object.freeze({ id: "full-access", label: "完全访问", desc: "不设沙箱，自动放行所有操作" }),
  ]),
  dsh: Object.freeze([
    Object.freeze({ id: "workspace", label: "工作区", desc: "沿用 dsh 自己的沙箱预设，权限请求转给用户确认" }),
    Object.freeze({ id: "full-access", label: "完全访问", desc: "自动放行 dsh 的所有权限请求" }),
  ]),
});

function permissionKernelId() {
  return (state.session && state.session.kernel) || (state.agentKernel && state.agentKernel.id) || "pi";
}

function permissionModes() {
  return PERMISSION_MODES[permissionKernelId()] || [];
}

function currentPermissionMode() {
  const modes = permissionModes();
  if (!modes.length) return "";
  const raw = state.agentKernel && state.agentKernel.permissionMode;
  const normalized = raw === "read-only" || raw === "full-access" ? raw : "workspace";
  return modes.some((mode) => mode.id === normalized) ? normalized : modes[0].id;
}

function updatePermissionPicker() {
  const picker = els.permissionPicker;
  if (!picker) return;
  const modes = permissionModes();
  const available = modes.length > 0;
  picker.classList.toggle("hidden", !available);
  if (!available) {
    if (openPopoverEl === els.permissionPopover) closeAllPopovers();
    return;
  }
  const current = modes.find((mode) => mode.id === currentPermissionMode()) || modes[0];
  els.permissionPickerLabel.textContent = current.label;
  PiTooltip.setText(picker, `Agent 权限（当前：${current.label}）`);
}

function permissionPopoverHtml() {
  const current = currentPermissionMode();
  return permissionModes()
    .map(
      (mode) =>
        `<div class="picker-row ${mode.id === current ? "active" : ""}" data-mode="${mode.id}" role="menuitemradio" aria-checked="${mode.id === current}">` +
        `<div class="row-main"><div class="row-title">${escapeHtml(mode.label)} <span class="row-meta">${mode.id}</span></div>` +
        `<div class="row-desc">${escapeHtml(mode.desc)}</div></div>` +
        `<span class="check">✓</span></div>`
    )
    .join("");
}

function togglePermissionPicker() {
  const willOpen = els.permissionPopover.classList.contains("hidden");
  if (willOpen) {
    els.permissionPopover.innerHTML = permissionPopoverHtml();
    els.permissionPopover.querySelectorAll(".picker-row").forEach((row) => {
      row.addEventListener("click", (event) => {
        event.stopPropagation();
        choosePermission(row.dataset.mode);
      });
    });
  }
  togglePopover(els.permissionPopover, els.permissionPicker);
}

async function choosePermission(modeId) {
  closeAllPopovers();
  const target = permissionModes().find((mode) => mode.id === modeId);
  if (!target || modeId === currentPermissionMode()) return;
  try {
    const result = await api.setAgentKernelPermission(modeId);
    if (!result || !result.ok) throw new Error((result && result.error) || "设置权限档位失败");
    state.agentKernel = result.kernel || { ...(state.agentKernel || {}), permissionMode: modeId };
    updatePermissionPicker();
    // 从列表点开的外部内核会话会隐含切内核：档位落在该内核上，顶栏也要跟着对齐。
    if (typeof KernelSwitch !== "undefined" && KernelSwitch && typeof KernelSwitch.render === "function") KernelSwitch.render();
    toast(`Agent 权限已切换为「${target.label}」`, "success", 2500);
  } catch (error) {
    showErrorToast("设置 Agent 权限失败", String(error && error.message ? error.message : error));
  }
}

if (els.permissionPicker) {
  els.permissionPicker.addEventListener("click", (event) => {
    event.stopPropagation();
    togglePermissionPicker();
  });
  updatePermissionPicker();
}
