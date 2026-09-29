"use strict";

const SSH_ICON = '<svg viewBox="0 0 16 16"><rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M4.5 6l2 2-2 2M8.4 10h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_KEY_ICON = '<svg viewBox="0 0 16 16"><circle cx="5.2" cy="7.2" r="2.5"/><path d="M7.4 8.6l5.4 4.1M10 10.6l1.3-1.7M11.8 12l1.2-1.6" stroke-linecap="round"/></svg>';
const SSH_IMPORT_ICON = '<svg viewBox="0 0 16 16"><path d="M8 2.5v7M5.4 7.2L8 9.8l2.6-2.6M3 12.8h10" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_FOLDER_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/></svg>';
let sshEditingId = null;
let sshDiscovery = null;
let sshFormBaseline = null;
let sshClosing = false;

function applySshSnapshot(payload) {
  if (!payload) return;
  if (Array.isArray(payload.connections)) state.sshConnections = payload.connections;
  if (payload.runtime) state.sshRuntime = payload.runtime;
  if (!els.sshOverlay.classList.contains("hidden") && !sshFormBaseline && !sshDiscovery) renderSshList();
  if (!els.sshRefPopover.classList.contains("hidden")) renderSshReferenceRows(els.sshRefPopover.querySelector(".db-ref-search")?.value || "");
}

async function refreshSshConnections() {
  const result = await api.sshList();
  if (!result || !result.ok) {
    return { ok: false, error: (result && result.error) || "读取 SSH 连接失败" };
  }
  applySshSnapshot(result);
  return result;
}

async function confirmSshDraft() {
  return !sshFormBaseline || sshFormBaseline === JSON.stringify(formConnection()) || await confirmDialog({
    title: "未保存的 SSH 连接", message: "连接设置尚未保存，确定放弃修改？", okText: "放弃修改", danger: true,
  });
}

async function closeSshManager() {
  if (sshClosing) return;
  sshClosing = true;
  try { if (!await confirmSshDraft()) return; }
  finally { sshClosing = false; }
  els.sshOverlay.classList.add("hidden");
  sshEditingId = null;
  sshDiscovery = null;
  sshFormBaseline = null;
  els.input.focus();
}

async function backSshManager() {
  if (await confirmSshDraft()) renderSshList();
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
    return `<div class="ssh-runtime ready"><span class="ssh-runtime-dot"></span><span>sshpass 已就绪</span><span class="ssh-runtime-path mono" data-tip="${escapeHtml(runtime.sshpassPath || "")}">${escapeHtml(runtime.sshpassPath || "")}</span></div>`;
  }
  return `<div class="ssh-runtime error"><span class="ssh-runtime-dot"></span><span>${escapeHtml(runtime.error || (runtime.bridgeReady === false ? "SSH 执行代理未就绪" : "SSH 运行时不可用"))}</span></div>`;
}

