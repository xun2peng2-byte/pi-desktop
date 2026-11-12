"use strict";

const SSH_ICON = '<svg viewBox="0 0 16 16"><rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M4.5 6l2 2-2 2M8.4 10h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_KEY_ICON = '<svg viewBox="0 0 16 16"><circle cx="5.2" cy="7.2" r="2.5"/><path d="M7.4 8.6l5.4 4.1M10 10.6l1.3-1.7M11.8 12l1.2-1.6" stroke-linecap="round"/></svg>';
const SSH_IMPORT_ICON = '<svg viewBox="0 0 16 16"><path d="M8 2.5v7M5.4 7.2L8 9.8l2.6-2.6M3 12.8h10" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_FOLDER_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/></svg>';
const SSH_TERMINAL_ICON = '<svg viewBox="0 0 16 16"><path d="M3 4.5l3 3-3 3M7.5 11.5H13" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_FILES_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/><path d="M5.5 9.2h5" stroke-linecap="round"/></svg>';
const SSH_FORWARD_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 5.5h9M9 3l2.5 2.5L9 8M13.5 10.5h-9M7 8l-2.5 2.5L7 13" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_UP_ICON = '<svg viewBox="0 0 16 16"><path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_REFRESH_ICON = '<svg viewBox="0 0 16 16"><path d="M12.8 7.2A4.9 4.9 0 003.9 4.8M3.2 8.8a4.9 4.9 0 008.9 2.4M3.6 2.6v2.6h2.6M12.4 13.4v-2.6H9.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_NEW_FOLDER_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/><path d="M8 7.4v3.6M6.2 9.2h3.6" stroke-linecap="round"/></svg>';
const SSH_UPLOAD_ICON = '<svg viewBox="0 0 16 16"><path d="M8 10.5v-7M5.4 6.1L8 3.5l2.6 2.6M3 12.8h10" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_FILE_ICON = '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z" stroke-linejoin="round"/><path d="M9 2.5v3h3" stroke-linejoin="round"/></svg>';
const SSH_LINK_ICON = '<svg viewBox="0 0 16 16"><path d="M6.2 9.8l3.6-3.6M5.1 11.9l-1 .1a2.4 2.4 0 01-1.7-4.1l2-2a2.4 2.4 0 013.4 0M10.9 4.1l1-.1a2.4 2.4 0 011.7 4.1l-2 2a2.4 2.4 0 01-3.4 0" stroke-linecap="round"/></svg>';
const SSH_EDIT_ICON = '<svg viewBox="0 0 16 16"><path d="M10.8 2.8l2.4 2.4-7.6 7.6-3 .6.6-3z" stroke-linejoin="round"/></svg>';
const SSH_DELETE_ICON = '<svg viewBox="0 0 16 16"><path d="M3.2 4.5h9.6M6.2 2.5h3.6M5 4.5l.6 9h4.8l.6-9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SSH_PLAY_ICON = '<svg viewBox="0 0 16 16"><path d="M5 3.5l7 4.5-7 4.5z" stroke-linejoin="round"/></svg>';
const SSH_STOP_ICON = '<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.2"/></svg>';
const SSH_FORWARD_TYPES = {
  local: { short: "L", label: "本地", help: "本机端口 → 经 SSH → 目标地址（访问远端内网服务）" },
  remote: { short: "R", label: "远程", help: "远端端口 → 经 SSH → 本机目标地址（把本机服务暴露给远端）" },
  dynamic: { short: "D", label: "动态", help: "本机 SOCKS5 代理，经 SSH 访问任意地址" },
};
let sshEditingId = null;
let sshDiscovery = null;
let sshFormBaseline = null;
let sshClosing = false;
let sshView = "list";
let sshBrowser = null;
let sshForwardEditingId = null;
let sshForwardTimer = 0;
const sshTransfers = new Map();

function applySshSnapshot(payload) {
  if (!payload) return;
  if (Array.isArray(payload.connections)) state.sshConnections = payload.connections;
  if (Array.isArray(payload.forwards)) state.sshForwards = payload.forwards;
  if (payload.forwardStates) state.sshForwardStates = payload.forwardStates;
  if (payload.runtime) state.sshRuntime = payload.runtime;
  if (!els.sshOverlay.classList.contains("hidden") && !sshFormBaseline && !sshDiscovery) {
    if (sshView === "list") renderSshList();
    else if (sshView === "forwards") renderSshForwards();
  }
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
  els.sshModal.classList.remove("ssh-modal-wide");
  sshEditingId = null;
  sshDiscovery = null;
  sshFormBaseline = null;
  sshView = "list";
  closeSshBrowser();
  stopSshForwardPolling();
  els.input.focus();
}

async function backSshManager() {
  if (!await confirmSshDraft()) return;
  if (sshView === "forward-form") renderSshForwards();
  else renderSshList();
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
    const running = Object.values(state.sshForwardStates || {}).filter((item) => item.status === "running").length;
    return `<div class="ssh-runtime ready"><span class="ssh-runtime-dot"></span><span>内置 SSH 引擎已就绪</span>` +
      `<span class="ssh-runtime-path mono" data-tip="ssh2 ${escapeHtml(runtime.version || "")}">ssh2 ${escapeHtml(runtime.version || "")}${running ? ` · ${running} 个转发运行中` : ""}</span></div>`;
  }
  return `<div class="ssh-runtime error"><span class="ssh-runtime-dot"></span><span>${escapeHtml(runtime.error || (runtime.bridgeReady === false ? "SSH 执行代理未就绪" : "SSH 运行时不可用"))}</span></div>`;
}

function sshConnectionName(id) {
  const connection = (state.sshConnections || []).find((item) => item.id === id);
  return connection ? connection.name : "";
}

function sshEndpoint(connection) {
  return `${connection.username}@${connection.host}:${connection.port}`;
}

