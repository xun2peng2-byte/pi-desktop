"use strict";

const SSH_ICON = '<svg viewBox="0 0 16 16"><rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M4.5 6l2 2-2 2M8.4 10h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let sshEditingId = null;

function applySshSnapshot(payload) {
  if (!payload) return;
  if (Array.isArray(payload.connections)) state.sshConnections = payload.connections;
  if (payload.runtime) state.sshRuntime = payload.runtime;
  if (!els.sshOverlay.classList.contains("hidden")) renderSshList();
  if (!els.sshRefPopover.classList.contains("hidden")) renderSshReferenceRows("");
}

async function refreshSshConnections() {
  const result = await api.sshList();
  if (!result || !result.ok) {
    return { ok: false, error: (result && result.error) || "读取 SSH 连接失败" };
  }
  applySshSnapshot(result);
  return result;
}

function closeSshManager() {
  els.sshOverlay.classList.add("hidden");
  sshEditingId = null;
  els.input.focus();
}

async function openSshManager() {
  closeAllPopovers();
  hideSshReferencePicker();
  els.sshOverlay.classList.remove("hidden");
  els.sshModal.innerHTML = '<div class="ssh-loading"><span class="spinner"></span><span>正在读取 SSH 连接...</span></div>';
  const result = await refreshSshConnections();
  if (!result.ok) {
    els.sshModal.innerHTML = `<h3>SSH 连接</h3><div class="ssh-error">${escapeHtml(result.error)}</div><div class="modal-buttons"><button class="btn" data-ssh-close>关闭</button></div>`;
    bindSshModalButtons();
  }
}

function sshRuntimeMarkup() {
  const runtime = state.sshRuntime || {};
  if (runtime.available && runtime.bridgeReady) {
    return `<div class="ssh-runtime ready"><span class="ssh-runtime-dot"></span><span>sshpass 已就绪</span><span class="ssh-runtime-path mono" title="${escapeHtml(runtime.sshpassPath || "")}">${escapeHtml(runtime.sshpassPath || "")}</span></div>`;
  }
  return `<div class="ssh-runtime error"><span class="ssh-runtime-dot"></span><span>${escapeHtml(runtime.error || (runtime.bridgeReady === false ? "SSH 执行代理未就绪" : "SSH 运行时不可用"))}</span></div>`;
}

function renderSshList() {
  sshEditingId = null;
  const connections = state.sshConnections;
  els.sshModal.innerHTML =
    `<div class="ssh-head"><div><h3>SSH 连接</h3><div class="ssh-count">${connections.length} 个连接</div></div><button class="btn btn-send" data-ssh-add>添加连接</button></div>` +
    sshRuntimeMarkup() +
    (connections.length
      ? `<div class="ssh-list">${connections.map((connection) => `
          <div class="ssh-row" data-ssh-id="${escapeHtml(connection.id)}">
            <span class="ssh-row-icon">${SSH_ICON}</span>
            <span class="ssh-row-copy">
              <span class="ssh-row-name">${escapeHtml(connection.name)}</span>
              <span class="ssh-row-endpoint mono">${escapeHtml(connection.username)}@${escapeHtml(connection.host)}:${connection.port}</span>
            </span>
            <span class="ssh-row-status" data-ssh-status></span>
            <button class="ssh-icon-button" data-ssh-reference title="在对话中引用" aria-label="在对话中引用">
              <svg viewBox="0 0 16 16"><path d="M6.2 9.8l3.6-3.6M5.1 11.9l-1 .1a2.4 2.4 0 01-1.7-4.1l2-2a2.4 2.4 0 013.4 0M10.9 4.1l1-.1a2.4 2.4 0 011.7 4.1l-2 2a2.4 2.4 0 01-3.4 0" stroke-linecap="round"/></svg>
            </button>
            <button class="ssh-icon-button" data-ssh-test title="测试连接" aria-label="测试连接">
              <svg viewBox="0 0 16 16"><path d="M3 8.2l3.1 3.1L13 4.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
            <button class="ssh-icon-button" data-ssh-edit title="编辑连接" aria-label="编辑连接">
              <svg viewBox="0 0 16 16"><path d="M10.8 2.8l2.4 2.4-7.6 7.6-3 .6.6-3z" stroke-linejoin="round"/></svg>
            </button>
            <button class="ssh-icon-button danger" data-ssh-delete title="删除连接" aria-label="删除连接">
              <svg viewBox="0 0 16 16"><path d="M3.2 4.5h9.6M6.2 2.5h3.6M5 4.5l.6 9h4.8l.6-9" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>`).join("")}</div>`
      : `<div class="ssh-empty">还没有 SSH 连接</div>`) +
    `<div class="modal-buttons ssh-footer"><button class="btn" data-ssh-close>关闭</button></div>`;
  bindSshModalButtons();
}

