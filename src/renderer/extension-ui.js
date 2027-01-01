"use strict";

// ---------------------------------------------------------------------------
// 扩展 UI 弹窗 + 非阻塞停靠式 Antigravity ACP 权限确认卡
// ---------------------------------------------------------------------------

const modalQueue = [];
let modalOpen = false;
let activeModalId = null;
let activeModalCancel = null;

// ACP 权限确认队列：停靠在输入框上方，不遮挡聊天与代码上下文，支持 1-4 / Y / N / Esc 快捷键。
const acpPermissionQueue = [];
let activeAcpPermission = null; // { req, options, shownAt, respond }
const ACP_PERM_FOCUS_GUARD_MS = 350;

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

function isAcpPermissionRequest(req) {
  if (!req || req.method !== "select") return false;
  if (req.acpPermission && typeof req.acpPermission === "object") return true;
  if (typeof req.id === "string" && req.id.startsWith("acp-perm-")) return true;
  return false;
}

function acpPermissionDockEl() {
  return document.getElementById("acp-permission-dock");
}

function inferPermissionOptionKind(opt, index) {
  const raw = String(opt?.kind || "").toLowerCase();
  if (raw === "allow_once" || raw === "allow_always" || raw === "reject_once" || raw === "reject_always") return raw;
  const label = String(opt?.label || opt || "").toLowerCase();
  if (/(?:always|始终|永久|总是|remember)/.test(label)) {
    return /(?:reject|deny|拒绝|禁止)/.test(label) ? "reject_always" : "allow_always";
  }
  if (/(?:reject|deny|cancel|refuse|拒绝|取消|禁止)/.test(label)) return "reject_once";
  if (/(?:allow|approve|accept|yes|允许|同意|批准|继续)/.test(label)) return "allow_once";
  return index === 0 ? "allow_once" : "";
}