function renderSshList() {
  sshFormBaseline = null;
  sshEditingId = null;
  sshDiscovery = null;
  sshView = "list";
  closeSshBrowser();
  stopSshForwardPolling();
  els.sshModal.classList.remove("ssh-modal-wide");
  const connections = state.sshConnections;
  const forwardCount = (state.sshForwards || []).length;
  els.sshModal.innerHTML =
    `<div class="ssh-head"><div><h3>SSH 连接</h3><div class="ssh-count">${connections.length} 个连接</div></div>` +
      `<div class="ssh-head-actions"><button class="btn" data-ssh-forwards>${SSH_FORWARD_ICON}<span>端口转发${forwardCount ? ` · ${forwardCount}` : ""}</span></button>` +
      `<button class="btn" data-ssh-import>${SSH_IMPORT_ICON}<span>导入本机 SSH</span></button><button class="btn btn-send" data-ssh-add>添加连接</button></div></div>` +
    sshRuntimeMarkup() +
    (connections.length
      ? `<div class="ssh-list">${connections.map((connection) => `
          <div class="ssh-row" data-ssh-id="${escapeHtml(connection.id)}">
            <span class="ssh-row-icon">${SSH_ICON}</span>
            <span class="ssh-row-copy">
              <span class="ssh-row-name">${escapeHtml(connection.name)}</span>
              <span class="ssh-row-endpoint mono">${escapeHtml(sshEndpoint(connection))}${connection.jumpHostId ? `<span class="ssh-row-jump"> · 经 ${escapeHtml(sshConnectionName(connection.jumpHostId) || "跳板机")}</span>` : ""}</span>
            </span>
            <span class="ssh-row-auth" data-tip="${connection.authType === "key" ? escapeHtml(connection.keyPath || "SSH Agent / 默认私钥") : "密码认证"}">${connection.authType === "key" ? SSH_KEY_ICON : "密码"}</span>
            <span class="ssh-row-status" data-ssh-status></span>
            <button class="ssh-icon-button" data-ssh-terminal data-tip="打开终端" aria-label="打开终端">${SSH_TERMINAL_ICON}</button>
            <button class="ssh-icon-button" data-ssh-files data-tip="浏览文件（SFTP）" aria-label="浏览文件">${SSH_FILES_ICON}</button>
            <button class="ssh-icon-button" data-ssh-reference data-tip="在对话中引用" aria-label="在对话中引用">${SSH_LINK_ICON}</button>
            <button class="ssh-icon-button" data-ssh-test data-tip="测试连接" aria-label="测试连接">
              <svg viewBox="0 0 16 16"><path d="M3 8.2l3.1 3.1L13 4.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
            <button class="ssh-icon-button" data-ssh-edit data-tip="编辑连接" aria-label="编辑连接">${SSH_EDIT_ICON}</button>
            <button class="ssh-icon-button danger" data-ssh-delete data-tip="删除连接" aria-label="删除连接">${SSH_DELETE_ICON}</button>
          </div>`).join("")}</div>`
      : `<div class="ssh-empty">还没有 SSH 连接</div>`) +
    `<div class="modal-buttons ssh-footer"><button class="btn" data-ssh-close>关闭</button></div>`;
  bindSshModalButtons();
}

function sshField(label, control) {
  return `<label class="ssh-field"><span>${label}</span>${control}</label>`;
}

function sshJumpOptions(selfId) {
  const options = [{ value: "", label: "不使用跳板机" }];
  for (const connection of state.sshConnections || []) {
    if (connection.id === selfId) continue;
    options.push({ value: connection.id, label: `${connection.name}（${sshEndpoint(connection)}）` });
  }
  return options;
}

function renderSshForm(connection) {
  const source = connection || {};
  const editing = !!source.id;
  const authType = source.authType === "key" ? "key" : "password";
  sshEditingId = editing ? source.id : null;
  sshView = "form";
  els.sshModal.classList.remove("ssh-modal-wide");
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
        `<button type="button" data-ssh-auth="key" aria-pressed="${authType === "key"}">${SSH_KEY_ICON}<span>私钥 / Agent</span></button>` +
      `</div>` +
      `<div data-ssh-auth-fields="password" ${authType === "password" ? "" : "hidden"}>` +
        sshField(editing ? "密码（留空则保持不变）" : "密码", `<input id="ssh-password" type="password" autocomplete="new-password" placeholder="${editing ? "••••••••" : "SSH 密码"}">`) +
      `</div>` +
      `<div data-ssh-auth-fields="key" ${authType === "key" ? "" : "hidden"}>` +
        sshField("私钥", `<span class="ssh-key-input"><input id="ssh-key-path" type="text" value="${escapeHtml(source.keyPath || "")}" placeholder="SSH Agent 或私钥路径" spellcheck="false"><button type="button" data-ssh-pick-key data-tip="选择 SSH 私钥" aria-label="选择 SSH 私钥">${SSH_FOLDER_ICON}</button></span>`) +
        sshField(editing ? "私钥口令（留空则保持不变）" : "私钥口令", `<input id="ssh-passphrase" type="password" autocomplete="new-password" placeholder="可选；不保存则连接时询问">`) +
        `<div class="ssh-field-hint">私钥路径留空时依次尝试 SSH Agent（Pageant）与 ~/.ssh 下的默认私钥。</div>` +
      `</div>` +
      `<div class="ssh-field"><span>跳板机</span>${UiSelect.markup({ value: source.jumpHostId || "", options: sshJumpOptions(source.id), inputId: "ssh-jump-host", className: "ssh-select", ariaLabel: "跳板机" })}</div>` +
      `<div class="ssh-field-hint">经所选连接中转（等同 ProxyJump），跳板机自身也可以再设置跳板机。</div>` +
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
    jumpHostId: modal.querySelector("#ssh-jump-host")?.value || "",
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
  if ((result.jumpWarnings || []).length) toast(result.jumpWarnings.join("；"), "info", 5200);
}

