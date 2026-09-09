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
const lastModelByProvider = new Map();

function closeAllPopovers() {
  for (const pop of [els.modelPopover, els.thinkingPopover, els.themePopover, els.statsPopover, els.providerPickerList].filter(Boolean)) {
    pop.classList.add("hidden");
  }
  for (const btn of [els.modelPicker, els.thinkingPicker, els.btnTheme, els.stats, els.btnProvider].filter(Boolean)) {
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
  const modelLabel = current ? current.name || current.id : "";
  els.modelPickerLabel.textContent = isUnknownIdentity(modelLabel) ? "选择模型" : modelLabel;
  const provider = currentProviderId();
  const providerName = providerSwitchLabel(provider);
  els.providerPickerLabel.textContent = providerName || "未选择";
  PiTooltip.setText(els.btnProvider, provider ? `选择供应商（当前：${providerName}）` : "选择供应商");
  const cur = state.autoThinking ? "auto" : (state.session && state.session.thinkingLevel) || "off";
  els.thinkingPickerLabel.textContent = `思考 · ${LEVEL_LABELS[cur] || cur}`;
}

function rebuildModelPicker() {
  updatePickerLabels();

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
  els.modelPopover.innerHTML = html;

  els.modelPopover.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () => chooseModel(row.dataset.provider, row.dataset.id));
  });
  const search = els.modelPopover.querySelector(".picker-search");
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    els.modelPopover.querySelectorAll(".picker-row").forEach((row) => {
      row.style.display = !q || row.dataset.name.includes(q) ? "" : "none";
    });
  });
  search.addEventListener("keydown", (e) => e.stopPropagation());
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
    if (levels && levels.success) {
      state.thinkingLevels = levels.data.levels;
      rebuildThinkingPicker();
    }
    rebuildModelPicker();
    updateStatusRight();
    refreshStats();
    toast(options.success ? options.success(res.data) : `已切换模型：${res.data.name || res.data.id}`, "info", 2500);
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "模型切换失败", "error");
  }
}

function rebuildThinkingPicker() {
  const cur = state.autoThinking ? "auto" : (state.session && state.session.thinkingLevel) || "off";
  els.thinkingPickerLabel.textContent = `思考 · ${LEVEL_LABELS[cur] || cur}`;
  const supportsThinking = !!(state.session && state.session.model && state.session.model.reasoning);
  const autoRow = supportsThinking
    ? `<div class="picker-row ${cur === "auto" ? "active" : ""}" data-level="auto">` +
      `<div class="row-main"><div class="row-title">自动 <span class="row-meta">auto</span></div>` +
      `<div class="row-desc">按消息复杂度自动选择思考强度</div></div>` +
      `<span class="check">✓</span></div>`
    : "";
  els.thinkingPopover.innerHTML = autoRow + state.thinkingLevels
    .map(
      (level) =>
        `<div class="picker-row ${level === cur ? "active" : ""}" data-level="${level}">` +
        `<div class="row-main"><div class="row-title">${LEVEL_LABELS[level] || level} <span class="row-meta">${level}</span></div>` +
        `<div class="row-desc">${LEVEL_DESCS[level] || ""}</div></div>` +
        `<span class="check">✓</span></div>`
    )
    .join("");
  els.thinkingPopover.querySelectorAll(".picker-row").forEach((row) => {
    row.addEventListener("click", () => chooseThinkingLevel(row.dataset.level));
  });
}

async function chooseThinkingLevel(level) {
  closeAllPopovers();
  const targetCwd = state.cwd;
  const targetFile = state.activeFile;
  if (!(await ensureConversationReady())) return;
  if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
  if (level === "auto") {
    state.autoThinking = true;
    rebuildThinkingPicker();
    return;
  }
  const res = await api.command({ type: "set_thinking_level", level, __sessionFile: targetFile });
  if (res && res.success) {
    if (targetCwd !== state.cwd || targetFile !== state.activeFile) return;
    state.autoThinking = false;
    state.session = { ...state.session, thinkingLevel: level };
    rebuildThinkingPicker();
  } else if (!res || (!res.cancelled && !res.stale)) {
    toast((res && res.error) || "思考强度设置失败", "error");
  }
}

els.modelPicker.addEventListener("click", (e) => {
  e.stopPropagation();
  rebuildModelPicker();
  togglePopover(els.modelPopover, els.modelPicker);
});
els.thinkingPicker.addEventListener("click", (e) => {
  e.stopPropagation();
  rebuildThinkingPicker();
  togglePopover(els.thinkingPopover, els.thinkingPicker);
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

// --- Token 使用统计弹层 -------------------------------------------------------

function statsRow(label, value, strong) {
  return `<div class="stats-row"><span class="stats-label">${escapeHtml(label)}</span>` +
    `<span class="stats-value${strong ? " strong" : ""}">${escapeHtml(value)}</span></div>`;
}

function renderStatsPopover() {
  const d = state.stats;
  if (!d) {
    els.statsPopover.innerHTML = '<div class="stats-empty">暂无统计数据</div>';
    return;
  }
  const t = d.tokens || {};
  const cu = d.contextUsage || {};
  const pct = cu.percent != null && isFinite(cu.percent) ? cu.percent : null;
  const barCls = pct != null && pct >= 90 ? "danger" : pct != null && pct >= 70 ? "warn" : "";

  let html = '<div class="popover-title">上下文占用</div>';
  if (pct != null) {
    html +=
      `<div class="usage-head"><span class="usage-pct">${fmtPercent(pct)}%</span>` +
      `<span class="usage-frac">${fmtTokens(cu.tokens)} / ${fmtTokens(cu.contextWindow)} tok</span></div>` +
      `<div class="usage-bar"><span class="usage-fill ${barCls}" style="width:${Math.min(100, pct)}%"></span></div>`;
  } else {
    html += '<div class="stats-empty">压缩后暂无占用数据</div>';
  }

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
  const percent = data.contextUsage && data.contextUsage.percent;
  els.stats.textContent = percent != null && isFinite(percent)
    ? `上下文 ${fmtPercent(percent)}%`
    : "上下文";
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

  toggle.disabled = !connected;
  toggle.setAttribute("aria-checked", fastMode ? "true" : "false");
  toggle.classList.toggle("active", fastMode);

  if (!connected) {
    toggle.setAttribute("data-tip", "Fast 模式仅限已登录 Codex 官方账户");
  } else {
    toggle.setAttribute("data-tip", fastMode ? "关闭 Fast 模式" : "开启 Fast 模式");
  }
}

els.codexFastToggle.addEventListener("click", async (e) => {
  e.stopPropagation();
  const toggle = els.codexFastToggle;
  if (toggle.disabled) {
    toast("请先登录 Codex 账户以使用 Fast 模式", "warning");
    return;
  }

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
    toggle.disabled = !state.codexAccountConnected;
  }
});

// 初始加载时检查 Codex 状态
refreshCodexStatus();