function renderSshList() {
  sshFormBaseline = null;
  sshEditingId = null;
  sshDiscovery = null;
  const connections = state.sshConnections;
  els.sshModal.innerHTML =
    `<div class="ssh-head"><div><h3>SSH 连接</h3><div class="ssh-count">${connections.length} 个连接</div></div>` +
      `<div class="ssh-head-actions"><button class="btn" data-ssh-import>${SSH_IMPORT_ICON}<span>导入本机 SSH</span></button><button class="btn btn-send" data-ssh-add>添加连接</button></div></div>` +
    sshRuntimeMarkup() +
    (connections.length
      ? `<div class="ssh-list">${connections.map((connection) => `
          <div class="ssh-row" data-ssh-id="${escapeHtml(connection.id)}">
            <span class="ssh-row-icon">${SSH_ICON}</span>
            <span class="ssh-row-copy">
              <span class="ssh-row-name">${escapeHtml(connection.name)}</span>
              <span class="ssh-row-endpoint mono">${escapeHtml(connection.username)}@${escapeHtml(connection.host)}:${connection.port}</span>
            </span>
            <span class="ssh-row-auth" data-tip="${connection.authType === "key" ? escapeHtml(connection.keyPath || "SSH Agent") : "密码认证"}">${connection.authType === "key" ? SSH_KEY_ICON : "密码"}</span>
            <span class="ssh-row-status" data-ssh-status></span>
            <button class="ssh-icon-button" data-ssh-reference data-tip="在对话中引用" aria-label="在对话中引用">
              <svg viewBox="0 0 16 16"><path d="M6.2 9.8l3.6-3.6M5.1 11.9l-1 .1a2.4 2.4 0 01-1.7-4.1l2-2a2.4 2.4 0 013.4 0M10.9 4.1l1-.1a2.4 2.4 0 011.7 4.1l-2 2a2.4 2.4 0 01-3.4 0" stroke-linecap="round"/></svg>
            </button>
            <button class="ssh-icon-button" data-ssh-test data-tip="测试连接" aria-label="测试连接">
              <svg viewBox="0 0 16 16"><path d="M3 8.2l3.1 3.1L13 4.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
            <button class="ssh-icon-button" data-ssh-edit data-tip="编辑连接" aria-label="编辑连接">
              <svg viewBox="0 0 16 16"><path d="M10.8 2.8l2.4 2.4-7.6 7.6-3 .6.6-3z" stroke-linejoin="round"/></svg>
            </button>
            <button class="ssh-icon-button danger" data-ssh-delete data-tip="删除连接" aria-label="删除连接">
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
  const source = connection || {};
  const editing = !!source.id;
  const authType = source.authType === "key" ? "key" : "password";
  sshEditingId = editing ? source.id : null;
  els.sshModal.innerHTML =
    `<h3>${editing ? "编辑 SSH 连接" : "添加 SSH 连接"}</h3>` +
    `<div class="ssh-form">` +
      sshField("连接名称", `<input id="ssh-name" type="text" maxlength="64" placeholder="如 production" value="${escapeHtml(source.name || "")}" spellcheck="false">`) +
      sshField("主机", `<input id="ssh-host" type="text" placeholder="IP 或域名" value="${escapeHtml(source.host || "")}" spellcheck="false">`) +
      `<div class="ssh-grid">` +
        sshField("端口", `<input id="ssh-port" type="number" min="1" max="65535" value="${source.port || 22}">`) +
        sshField("用户名", `<input id="ssh-username" type="text" placeholder="root" value="${escapeHtml(source.username || "")}" spellcheck="false">`) +
      `</div>` +
      `<div class="ssh-auth-label">认证方式</div>` +
      `<div class="ssh-auth-toggle" role="group" aria-label="认证方式">` +
        `<button type="button" data-ssh-auth="password" aria-pressed="${authType === "password"}">密码</button>` +
        `<button type="button" data-ssh-auth="key" aria-pressed="${authType === "key"}">${SSH_KEY_ICON}<span>私钥</span></button>` +
      `</div>` +
      `<div data-ssh-auth-fields="password" ${authType === "password" ? "" : "hidden"}>` +
        sshField(editing ? "密码（留空则保持不变）" : "密码", `<input id="ssh-password" type="password" autocomplete="new-password" placeholder="${editing ? "••••••••" : "SSH 密码"}">`) +
      `</div>` +
      `<div data-ssh-auth-fields="key" ${authType === "key" ? "" : "hidden"}>` +
        sshField("私钥", `<span class="ssh-key-input"><input id="ssh-key-path" type="text" value="${escapeHtml(source.keyPath || "")}" placeholder="SSH Agent 或私钥路径" spellcheck="false"><button type="button" data-ssh-pick-key data-tip="选择 SSH 私钥" aria-label="选择 SSH 私钥">${SSH_FOLDER_ICON}</button></span>`) +
        sshField(editing ? "私钥口令（留空则保持不变）" : "私钥口令", `<input id="ssh-passphrase" type="password" autocomplete="new-password" placeholder="可选">`) +
      `</div>` +
    `</div>` +
    `<div class="modal-buttons"><button class="btn" data-ssh-back>返回</button><button class="btn btn-send" data-ssh-save>${editing ? "保存" : "添加"}</button></div>`;
  bindSshModalButtons();
  sshFormBaseline = JSON.stringify(formConnection());
  setTimeout(() => els.sshModal.querySelector("#ssh-name")?.focus(), 0);
}

function selectedSshAuthType() {
  return els.sshModal.querySelector('[data-ssh-auth][aria-pressed="true"]')?.dataset.sshAuth || "password";
}

function setSshAuthType(authType) {
  const selected = authType === "key" ? "key" : "password";
  els.sshModal.querySelectorAll("[data-ssh-auth]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.sshAuth === selected));
  });
  els.sshModal.querySelectorAll("[data-ssh-auth-fields]").forEach((fields) => {
    fields.hidden = fields.dataset.sshAuthFields !== selected;
  });
}

async function pickSshKey() {
  const result = await api.sshPickKey();
  if (!result || !result.ok) {
    toast((result && result.error) || "选择 SSH 私钥失败", "error");
    return;
  }
  if (result.canceled || !result.key) return;
  els.sshModal.querySelector("#ssh-key-path").value = result.key.path;
  setSshAuthType("key");
}