function useDiscoveredKey(keyId) {
  const key = (sshDiscovery && sshDiscovery.keys || []).find((item) => item.id === keyId);
  if (!key) return;
  renderSshForm({ authType: "key", keyPath: key.path, port: 22 });
}

async function saveSshConnection(button) {
  button.disabled = true;
  const draft = formConnection();
  const previous = sshEditingId ? (state.sshConnections || []).find((item) => item.id === sshEditingId) : null;
  const result = await api.sshSave(draft, sshEditingId);
  button.disabled = false;
  if (!result || !result.ok) {
    toast((result && result.error) || "保存 SSH 连接失败", "error");
    return;
  }
  applySshSnapshot(result);
  renderSshList();
  toast(`已保存 SSH 连接「${result.connection.name}」`, "success", 2200);
  // 新连接或地址 / 认证 / 跳板机有变化时自动测试一次：首次连接的指纹确认就在此刻完成，
  // 之后 AI 命令、终端与传输都不会再为指纹打断用户。
  const saved = result.connection;
  const changed = !previous || ["host", "port", "username", "authType", "keyPath", "jumpHostId"].some((key) => String(previous[key] || "") !== String(saved[key] || ""))
    || draft.password !== undefined || draft.passphrase;
  if (changed) {
    const row = els.sshModal.querySelector(`[data-ssh-id="${CSS.escape(saved.id)}"]`);
    if (row) testSshConnection(saved.id, row);
  }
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
  const forwards = (state.sshForwards || []).filter((item) => item.connectionId === connection.id).length;
  const confirmed = await confirmDialog({
    title: "删除 SSH 连接",
    message: `确定删除「${connection.name}」吗？${forwards ? `该连接的 ${forwards} 条端口转发也会一并删除。` : ""}`,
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
  modal.querySelector("[data-ssh-forwards]")?.addEventListener("click", () => renderSshForwards());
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
    row.querySelector("[data-ssh-terminal]").addEventListener("click", () => openSshTerminalFor(connection));
    row.querySelector("[data-ssh-files]").addEventListener("click", () => openSshBrowser(connection));
    row.querySelector("[data-ssh-test]").addEventListener("click", () => testSshConnection(connection.id, row));
    row.querySelector("[data-ssh-edit]").addEventListener("click", () => renderSshForm(connection));
    row.querySelector("[data-ssh-delete]").addEventListener("click", () => deleteSshConnection(connection));
  });
}

// ---------------------------------------------------------------------------
// SSH 终端（复用底部终端面板）
// ---------------------------------------------------------------------------

function openSshTerminalFor(connection) {
  closeSshManager();
  window.openSshTerminal(connection);
}

// ---------------------------------------------------------------------------
// 认证提示：主机指纹 / 私钥口令 / keyboard-interactive 验证码。一次只显示一个，其余排队。
// ---------------------------------------------------------------------------

const sshPromptQueue = [];
let sshPromptCurrent = null;
let sshPromptOverlay = null;

function sshPromptRoot() {
  if (sshPromptOverlay) return sshPromptOverlay;
  sshPromptOverlay = document.createElement("div");
  sshPromptOverlay.className = "modal-overlay ssh-prompt-overlay hidden";
  sshPromptOverlay.innerHTML = '<div class="modal ssh-prompt-modal" role="dialog" aria-modal="true"></div>';
  document.body.appendChild(sshPromptOverlay);
  return sshPromptOverlay;
}

function showSshPrompt(request) {
  if (!request || !request.id) return;
  if ((sshPromptCurrent && sshPromptCurrent.id === request.id) || sshPromptQueue.some((item) => item.id === request.id)) return;
  sshPromptQueue.push(request);
  if (!sshPromptCurrent) nextSshPrompt();
}

function dismissSshPrompt(id) {
  const index = sshPromptQueue.findIndex((item) => item.id === id);
  if (index >= 0) sshPromptQueue.splice(index, 1);
  if (sshPromptCurrent && sshPromptCurrent.id === id) {
    sshPromptCurrent = null;
    sshPromptRoot().classList.add("hidden");
    nextSshPrompt();
  }
}

function sshPromptTarget(request) {
  const port = Number(request.port) || 22;
  return `${request.connectionName || request.host}（${request.host}${port === 22 ? "" : `:${port}`}）`;
}

