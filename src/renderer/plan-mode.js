// 计划模式（交互参照 Claude Code），三个内核共享会话计划开关：
// - 进入 / 退出：输入框里 Shift+Tab、工具栏「计划」开关、命令面板，或发送「/plan 要做的事」；
//   模型也可以对大改动主动进入（enter_plan_mode）。开关按会话记录，开着时输入框显示计划模式提示；
// - 模型调研完调用 exit_plan_mode：方案以卡片显示在聊天里，下面是「1 按方案执行 / 2 编辑方案后执行 / 3 继续完善」；
//   工具在会话里等待用户作答（扩展 UI 的 select 请求），批准后计划模式关闭，模型在同一轮里接着实施。
"use strict";

/* global api, state, els, escapeHtml, showErrorToast, respondExtUi, rerenderBlock, preserveChatScroll, copyText, Markdown, appendBlock, closeCurrentActivityGroup, ArtifactDoc */

window.PlanMode = (() => {
  const REVIEW_TITLE = "pi-desktop:plan-review";
  const ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2.6h6.2a1.2 1.2 0 011.2 1.2v9.4a1.2 1.2 0 01-1.2 1.2H4.8a1.2 1.2 0 01-1.2-1.2V4" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.2 6.2h4M6.2 8.7h4M6.2 11.2h2.4" stroke-linecap="round"/><path d="M2.6 2.2l1 1 1.8-1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const COPY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.2" y="5.2" width="7.5" height="7.5" rx="1.5"/><path d="M10.8 5.2V4.1a1.5 1.5 0 00-1.5-1.5H4.1a1.5 1.5 0 00-1.5 1.5v5.2a1.5 1.5 0 001.5 1.5h1.1"/></svg>';
  const CHEVRON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';
  const PLAN_PLACEHOLDER = "计划模式：描述任务，先出方案、批准后再动手";

  let file = null; // 按钮当前对应的会话文件
  let on = false;
  let pendingFor = null; // 新会话还没拿到文件时先记下，拿到文件后再保存
  let lastSeen = null;
  let request = 0;
  let defaultPlaceholder = "";

  const button = () => document.getElementById("plan-mode-toggle");
  const supported = () => !state.session?.backend || ["pi", "codex", "antigravity-acp"].includes(state.session.backend);
  const realFile = (value) => typeof value === "string" && !!value && !value.startsWith("ephemeral");

  // -------------------------------------------------------------------------
  // 开关
  // -------------------------------------------------------------------------

  function render() {
    const el = button();
    if (!el) return;
    const active = supported() && on;
    el.classList.toggle("hidden", !supported());
    el.disabled = !supported();
    el.classList.toggle("active", active);
    el.setAttribute("aria-checked", active ? "true" : "false");
    el.querySelector(".picker-label").textContent = active ? "计划模式" : "计划";
    el.setAttribute("data-tip", active ? "计划模式：只调研、出方案，批准后再动手（Shift+Tab 退出）" : "计划模式：先出方案再动手（Shift+Tab）");
    document.getElementById("composer")?.classList.toggle("composer-plan-mode", active);
    if (els.input) {
      if (active) {
        els.input.dataset.placeholder = PLAN_PLACEHOLDER;
        els.input.setAttribute("aria-placeholder", PLAN_PLACEHOLDER);
      } else if (typeof updateSendButtonTip === "function") {
        updateSendButtonTip();
      } else {
        els.input.dataset.placeholder = defaultPlaceholder;
        els.input.setAttribute("aria-placeholder", els.input.dataset.placeholder);
      }
    }
  }

  async function save(target, value) {
    const result = await api.setPlanMode(target, value);
    if (!result || !result.ok) throw new Error((result && result.error) || "设置计划模式失败");
    return result.on === true;
  }

  /** 会话切换后（updatePickerLabels 时）调用：读取这个会话的开关。 */
  async function sync() {
    const next = state.activeFile;
    const previous = lastSeen;
    lastSeen = next;
    if (!supported()) {
      request++;
      file = pendingFor = null;
      on = false;
      return render();
    }
    if (!realFile(next)) {
      if (file !== null) {
        file = null;
        on = pendingFor !== null && pendingFor === next;
      }
      return render();
    }
    if (next === file) return render();
    file = next;
    const seq = ++request;
    if (pendingFor !== null && pendingFor === previous) {
      // 新会话刚拿到文件：把发消息前打开的计划模式落到这个会话上
      pendingFor = null;
      on = true;
      render();
      try {
        on = await save(next, true);
      } catch (error) {
        on = false;
        showErrorToast("设置计划模式失败", error.message);
      }
      return render();
    }
    pendingFor = null;
    on = false;
    render();
    try {
      const result = await api.getPlanMode(next);
      if (seq !== request || file !== next) return;
      on = !!(result && result.ok && result.on);
    } catch {
      on = false;
    }
    render();
  }

  async function toggle(force) {
    if (!supported()) return false;
    const value = typeof force === "boolean" ? force : !on;
    if (!realFile(state.activeFile)) {
      pendingFor = value ? state.activeFile || "" : null;
      on = value;
      render();
      return on;
    }
    file = state.activeFile;
    request++;
    const el = button();
    if (el) el.disabled = true;
    try {
      on = await save(file, value);
    } catch (error) {
      showErrorToast("设置计划模式失败", error.message);
    } finally {
      render();
      if (typeof window.updateAcpModePicker === "function") window.updateAcpModePicker();
    }
    return on;
  }

  /** 「/plan 要做的事」：进入计划模式并把后面的内容作为消息发出；只有 /plan 时只切换模式。返回剩下要发送的文字。 */
  async function consumeCommand(text) {
    if (!supported()) return null;
    const match = /^\/plan(?:\s+([\s\S]*))?$/i.exec(String(text || "").trim());
    if (!match) return null;
    await toggle(true);
    return (match[1] || "").trim();
  }

  // -------------------------------------------------------------------------
  // 方案卡片
  // -------------------------------------------------------------------------

  /** exit_plan_mode 发来的审批请求：挂到对应的方案卡片上。找不到卡片时返回 false，交回通用弹窗。 */
  function showReview(req) {
    if (!req || req.method !== "select" || req.title !== REVIEW_TITLE) return false;
    const block = [...(state.blocks || [])].reverse().find((item) => item.kind === "tool" && item.name === "exit_plan_mode" && item.status !== "done" && item.status !== "error");
    if (!block) return false;
    if (block.review && block.review.id === req.id) return true;
    block.review = { id: req.id };
    block.planUi = { mode: "view" };
    if (block.el) {
      rerenderBlock(block);
      if (canTakeFocus()) {
        requestAnimationFrame(() => {
          const approve = block.el?.querySelector('[data-plan-act="approve"]');
          if (!approve || !block.review || !canTakeFocus()) return;
          approve.focus({ preventScroll: true });
          block.review.focusedAt = Date.now();
        });
      }
    }
    return true;
  }

  /** 用户正在别处打字时不抢焦点（否则接下来敲的「1」会直接批准方案）：输入框为空、或焦点不在可编辑元素上才移过来。 */
  function canTakeFocus() {
    const active = document.activeElement;
    if (!active || active === document.body) return true;
    if (active === els.input) return !els.input.value.trim();
    return !active.closest("input, textarea, select, [contenteditable='true'], .modal, [role='dialog']");
  }

  /** 模型还在写方案（工具参数逐段到达，工具尚未执行）：先把卡片放出来并实时填充，不用干等。 */
  function onToolCallPart(part) {
    if (!part || part.type !== "toolCall" || part.name !== "exit_plan_mode" || !part.id) return;
    let block = state.toolBlocks.get(part.id);
    if (!block) {
      block = { kind: "tool", toolCallId: part.id, name: "exit_plan_mode", status: "running", args: {}, output: "", details: null, startedAt: Date.now(), streaming: true };
      state.toolBlocks.set(part.id, block);
      closeCurrentActivityGroup();
      appendBlock(block);
    }
    if (!block.streaming) return;
    const args = part.partialJson ? ArtifactDoc.parsePartialJson(part.partialJson) : part.arguments;
    if (args && typeof args === "object" && typeof args.plan === "string") block.args = { plan: args.plan };
    if (block.previewTimer) return;
    block.previewTimer = setTimeout(() => {
      block.previewTimer = null;
      if (!block.el || !block.streaming) return;
      const bodyEl = block.el.querySelector(".plan-card-body");
      if (bodyEl && block.el.classList.contains("plan-card--writing")) {
        const prevTop = bodyEl.scrollTop;
        const nearBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 40;
        const plan = String((block.args && block.args.plan) || "");
        bodyEl.innerHTML = plan.trim() ? Markdown.render(plan) : '<p class="plan-card-empty">正在撰写…</p>';
        bodyEl.scrollTop = nearBottom ? bodyEl.scrollHeight : prevTop;
      } else {
        rerenderBlock(block);
      }
    }, 120);
  }

  /** 一轮结束时还停在「撰写中」的卡片（方案没写完就被中断）：标成未执行。 */
  function settle() {
    for (const block of state.blocks || []) {
      if (block.kind !== "tool" || block.name !== "exit_plan_mode" || !block.streaming) continue;
      block.streaming = false;
      block.status = "done";
      block.planDecision = { decision: "cancel" };
      if (block.el) rerenderBlock(block);
    }
  }

  /** 请求在会话那头结束了（作答、中断或超时）：卡片上的选项随之收起。 */
  function resolveReview(id) {
    const block = (state.blocks || []).find((item) => item.review && item.review.id === id);
    if (!block) return;
    block.review = null;
    if (block.el) rerenderBlock(block);
  }

  function decisionOf(block) {
    const details = block.details && typeof block.details === "object" ? block.details : null;
    if (details && details.decision) return details;
    if (block.planDecision) return block.planDecision;
    if (block.status === "error") return { decision: "error" };
    if (block.status === "done") return { decision: "cancel" };
    return null;
  }

  const STATUS = {
    waiting: "等待你确认",
    approve: "已批准 · 开始实施",
    revise: "已退回修改",
    cancel: "未执行",
    skipped: "未在计划模式",
    error: "提交失败",
    running: "正在提交方案…",
    writing: "正在撰写方案…",
  };

  function renderCard(el, block) {
    const args = block.args && typeof block.args === "object" ? block.args : {};
    const decided = decisionOf(block);
    const waiting = !!block.review && !decided;
    const key = waiting ? "waiting" : decided ? decided.decision : block.streaming ? "writing" : "running";
    const ui = block.planUi || (block.planUi = { mode: "view" });
    // 被退回修改的旧方案默认折叠，避免和新方案混在一起
    const collapsed = ui.collapsed ?? key === "revise";
    const plan = decided && decided.edited && decided.plan ? decided.plan : String(args.plan || "");
    el.className = `plan-card plan-card--${key}${collapsed ? " collapsed" : ""}`;
    el.removeAttribute("role");
    el.removeAttribute("tabindex");
    let body = "";
    if (!collapsed) {
      body = waiting && ui.mode === "edit"
        ? `<textarea class="plan-card-editor" spellcheck="false" aria-label="编辑方案">${escapeHtml(ui.draft ?? plan)}</textarea>`
        : `<div class="plan-card-body md">${plan.trim() ? Markdown.render(plan) : `<p class="plan-card-empty">${key === "writing" ? "正在撰写…" : "（方案内容为空）"}</p>`}</div>`;
    }
    let footer = "";
    if (waiting && ui.mode === "edit") {
      footer = '<div class="plan-card-actions plan-card-actions--row">' +
        '<span class="plan-card-hint">⌘/Ctrl + Enter 按修改后的方案执行 · Esc 取消</span>' +
        '<button type="button" class="btn" data-plan-act="cancel-edit">取消</button>' +
        '<button type="button" class="btn btn-send" data-plan-act="approve-edited">按修改后的方案执行</button></div>';
    } else if (waiting && ui.mode === "feedback") {
      footer = '<div class="plan-card-feedback">' +
        `<textarea class="plan-card-feedback-input" rows="2" placeholder="告诉模型要怎么改，例如：先不动数据库，拆成两步上线" aria-label="修改意见">${escapeHtml(ui.feedback || "")}</textarea>` +
        '<div class="plan-card-actions plan-card-actions--row"><span class="plan-card-hint">Enter 发送 · Shift+Enter 换行 · Esc 取消</span>' +
        '<button type="button" class="btn" data-plan-act="cancel-feedback">取消</button>' +
        '<button type="button" class="btn btn-send" data-plan-act="send-feedback">发送意见</button></div></div>';
    } else if (waiting) {
      footer = '<div class="plan-card-question">要按这个方案执行吗？</div><div class="plan-card-options" role="group" aria-label="审批方案">' +
        '<button type="button" class="plan-opt plan-opt--primary" data-plan-act="approve"><kbd>1</kbd><span>按方案执行</span><small>关闭计划模式，开始改动</small></button>' +
        '<button type="button" class="plan-opt" data-plan-act="edit"><kbd>2</kbd><span>编辑方案后执行</span><small>先改几处再批准</small></button>' +
        '<button type="button" class="plan-opt" data-plan-act="feedback"><kbd>3</kbd><span>继续完善…</span><small>告诉模型要改什么，保持计划模式</small></button>' +
        "</div>";
    } else if (decided && decided.decision === "approve") {
      footer = `<div class="plan-card-result">✓ ${decided.edited ? "按你修改后的方案执行" : "已批准方案"}，计划模式已关闭</div>`;
    } else if (decided && decided.decision === "revise") {
      footer = collapsed ? "" : `<div class="plan-card-result">↻ 你的意见：${escapeHtml(decided.feedback || "（未填写）")}</div>`;
    }
    el.innerHTML =
      `<div class="plan-card-head">` +
      `<button type="button" class="plan-card-toggle" data-plan-act="toggle" aria-expanded="${!collapsed}" aria-label="${collapsed ? "展开" : "收起"}方案">${CHEVRON}</button>` +
      `<span class="plan-card-icon">${ICON}</span><span class="plan-card-title">方案</span>` +
      `<span class="plan-card-status">${key === "running" || key === "writing" ? '<span class="spinner"></span>' : ""}${escapeHtml(STATUS[key] || "")}</span>` +
      `<button type="button" class="plan-card-copy" data-plan-act="copy" data-tip="复制方案" aria-label="复制方案">${COPY_ICON}</button>` +
      "</div>" + body + footer;
    bindCard(el, block);
  }

  function respond(block, payload, local) {
    const review = block.review;
    if (!review) return;
    block.review = null;
    block.planDecision = local;
    block.planUi = { mode: "view" };
    respondExtUi(review.id, { value: JSON.stringify(payload) });
    rerenderBlock(block);
  }

  let globalPlanKeyBound = false;

  function ensureGlobalPlanKeyListener() {
    if (globalPlanKeyBound) return;
    globalPlanKeyBound = true;
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || PiPlatform.isImeKey(event)) return;
      if (!/^[123]$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.target && event.target.closest && event.target.closest("input, textarea, select, [contenteditable='true'], .xterm, .modal-overlay")) return;
      const waitingBlock = [...(state.blocks || [])].reverse().find((b) => b && b.name === "exit_plan_mode" && b.review && !decisionOf(b));
      if (!waitingBlock || !waitingBlock.el) return;
      const mode = (waitingBlock.planUi || {}).mode || "view";
      if (mode !== "view") return;
      if (waitingBlock.review.focusedAt && Date.now() - waitingBlock.review.focusedAt < 500) return;
      event.preventDefault();
      act(waitingBlock.el, waitingBlock, ["approve", "edit", "feedback"][Number(event.key) - 1]);
    });
  }

  function bindCard(el, block) {
    ensureGlobalPlanKeyListener();
    if (el.__planBound) return;
    el.__planBound = true;
    el.addEventListener("click", (event) => {
      const button = event.target.closest("[data-plan-act]");
      if (!button || !el.contains(button)) return;
      event.stopPropagation();
      act(el, el.__planBlock, button.dataset.planAct);
    });
    el.addEventListener("keydown", (event) => {
      const current = el.__planBlock;
      if (!current || !current.review || PiPlatform.isImeKey(event)) return;
      const mode = (current.planUi || {}).mode || "view";
      if (mode === "view" && !event.target.closest("textarea") && /^[123]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        // 刚自动移过来焦点时的按键多半是用户原本要打的字，不当作选择
        if (current.review.focusedAt && Date.now() - current.review.focusedAt < 500) return;
        act(el, current, ["approve", "edit", "feedback"][Number(event.key) - 1]);
      } else if (mode === "view" && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        const options = [...el.querySelectorAll(".plan-opt")];
        const index = options.indexOf(document.activeElement);
        if (index < 0) return;
        event.preventDefault();
        options[(index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length].focus();
      } else if (mode === "edit" && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        act(el, current, "approve-edited");
      } else if (mode === "feedback" && event.key === "Enter" && !event.shiftKey && event.target.matches(".plan-card-feedback-input")) {
        event.preventDefault();
        act(el, current, "send-feedback");
      } else if (mode !== "view" && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        act(el, current, mode === "edit" ? "cancel-edit" : "cancel-feedback");
      }
    });
    el.addEventListener("input", (event) => {
      const current = el.__planBlock;
      if (!current || !current.planUi) return;
      if (event.target.matches(".plan-card-editor")) current.planUi.draft = event.target.value;
      if (event.target.matches(".plan-card-feedback-input")) current.planUi.feedback = event.target.value;
    });
  }

  function act(el, block, action) {
    if (!block) return;
    const ui = block.planUi || (block.planUi = { mode: "view" });
    const plan = String((block.args && block.args.plan) || "");
    const focus = (selector) => requestAnimationFrame(() => {
      const target = block.el && block.el.querySelector(selector);
      if (!target) return;
      target.focus({ preventScroll: true });
      if (target.setSelectionRange) target.setSelectionRange(target.value.length, target.value.length);
    });
    const rerender = (selector) => {
      preserveChatScroll(block.el || el, () => rerenderBlock(block));
      if (selector) focus(selector);
    };
    switch (action) {
      case "toggle":
        ui.collapsed = !(ui.collapsed ?? decisionOf(block)?.decision === "revise");
        return rerender();
      case "copy":
        return copyText(plan, "已复制方案");
      case "approve":
        return respond(block, { decision: "approve" }, { decision: "approve" });
      case "edit":
        ui.mode = "edit";
        ui.draft = ui.draft ?? plan;
        return rerender(".plan-card-editor");
      case "cancel-edit": {
        const dirty = typeof ui.draft === "string" && ui.draft.trim() !== plan.trim();
        if (dirty && typeof confirmDialog === "function") {
          confirmDialog({
            title: "放弃修改后的方案？",
            message: "你已修改了方案内容，取消将丢弃这些编辑。",
            okText: "放弃修改",
            danger: true,
          }).then((ok) => {
            if (!ok) return;
            ui.mode = "view";
            ui.draft = undefined;
            rerender('[data-plan-act="approve"]');
          });
          return undefined;
        }
        ui.mode = "view";
        ui.draft = undefined;
        return rerender('[data-plan-act="approve"]');
      }
      case "approve-edited": {
        const edited = String(ui.draft ?? plan);
        if (!edited.trim()) {
          toast("方案内容不能为空", "warning");
          return focus(".plan-card-editor");
        }
        const changed = edited.trim() !== plan.trim();
        return respond(block, { decision: "approve", plan: changed ? edited : "" }, changed ? { decision: "approve", edited: true, plan: edited } : { decision: "approve" });
      }
      case "feedback":
        ui.mode = "feedback";
        return rerender(".plan-card-feedback-input");
      case "cancel-feedback":
        ui.mode = "view";
        return rerender('[data-plan-act="feedback"]');
      case "send-feedback": {
        const feedback = String(ui.feedback || "").trim();
        if (!feedback) {
          toast("请先填写修改意见", "warning");
          return focus(".plan-card-feedback-input");
        }
        return respond(block, { decision: "revise", feedback }, { decision: "revise", feedback });
      }
      default:
        return undefined;
    }
  }

  /** tool-activity 渲染工具块时调用：exit_plan_mode 显示为方案卡片。 */
  function renderToolBlock(el, block) {
    el.__planBlock = block;
    renderCard(el, block);
  }

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  function init() {
    defaultPlaceholder = (els.input && els.input.dataset.placeholder) || "";
    button()?.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle();
    });
    // 输入框里 Shift+Tab 切换（Claude Code 的习惯）
    els.input?.addEventListener("keydown", (event) => {
      if (event.key !== "Tab" || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    }, true);
    // 会话那头切换了（批准方案时自动关闭、模型主动进入）：同步开关
    if (api.onPlanModeChanged) {
      api.onPlanModeChanged((payload) => {
        if (!payload || payload.sessionFile !== state.activeFile) return;
        file = payload.sessionFile;
        on = payload.on === true;
        render();
        if (typeof window.updateAcpModePicker === "function") window.updateAcpModePicker();
      });
    }
    render();
  }

  return {
    init, sync, toggle, render, consumeCommand, showReview, resolveReview, renderToolBlock, onToolCallPart, settle,
    isOn: () => on, REVIEW_TITLE,
  };
})();