function sshField(label, control) {
  return `<label class="ssh-field"><span>${label}</span>${control}</label>`;
}

function renderSshForm(connection) {
  const editing = !!connection;
  sshEditingId = connection ? connection.id : null;
  els.sshModal.innerHTML =
    `<h3>${editing ? "编辑 SSH 连接" : "添加 SSH 连接"}</h3>` +
    `<div class="ssh-form">` +
      sshField("连接名称", `<input id="ssh-name" type="text" maxlength="64" placeholder="如 production" value="${escapeHtml(connection ? connection.name : "")}" spellcheck="false">`) +
      sshField("主机", `<input id="ssh-host" type="text" placeholder="IP 或域名" value="${escapeHtml(connection ? connection.host : "")}" spellcheck="false">`) +
      `<div class="ssh-grid">` +
        sshField("端口", `<input id="ssh-port" type="number" min="1" max="65535" value="${connection ? connection.port : 22}">`) +
        sshField("用户名", `<input id="ssh-username" type="text" placeholder="root" value="${escapeHtml(connection ? connection.username : "")}" spellcheck="false">`) +
      `</div>` +
      sshField(editing ? "密码（留空则保持不变）" : "密码", `<input id="ssh-password" type="password" autocomplete="new-password" placeholder="${editing ? "••••••••" : "SSH 密码"}">`) +
    `</div>` +
    `<div class="modal-buttons"><button class="btn" data-ssh-back>返回</button><button class="btn btn-send" data-ssh-save>${editing ? "保存" : "添加"}</button></div>`;
  bindSshModalButtons();
  setTimeout(() => els.sshModal.querySelector("#ssh-name")?.focus(), 0);
}

function formConnection() {
  const modal = els.sshModal;
  const password = modal.querySelector("#ssh-password").value;
  const connection = {
    name: modal.querySelector("#ssh-name").value.trim(),
    host: modal.querySelector("#ssh-host").value.trim(),
    port: Number(modal.querySelector("#ssh-port").value),
    username: modal.querySelector("#ssh-username").value.trim(),
  };
  if (password || !sshEditingId) connection.password = password;
  return connection;
}

async function saveSshConnection(button) {
  button.disabled = true;
  const result = await api.sshSave(formConnection(), sshEditingId);
  button.disabled = false;
  if (!result || !result.ok) {
    toast((result && result.error) || "保存 SSH 连接失败", "error");
    return;
  }
  applySshSnapshot(result);
  toast(`已保存 SSH 连接「${result.connection.name}」`, "success", 2200);
}

async function testSshConnection(id, row) {
  const status = row.querySelector("[data-ssh-status]");
  const button = row.querySelector("[data-ssh-test]");
  button.disabled = true;
  status.className = "ssh-row-status testing";
  status.textContent = "连接中";
  const result = await api.sshTest(id);
  button.disabled = false;
  if (result && result.ok) {
    status.className = "ssh-row-status success";
    status.textContent = `${result.reused ? "已复用" : "已连接"} ${result.latencyMs}ms`;
  } else {
    status.className = "ssh-row-status error";
    status.textContent = "失败";
    showErrorToast("SSH 连接测试失败", (result && result.error) || "未知错误");
  }
}

async function deleteSshConnection(connection) {
  const confirmed = await confirmDialog({
    title: "删除 SSH 连接",
    message: `确定删除「${connection.name}」吗？`,
    okText: "删除",
    danger: true,
  });
  if (!confirmed) return;
  const result = await api.sshDelete(connection.id);
  if (!result || !result.ok) {
    toast((result && result.error) || "删除 SSH 连接失败", "error");
    return;
  }
  applySshSnapshot(result);
  toast(`已删除 SSH 连接「${connection.name}」`, "info", 2000);
}