function nextSshPrompt() {
  const request = sshPromptQueue.shift();
  const overlay = sshPromptRoot();
  if (!request) {
    overlay.classList.add("hidden");
    return;
  }
  sshPromptCurrent = request;
  const modal = overlay.querySelector(".ssh-prompt-modal");
  let body = "";
  let okText = "确定";
  let cancelText = "取消";
  let danger = false;
  if (request.kind === "hostKey") {
    const changed = request.status === "changed";
    danger = changed;
    okText = changed ? "信任新密钥并连接" : "信任并连接";
    cancelText = changed ? "拒绝连接" : "拒绝";
    body =
      `<h3>${changed ? "SSH 主机密钥已变更" : "确认 SSH 主机指纹"}</h3>` +
      `<div class="modal-message">${changed
        ? `${escapeHtml(sshPromptTarget(request))} 提供的密钥与之前记录的不一致。可能是服务器重装或更换了密钥，也可能存在中间人攻击。请向管理员核实指纹后再继续。`
        : `首次连接 ${escapeHtml(sshPromptTarget(request))}。请核对下方指纹与服务器一致，确认后会记住该主机，之后不再询问。`}</div>` +
      `<div class="ssh-fingerprint${changed ? " danger" : ""}"><span>${escapeHtml(request.keyType || "")}</span><code class="mono">${escapeHtml(request.fingerprint || "")}</code></div>`;
  } else if (request.kind === "passphrase") {
    okText = "解锁";
    body =
      `<h3>输入私钥口令</h3>` +
      `<div class="modal-message">${request.retry ? '<span class="ssh-prompt-error">口令不正确，请重试。</span> ' : ""}${escapeHtml(sshPromptTarget(request))} 使用的私钥已加密：</div>` +
      `<div class="ssh-prompt-path mono">${escapeHtml(request.keyPath || "")}</div>` +
      `<input class="modal-input" type="password" data-ssh-prompt-input autocomplete="off" placeholder="私钥口令">` +
      `<div class="ssh-field-hint">口令仅在本次运行期间保存在内存里；如需长期保存，请在连接设置中填写。</div>`;
  } else {
    okText = "提交";
    const prompts = Array.isArray(request.prompts) ? request.prompts : [];
    body =
      `<h3>${escapeHtml(request.name || "SSH 身份验证")}</h3>` +
      `<div class="modal-message">${escapeHtml(sshPromptTarget(request))} 需要进一步验证${request.instructions ? `：${escapeHtml(request.instructions)}` : "。"}</div>` +
      prompts.map((item, index) => `<label class="ssh-field"><span>${escapeHtml(item.prompt || `输入 ${index + 1}`)}</span>` +
        `<input class="modal-input" type="${item.echo ? "text" : "password"}" data-ssh-prompt-input="${index}" autocomplete="one-time-code" spellcheck="false"></label>`).join("");
  }
  modal.innerHTML = body +
    `<div class="modal-buttons"><button class="btn" data-ssh-prompt-cancel>${cancelText}</button>` +
    `<button class="btn ${danger ? "btn-stop" : "btn-send"}" data-ssh-prompt-ok>${okText}</button></div>`;
  overlay.classList.remove("hidden");
  const respond = (answer) => {
    if (sshPromptCurrent !== request) return;
    sshPromptCurrent = null;
    overlay.classList.add("hidden");
    api.sshPromptRespond(request.id, answer).catch(() => {});
    nextSshPrompt();
  };
  const collect = () => {
    if (request.kind === "hostKey") return true;
    const inputs = [...modal.querySelectorAll("[data-ssh-prompt-input]")];
    return request.kind === "passphrase" ? (inputs[0] ? inputs[0].value : "") : inputs.map((input) => input.value);
  };
  modal.querySelector("[data-ssh-prompt-cancel]").addEventListener("click", () => respond(null));
  modal.querySelector("[data-ssh-prompt-ok]").addEventListener("click", () => respond(collect()));
  modal.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      respond(null);
    } else if (event.key === "Enter" && !event.isComposing && event.target.matches("[data-ssh-prompt-input]")) {
      event.preventDefault();
      const inputs = [...modal.querySelectorAll("[data-ssh-prompt-input]")];
      const index = inputs.indexOf(event.target);
      if (index >= 0 && index < inputs.length - 1) inputs[index + 1].focus();
      else respond(collect());
    }
  });
  const focusTarget = modal.querySelector("[data-ssh-prompt-input]") || modal.querySelector(danger ? "[data-ssh-prompt-cancel]" : "[data-ssh-prompt-ok]");
  setTimeout(() => focusTarget && focusTarget.focus(), 0);
}

// ---------------------------------------------------------------------------
// SFTP 文件浏览器
// ---------------------------------------------------------------------------

function formatSshBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatSshTime(ms) {
  if (!ms) return "";
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sshJoinPath(directory, name) {
  return `${String(directory || "/").replace(/\/+$/, "")}/${name}`;
}

function sshParentPath(directory) {
  const trimmed = String(directory || "/").replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

async function openSshBrowser(connection) {
  closeSshBrowser();
  sshView = "browser";
  els.sshModal.classList.add("ssh-modal-wide");
  els.sshModal.innerHTML = `<div class="ssh-loading"><span class="spinner"></span><span>正在打开「${escapeHtml(connection.name)}」的文件…</span></div>`;
  const result = await api.sshSftpOpen(connection.id);
  if (sshView !== "browser") {
    if (result && result.ok) api.sshSftpClose(result.sessionId);
    return;
  }
  if (!result || !result.ok) {
    els.sshModal.innerHTML = `<h3>浏览文件 · ${escapeHtml(connection.name)}</h3><div class="ssh-error">${escapeHtml((result && result.error) || "无法打开 SFTP")}</div>` +
      `<div class="modal-buttons"><button class="btn" data-ssh-back>返回</button></div>`;
    bindSshModalButtons();
    return;
  }
  sshBrowser = { sessionId: result.sessionId, connection, path: result.home, home: result.home, entries: [], showHidden: false, loading: false, error: "" };
  renderSshBrowser();
  loadSshDirectory(result.home);
}

function closeSshBrowser() {
  if (!sshBrowser) return;
  const sessionId = sshBrowser.sessionId;
  sshBrowser = null;
  api.sshSftpClose(sessionId).catch(() => {});
}

async function loadSshDirectory(directory) {
  const browser = sshBrowser;
  if (!browser) return;
  browser.loading = true;
  browser.error = "";
  renderSshBrowserList();
  const result = await api.sshSftpList(browser.sessionId, directory);
  if (sshBrowser !== browser) return;
  browser.loading = false;
  if (!result || !result.ok) {
    browser.error = (result && result.error) || "读取目录失败";
  } else {
    browser.path = result.path;
    browser.entries = result.entries || [];
    browser.truncated = !!result.truncated;
  }
  renderSshBrowser();
}

function renderSshBrowser() {
  const browser = sshBrowser;
  if (!browser) return;
  els.sshModal.innerHTML =
    `<div class="ssh-head ssh-browser-head"><div class="ssh-browser-title"><button class="ssh-icon-button" data-ssh-back data-tip="返回连接列表" aria-label="返回">` +
      `<svg viewBox="0 0 16 16"><path d="M9.8 3.5L5.3 8l4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `<div><h3>${escapeHtml(browser.connection.name)}</h3><div class="ssh-count mono">${escapeHtml(sshEndpoint(browser.connection))} · SFTP</div></div></div>` +
      `<div class="ssh-head-actions"><button class="btn" data-sftp-mkdir>${SSH_NEW_FOLDER_ICON}<span>新建文件夹</span></button>` +
      `<button class="btn btn-send" data-sftp-upload>${SSH_UPLOAD_ICON}<span>上传</span></button></div></div>` +
    `<div class="sftp-toolbar">` +
      `<button class="ssh-icon-button" data-sftp-up data-tip="上级目录" aria-label="上级目录">${SSH_UP_ICON}</button>` +
      `<button class="ssh-icon-button" data-sftp-home data-tip="主目录" aria-label="主目录"><svg viewBox="0 0 16 16"><path d="M2.8 7.6L8 3.2l5.2 4.4M4.4 6.4v6.4h7.2V6.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `<input class="sftp-path mono" data-sftp-path value="${escapeHtml(browser.path)}" spellcheck="false" aria-label="远端路径">` +
      `<button class="ssh-icon-button" data-sftp-refresh data-tip="刷新" aria-label="刷新">${SSH_REFRESH_ICON}</button>` +
      `<label class="sftp-hidden-toggle"><input type="checkbox" data-sftp-hidden ${browser.showHidden ? "checked" : ""}>显示隐藏文件</label>` +
    `</div>` +
    `<div class="sftp-list" data-sftp-list></div>` +
    `<div class="sftp-transfers" data-sftp-transfers></div>` +
    `<div class="sftp-drop-hint">可直接把本机文件拖到列表中上传</div>`;
  bindSshModalButtons();
  bindSshBrowser();
  renderSshBrowserList();
  renderSshTransfers();
}

function renderSshBrowserList() {
  const list = els.sshModal.querySelector("[data-sftp-list]");
  const browser = sshBrowser;
  if (!list || !browser) return;
  if (browser.loading && !browser.entries.length) {
    list.innerHTML = '<div class="ssh-loading"><span class="spinner"></span><span>正在读取…</span></div>';
    return;
  }
  if (browser.error) {
    list.innerHTML = `<div class="ssh-error">${escapeHtml(browser.error)}</div>`;
    return;
  }
  const entries = browser.entries.filter((entry) => browser.showHidden || !entry.hidden);
  if (!entries.length) {
    list.innerHTML = '<div class="ssh-empty">空文件夹</div>';
    return;
  }
  list.innerHTML = entries.map((entry) => {
    const isDir = entry.type === "directory" || entry.linkTarget === "directory";
    const icon = isDir ? SSH_FOLDER_ICON : SSH_FILE_ICON;
    return `<div class="sftp-row${isDir ? " directory" : ""}" data-sftp-name="${escapeHtml(entry.name)}" data-sftp-dir="${isDir ? "1" : ""}" tabindex="0">` +
      `<span class="sftp-icon">${icon}</span>` +
      `<span class="sftp-name" data-tip="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}${entry.type === "symlink" ? '<span class="sftp-link"> ↗</span>' : ""}</span>` +
      `<span class="sftp-size">${isDir ? "" : formatSshBytes(entry.size)}</span>` +
      `<span class="sftp-time">${formatSshTime(entry.mtime)}</span>` +
      `<span class="sftp-perm mono">${escapeHtml(entry.permissions || "")}</span>` +
      `<span class="sftp-actions">` +
        `<button class="ssh-icon-button" data-sftp-download data-tip="下载" aria-label="下载">${SSH_IMPORT_ICON}</button>` +
        `<button class="ssh-icon-button" data-sftp-rename data-tip="重命名" aria-label="重命名">${SSH_EDIT_ICON}</button>` +
        `<button class="ssh-icon-button danger" data-sftp-delete data-tip="删除" aria-label="删除">${SSH_DELETE_ICON}</button>` +
      `</span></div>`;
  }).join("") + (browser.truncated ? '<div class="ssh-field-hint">条目过多，仅显示前 5000 项</div>' : "");
}

function bindSshBrowser() {
  const modal = els.sshModal;
  const browser = sshBrowser;
  modal.querySelector("[data-sftp-up]").addEventListener("click", () => loadSshDirectory(sshParentPath(browser.path)));
  modal.querySelector("[data-sftp-home]").addEventListener("click", () => loadSshDirectory(browser.home));
  modal.querySelector("[data-sftp-refresh]").addEventListener("click", () => loadSshDirectory(browser.path));
  modal.querySelector("[data-sftp-hidden]").addEventListener("change", (event) => {
    browser.showHidden = event.currentTarget.checked;
    renderSshBrowserList();
  });
  modal.querySelector("[data-sftp-path]").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      loadSshDirectory(event.currentTarget.value.trim() || browser.home);
    }
  });
  modal.querySelector("[data-sftp-mkdir]").addEventListener("click", async () => {
    const name = await confirmDialog({ title: "新建文件夹", message: `在 ${browser.path} 下新建：`, okText: "创建", input: { placeholder: "文件夹名称", label: "文件夹名称" } });
    if (!name) return;
    if (/[/\0]/.test(name)) { toast("名称不能包含 /", "error"); return; }
    const result = await api.sshSftpMkdir(browser.sessionId, sshJoinPath(browser.path, name));
    if (!result || !result.ok) toast((result && result.error) || "新建文件夹失败", "error");
    else loadSshDirectory(browser.path);
  });
  modal.querySelector("[data-sftp-upload]").addEventListener("click", () => uploadToSsh(null));
  const list = modal.querySelector("[data-sftp-list]");
  const entryFor = (row) => browser.entries.find((entry) => entry.name === row.dataset.sftpName);
  list.addEventListener("dblclick", (event) => {
    const row = event.target.closest("[data-sftp-name]");
    if (!row || event.target.closest("button")) return;
    const entry = entryFor(row);
    if (!entry) return;
    if (row.dataset.sftpDir) loadSshDirectory(entry.path);
    else downloadFromSsh([entry.path]);
  });
  list.addEventListener("keydown", (event) => {
    const row = event.target.closest("[data-sftp-name]");
    if (!row || event.key !== "Enter" || event.target !== row) return;
    const entry = entryFor(row);
    if (entry && row.dataset.sftpDir) loadSshDirectory(entry.path);
  });
  list.addEventListener("click", async (event) => {
    const row = event.target.closest("[data-sftp-name]");
    const entry = row && entryFor(row);
    if (!entry) return;
    if (event.target.closest("[data-sftp-download]")) downloadFromSsh([entry.path]);
    else if (event.target.closest("[data-sftp-rename]")) {
      const name = await confirmDialog({ title: "重命名", message: entry.path, okText: "重命名", input: { value: entry.name, label: "新名称" } });
      if (!name || name === entry.name) return;
      if (/[/\0]/.test(name)) { toast("名称不能包含 /", "error"); return; }
      const result = await api.sshSftpRename(browser.sessionId, entry.path, sshJoinPath(browser.path, name));
      if (!result || !result.ok) toast((result && result.error) || "重命名失败", "error");
      else loadSshDirectory(browser.path);
    } else if (event.target.closest("[data-sftp-delete]")) {
      const isDir = !!row.dataset.sftpDir && entry.type === "directory";
      const confirmed = await confirmDialog({
        title: isDir ? "删除文件夹" : "删除文件",
        message: isDir ? `确定删除 ${entry.path} 及其中所有内容吗？此操作无法撤销。` : `确定删除 ${entry.path} 吗？此操作无法撤销。`,
        okText: "删除",
        danger: true,
      });
      if (!confirmed) return;
      const result = await api.sshSftpRemove(browser.sessionId, [entry.path]);
      if (!result || !result.ok) toast((result && result.error) || "删除失败", "error");
      else loadSshDirectory(browser.path);
    }
  });
  list.addEventListener("dragover", (event) => {
    if (![...(event.dataTransfer?.types || [])].includes("Files")) return;
    event.preventDefault();
    list.classList.add("dragging");
  });
  list.addEventListener("dragleave", () => list.classList.remove("dragging"));
  list.addEventListener("drop", (event) => {
    event.preventDefault();
    list.classList.remove("dragging");
    const paths = [...(event.dataTransfer?.files || [])].map((file) => api.getPathForFile(file)).filter(Boolean);
    if (paths.length) uploadToSsh(paths);
  });
}