function normalizeAcpPermission(req) {
  const structured = req.acpPermission && typeof req.acpPermission === "object" ? req.acpPermission : null;
  const rawTool = (structured && structured.toolCall && typeof structured.toolCall === "object")
    ? structured.toolCall
    : {};
  const rawOpts = Array.isArray(structured?.options) && structured.options.length
    ? structured.options
    : (Array.isArray(req.options) ? req.options.map((label, i) => ({ optionId: "", label: String(label), kind: inferPermissionOptionKind(label, i) })) : []);
  const options = rawOpts.map((opt, index) => {
    const label = String(opt?.label || opt?.name || opt?.optionId || `选项 ${index + 1}`);
    const optionId = String(opt?.optionId || "");
    const kind = inferPermissionOptionKind({ ...opt, label }, index);
    return { optionId, label, kind };
  });

  // 兼容旧格式：若无结构化 command/path，从 req.message 中提取「命令：...」或「路径：...」
  let command = typeof rawTool.command === "string" ? rawTool.command : "";
  let filePath = typeof rawTool.path === "string" ? rawTool.path : "";
  const rawInput = rawTool.rawInput && typeof rawTool.rawInput === "object" ? rawTool.rawInput : null;
  if (!command && rawInput) command = String(rawInput.CommandLine || rawInput.command || "");
  if (!filePath && rawInput) filePath = String(rawInput.Path || rawInput.path || rawInput.TargetFile || rawInput.file_path || "");
  if (!filePath && Array.isArray(rawTool.locations) && rawTool.locations[0]?.path) {
    filePath = String(rawTool.locations[0].path);
  }
  const msgText = String(req.message || "");
  if (!command) {
    const m = msgText.match(/(?:^|\n)命令[：:]\s*([^\n]+)/);
    if (m) command = m[1].trim();
  }
  if (!filePath) {
    const m = msgText.match(/(?:^|\n)路径[：:]\s*([^\n]+)/);
    if (m) filePath = m[1].trim();
  }

  let diffText = typeof rawTool.diff === "string" ? rawTool.diff : "";
  if (!diffText && rawTool.diff && typeof rawTool.diff === "object") {
    const d = rawTool.diff;
    if (typeof d.patch === "string") diffText = d.patch;
    else if (typeof d.oldText === "string" || typeof d.newText === "string") {
      const target = d.path || filePath || "file";
      const oldLines = typeof d.oldText === "string" && d.oldText ? d.oldText.split(/\r?\n/) : [];
      const newLines = typeof d.newText === "string" && d.newText ? d.newText.split(/\r?\n/) : [];
      diffText = [`--- ${target}`, `+++ ${target}`, "@@ diff @@", ...oldLines.map((l) => `-${l}`), ...newLines.map((l) => `+${l}`)].join("\n");
    }
  }

  const toolName = String(rawTool.name || "");
  const kind = String(rawTool.kind || "").toLowerCase();
  const titleText = rawTool.title
    ? `ACP 权限请求：${rawTool.title}`
    : (req.title || "Antigravity 权限确认");

  // 风险等级语义判定
  const destructive = /\b(?:rm\s+-rf|del\s+\/[sf]|rmdir\s+\/s|git\s+(?:reset\s+--hard|push\s+--force|clean\s+-fd)|drop\s+(?:table|database)|truncate\s+table|format\s+)/i.test(command);
  let risk = { level: "medium", label: "需要确认" };
  if (destructive || kind === "delete") {
    risk = { level: "high", label: "高风险" };
  } else if (kind === "execute" || command || /^(?:bash|run_command|ssh_exec|shell|pwsh)$/i.test(toolName)) {
    risk = { level: "medium", label: "中风险 · 执行命令" };
  } else if (kind === "edit" || kind === "write" || kind === "move" || diffText || /^(?:edit|write|apply_patch|edit_file|write_file)$/i.test(toolName)) {
    risk = { level: "edit", label: "文件修改" };
  } else if (kind === "fetch" || /^(?:web_fetch|read_url|search_web|browser)/i.test(toolName)) {
    risk = { level: "low", label: "网络访问" };
  } else if (kind === "read") {
    risk = { level: "low", label: "读取访问" };
  }

  const iconKey = toolName
    ? (typeof toolIconName === "function" ? toolIconName(toolName) : "generic")
    : kind === "execute" || command ? "bash"
      : kind === "edit" || kind === "write" || diffText ? "edit"
        : kind === "fetch" ? "web"
          : kind === "read" ? "read" : "generic";

  return {
    title: titleText,
    message: msgText,
    toolName,
    kind,
    command,
    filePath,
    diffText,
    rawInput,
    risk,
    iconKey,
    options,
  };
}

function acpPermButtonTone(kind) {
  if (kind === "allow_once") return "primary";
  if (kind === "allow_always") return "warn";
  if (kind === "reject_once" || kind === "reject_always") return "danger";
  return "neutral";
}

