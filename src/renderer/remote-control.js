"use strict";

let remoteControlStatus = null;
const DEFAULT_REMOTE_RELAY_URL = "wss://routercode.top/remote-ws";
const DEFAULT_REMOTE_WEB_URL = "https://routercode.top/remote/";

function remoteButton(label, className, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function remoteField(label, value, placeholder) {
  const wrapper = document.createElement("label");
  wrapper.className = "remote-control-field";
  const title = document.createElement("span");
  title.textContent = label;
  const input = document.createElement("input");
  input.type = "url";
  input.value = value || "";
  input.placeholder = placeholder;
  input.spellcheck = false;
  wrapper.append(title, input);
  return { wrapper, input };
}

function remoteStatusRow(status) {
  const row = document.createElement("div");
  row.className = "remote-control-status-row";
  const dot = document.createElement("span");
  dot.className = `remote-control-dot ${status.mobileConnected ? "connected" : status.active ? "waiting" : ""}`;
  const text = document.createElement("strong");
  const devices = status.deviceCount > 1 ? `（${status.deviceCount} 台）` : "";
  text.textContent = status.mobileConnected ? `手机已连接${devices}` : status.active ? "等待手机连接" : "远程控制未开启";
  row.append(dot, text);
  return row;
}

function remotePairingView(status) {
  const view = document.createElement("div");
  view.className = "remote-pairing-view";
  const qr = document.createElement("div");
  qr.className = "remote-pairing-qr";
  const image = document.createElement("img");
  image.src = status.qrDataUrl;
  image.alt = "手机远程控制配对二维码";
  image.width = 320;
  image.height = 320;
  qr.appendChild(image);
  const details = document.createElement("div");
  details.className = "remote-pairing-details";
  details.appendChild(remoteStatusRow(status));
  const expiry = document.createElement("p");
  expiry.textContent = `信任设备 30 天有效，至 ${new Date(status.expiresAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })} 失效，重启自动重连`;
  const copy = remoteButton("复制配对链接", "btn", async () => {
    await copyText(status.pairUrl, "配对链接已复制", 2500);
  });
  details.append(expiry, copy);
  view.append(qr, details);
  return view;
}

async function saveRemoteConfiguration(relayInput, lanInput, webInput) {
  const result = await api.remoteControlConfigure({ relayUrl: relayInput.value, lanRelayUrl: lanInput.value.trim(), webUrl: webInput.value });
  if (!result || !result.ok) throw new Error((result && result.error) || "远程控制配置保存失败");
  remoteControlStatus = result;
  return result;
}

async function startRemotePairing(relayInput, lanInput, webInput) {
  try {
    await saveRemoteConfiguration(relayInput, lanInput, webInput);
    const result = await api.remoteControlStart();
    if (!result || !result.ok) throw new Error((result && result.error) || "配对启动失败");
    remoteControlStatus = result;
    renderRemoteControl();
  } catch (error) {
    showErrorToast("手机远程控制启动失败", errorText(error));
  }
}

async function saveRemoteConfigurationFromForm(relayInput, lanInput, webInput) {
  try {
    await saveRemoteConfiguration(relayInput, lanInput, webInput);
    toast("远程控制配置已保存", "success", 2500);
  } catch (error) {
    showErrorToast("远程控制配置保存失败", errorText(error));
  }
}

async function stopRemotePairing() {
  const result = await api.remoteControlStop();
  if (!result || !result.ok) {
    showErrorToast("远程控制关闭失败", (result && result.error) || "未知错误");
    return;
  }
  remoteControlStatus = result;
  renderRemoteControl();
}

function closeRemoteControl() {
  els.remoteControlOverlay.classList.add("hidden");
  els.btnRemoteControl.setAttribute("aria-expanded", "false");
  els.btnRemoteControl.focus();
}


function deviceWhen(value) {
  if (!value) return "尚未连接";
  const delta = Date.now() - value;
  if (delta < 60000) return "刚刚在线";
  if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前在线`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前在线`;
  return `${Math.floor(delta / 86400000)} 天前在线`;
}

async function runDeviceAction(action, id, failure) {
  const result = await action(id);
  if (!result || !result.ok) {
    showErrorToast(failure, (result && result.error) || "未知错误");
    return;
  }
  if (result.requiresRePairing) toast("配对密钥已作废，所有手机需重新扫码连接", "warning");
  const status = await api.remoteControlStatus();
  if (status && status.ok) remoteControlStatus = status;
  renderRemoteControl();
}

/** 已配对手机列表：谁在用、什么时候用的、可以随时撤销。 */
function remoteDeviceList(status) {
  const devices = Array.isArray(status.devices) ? status.devices : [];
  const section = document.createElement("div");
  section.className = "remote-device-list";
  const heading = document.createElement("h4");
  heading.textContent = `已配对手机 · ${devices.length}`;
  section.appendChild(heading);
  if (!devices.length) {
    const empty = document.createElement("p");
    empty.className = "remote-device-empty";
    empty.textContent = "还没有手机连接过。扫码后这里会列出设备，可随时撤销。";
    section.appendChild(empty);
    return section;
  }
  for (const device of devices) {
    const row = document.createElement("div");
    row.className = `remote-device-row${device.revoked ? " revoked" : ""}`;
    const info = document.createElement("div");
    info.className = "remote-device-info";
    const name = document.createElement("strong");
    name.textContent = device.name || "手机";
    const meta = document.createElement("span");
    meta.textContent = `${device.platform ? `${device.platform} · ` : ""}${device.revoked ? "已撤销" : deviceWhen(device.lastSeen)}`;
    info.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "remote-device-actions";
    if (device.revoked) {
      actions.appendChild(remoteButton("恢复", "btn btn-small", () =>
        runDeviceAction(api.remoteControlRestoreDevice, device.id, "恢复设备失败")));
      actions.appendChild(remoteButton("删除", "btn btn-small", () =>
        runDeviceAction(api.remoteControlRemoveDevice, device.id, "删除设备失败")));
    } else {
      actions.appendChild(remoteButton("撤销", "btn btn-small btn-stop", () =>
        runDeviceAction(api.remoteControlRevokeDevice, device.id, "撤销设备失败")));
    }
    row.append(info, actions);
    section.appendChild(row);
  }
  return section;
}

function remoteMuteToggle(status) {
  const row = document.createElement("label");
  row.className = "remote-control-toggle";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = status.muteWhenFocused !== false;
  input.addEventListener("change", async () => {
    const result = await api.remoteControlSetMute(input.checked);
    if (!result || !result.ok) {
      showErrorToast("设置失败", (result && result.error) || "未知错误");
      input.checked = !input.checked;
      return;
    }
    remoteControlStatus = result;
  });
  const text = document.createElement("span");
  text.textContent = "我在电脑前时不推送到手机";
  row.append(input, text);
  return row;
}

function remoteWatchingRow(status) {
  const watching = Array.isArray(status.watching) ? status.watching : [];
  if (!watching.length) return null;
  const row = document.createElement("p");
  row.className = "remote-control-watching";
  row.textContent = `手机正在查看 ${watching.length} 个会话（后台挂载，不影响桌面当前会话）`;
  return row;
}

function renderRemoteControl() {
  const status = remoteControlStatus || {};
  const modal = els.remoteControlModal;
  modal.replaceChildren();
  const head = document.createElement("div");
  head.className = "ui-dialog-row-head";
  const title = document.createElement("h3");
  title.textContent = "手机远程控制";
  const close = remoteButton("", "ui-dialog-close", closeRemoteControl);
  close.setAttribute("aria-label", "关闭");
  close.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  head.append(title, close);
  modal.append(head, remoteStatusRow(status));
  if (status.lastError) {
    const error = document.createElement("p");
    error.className = "remote-control-error";
    error.textContent = status.lastError;
    modal.appendChild(error);
  }
  if (status.active) modal.appendChild(remotePairingView(status));
  const fields = document.createElement("div");
  fields.className = "remote-control-fields";
  const relay = remoteField("中继 WebSocket", status.relayUrl || DEFAULT_REMOTE_RELAY_URL, "wss://example.com/remote-ws");
  const lan = remoteField("局域网中继（可选，直连加速）", status.lanRelayUrl || "", "ws://192.168.1.10:18789/remote-ws");
  const web = remoteField("手机控制页面", status.webUrl || DEFAULT_REMOTE_WEB_URL, "https://example.com/remote/");
  relay.input.disabled = !!status.active;
  lan.input.disabled = !!status.active;
  web.input.disabled = !!status.active;
  fields.append(relay.wrapper, lan.wrapper, web.wrapper);
  if (Array.isArray(status.transports) && status.transports.length > 1) {
    const transports = document.createElement("p");
    transports.className = "remote-control-transports";
    transports.textContent = status.transports.map((transport) => `${transport.connected ? "●" : "○"} ${transport.url}`).join("  ");
    modal.appendChild(transports);
  }
  modal.appendChild(fields);
  modal.appendChild(remoteMuteToggle(status));
  const watching = remoteWatchingRow(status);
  if (watching) modal.appendChild(watching);
  modal.appendChild(remoteDeviceList(status));
  const buttons = document.createElement("div");
  buttons.className = "modal-buttons";
  if (status.active) {
    buttons.appendChild(remoteButton("停止远程控制", "btn btn-stop", stopRemotePairing));
  } else {
    buttons.appendChild(remoteButton("保存配置", "btn btn-save", () => saveRemoteConfigurationFromForm(relay.input, lan.input, web.input)));
    buttons.appendChild(remoteButton("生成配对二维码", "btn btn-send", () => startRemotePairing(relay.input, lan.input, web.input)));
  }
  modal.appendChild(buttons);
  els.btnRemoteControl.classList.toggle("active", !!status.mobileConnected);
}

async function openRemoteControl() {
  let result = await api.remoteControlStatus();
  if (!result || !result.ok) {
    showErrorToast("远程控制状态读取失败", (result && result.error) || "未知错误");
    return;
  }
  if (!result.relayUrl && !result.webUrl) {
    const configured = await api.remoteControlConfigure({
      relayUrl: DEFAULT_REMOTE_RELAY_URL,
      webUrl: DEFAULT_REMOTE_WEB_URL,
    });
    if (configured && configured.ok) result = configured;
  }
  remoteControlStatus = result;
  renderRemoteControl();
  els.remoteControlOverlay.classList.remove("hidden");
  els.btnRemoteControl.setAttribute("aria-expanded", "true");
}

els.btnRemoteControl.addEventListener("click", openRemoteControl);
els.remoteControlOverlay.addEventListener("click", (event) => {
  if (event.target === els.remoteControlOverlay) closeRemoteControl();
});
api.onRemoteControlStatus((status) => {
  remoteControlStatus = status;
  els.btnRemoteControl.classList.toggle("active", !!status.mobileConnected);
  if (!els.remoteControlOverlay.classList.contains("hidden")) renderRemoteControl();
});