function formConnection() {
  const modal = els.sshModal;
  const password = modal.querySelector("#ssh-password").value;
  const passphrase = modal.querySelector("#ssh-passphrase").value;
  const authType = selectedSshAuthType();
  const connection = {
    name: modal.querySelector("#ssh-name").value.trim(),
    host: modal.querySelector("#ssh-host").value.trim(),
    port: Number(modal.querySelector("#ssh-port").value),
    username: modal.querySelector("#ssh-username").value.trim(),
    authType,
  };
  if (authType === "key") {
    connection.keyPath = modal.querySelector("#ssh-key-path").value.trim();
    if (passphrase || !sshEditingId) connection.passphrase = passphrase;
  } else if (password || !sshEditingId) {
    connection.password = password;
  }
  return connection;
}

function renderSshImport() {
  const discovery = sshDiscovery || { connections: [], keys: [] };
  const connections = discovery.connections || [];
  const keys = discovery.keys || [];
  const sourceState = discovery.exists
    ? `<span class="ssh-import-source-state success">已扫描</span>`
    : `<span class="ssh-import-source-state error">目录不存在</span>`;
  els.sshModal.innerHTML =
    `<div class="ssh-head"><div><h3>导入本机 SSH</h3><div class="ssh-count">${connections.length} 个连接 · ${keys.length} 个私钥</div></div>` +
      `<button class="btn" data-ssh-choose-directory>${SSH_FOLDER_ICON}<span>选择文件夹</span></button></div>` +
    `<div class="ssh-import-source"><span class="mono" data-tip="${escapeHtml(discovery.directory || discovery.defaultDirectory || "")}">${escapeHtml(discovery.directory || discovery.defaultDirectory || "")}</span>${sourceState}</div>` +
    (connections.length
      ? `<div class="ssh-import-section"><div class="ssh-import-section-head"><span>OpenSSH 连接</span><label><input type="checkbox" data-ssh-import-all checked>全选</label></div>` +
        `<div class="ssh-import-list">${connections.map((connection) => `
          <label class="ssh-import-row">
            <input type="checkbox" data-ssh-import-id="${escapeHtml(connection.id)}" checked>
            <span class="ssh-row-icon">${SSH_ICON}</span>
            <span class="ssh-row-copy"><span class="ssh-row-name">${escapeHtml(connection.name)}</span><span class="ssh-row-endpoint mono">${escapeHtml(connection.username)}@${escapeHtml(connection.host)}:${connection.port}</span></span>
            <span class="ssh-import-key" data-tip="${escapeHtml(connection.keyPath || "SSH Agent")}">${SSH_KEY_ICON}<span>${escapeHtml(connection.keyName || "SSH Agent")}</span></span>
          </label>`).join("")}</div></div>`
      : `<div class="ssh-import-empty">未找到可导入的 OpenSSH 连接</div>`) +
    (keys.length
      ? `<div class="ssh-import-section"><div class="ssh-import-section-head"><span>本机私钥</span></div>` +
        `<div class="ssh-key-list">${keys.map((key) => `
          <div class="ssh-key-row"><span class="ssh-row-icon">${SSH_KEY_ICON}</span><span class="ssh-row-copy"><span class="ssh-row-name">${escapeHtml(key.name)}</span><span class="ssh-row-endpoint mono" data-tip="${escapeHtml(key.path)}">${escapeHtml(key.path)}</span></span><button class="btn" data-ssh-use-key="${escapeHtml(key.id)}">添加连接</button></div>`).join("")}</div></div>`
      : "") +
    `<div class="modal-buttons ssh-footer"><button class="btn" data-ssh-back>返回</button>` +
      `<button class="btn btn-send" data-ssh-import-selected ${connections.length ? "" : "disabled"}>导入 ${connections.length} 个连接</button></div>`;
  bindSshModalButtons();
}

async function discoverLocalSsh(chooseDirectory) {
  els.sshModal.innerHTML = '<div class="ssh-loading"><span class="spinner"></span><span>正在扫描本机 SSH...</span></div>';
  const result = await api.sshDiscover(chooseDirectory);
  if (!result || !result.ok) {
    els.sshModal.innerHTML = `<h3>导入本机 SSH</h3><div class="ssh-error">${escapeHtml((result && result.error) || "扫描本机 SSH 失败")}</div><div class="modal-buttons"><button class="btn" data-ssh-back>返回</button><button class="btn" data-ssh-choose-directory>选择文件夹</button></div>`;
    bindSshModalButtons();
    return;
  }
  if (result.canceled) {
    renderSshList();
    return;
  }
  sshDiscovery = result;
  renderSshImport();
}