function renderAcpPermissionDock() {
  const dock = acpPermissionDockEl();
  if (!dock) return;
  const active = activeAcpPermission;
  if (!active) {
    dock.classList.add("hidden");
    dock.replaceChildren();
    return;
  }
  const { info, req } = active;
  const queueTotal = 1 + acpPermissionQueue.length;
  const iconHtml = typeof toolIconSvg === "function" ? toolIconSvg(info.iconKey) : "";

  let previewHtml = "";
  if (info.diffText && typeof renderDiff === "function") {
    previewHtml = `<div class="acp-perm-preview acp-perm-preview--diff"><div class="diff">${renderDiff(info.diffText)}</div></div>`;
  } else if (info.command) {
    previewHtml = `<div class="acp-perm-preview acp-perm-preview--cmd"><span class="acp-perm-prompt" aria-hidden="true">$</span><code>${escapeHtml(info.command)}</code></div>`;
  } else if (info.filePath) {
    previewHtml = `<div class="acp-perm-preview acp-perm-preview--path"><code>${escapeHtml(info.filePath)}</code></div>`;
  } else if (info.message) {
    previewHtml = `<div class="acp-perm-preview acp-perm-preview--text">${escapeHtml(info.message)}</div>`;
  }

  let extraRawHtml = "";
  if (info.rawInput && Object.keys(info.rawInput).length > 1) {
    try {
      const serialized = JSON.stringify(info.rawInput, null, 2);
      if (serialized.length <= 4000) {
        extraRawHtml = `<details class="acp-perm-raw"><summary>查看完整参数</summary><pre>${escapeHtml(serialized)}</pre></details>`;
      }
    } catch { /* ignore */ }
  }

  const buttonsHtml = info.options.map((opt, idx) => {
    const tone = acpPermButtonTone(opt.kind);
    const kbd = idx < 4 ? `<kbd>${idx + 1}</kbd>` : "";
    const warnIcon = tone === "warn"
      ? '<svg class="acp-perm-warn-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.4L14 13H2L8 2.4z" stroke-linejoin="round"/><path d="M8 6.4v2.8M8 11.2v.1" stroke-linecap="round"/></svg>'
      : "";
    return `<button type="button" class="acp-perm-btn acp-perm-btn--${tone}" data-acp-perm-idx="${idx}"` +
      `${opt.kind === "allow_always" ? ' data-tip="授权后同类操作本会话不再提示"' : ""}>` +
      `${kbd}${warnIcon}<span>${escapeHtml(opt.label)}</span></button>`;
  }).join("");

  dock.classList.remove("hidden");
  dock.innerHTML =
    `<div class="acp-perm-card acp-perm-card--${escapeHtml(info.risk.level)}" role="alertdialog" aria-labelledby="acp-perm-title" data-perm-id="${escapeHtml(req.id || "")}">` +
      `<div class="acp-perm-head">` +
        `<span class="acp-perm-icon" aria-hidden="true">${iconHtml}</span>` +
        `<span id="acp-perm-title" class="acp-perm-title">${escapeHtml(info.title)}</span>` +
        `<span class="acp-perm-risk acp-perm-risk--${escapeHtml(info.risk.level)}">${escapeHtml(info.risk.label)}</span>` +
        (queueTotal > 1 ? `<span class="acp-perm-queue-badge" data-tip="还有 ${queueTotal - 1} 项待确认">1/${queueTotal}</span>` : "") +
      `</div>` +
      previewHtml +
      extraRawHtml +
      `<div class="acp-perm-actions" role="group" aria-label="权限操作">` +
        `<div class="acp-perm-btns">${buttonsHtml}</div>` +
        `<button type="button" class="acp-perm-cancel" data-acp-perm-cancel><kbd>Esc</kbd><span>取消</span></button>` +
      `</div>` +
    `</div>`;

  if (!dock.dataset.permBound) {
    dock.dataset.permBound = "1";
    dock.addEventListener("click", (event) => {
      if (!activeAcpPermission) return;
      const cancelBtn = event.target.closest("[data-acp-perm-cancel]");
      if (cancelBtn) {
        activeAcpPermission.respond({ cancelled: true });
        return;
      }
      const optBtn = event.target.closest("[data-acp-perm-idx]");
      if (optBtn) {
        const idx = Number(optBtn.dataset.acpPermIdx);
        const opt = activeAcpPermission.info.options[idx];
        if (opt) activeAcpPermission.respond({ value: opt.optionId || opt.label });
      }
    });
  }
}

function pumpAcpPermission() {
  if (activeAcpPermission || !acpPermissionQueue.length) return;
  const req = acpPermissionQueue.shift();
  const info = normalizeAcpPermission(req);
  const respond = (payload) => {
    if (!activeAcpPermission || activeAcpPermission.req !== req) return;
    activeAcpPermission = null;
    respondExtUi(req.id, payload);
    renderAcpPermissionDock();
    pumpAcpPermission();
  };
  activeAcpPermission = { req, info, shownAt: Date.now(), respond };
  renderAcpPermissionDock();
}

