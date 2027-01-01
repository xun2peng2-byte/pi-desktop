// ACP 协作指挥控制器：整合在 Antigravity ACP 会话的模型选择弹层中，
// 未开启时保持工具栏单模型展示；开启后在主模型按钮中合并显示「主模型 → 执行模型」，
// 并支持在模型弹层的协作子视图里指定 Pi 执行模型、推理等级、Worktree 隔离与实时任务控制。
"use strict";

/* global api, state, els, escapeHtml, toast, showErrorToast, closeAllPopovers, updatePickerLabels, renderModelPopover, providerSwitchLabel, fmtTokens, refreshLivePiWorkerCards, Worktrees, scheduleInspectorWorkspaceRefresh, scheduleSessionFileChangesRefresh */

window.AcpOrchestrator = (() => {
  const WORKER_THINKING_OPTIONS = [
    ["default", "默认"],
    ["low", "低"],
    ["medium", "中"],
    ["high", "高"],
    ["xhigh", "极高"],
  ];

  const COLLAB_ICON =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg>';
  const BACK_ICON =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 4L5.8 8l4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  let status = null;
  let piModels = [];
  let busy = false;
  let subviewOpen = false;
  let lastRunningCount = 0;
  let refreshPromise = null;
  let workerUiRaf = 0;
  let pendingRunningChanged = false;
  const workersById = new Map();
  const workerListeners = new Set();

  function hasWorkerSession() {
    return !!state.session;
  }

  function isSubviewOpen() {
    if (!hasWorkerSession()) subviewOpen = false;
    return subviewOpen;
  }

  function closeSubview() {
    subviewOpen = false;
  }

  function currentPiModels() {
    const fromState = Array.isArray(state.models)
      ? state.models.filter((m) => m && m.provider && m.id)
      : [];
    const merged = [];
    const seen = new Set();
    for (const list of [fromState, piModels]) {
      for (const m of list) {
        if (!m || !m.provider || !m.id) continue;
        const key = `${m.provider}/${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(m);
      }
    }
    return merged;
  }

  function groupedPiModels() {
    const models = currentPiModels();
    const currentProvider = status && status.resolvedModel ? status.resolvedModel.provider : (status && status.provider) || "";
    const groups = new Map();
    for (const model of models) {
      if (!groups.has(model.provider)) groups.set(model.provider, []);
      groups.get(model.provider).push(model);
    }
    return [...groups.entries()].sort((a, b) => (b[0] === currentProvider) - (a[0] === currentProvider));
  }

  function activeModelDisplay() {
    if (!status) return "";
    if (status.resolvedModel) return status.resolvedModel.name || status.resolvedModel.id;
    if (status.modelId) return status.modelId;
    const first = currentPiModels()[0];
    return first ? (first.name || first.id) : "";
  }

  function runningWorkers() {
    return [...workersById.values()].filter((w) => w && (w.status === "starting" || w.status === "running"));
  }

  function recentWorkers() {
    return [...workersById.values()]
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 6);
  }

  function getToolbarState() {
    const visible = hasWorkerSession();
    const enabled = visible && !!(status && status.enabled);
    return {
      visible,
      enabled,
      modelName: enabled ? activeModelDisplay() : "",
      running: enabled ? runningWorkers().length : 0,
    };
  }

  function isModelPopoverOpen() {
    return !!(typeof els !== "undefined" && els && els.modelPopover && !els.modelPopover.classList.contains("hidden"));
  }

  function syncHostUi({ rerenderPopover = true } = {}) {
    if (typeof updatePickerLabels === "function") updatePickerLabels();
    if (rerenderPopover && isModelPopoverOpen() && typeof renderModelPopover === "function") {
      renderModelPopover();
    }
  }

  /** 主模型弹层底部的紧凑协作入口行（所有内核） */
  function renderModelPopoverSectionHtml() {
    if (!hasWorkerSession()) return "";
    const enabled = !!(status && status.enabled);
    const modelName = activeModelDisplay();
    const running = runningWorkers().length;
    const meta = enabled
      ? (modelName ? `→ ${modelName}` : "已开启 · 选择执行模型")
      : "跨内核委派任务";
    return (
      `<div class="model-popover-collab${enabled ? " active" : ""}">` +
      `<button type="button" class="model-popover-collab-main" data-orch-open>` +
      `<span class="model-popover-collab-icon" aria-hidden="true">${COLLAB_ICON}</span>` +
      `<span class="model-popover-collab-copy">` +
      `<span class="model-popover-collab-title">协作模式</span>` +
      `<span class="model-popover-collab-meta">${escapeHtml(meta)}</span>` +
      `</span>` +
      (running > 0 ? `<span class="model-picker-collab-badge" aria-label="${running} 个协作任务运行中">${running}</span>` : "") +
      `<span class="model-popover-collab-chevron" aria-hidden="true">›</span>` +
      `</button>` +
      `<button type="button" class="model-popover-collab-switch${enabled ? " active" : ""}" data-orch-toggle role="switch" aria-checked="${enabled}" aria-label="${enabled ? "关闭协作模式" : "开启协作模式"}"${busy ? " disabled" : ""}>` +
      `<span class="model-popover-collab-knob" aria-hidden="true"></span>` +
      `</button>` +
      `</div>`
    );
  }

  function renderWorkersListHtml() {
    const workers = recentWorkers();
    if (!workers.length) return "";
    return (
      `<div class="acp-orch-workers">` +
      `<div class="model-popover-caption">协作任务（点击打开实时详情）</div>` +
      workers.map((w) => {
        const isRunning = w.status === "starting" || w.status === "running";
        const stateDot = isRunning
          ? '<span class="acp-orch-spin"></span>'
          : w.status === "completed"
            ? '<span class="acp-orch-ok">✓</span>'
            : '<span class="acp-orch-err">×</span>';
        return (
          `<div class="acp-orch-worker-row" data-open-worker="${escapeHtml(w.id)}">` +
          `<button type="button" class="acp-orch-worker-main" data-open-worker="${escapeHtml(w.id)}">` +
          `${stateDot}` +
          `<span class="acp-orch-worker-copy"><strong>${escapeHtml(w.title || w.modelName || w.id)}</strong><span>${escapeHtml(w.modelName || w.modelId)} · ${escapeHtml(w.currentActivity || w.status)}</span><span>${["input","output","cacheRead","cacheWrite"].reduce((n,k) => n + (Number(w.usage?.[k]) || 0), 0).toLocaleString()} tokens · ${w.usage?.cost > 0 ? "$" + Number(w.usage.cost).toFixed(5) : "暂无计费数据"}</span></span>` +
          `</button>` +
          (isRunning ? `<button type="button" class="acp-orch-worker-stop" data-abort-worker="${escapeHtml(w.id)}" title="停止任务">停止</button>` : "") +
          `</div>`
        );
      }).join("") +
      `</div>`
    );
  }

  /** 模型弹层内的协作配置子视图 */
  function renderSubviewHtml() {
    const enabled = !!(status && status.enabled);
    const selectedKey = status && status.resolvedModel
      ? `${status.resolvedModel.provider}/${status.resolvedModel.id}`
      : (status && status.provider && status.modelId ? `${status.provider}/${status.modelId}` : "");
    const thinking = (status && status.thinkingLevel) || "default";
    const worktreeDefault = !!(status && status.worktreeDefault);

    let listHtml = "";
    const groups = groupedPiModels();
    const allow = status?.allowedProviders;
    const policyButton = (key, name, active) => `<button type="button" data-worker-policy="${escapeHtml(key)}" aria-pressed="${active}"${busy ? " disabled" : ""}>${escapeHtml(name)}</button>`;
    const policies = policyButton("lock", "锁定默认模型", !!status?.lockModel) +
      policyButton("parent", "允许使用父模型", status?.allowParentModel !== false);
    const providers = policyButton("all", "所有供应商", !Array.isArray(allow)) + groups.map(([provider]) =>
      policyButton("provider:" + provider, provider, !!allow?.includes(provider))).join("");
    for (const [provider, models] of groups) {
      const providerLabel = typeof providerSwitchLabel === "function" ? (providerSwitchLabel(provider) || provider) : provider;
      listHtml +=
        `<div class="model-group" role="group" aria-label="${escapeHtml(providerLabel)}">` +
        `<div class="model-popover-caption">${escapeHtml(providerLabel)}</div>` +
        models.map((model) => {
          const key = `${model.provider}/${model.id}`;
          const active = key === selectedKey;
          const ctx = model.contextWindow && typeof fmtTokens === "function" ? fmtTokens(model.contextWindow) : "";
          const searchName = `${model.name || ""} ${model.id} ${providerLabel} ${model.provider}`.trim().toLowerCase();
          return (
            `<button type="button" class="picker-row${active ? " active" : ""}" role="option" aria-selected="${active}" ${allow && !allow.includes(model.provider) ? "disabled " : ""}data-worker-provider="${escapeHtml(model.provider)}" data-worker-id="${escapeHtml(model.id)}" data-name="${escapeHtml(searchName)}">` +
            `<span class="row-main"><span class="row-title">${escapeHtml(model.name || model.id)}</span></span>` +
            (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
            '<span class="check" aria-hidden="true">✓</span></button>'
          );
        }).join("") +
        "</div>";
    }

    const workersHtml = renderWorkersListHtml();

    const thinkingButtons = WORKER_THINKING_OPTIONS
      .map(([level, text]) => `<button type="button" data-worker-thinking="${escapeHtml(level)}" aria-pressed="${thinking === level}">${escapeHtml(text)}</button>`)
      .join("");

    return (
      `<div class="acp-orch-subhead">` +
      `<button type="button" class="acp-orch-back" data-orch-back aria-label="返回模型列表">${BACK_ICON}<span>返回</span></button>` +
      `<span class="acp-orch-subhead-title">协作模式</span>` +
      `<button type="button" class="model-popover-collab-switch${enabled ? " active" : ""}" data-orch-toggle role="switch" aria-checked="${enabled}" aria-label="${enabled ? "关闭协作模式" : "开启协作模式"}"${busy ? " disabled" : ""}>` +
      `<span class="model-popover-collab-knob" aria-hidden="true"></span>` +
      `</button>` +
      `</div>` +
      `<div class="acp-orch-subdesc">允许 Pi、Codex 和 Antigravity 互相委派任务，已打开的会话可能需要重新加载</div>` +
      `<div class="worker-policies">${policies}</div><div aria-label="允许的供应商" class="worker-policies worker-providers">${providers}</div>` +
      `<input class="picker-search" type="text" aria-label="搜索 Pi 执行模型" placeholder="搜索执行模型（如 GPT-6.2-Sol）…" spellcheck="false" autocomplete="off">` +
      `<div class="model-list" role="listbox" aria-label="Pi 执行模型">${listHtml}` +
      `<div class="model-popover-empty" data-picker-search-empty${groups.length ? " hidden" : ""}>${groups.length ? "没有匹配的 执行模型" : "暂未检测到 执行模型，请先在「模型与供应商」中配置"}</div></div>` +
      `<div class="model-popover-effort"><div class="model-popover-caption">执行模型推理等级</div><div class="ui-seg" role="group" aria-label="执行模型推理等级">${thinkingButtons}</div></div>` +
      `<div class="acp-orch-option-row">` +
      `<span>并行默认 Git Worktree 隔离</span>` +
      `<button type="button" class="model-popover-collab-switch${worktreeDefault ? " active" : ""}" data-orch-worktree role="switch" aria-checked="${worktreeDefault}" aria-label="${worktreeDefault ? "关闭默认 Git Worktree 隔离" : "开启默认 Git Worktree 隔离"}"${busy ? " disabled" : ""}>` +
      `<span class="model-popover-collab-knob" aria-hidden="true"></span>` +
      `</button>` +
      `</div>` +
      workersHtml
    );
  }

  function focusModelPopoverAfterSwitch() {
    if (!isModelPopoverOpen()) return;
    els.modelPopover.querySelector(".picker-row.active")?.scrollIntoView({ block: "center" });
    els.modelPopover.querySelector(".picker-search")?.focus();
  }

  function openSubview() {
    if (!hasWorkerSession()) return;
    subviewOpen = true;
    if (typeof renderModelPopover === "function") renderModelPopover();
    focusModelPopoverAfterSwitch();
    // 延迟启动刷新至首帧空闲，避免与 boot 阶段核心会话 IPC 抢占带宽。
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(() => { void refresh(); }, { timeout: 1500 });
  } else if (typeof setTimeout === "function") {
    setTimeout(() => { void refresh(); }, 400);
  } else {
    void refresh();
  }
  }

  function returnToModels() {
    if (!subviewOpen) return false;
    subviewOpen = false;
    if (typeof renderModelPopover === "function") renderModelPopover();
    focusModelPopoverAfterSwitch();
    return true;
  }

  async function applyPatch(patch, successMessage = "") {
    if (busy || !api || typeof api.piWorkerConfigure !== "function") return;
    busy = true;
    syncHostUi();
    try {
      const result = await api.piWorkerConfigure(patch);
      if (!result || !result.ok) throw new Error((result && result.error) || "保存协作配置失败");
      applyStatus(result);
      if (successMessage) toast(successMessage, "info", 2600);
    } catch (error) {
      showErrorToast("协作模式设置失败", error.message || String(error));
    } finally {
      busy = false;
      syncHostUi();
    }
  }

  function applyStatus(next) {
    if (!next || !next.ok) return;
    status = next;
    if (Array.isArray(next.workers)) {
      for (const w of next.workers) {
        if (w && w.id) workersById.set(w.id, w);
      }
    }
    lastRunningCount = runningWorkers().length;
    syncHostUi();
  }

  async function refresh() {
    if (!api || typeof api.piWorkerStatus !== "function") return;
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const [st, mods] = await Promise.all([
          api.piWorkerStatus(),
          typeof api.piWorkerModels === "function" ? api.piWorkerModels(subviewOpen) : null,
        ]);
        if (mods && mods.ok && Array.isArray(mods.models)) piModels = mods.models;
        if (st && st.ok) applyStatus(st);
      } catch {
        /* ignore transient refresh failure */
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function openWorkerTab(workerId) {
    const worker = workersById.get(workerId);
    if (!window.WorkspaceTabs || !window.SubagentPanel) return;
    if (typeof window.SubagentPanel.openWorker === "function") {
      closeAllPopovers();
      window.SubagentPanel.openWorker(workerId, worker || null);
    }
  }

  function getWorker(workerId) {
    return workersById.get(workerId) || null;
  }

  function findLatestWorkerForBlock(block) {
    if (!block) return null;
    const explicitId = block.details?.workerId || block.args?.workerId;
    if (explicitId && workersById.has(explicitId)) return workersById.get(explicitId);
    const task = typeof block.args?.task === "string" ? block.args.task.trim() : "";
    const title = typeof block.args?.title === "string" ? block.args.title.trim() : "";
    if (!task && !title) return null;
    const list = recentWorkers();
    return list.find((w) =>
      (title && w.title === title) || (task && w.task && (w.task === task || w.task.startsWith(task.slice(0, 80))))) || null;
  }

  function onWorkerUpdate(listener) {
    if (typeof listener !== "function") return () => {};
    workerListeners.add(listener);
    return () => workerListeners.delete(listener);
  }

  function patchWorkersInPopover() {
    if (!subviewOpen || !isModelPopoverOpen()) return false;
    const popover = els.modelPopover;
    const existing = popover.querySelector(".acp-orch-workers");
    const html = renderWorkersListHtml();
    if (!html) {
      if (existing) existing.remove();
      return true;
    }
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const nextEl = tpl.content.firstElementChild;
    if (existing) {
      existing.replaceWith(nextEl);
    } else {
      popover.appendChild(nextEl);
    }
    return true;
  }

  function flushWorkerUi() {
    workerUiRaf = 0;
    const runningChanged = pendingRunningChanged;
    pendingRunningChanged = false;
    if (subviewOpen && isModelPopoverOpen()) {
      // 协作子视图打开时仅原位替换任务列表，保留 .picker-search 的输入内容与光标焦点。
      patchWorkersInPopover();
      if (runningChanged && typeof updatePickerLabels === "function") updatePickerLabels();
    } else {
      syncHostUi({ rerenderPopover: runningChanged });
    }
    if (typeof refreshLivePiWorkerCards === "function") refreshLivePiWorkerCards();
  }

  function handleWorkerEvent(payload) {
    if (!payload || !payload.worker || !payload.worker.id) return;
    const worker = payload.worker;
    if (payload.type === "removed") workersById.delete(worker.id);
    else workersById.set(worker.id, worker);

    const nextRunningCount = runningWorkers().length;
    if (nextRunningCount !== lastRunningCount) {
      lastRunningCount = nextRunningCount;
      pendingRunningChanged = true;
    }

    if (!workerUiRaf) {
      if (typeof requestAnimationFrame === "function") {
        workerUiRaf = requestAnimationFrame(flushWorkerUi);
      } else {
        flushWorkerUi();
      }
    }

    if (payload.type === "completed") {
      if (window.Worktrees && typeof Worktrees.refresh === "function") Worktrees.refresh(300);
      if (typeof scheduleInspectorWorkspaceRefresh === "function") scheduleInspectorWorkspaceRefresh(120);
      if (typeof scheduleSessionFileChangesRefresh === "function") scheduleSessionFileChangesRefresh(120);
    }
    for (const listener of workerListeners) {
      try { listener(payload); } catch { /* ignore listener failure */ }
    }
  }

  /** 处理模型选择弹层内与协作模式相关的点击，命中时返回 true。 */
  function handlePopoverClick(event) {
    const openBtn = event.target.closest("[data-orch-open]");
    if (openBtn) {
      openSubview();
      return true;
    }

    const backBtn = event.target.closest("[data-orch-back]");
    if (backBtn) {
      returnToModels();
      return true;
    }

    const toggleBtn = event.target.closest("[data-orch-toggle]");
    if (toggleBtn) {
      const nextEnabled = !(status && status.enabled);
      const fallback = !status?.modelId ? (status?.resolvedModel || currentPiModels()[0]) : null;
      const patch = {
        enabled: nextEnabled,
        ...(nextEnabled && fallback && !status?.modelId ? { provider: fallback.provider, modelId: fallback.id } : {}),
      };
      void applyPatch(patch, nextEnabled ? "已开启协作模式" : "已关闭协作模式");
      return true;
    }

    const policy = event.target.closest("[data-worker-policy]")?.dataset.workerPolicy;
    if (policy) {
      if (policy === "parent") void applyPatch({ allowParentModel: status?.allowParentModel === false });
      else if (policy === "lock") void applyPatch({ lockModel: !status?.lockModel, ...(!status?.modelId && status?.resolvedModel
        ? { provider: status.resolvedModel.provider, modelId: status.resolvedModel.id } : {}) });
      else if (policy === "all") void applyPatch({ allowedProviders: null });
      else {
        const set = new Set(status?.allowedProviders || []);
        const provider = policy.slice("provider:".length);
        if (set.has(provider)) set.delete(provider);
        else set.add(provider);
        void applyPatch({ allowedProviders: [...set] });
      }
      return true;
    }
    const modelRow = event.target.closest("[data-worker-provider][data-worker-id]");
    if (modelRow) {
      const provider = modelRow.dataset.workerProvider;
      const modelId = modelRow.dataset.workerId;
      const model = currentPiModels().find((m) => m.provider === provider && m.id === modelId);
      const label = (model && model.name) || modelId;
      const wasEnabled = !!(status && status.enabled);
      void applyPatch(
        { enabled: true, provider, modelId },
        wasEnabled ? `协作执行模型已设为 ${label}` : `已开启协作模式，执行模型：${label}`,
      );
      return true;
    }

    const thinkBtn = event.target.closest("[data-worker-thinking]");
    if (thinkBtn) {
      void applyPatch({ thinkingLevel: thinkBtn.dataset.workerThinking });
      return true;
    }

    const wtBtn = event.target.closest("[data-orch-worktree]");
    if (wtBtn) {
      const nextWt = !(status && status.worktreeDefault);
      void applyPatch({ worktreeDefault: nextWt });
      return true;
    }

    const abortBtn = event.target.closest("[data-abort-worker]");
    if (abortBtn) {
      const workerId = abortBtn.dataset.abortWorker;
      if (workerId && api && typeof api.piWorkerAbort === "function") {
        void api.piWorkerAbort(workerId).then((res) => {
          if (res && res.ok) toast("已停止协作任务", "info", 2000);
          else showErrorToast("停止失败", (res && res.error) || "未知错误");
        });
      }
      return true;
    }

    const workerOpenBtn = event.target.closest("[data-open-worker]");
    if (workerOpenBtn) {
      openWorkerTab(workerOpenBtn.dataset.openWorker);
      return true;
    }

    return false;
  }

  if (typeof api !== "undefined" && api) {
    if (typeof api.onPiWorkerEvent === "function") api.onPiWorkerEvent(handleWorkerEvent);
    if (typeof api.onPiWorkerStatus === "function") api.onPiWorkerStatus(applyStatus);
  }

  // 延迟启动刷新至首帧空闲，避免与 boot 阶段核心会话 IPC 抢占带宽。
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(() => { void refresh(); }, { timeout: 1500 });
  } else if (typeof setTimeout === "function") {
    setTimeout(() => { void refresh(); }, 400);
  } else {
    void refresh();
  }

  return {
    sync: () => syncHostUi({ rerenderPopover: false }),
    refresh,
    getToolbarState,
    isSubviewOpen,
    openSubview,
    closeSubview,
    returnToModels,
    renderModelPopoverSectionHtml,
    renderSubviewHtml,
    handlePopoverClick,
    getWorker,
    findLatestWorkerForBlock,
    openWorkerTab,
    onWorkerUpdate,
    getStatus: () => status,
  };
})();
