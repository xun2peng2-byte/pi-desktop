// ACP 协作指挥控制器：在 Antigravity ACP 会话的底部工具栏提供「协作」选择弹层，
// 一键开启并指定 Pi 执行模型（如 GPT-6.2-Sol）、推理等级与 Worktree 隔离，
// 同时维护实时 Worker 状态缓存，驱动聊天卡片与子代理面板实时刷新。
"use strict";

/* global api, state, escapeHtml, toast, showErrorToast, PiTooltip, closeAllPopovers, togglePopover, providerSwitchLabel, fmtTokens */

window.AcpOrchestrator = (() => {
  const WORKER_THINKING_OPTIONS = [
    ["default", "默认"],
    ["low", "低"],
    ["medium", "中"],
    ["high", "高"],
    ["xhigh", "极高"],
  ];

  let status = null;
  let piModels = [];
  let busy = false;
  const workersById = new Map();
  const workerListeners = new Set();

  const anchorEl = () => document.getElementById("acp-orchestrator-anchor");
  const pickerEl = () => document.getElementById("acp-orchestrator-picker");
  const labelEl = () => document.getElementById("acp-orchestrator-label");
  const badgeEl = () => document.getElementById("acp-orchestrator-badge");
  const popoverEl = () => document.getElementById("acp-orchestrator-popover");

  function isAcpSession() {
    const model = state.session && state.session.model;
    return !!(model && model.provider === "antigravity-acp");
  }

  function currentPiModels() {
    const fromState = Array.isArray(state.models)
      ? state.models.filter((m) => m && m.provider && m.provider !== "antigravity-acp" && m.id)
      : [];
    const merged = [];
    const seen = new Set();
    for (const list of [fromState, piModels]) {
      for (const m of list) {
        if (!m || !m.provider || !m.id || m.provider === "antigravity-acp") continue;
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

  function updatePill() {
    const anchor = anchorEl();
    const btn = pickerEl();
    const label = labelEl();
    const badge = badgeEl();
    if (!anchor || !btn || !label) return;

    const visible = isAcpSession();
    anchor.classList.toggle("hidden", !visible);
    if (!visible) return;

    const enabled = !!(status && status.enabled);
    const modelName = activeModelDisplay();
    const running = runningWorkers().length;

    btn.classList.toggle("active", enabled);
    btn.classList.toggle("has-running", running > 0);
    label.textContent = enabled && modelName ? `→ ${modelName}` : enabled ? "协作中" : "协作";

    if (badge) {
      badge.classList.toggle("hidden", running === 0);
      badge.textContent = running > 0 ? String(running) : "";
    }

    const tip = enabled
      ? `协作指挥已开启 · 默认执行模型：${modelName || "未选择"}${running ? ` · ${running} 个任务运行中` : ""}`
      : "协作指挥模式（可选，默认关闭）：按需开启后可让当前 Antigravity 模型调度 Pi 模型干活";
    PiTooltip.setText(btn, tip);
  }

  function renderPopover() {
    const pop = popoverEl();
    if (!pop) return;
    const prevQuery = pop.querySelector(".picker-search")?.value || "";
    const enabled = !!(status && status.enabled);
    const selectedKey = status && status.resolvedModel
      ? `${status.resolvedModel.provider}/${status.resolvedModel.id}`
      : (status && status.provider && status.modelId ? `${status.provider}/${status.modelId}` : "");
    const thinking = (status && status.thinkingLevel) || "default";
    const worktreeDefault = !!(status && status.worktreeDefault);

    let listHtml = "";
    const groups = groupedPiModels();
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
            `<button type="button" class="picker-row${active ? " active" : ""}" role="option" aria-selected="${active}" data-worker-provider="${escapeHtml(model.provider)}" data-worker-id="${escapeHtml(model.id)}" data-name="${escapeHtml(searchName)}">` +
            `<span class="row-main"><span class="row-title">${escapeHtml(model.name || model.id)}</span></span>` +
            (ctx ? `<span class="row-meta">${ctx}</span>` : "") +
            '<span class="check" aria-hidden="true">✓</span></button>'
          );
        }).join("") +
        "</div>";
    }

    const workers = recentWorkers();
    const workersHtml = workers.length
      ? `<div class="acp-orch-workers">` +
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
            `<span class="acp-orch-worker-copy"><strong>${escapeHtml(w.title || w.modelName || w.id)}</strong><span>${escapeHtml(w.modelName || w.modelId)} · ${escapeHtml(w.currentActivity || w.status)}</span></span>` +
            `</button>` +
            (isRunning ? `<button type="button" class="acp-orch-worker-stop" data-abort-worker="${escapeHtml(w.id)}" title="停止任务">停止</button>` : "") +
            `</div>`
          );
        }).join("") +
        `</div>`
      : "";

    const thinkingButtons = WORKER_THINKING_OPTIONS
      .map(([level, text]) => `<button type="button" data-worker-thinking="${escapeHtml(level)}" aria-pressed="${thinking === level}">${escapeHtml(text)}</button>`)
      .join("");

    pop.innerHTML =
      `<div class="acp-orch-head">` +
      `<div class="acp-orch-head-copy"><strong>协作指挥模式（可选）</strong><span>默认关闭；按需开启后让当前 ACP 模型调度 Pi 模型执行编码与测试</span></div>` +
      `<button type="button" class="btn acp-orch-switch${enabled ? " active" : ""}" data-orch-toggle aria-pressed="${enabled}"${busy ? " disabled" : ""}>${enabled ? "已开启" : "已关闭"}</button>` +
      `</div>` +
      `<input class="picker-search" type="text" aria-label="搜索 Pi 执行模型" placeholder="搜索执行模型（如 GPT-6.2-Sol）…" spellcheck="false" autocomplete="off">` +
      `<div class="model-list" role="listbox" aria-label="Pi 执行模型">${listHtml}` +
      `<div class="model-popover-empty" data-picker-search-empty${groups.length ? " hidden" : ""}>${groups.length ? "没有匹配的 Pi 模型" : "暂未检测到 Pi 模型，请先在「模型与供应商」中配置"}</div></div>` +
      `<div class="model-popover-effort"><div class="model-popover-caption">执行模型推理等级</div><div class="ui-seg" role="group" aria-label="执行模型推理等级">${thinkingButtons}</div></div>` +
      `<div class="acp-orch-option-row">` +
      `<span>并行默认 Git Worktree 隔离</span>` +
      `<button type="button" class="btn acp-orch-mini-toggle${worktreeDefault ? " active" : ""}" data-orch-worktree aria-pressed="${worktreeDefault}"${busy ? " disabled" : ""}>${worktreeDefault ? "已开启" : "已关闭"}</button>` +
      `</div>` +
      workersHtml;

    if (prevQuery) {
      const search = pop.querySelector(".picker-search");
      if (search) {
        search.value = prevQuery;
        filterRows(prevQuery);
      }
    }
  }

  function filterRows(query) {
    const pop = popoverEl();
    if (!pop) return;
    const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    let visible = 0;
    for (const group of pop.querySelectorAll(".model-group")) {
      let shown = 0;
      for (const row of group.querySelectorAll(".picker-row")) {
        const match = terms.every((term) => row.dataset.name.includes(term));
        row.hidden = !match;
        if (match) shown += 1;
      }
      group.hidden = !shown;
      visible += shown;
    }
    const empty = pop.querySelector("[data-picker-search-empty]");
    if (empty) empty.hidden = visible > 0;
  }

  function fitPopover() {
    const pop = popoverEl();
    const btn = pickerEl();
    if (!pop || !btn) return;
    const top = document.getElementById("topbar")?.getBoundingClientRect().bottom || 0;
    const room = btn.getBoundingClientRect().top - top - 16;
    pop.style.maxHeight = `${Math.max(260, Math.min(580, room))}px`;
  }

  function openPopover() {
    const pop = popoverEl();
    const btn = pickerEl();
    if (!pop || !btn) return;
    renderPopover();
    fitPopover();
    togglePopover(pop, btn);
    pop.querySelector(".picker-row.active")?.scrollIntoView({ block: "center" });
    refresh();
  }

  async function applyPatch(patch, successMessage = "") {
    if (busy || !api || typeof api.piWorkerConfigure !== "function") return;
    busy = true;
    renderPopover();
    try {
      const result = await api.piWorkerConfigure(patch);
      if (!result || !result.ok) throw new Error((result && result.error) || "保存协作配置失败");
      applyStatus(result);
      if (successMessage) toast(successMessage, "info", 2600);
    } catch (error) {
      showErrorToast("协作模式设置失败", error.message || String(error));
    } finally {
      busy = false;
      updatePill();
      if (popoverEl() && !popoverEl().classList.contains("hidden")) renderPopover();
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
    updatePill();
    if (popoverEl() && !popoverEl().classList.contains("hidden")) renderPopover();
  }

  async function refresh() {
    if (!api || typeof api.piWorkerStatus !== "function") return;
    try {
      const [st, mods] = await Promise.all([
        api.piWorkerStatus(),
        typeof api.piWorkerModels === "function" ? api.piWorkerModels() : null,
      ]);
      if (mods && mods.ok && Array.isArray(mods.models)) piModels = mods.models;
      if (st && st.ok) applyStatus(st);
    } catch {
      /* ignore transient refresh failure */
    }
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

  function handleWorkerEvent(payload) {
    if (!payload || !payload.worker || !payload.worker.id) return;
    const worker = payload.worker;
    if (payload.type === "removed") workersById.delete(worker.id);
    else workersById.set(worker.id, worker);
    updatePill();
    if (popoverEl() && !popoverEl().classList.contains("hidden")) renderPopover();
    if (typeof refreshLivePiWorkerCards === "function") refreshLivePiWorkerCards();
    if (payload.type === "completed") {
      if (window.Worktrees && typeof Worktrees.refresh === "function") Worktrees.refresh(300);
      if (typeof scheduleInspectorWorkspaceRefresh === "function") scheduleInspectorWorkspaceRefresh(120);
      if (typeof scheduleSessionFileChangesRefresh === "function") scheduleSessionFileChangesRefresh(120);
    }
    for (const listener of workerListeners) {
      try { listener(payload); } catch { /* ignore listener failure */ }
    }
  }

  function bindEvents() {
    const btn = pickerEl();
    const pop = popoverEl();
    if (!btn || !pop) return;

    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (pop.classList.contains("hidden")) openPopover();
      else closeAllPopovers();
    });

    pop.addEventListener("input", (event) => {
      if (event.target.matches(".picker-search")) filterRows(event.target.value);
    });

    pop.addEventListener("click", async (event) => {
      const toggleBtn = event.target.closest("[data-orch-toggle]");
      if (toggleBtn) {
        const nextEnabled = !(status && status.enabled);
        const fallback = !status?.modelId ? (status?.resolvedModel || currentPiModels()[0]) : null;
        const patch = {
          enabled: nextEnabled,
          ...(nextEnabled && fallback && !status?.modelId ? { provider: fallback.provider, modelId: fallback.id } : {}),
        };
        await applyPatch(patch, nextEnabled ? "已开启协作指挥模式" : "已关闭协作指挥模式");
        return;
      }

      const modelRow = event.target.closest("[data-worker-provider][data-worker-id]");
      if (modelRow) {
        const provider = modelRow.dataset.workerProvider;
        const modelId = modelRow.dataset.workerId;
        const model = currentPiModels().find((m) => m.provider === provider && m.id === modelId);
        const label = (model && model.name) || modelId;
        const wasEnabled = !!(status && status.enabled);
        await applyPatch(
          { enabled: true, provider, modelId },
          wasEnabled ? `协作执行模型已设为 ${label}` : `已开启协作指挥模式，执行模型：${label}`,
        );
        return;
      }

      const thinkBtn = event.target.closest("[data-worker-thinking]");
      if (thinkBtn) {
        await applyPatch({ thinkingLevel: thinkBtn.dataset.workerThinking });
        return;
      }

      const wtBtn = event.target.closest("[data-orch-worktree]");
      if (wtBtn) {
        const nextWt = !(status && status.worktreeDefault);
        await applyPatch({ worktreeDefault: nextWt });
        return;
      }

      const abortBtn = event.target.closest("[data-abort-worker]");
      if (abortBtn) {
        event.stopPropagation();
        const workerId = abortBtn.dataset.abortWorker;
        if (workerId && api && typeof api.piWorkerAbort === "function") {
          const res = await api.piWorkerAbort(workerId);
          if (res && res.ok) toast("已停止协作任务", "info", 2000);
          else showErrorToast("停止失败", (res && res.error) || "未知错误");
        }
        return;
      }

      const openBtn = event.target.closest("[data-open-worker]");
      if (openBtn) {
        openWorkerTab(openBtn.dataset.openWorker);
      }
    });

    pop.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAllPopovers({ restoreFocus: true });
      }
    });
  }

  if (typeof api !== "undefined" && api) {
    if (typeof api.onPiWorkerEvent === "function") api.onPiWorkerEvent(handleWorkerEvent);
    if (typeof api.onPiWorkerStatus === "function") api.onPiWorkerStatus(applyStatus);
  }

  bindEvents();
  refresh();

  return {
    sync: updatePill,
    refresh,
    getWorker,
    findLatestWorkerForBlock,
    openWorkerTab,
    onWorkerUpdate,
    getStatus: () => status,
  };
})();