function insertSshReference(connection) {
  const token = `@ssh[${connection.name}]`;
  const input = els.input;
  const start = input.selectionStart == null ? input.value.length : input.selectionStart;
  const end = input.selectionEnd == null ? start : input.selectionEnd;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  const prefix = before && !/\s$/.test(before) ? " " : "";
  const suffix = after && !/^\s/.test(after) ? " " : after ? "" : " ";
  input.setRangeText(prefix + token + suffix, start, end, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  hideSshReferencePicker();
  closeSshManager();
  input.focus();
}

function bindSshModalButtons() {
  const modal = els.sshModal;
  modal.querySelector("[data-ssh-close]")?.addEventListener("click", closeSshManager);
  modal.querySelector("[data-ssh-add]")?.addEventListener("click", () => renderSshForm(null));
  modal.querySelector("[data-ssh-back]")?.addEventListener("click", renderSshList);
  modal.querySelector("[data-ssh-save]")?.addEventListener("click", (event) => saveSshConnection(event.currentTarget));
  modal.querySelectorAll("[data-ssh-id]").forEach((row) => {
    const connection = state.sshConnections.find((item) => item.id === row.dataset.sshId);
    if (!connection) return;
    row.querySelector("[data-ssh-reference]").addEventListener("click", () => insertSshReference(connection));
    row.querySelector("[data-ssh-test]").addEventListener("click", () => testSshConnection(connection.id, row));
    row.querySelector("[data-ssh-edit]").addEventListener("click", () => renderSshForm(connection));
    row.querySelector("[data-ssh-delete]").addEventListener("click", () => deleteSshConnection(connection));
  });
}

function hideSshReferencePicker() {
  els.sshRefPopover.classList.add("hidden");
  els.btnSshRef.classList.remove("active");
}

function renderSshReferenceRows(query) {
  const list = els.sshRefPopover.querySelector(".db-ref-list");
  if (!list) return;
  const needle = String(query || "").trim().toLocaleLowerCase();
  const connections = state.sshConnections.filter((connection) =>
    [connection.name, connection.host, connection.username].some((value) => String(value || "").toLocaleLowerCase().includes(needle)),
  );
  list.innerHTML = connections.length
    ? connections.map((connection) => `
        <button class="db-ref-row" data-ssh-ref-id="${escapeHtml(connection.id)}">
          <span class="db-ref-row-icon ssh-ref-row-icon">${SSH_ICON}</span>
          <span class="db-ref-row-copy">
            <span class="db-ref-row-name">${escapeHtml(connection.name)}</span>
            <span class="db-ref-row-desc mono">${escapeHtml(connection.username)}@${escapeHtml(connection.host)}:${connection.port}</span>
          </span>
        </button>`).join("")
    : `<div class="db-ref-empty">${state.sshConnections.length ? "没有匹配的 SSH 连接" : "暂无已保存的 SSH 连接"}</div>`;
}

async function showSshReferencePicker() {
  els.btnSshRef.classList.add("active");
  els.sshRefPopover.classList.remove("hidden");
  els.sshRefPopover.innerHTML = `
    <div class="db-ref-pop-head"><span>引用 SSH 连接</span><button data-ssh-open title="管理 SSH 连接">${SSH_ICON}</button></div>
    <input class="db-ref-search" type="search" placeholder="搜索已保存的 SSH 连接" spellcheck="false">
    <div class="db-ref-list"><div class="db-ref-empty"><span class="db-ref-spinner"></span>正在读取...</div></div>`;
  const result = await refreshSshConnections();
  if (els.sshRefPopover.classList.contains("hidden")) return;
  renderSshReferenceRows("");
  if (!result.ok) toast(result.error, "error");
  els.sshRefPopover.querySelector(".db-ref-search")?.focus();
}

els.btnSsh.addEventListener("click", openSshManager);
els.sshOverlay.addEventListener("click", (event) => {
  if (event.target === els.sshOverlay) closeSshManager();
});
els.btnSshRef.addEventListener("click", (event) => {
  event.stopPropagation();
  if (els.sshRefPopover.classList.contains("hidden")) showSshReferencePicker();
  else hideSshReferencePicker();
});
els.sshRefPopover.addEventListener("input", (event) => {
  if (event.target.classList.contains("db-ref-search")) renderSshReferenceRows(event.target.value);
});
els.sshRefPopover.addEventListener("click", (event) => {
  event.stopPropagation();
  const row = event.target.closest("[data-ssh-ref-id]");
  if (row) {
    const connection = state.sshConnections.find((item) => item.id === row.dataset.sshRefId);
    if (connection) insertSshReference(connection);
    return;
  }
  if (event.target.closest("[data-ssh-open]")) openSshManager();
});
document.addEventListener("click", (event) => {
  if (!event.target.closest(".composer-ssh-anchor")) hideSshReferencePicker();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  hideSshReferencePicker();
  if (!els.sshOverlay.classList.contains("hidden")) closeSshManager();
});
api.onSshChanged(applySshSnapshot);

window.SshManager = { hideReferencePicker: hideSshReferencePicker, open: openSshManager, refresh: refreshSshConnections };