async function uploadToSsh(localPaths) {
  const browser = sshBrowser;
  if (!browser) return;
  const result = await api.sshSftpUpload(browser.sessionId, browser.path, localPaths);
  if (!result || !result.ok) toast((result && result.error) || "上传失败", "error");
}

async function downloadFromSsh(remotePaths) {
  const browser = sshBrowser;
  if (!browser) return;
  const result = await api.sshSftpDownload(browser.sessionId, remotePaths);
  if (!result || !result.ok) toast((result && result.error) || "下载失败", "error");
}

function applySshTransfer(payload) {
  if (!payload || !payload.transferId) return;
  const previous = sshTransfers.get(payload.transferId) || {};
  const transfer = { ...previous, ...payload };
  sshTransfers.set(payload.transferId, transfer);
  if (transfer.status !== "running") {
    if (transfer.status === "done") {
      toast(`${transfer.direction === "upload" ? "上传" : "下载"}完成：${transfer.files || 0} 个文件，${formatSshBytes(transfer.transferred)}`, "success", 2600);
      if (sshBrowser && sshBrowser.sessionId === transfer.sessionId && transfer.direction === "upload") loadSshDirectory(sshBrowser.path);
    } else if (transfer.status === "error") {
      showErrorToast(`SFTP ${transfer.direction === "upload" ? "上传" : "下载"}失败`, transfer.error || "未知错误");
    }
    setTimeout(() => {
      sshTransfers.delete(payload.transferId);
      renderSshTransfers();
    }, transfer.status === "done" ? 1500 : 4000);
  }
  renderSshTransfers();
}

function renderSshTransfers() {
  const root = els.sshModal.querySelector("[data-sftp-transfers]");
  if (!root || !sshBrowser) return;
  const items = [...sshTransfers.values()].filter((item) => item.sessionId === sshBrowser.sessionId);
  root.innerHTML = items.map((item) => {
    const percent = item.total ? Math.min(100, Math.round((item.transferred / item.total) * 100)) : null;
    const label = item.status === "running"
      ? `${item.direction === "upload" ? "上传" : "下载"} ${escapeHtml(String(item.file || "").split(/[\\/]/).pop() || "…")}`
      : item.status === "done" ? "已完成" : item.status === "cancelled" ? "已取消" : `失败：${escapeHtml(item.error || "")}`;
    return `<div class="sftp-transfer ${item.status}" data-sftp-transfer="${escapeHtml(item.transferId)}">` +
      `<span class="sftp-transfer-label">${label}</span>` +
      `<span class="sftp-transfer-bar"><span style="width:${percent == null ? (item.status === "done" ? 100 : 30) : percent}%"></span></span>` +
      `<span class="sftp-transfer-bytes">${formatSshBytes(item.transferred)}${item.total ? ` / ${formatSshBytes(item.total)}` : ""}</span>` +
      (item.status === "running" ? `<button class="ssh-icon-button" data-sftp-cancel data-tip="取消" aria-label="取消">${SSH_STOP_ICON}</button>` : "") +
      `</div>`;
  }).join("");
  root.querySelectorAll("[data-sftp-cancel]").forEach((button) => button.addEventListener("click", () => {
    api.sshSftpCancel(button.closest("[data-sftp-transfer]").dataset.sftpTransfer);
  }));
}

// ---------------------------------------------------------------------------
// 端口转发
// ---------------------------------------------------------------------------

function applySshForwardState(stateUpdate) {
  if (!stateUpdate || !stateUpdate.id) return;
  state.sshForwardStates = { ...(state.sshForwardStates || {}), [stateUpdate.id]: stateUpdate };
  if (stateUpdate.status === "stopped") delete state.sshForwardStates[stateUpdate.id];
  if (sshView === "forwards") updateSshForwardRows();
}

function stopSshForwardPolling() {
  clearInterval(sshForwardTimer);
  sshForwardTimer = 0;
}

