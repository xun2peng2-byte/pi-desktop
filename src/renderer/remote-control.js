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
  text.textContent = status.mobileConnected ? "手机已连接" : status.active ? "等待手机连接" : "远程控制未开启";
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
  expiry.textContent = `本次配对于 ${new Date(status.expiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 失效`;
  const copy = remoteButton("复制配对链接", "btn", async () => {
    await api.writeClipboardText(status.pairUrl);
    toast("配对链接已复制", "success", 2500);
  });
  details.append(expiry, copy);
  view.append(qr, details);
  return view;
}

async function saveRemoteConfiguration(relayInput, webInput) {
  const result = await api.remoteControlConfigure({ relayUrl: relayInput.value, webUrl: webInput.value });
  if (!result || !result.ok) throw new Error((result && result.error) || "远程控制配置保存失败");
  remoteControlStatus = result;
  return result;
}

async function startRemotePairing(relayInput, webInput) {
  try {
    await saveRemoteConfiguration(relayInput, webInput);
    const result = await api.remoteControlStart();
    if (!result || !result.ok) throw new Error((result && result.error) || "配对启动失败");
    remoteControlStatus = result;
    renderRemoteControl();
  } catch (error) {
    showErrorToast("手机远程控制启动失败", String(error && error.message ? error.message : error));
  }
}

async function saveRemoteConfigurationFromForm(relayInput, webInput) {
  try {
    await saveRemoteConfiguration(relayInput, webInput);
    toast("远程控制配置已保存", "success", 2500);
  } catch (error) {
    showErrorToast("远程控制配置保存失败", String(error && error.message ? error.message : error));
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

function renderRemoteControl() {
  const status = remoteControlStatus || {};
  const modal = els.remoteControlModal;
  modal.replaceChildren();
  const title = document.createElement("h3");
  title.textContent = "手机远程控制";
  modal.append(title, remoteStatusRow(status));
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
  const web = remoteField("手机控制页面", status.webUrl || DEFAULT_REMOTE_WEB_URL, "https://example.com/remote/");
  relay.input.disabled = !!status.active;
  web.input.disabled = !!status.active;
  fields.append(relay.wrapper, web.wrapper);
  modal.appendChild(fields);
  const buttons = document.createElement("div");
  buttons.className = "modal-buttons";
  buttons.appendChild(remoteButton("关闭", "btn", closeRemoteControl));
  if (status.active) {
    buttons.appendChild(remoteButton("停止远程控制", "btn btn-stop", stopRemotePairing));
  } else {
    buttons.appendChild(remoteButton("保存配置", "btn btn-save", () => saveRemoteConfigurationFromForm(relay.input, web.input)));
    buttons.appendChild(remoteButton("生成配对二维码", "btn btn-send", () => startRemotePairing(relay.input, web.input)));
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