function canAcceptAcpPermissionShortcut(event) {
  if (!activeAcpPermission || event.defaultPrevented || isImeKey(event)) return false;
  if (modalOpen || !els.appModalOverlay.classList.contains("hidden")) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (Date.now() - activeAcpPermission.shownAt < ACP_PERM_FOCUS_GUARD_MS) return false;
  const target = event.target;
  if (!target || !target.closest) return true;
  if (target === els.input) {
    // 输入框为空时允许 Esc 取消，避免误吞打字中的 1/2/3/Y/N。
    return event.key === "Escape" && !String(els.input.value || "").trim();
  }
  return !target.closest("input, textarea, select, [contenteditable='true'], .xterm, .modal-overlay");
}

function handleExtensionUi(req, { replay = false } = {}) {
  if (req && req.id && (
    req.id === activeModalId ||
    modalQueue.some((item) => item && item.id === req.id) ||
    (activeAcpPermission && activeAcpPermission.req.id === req.id) ||
    acpPermissionQueue.some((item) => item && item.id === req.id)
  )) return;
  // 计划模式的方案审批：在聊天里的方案卡片上作答，不弹窗
  if (window.PlanMode && PlanMode.showReview(req)) return;
  // Antigravity ACP 权限确认：停靠在输入框上方，不遮挡聊天区
  if (isAcpPermissionRequest(req) && acpPermissionDockEl()) {
    if (!replay) {
      notifyDone();
      if (!document.hasFocus()) NotificationCenter.showApproval({ sessionFile: state.activeFile, sessionTitle: sessionTitleOf(state.activeFile) });
    }
    acpPermissionQueue.push(req);
    pumpAcpPermission();
    return;
  }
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
  for (let index = acpPermissionQueue.length - 1; index >= 0; index -= 1) {
    if (acpPermissionQueue[index] && acpPermissionQueue[index].id === id) acpPermissionQueue.splice(index, 1);
  }
  if (activeAcpPermission && activeAcpPermission.req.id === id) {
    activeAcpPermission = null;
    renderAcpPermissionDock();
    pumpAcpPermission();
  }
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

document.addEventListener("keydown", (e) => {
  if (activeAcpPermission && canAcceptAcpPermissionShortcut(e)) {
    const opts = activeAcpPermission.info.options;
    if (/^[1-4]$/.test(e.key)) {
      const opt = opts[Number(e.key) - 1];
      if (opt) {
        e.preventDefault();
        e.stopPropagation();
        activeAcpPermission.respond({ value: opt.optionId || opt.label });
        return;
      }
    } else if (e.key === "y" || e.key === "Y") {
      const allow = opts.find((o) => o.kind === "allow_once") || opts[0];
      if (allow) {
        e.preventDefault();
        e.stopPropagation();
        activeAcpPermission.respond({ value: allow.optionId || allow.label });
        return;
      }
    } else if (e.key === "n" || e.key === "N") {
      const reject = opts.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      e.preventDefault();
      e.stopPropagation();
      if (reject) activeAcpPermission.respond({ value: reject.optionId || reject.label });
      else activeAcpPermission.respond({ cancelled: true });
      return;
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      activeAcpPermission.respond({ cancelled: true });
      return;
    }
  }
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

// Clear renderer-only modal & docked ACP permission state when a channel exits
// or its session is reattached. The RPC side owns the pending request and will
// replay it when the active bundle still contains it.
function resetExtensionUi() {
  acpPermissionQueue.length = 0;
  activeAcpPermission = null;
  renderAcpPermissionDock();
  modalQueue.length = 0;
  activeModalCancel = null;
  activeModalId = null;
  modalOpen = false;
  els.modalOverlay.classList.add("hidden");
  els.modal.innerHTML = "";
}