function updateSshImportSelection() {
  const boxes = [...els.sshModal.querySelectorAll("[data-ssh-import-id]")];
  const selected = boxes.filter((box) => box.checked).length;
  const all = els.sshModal.querySelector("[data-ssh-import-all]");
  if (all) {
    all.checked = boxes.length > 0 && selected === boxes.length;
    all.indeterminate = selected > 0 && selected < boxes.length;
  }
  const button = els.sshModal.querySelector("[data-ssh-import-selected]");
  if (button) {
    button.disabled = selected === 0;
    button.textContent = `导入 ${selected} 个连接`;
  }
}

async function importSelectedSsh(button) {
  const ids = [...els.sshModal.querySelectorAll("[data-ssh-import-id]:checked")].map((box) => box.dataset.sshImportId);
  button.disabled = true;
  const result = await api.sshImport(sshDiscovery && sshDiscovery.discoveryId, ids);
  if (!result || !result.ok) {
    button.disabled = false;
    toast((result && result.error) || "导入 SSH 连接失败", "error");
    return;
  }
  applySshSnapshot(result);
  renderSshList();
  const imported = (result.imported || []).length;
  const skipped = (result.skipped || []).length;
  toast(skipped ? `已导入 ${imported} 个连接，跳过 ${skipped} 个已有连接` : `已导入 ${imported} 个 SSH 连接`, "success", 2800);
}

function useDiscoveredKey(keyId) {
  const key = (sshDiscovery && sshDiscovery.keys || []).find((item) => item.id === keyId);
  if (!key) return;
  renderSshForm({ authType: "key", keyPath: key.path, port: 22 });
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
  renderSshList();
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
  modal.querySelector("[data-ssh-import]")?.addEventListener("click", () => discoverLocalSsh(false));
  modal.querySelector("[data-ssh-back]")?.addEventListener("click", backSshManager);
  modal.querySelector("[data-ssh-choose-directory]")?.addEventListener("click", () => discoverLocalSsh(true));
  modal.querySelector("[data-ssh-import-selected]")?.addEventListener("click", (event) => importSelectedSsh(event.currentTarget));
  modal.querySelector("[data-ssh-save]")?.addEventListener("click", (event) => saveSshConnection(event.currentTarget));
  modal.querySelector("[data-ssh-pick-key]")?.addEventListener("click", pickSshKey);
  modal.querySelectorAll("[data-ssh-auth]").forEach((button) => button.addEventListener("click", () => setSshAuthType(button.dataset.sshAuth)));
  modal.querySelector("[data-ssh-import-all]")?.addEventListener("change", (event) => {
    modal.querySelectorAll("[data-ssh-import-id]").forEach((box) => { box.checked = event.currentTarget.checked; });
    updateSshImportSelection();
  });
  modal.querySelectorAll("[data-ssh-import-id]").forEach((box) => box.addEventListener("change", updateSshImportSelection));
  modal.querySelectorAll("[data-ssh-use-key]").forEach((button) => button.addEventListener("click", () => useDiscoveredKey(button.dataset.sshUseKey)));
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
    ? connections.slice(0, 100).map((connection) => `
        <button class="db-ref-row" data-ssh-ref-id="${escapeHtml(connection.id)}">
          <span class="db-ref-row-icon ssh-ref-row-icon">${SSH_ICON}</span>
          <span class="db-ref-row-copy">
            <span class="db-ref-row-name">${escapeHtml(connection.name)}</span>
            <span class="db-ref-row-desc mono">${escapeHtml(connection.username)}@${escapeHtml(connection.host)}:${connection.port}</span>
          </span>
        </button>`).join("") + (connections.length > 100 ? `<div class="db-ref-empty">还有 ${connections.length - 100} 个结果，请缩小搜索范围</div>` : "")
    : `<div class="db-ref-empty">${state.sshConnections.length ? "没有匹配的 SSH 连接" : "暂无已保存的 SSH 连接"}</div>`;
}

async function showSshReferencePicker() {
  els.btnSshRef.classList.add("active");
  els.sshRefPopover.classList.remove("hidden");
  els.sshRefPopover.innerHTML = `
    <div class="db-ref-pop-head"><span>引用 SSH 连接</span><button data-ssh-open data-tip="管理 SSH 连接">${SSH_ICON}</button></div>
    <input class="db-ref-search" type="search" placeholder="搜索已保存的 SSH 连接" spellcheck="false">
    <div class="db-ref-list"></div>`;
  renderSshReferenceRows(""); // 已有快照先显示，不让网络/磁盘 IPC 阻塞打开与搜索。
  els.sshRefPopover.querySelector(".db-ref-search")?.focus();
  const result = await refreshSshConnections();
  if (els.sshRefPopover.classList.contains("hidden")) return;
  renderSshReferenceRows(els.sshRefPopover.querySelector(".db-ref-search")?.value || "");
  if (!result.ok) toast(result.error, "error");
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
