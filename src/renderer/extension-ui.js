"use strict";

// ---------------------------------------------------------------------------
// 扩展 UI 弹窗
// ---------------------------------------------------------------------------

const modalQueue = [];
let modalOpen = false;
let activeModalId = null;
let activeModalCancel = null;

// 内置 context-meter 扩展经 setStatus 回传上下文构成；该键不进状态栏
const CONTEXT_BREAKDOWN_KEY = "pi-desktop:context-breakdown";

function parseContextBreakdown(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error("[context breakdown] 解析失败：", error, text);
    return null;
  }
}

function handleExtensionUi(req, { replay = false } = {}) {
  if (req && req.id && (req.id === activeModalId || modalQueue.some((item) => item && item.id === req.id))) return;
  // 计划模式的方案审批：在聊天里的方案卡片上作答，不弹窗
  if (window.PlanMode && PlanMode.showReview(req)) return;
  switch (req.method) {
    case "select":
    case "confirm":
    case "input":
    case "editor":
      if (!replay) {
        notifyDone();
        if (!document.hasFocus()) NotificationCenter.showApproval({ sessionFile: state.activeFile, sessionTitle: sessionTitleOf(state.activeFile) });
      }
      modalQueue.push(req);
      pumpModal();
      break;
    case "notify":
      toast(req.message || "", req.notifyType || "info");
      break;
    case "setStatus":
      if (req.statusKey === "pi-desktop:test-jobs") applyBackgroundTasks(parseContextBreakdown(req.statusText));
      else if (req.statusKey === CONTEXT_BREAKDOWN_KEY) applyContextBreakdown(parseContextBreakdown(req.statusText));
      else if (req.statusKey === "pi-desktop:integration") {
        const data = parseContextBreakdown(req.statusText);
        if (state.session) state.session.integration = data;
        updatePickerLabels();
      }
      else if (req.statusKey === "pi-desktop:branch-page") break;
      else setStatusEntry(req.statusKey, req.statusText == null ? null : req.statusText);
      break;
    case "setTitle":
      document.title = req.title || "PI Desktop";
      break;
    case "setWidget": {
      if (req.widgetLines == null) state.widgets.delete(req.widgetKey);
      else state.widgets.set(req.widgetKey, req.widgetLines);
      const lines = [...state.widgets.values()].flat();
      els.widgetArea.classList.toggle("hidden", !lines.length);
      els.widgetArea.textContent = (lines || []).join("\n");
      break;
    }
    case "set_editor_text":
      els.input.value = req.text || "";
      autogrow();
      updateSendEnabled();
      els.input.focus();
      break;
    default:
      break;
  }
}

function resolveExtensionUi(id) {
  if (!id) return;
  if (window.PlanMode) PlanMode.resolveReview(id);
  for (let index = modalQueue.length - 1; index >= 0; index -= 1) {
    if (modalQueue[index] && modalQueue[index].id === id) modalQueue.splice(index, 1);
  }
  if (activeModalId !== id) return;
  activeModalCancel = null;
  activeModalId = null;
  modalOpen = false;
  els.modalOverlay.classList.add("hidden");
  els.modal.innerHTML = "";
  pumpModal();
}

function respondExtUi(id, payload) {
  api.command({ type: "extension_ui_response", id, __sessionFile: state.activeFile, ...payload });
}

function pumpModal() {
  if (modalOpen || !modalQueue.length) return;
  modalOpen = true;
  const req = modalQueue.shift();
  activeModalId = req.id || null;
  const m = els.modal;
  m.innerHTML = "";

  const close = (payload) => {
    if (!modalOpen || activeModalId !== (req.id || null)) return;
    activeModalCancel = null;
    activeModalId = null;
    respondExtUi(req.id, payload);
    els.modalOverlay.classList.add("hidden");
    modalOpen = false;
    els.input.focus();
    pumpModal();
  };
  activeModalCancel = () => close({ cancelled: true });

  const title = document.createElement("h3");
  title.id = "extension-modal-title";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-modal", "true");
  m.setAttribute("aria-labelledby", title.id);
  m.tabIndex = -1;
  title.textContent = req.title || "";
  m.appendChild(title);

  if (req.message) {
    const msg = document.createElement("div");
    msg.className = "modal-message";
    msg.textContent = req.message;
    m.appendChild(msg);
  }

  if (req.method === "select") {
    const list = document.createElement("div");
    list.className = "modal-options";
    for (const option of req.options || []) {
      const btn = document.createElement("button");
      btn.textContent = option;
      btn.addEventListener("click", () => close({ value: option }));
      list.appendChild(btn);
    }
    m.appendChild(list);
    const cancel = document.createElement("div");
    cancel.className = "modal-buttons";
    cancel.innerHTML = '<button class="btn">取消</button>';
    cancel.querySelector("button").addEventListener("click", () => close({ cancelled: true }));
    m.appendChild(cancel);
  } else if (req.method === "confirm") {
    const buttons = document.createElement("div");
    buttons.className = "modal-buttons";
    buttons.innerHTML = '<button class="btn" data-v="no">否</button><button class="btn btn-send" data-v="yes">是</button>';
    buttons.querySelector('[data-v="no"]').addEventListener("click", () => close({ confirmed: false }));
    buttons.querySelector('[data-v="yes"]').addEventListener("click", () => close({ confirmed: true }));
    m.appendChild(buttons);
  } else if (req.method === "input" || req.method === "editor") {
    let field;
    if (req.method === "input") {
      field = document.createElement("input");
      field.type = "text";
      field.placeholder = req.placeholder || "";
    } else {
      field = document.createElement("textarea");
      field.value = req.prefill || "";
    }
    m.appendChild(field);
    const buttons = document.createElement("div");
    buttons.className = "modal-buttons";
    buttons.innerHTML = '<button class="btn" data-v="cancel">取消</button><button class="btn btn-send" data-v="ok">确定</button>';
    buttons.querySelector('[data-v="cancel"]').addEventListener("click", () => close({ cancelled: true }));
    buttons.querySelector('[data-v="ok"]').addEventListener("click", () => close({ value: field.value }));
    field.addEventListener("keydown", (e) => {
      if (isImeKey(e)) return; // 输入法组合中不触发确定/取消
      if (e.key === "Enter" && req.method === "input") close({ value: field.value });
    });
    m.appendChild(buttons);
  }

  els.modalOverlay.classList.remove("hidden");
  // 不让输入中的 Enter 落在「是」或「否」上。
  (m.querySelector("input, textarea") || m).focus();
}

document.addEventListener("keydown", e => {
  if (!modalOpen || e.defaultPrevented || isImeKey(e) || !els.appModalOverlay.classList.contains("hidden")) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    activeModalCancel?.();
  } else if (e.key === "Tab") {
    const controls = [...els.modal.querySelectorAll("button:not(:disabled), input, textarea")];
    const index = controls.indexOf(document.activeElement);
    e.preventDefault();
    const next = e.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length;
    controls[next]?.focus();
  }
}, true);

// Clear renderer-only modal state when a channel exits or its session is
// reattached. The RPC side owns the pending request and will replay it when
// the active bundle still contains it.
function resetExtensionUi() {
  modalQueue.length = 0;
  activeModalCancel = null;
  activeModalId = null;
  modalOpen = false;
  els.modalOverlay.classList.add("hidden");
  els.modal.innerHTML = "";
}