function startSshForwardPolling() {
  stopSshForwardPolling();
  sshForwardTimer = setInterval(async () => {
    if (sshView !== "forwards" || els.sshOverlay.classList.contains("hidden")) return stopSshForwardPolling();
    const result = await api.sshForwardStates();
    if (!result || !result.ok) return;
    state.sshForwardStates = result.states || {};
    updateSshForwardRows();
  }, 1000);
}

function sshForwardRoute(forward, stateInfo) {
  const port = stateInfo && stateInfo.boundPort ? stateInfo.boundPort : forward.bindPort;
  const bind = `${forward.bindHost}:${port}`;
  if (forward.type === "dynamic") return `SOCKS5 ${bind}`;
  if (forward.type === "remote") return `远端 ${bind} → 本机 ${forward.targetHost}:${forward.targetPort}`;
  return `${bind} → ${forward.targetHost}:${forward.targetPort}`;
}

function renderSshForwards() {
  sshView = "forwards";
  sshFormBaseline = null;
  sshForwardEditingId = null;
  closeSshBrowser();
  els.sshModal.classList.add("ssh-modal-wide");
  const forwards = state.sshForwards || [];
  els.sshModal.innerHTML =
    `<div class="ssh-head ssh-browser-head"><div class="ssh-browser-title"><button class="ssh-icon-button" data-ssh-back data-tip="返回连接列表" aria-label="返回">` +
      `<svg viewBox="0 0 16 16"><path d="M9.8 3.5L5.3 8l4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `<div><h3>端口转发</h3><div class="ssh-count">${forwards.length} 条规则 · 每条运行中的规则独占一条 SSH 连接</div></div></div>` +
      `<div class="ssh-head-actions"><button class="btn btn-send" data-forward-add ${(state.sshConnections || []).length ? "" : "disabled"}>添加转发</button></div></div>` +
    (forwards.length
      ? `<div class="ssh-list">${forwards.map((forward) => `
          <div class="ssh-row forward-row" data-forward-id="${escapeHtml(forward.id)}">
            <span class="forward-type" data-tip="${escapeHtml(SSH_FORWARD_TYPES[forward.type].help)}">${SSH_FORWARD_TYPES[forward.type].short}</span>
            <span class="ssh-row-copy">
              <span class="ssh-row-name">${escapeHtml(forward.name)} <span class="forward-via">经 ${escapeHtml(forward.connectionName || "未知连接")}</span></span>
              <span class="ssh-row-endpoint mono" data-forward-route>${escapeHtml(sshForwardRoute(forward, null))}</span>
            </span>
            <span class="forward-stats" data-forward-stats></span>
            <span class="forward-status" data-forward-status></span>
            <button class="ssh-icon-button" data-forward-toggle aria-label="启动"></button>
            <button class="ssh-icon-button" data-forward-edit data-tip="编辑" aria-label="编辑">${SSH_EDIT_ICON}</button>
            <button class="ssh-icon-button danger" data-forward-delete data-tip="删除" aria-label="删除">${SSH_DELETE_ICON}</button>
          </div>`).join("")}</div>`
      : `<div class="ssh-empty">${(state.sshConnections || []).length ? "还没有端口转发规则" : "请先添加 SSH 连接"}</div>`) +
    `<div class="modal-buttons ssh-footer"><button class="btn" data-ssh-close>关闭</button></div>`;
  bindSshModalButtons();
  els.sshModal.querySelector("[data-forward-add]")?.addEventListener("click", () => renderSshForwardForm(null));
  els.sshModal.querySelectorAll("[data-forward-id]").forEach((row) => {
    const forward = forwards.find((item) => item.id === row.dataset.forwardId);
    row.querySelector("[data-forward-toggle]").addEventListener("click", (event) => toggleSshForward(forward, event.currentTarget));
    row.querySelector("[data-forward-edit]").addEventListener("click", () => renderSshForwardForm(forward));
    row.querySelector("[data-forward-delete]").addEventListener("click", () => deleteSshForward(forward));
  });
  updateSshForwardRows();
  startSshForwardPolling();
}

function updateSshForwardRows() {
  const states = state.sshForwardStates || {};
  els.sshModal.querySelectorAll("[data-forward-id]").forEach((row) => {
    const forward = (state.sshForwards || []).find((item) => item.id === row.dataset.forwardId);
    if (!forward) return;
    const info = states[forward.id] || { status: "stopped" };
    const running = info.status === "running";
    const busy = info.status === "starting";
    row.querySelector("[data-forward-route]").textContent = sshForwardRoute(forward, info);
    const status = row.querySelector("[data-forward-status]");
    status.className = `forward-status ${info.status}`;
    status.textContent = { running: "运行中", starting: "连接中", error: "出错", stopped: "已停止" }[info.status] || info.status;
    PiTooltip.setText(status, info.error || "");
    row.querySelector("[data-forward-stats]").textContent = running
      ? `↑${formatSshBytes(info.bytesOut)} ↓${formatSshBytes(info.bytesIn)} · ${info.activeConnections}/${info.totalConnections} 连接`
      : "";
    const toggle = row.querySelector("[data-forward-toggle]");
    toggle.innerHTML = running || busy ? SSH_STOP_ICON : SSH_PLAY_ICON;
    toggle.setAttribute("aria-label", running || busy ? "停止" : "启动");
    PiTooltip.setText(toggle, running || busy ? "停止转发" : "启动转发");
    toggle.classList.toggle("active", running);
  });
}

async function toggleSshForward(forward, button) {
  const info = (state.sshForwardStates || {})[forward.id];
  const running = info && (info.status === "running" || info.status === "starting");
  button.disabled = true;
  const result = running ? await api.sshForwardStop(forward.id) : await api.sshForwardStart(forward.id);
  button.disabled = false;
  if (!result || !result.ok) {
    showErrorToast(`端口转发「${forward.name}」启动失败`, (result && result.error) || "未知错误");
    return;
  }
  if (result.state) applySshForwardState(result.state);
  if (!running && result.state && result.state.status === "running") {
    toast(`端口转发「${forward.name}」已启动：${sshForwardRoute(forward, result.state)}`, "success", 2600);
  }
}

async function deleteSshForward(forward) {
  const confirmed = await confirmDialog({ title: "删除端口转发", message: `确定删除「${forward.name}」吗？运行中的转发会先停止。`, okText: "删除", danger: true });
  if (!confirmed) return;
  const result = await api.sshForwardDelete(forward.id);
  if (!result || !result.ok) toast((result && result.error) || "删除失败", "error");
  else applySshSnapshot(result);
}

function renderSshForwardForm(forward) {
  const source = forward || { type: "local", bindHost: "127.0.0.1", connectionId: (state.sshConnections[0] || {}).id };
  sshForwardEditingId = forward ? forward.id : null;
  sshView = "forward-form";
  stopSshForwardPolling();
  els.sshModal.classList.remove("ssh-modal-wide");
  const connectionOptions = (state.sshConnections || []).map((item) => ({ value: item.id, label: `${item.name}（${sshEndpoint(item)}）` }));
  els.sshModal.innerHTML =
    `<h3>${forward ? "编辑端口转发" : "添加端口转发"}</h3>` +
    `<div class="ssh-form">` +
      sshField("名称", `<input id="forward-name" type="text" maxlength="64" placeholder="如 生产数据库" value="${escapeHtml(source.name || "")}" spellcheck="false">`) +
      `<div class="ssh-field"><span>SSH 连接</span>${UiSelect.markup({ value: source.connectionId || "", options: connectionOptions, inputId: "forward-connection", className: "ssh-select", ariaLabel: "SSH 连接" })}</div>` +
      `<div class="ssh-auth-label">转发类型</div>` +
      `<div class="ssh-auth-toggle forward-type-toggle" role="group" aria-label="转发类型">` +
        Object.entries(SSH_FORWARD_TYPES).map(([type, meta]) => `<button type="button" data-forward-type="${type}" aria-pressed="${source.type === type}">${meta.label}（-${meta.short}）</button>`).join("") +
      `</div>` +
      `<div class="ssh-field-hint" data-forward-help>${escapeHtml(SSH_FORWARD_TYPES[source.type].help)}</div>` +
      `<div class="ssh-grid">` +
        sshField("监听地址", `<input id="forward-bind-host" type="text" value="${escapeHtml(source.bindHost || "")}" spellcheck="false">`) +
        sshField("监听端口", `<input id="forward-bind-port" type="number" min="0" max="65535" value="${source.bindPort || ""}" placeholder="如 15432">`) +
      `</div>` +
      `<div class="ssh-grid" data-forward-target ${source.type === "dynamic" ? "hidden" : ""}>` +
        sshField("目标地址", `<input id="forward-target-host" type="text" value="${escapeHtml(source.targetHost || "")}" placeholder="如 127.0.0.1" spellcheck="false">`) +
        sshField("目标端口", `<input id="forward-target-port" type="number" min="1" max="65535" value="${source.targetPort || ""}" placeholder="如 5432">`) +
      `</div>` +
    `</div>` +
    `<div class="modal-buttons"><button class="btn" data-ssh-back>返回</button><button class="btn btn-send" data-forward-save>${forward ? "保存" : "添加"}</button></div>`;
  bindSshModalButtons();
  const modal = els.sshModal;
  modal.querySelectorAll("[data-forward-type]").forEach((button) => button.addEventListener("click", () => {
    const type = button.dataset.forwardType;
    modal.querySelectorAll("[data-forward-type]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
    modal.querySelector("[data-forward-help]").textContent = SSH_FORWARD_TYPES[type].help;
    modal.querySelector("[data-forward-target]").hidden = type === "dynamic";
    const bindHost = modal.querySelector("#forward-bind-host");
    if (["127.0.0.1", "localhost", ""].includes(bindHost.value.trim())) bindHost.value = type === "remote" ? "localhost" : "127.0.0.1";
  }));
  modal.querySelector("[data-forward-save]").addEventListener("click", (event) => saveSshForward(event.currentTarget));
  setTimeout(() => modal.querySelector("#forward-name")?.focus(), 0);
}

async function saveSshForward(button) {
  const modal = els.sshModal;
  const type = modal.querySelector('[data-forward-type][aria-pressed="true"]')?.dataset.forwardType || "local";
  const input = {
    name: modal.querySelector("#forward-name").value.trim(),
    connectionId: modal.querySelector("#forward-connection").value,
    type,
    bindHost: modal.querySelector("#forward-bind-host").value.trim(),
    bindPort: Number(modal.querySelector("#forward-bind-port").value),
    targetHost: modal.querySelector("#forward-target-host").value.trim(),
    targetPort: Number(modal.querySelector("#forward-target-port").value),
  };
  button.disabled = true;
  const result = await api.sshForwardSave(input, sshForwardEditingId);
  button.disabled = false;
  if (!result || !result.ok) {
    toast((result && result.error) || "保存端口转发失败", "error");
    return;
  }
  applySshSnapshot(result);
  renderSshForwards();
  toast(`已保存端口转发「${result.forward.name}」`, "success", 2000);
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
  if (sshPromptCurrent) return;
  if (els.sshOverlay.classList.contains("hidden")) return;
  if (UiSelect.closeAll(els.sshModal)) return;
  if (sshView === "browser" || sshView === "forwards") renderSshList();
  else closeSshManager();
});
api.onSshChanged(applySshSnapshot);
api.onSshForwardState(applySshForwardState);
api.onSshSftpTransfer(applySshTransfer);
UiSelect.bind(els.sshModal);

window.SshManager = { hideReferencePicker: hideSshReferencePicker, open: openSshManager, refresh: refreshSshConnections };
window.SshPrompts = { show: showSshPrompt, dismiss: dismissSshPrompt };
