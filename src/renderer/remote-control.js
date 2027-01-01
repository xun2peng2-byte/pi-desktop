"use strict";

let remoteControlStatus = null;
let revealPairingCode = false;
let remotePage = "web";
let nativeRemote = null;
let nativePair = null;
let remoteOperation = "";
let remotePoll = null;
let remoteRevision = 0;
let remoteConfirm = null;
let remoteThreads = null;
const DEFAULT_REMOTE_RELAY_URL = "wss://sub.superlower.bond/pi-desktop/remote-ws";
const DEFAULT_REMOTE_WEB_URL = "https://sub.superlower.bond/pi-desktop/remote/";
const REMOTE_ANDROID_URL = "https://sub.superlower.bond/pi-desktop/android/";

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
  text.textContent = status.mobileConnected ? `手机已连接${devices}` : status.paired ? "已配对，等待手机上线" : status.active ? "等待手机连接" : "远程控制未开启";
  row.append(dot, text);
  return row;
}

function remotePairingView(status) {
  const view = document.createElement("div");
  view.className = "remote-pairing-view";
  const trust = status.sessionOnly ? "系统加密存储不可用，本次配对仅在应用退出前有效。"
    : "长期配对 · 关闭此页面后仍可连接，重启 PI Desktop 自动重连。";
  if (status.paired && !revealPairingCode) {
    view.classList.add("paired");
    const summary = remoteText("div", "remote-pairing-details", "");
    summary.append(remoteStatusRow(status), remoteText("p", "", trust));
    view.append(summary, remoteButton("添加手机", "btn", () => {
      revealPairingCode = true;
      renderRemoteControl();
    }));
    return view;
  }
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
  expiry.textContent = trust;
  const copy = remoteButton("复制配对链接", "btn", async () => {
    await copyText(status.pairUrl, "配对链接已复制", 2500);
  });
  details.append(expiry, remoteText("p", "", "在 PI Remote 中扫码。链接内含配对密钥，请勿转发。"), copy);
  if (status.paired) details.append(remoteButton("收起二维码", "btn", () => {
    revealPairingCode = false;
    renderRemoteControl();
  }));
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
  revealPairingCode = false;
  dismissNativePair();
  remoteThreads = null;
  remoteRevision++;
  remoteOperation = "";
  els.remoteControlOverlay.classList.add("hidden");
  els.remoteControlModal.replaceChildren();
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

function remoteText(tag, className, value) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}

function remoteOption(title, desc, action) {
  const row = document.createElement("div");
  row.className = "remote-option";
  const text = document.createElement("div");
  text.append(remoteText("strong", "", title), remoteText("p", "", desc));
  row.append(text, action);
  return row;
}

function dismissNativePair() {
  clearTimeout(remotePoll);
  if (nativePair || remoteOperation === "pair") void api.codexRemoteDismiss();
  nativePair = null;
  remoteConfirm = null;
}

function syncRemoteBadge() {
  els.btnRemoteControl.classList.toggle("active", !!remoteControlStatus?.mobileConnected || nativeRemote?.status === "connected");
}

async function runNativeAction(action, arg) {
  if (remoteOperation) return;
  const revision = remoteRevision;
  const methods = {
    status: api.codexRemoteStatus, enable: api.codexRemoteEnable, disable: api.codexRemoteDisable,
    keepAwake: api.codexRemoteKeepAwake, pair: api.codexRemotePair, poll: api.codexRemotePoll, revoke: api.codexRemoteRevoke,
  };
  remoteOperation = action;
  remoteConfirm = null;
  if (action !== "poll") renderRemoteControl();
  try {
    const result = await methods[action](arg);
    if (revision !== remoteRevision) return;
    if (!result?.ok) throw new Error(result?.error || "远程服务暂不可用");
    const { pairing, ...status } = result;
    nativeRemote = status;
    if (pairing) nativePair = pairing;
    if (result.claimed || result.expired || action === "disable") nativePair = null;
    if (result.claimed) toast("已连接新设备", "success", 2500);
    if (result.expired) toast("配对码已过期，可重新添加设备", "info");
    if (action === "revoke") toast("已撤销这台设备的访问权限", "success");
  } catch (error) {
    if (revision !== remoteRevision) return;
    if (action === "poll") dismissNativePair();
    nativeRemote = { ...nativeRemote, error: errorText(error) };
  } finally {
    if (revision === remoteRevision) {
      remoteOperation = "";
      syncRemoteBadge();
      renderRemoteControl();
    }
  }
}

async function openCodexConnections(page) {
  const result = await api.codexRemoteSettings(page);
  if (!result?.ok) showErrorToast("无法打开 Codex", "请安装或更新官方桌面应用后再试。");
}

function nativeButton(label, action, primary = false) {
  const button = remoteButton(label, primary ? "btn btn-send" : "btn", action);
  button.disabled = !!remoteOperation && remoteOperation !== "poll";
  return button;
}

function nativeSwitch(label, checked, fn) {
  const control = remoteButton("", "ui-switch", fn);
  control.setAttribute("aria-pressed", String(checked));
  control.setAttribute("aria-label", label);
  control.disabled = !!remoteOperation && remoteOperation !== "poll";
  return control;
}

function remoteConfirmation(text, label, action) {
  const box = document.createElement("div");
  box.className = "remote-confirm";
  box.append(remoteText("p", "", text), nativeButton("取消", () => { remoteConfirm = null; renderRemoteControl(); }),
    nativeButton(label, action, true));
  return box;
}

async function loadNativeThreads(id = null) {
  if (remoteOperation) return;
  const revision = remoteRevision;
  const cwd = state.cwd;
  remoteOperation = id ? "openThread" : "listThreads";
  renderRemoteControl();
  try {
    const result = id ? await api.openCodexThread(id) : await api.codexProjectThreads();
    if (revision !== remoteRevision || cwd !== state.cwd) return;
    if (!result?.ok) throw new Error(result?.error || "读取 Codex 对话失败");
    if (!id) remoteThreads = result;
    else {
      closeRemoteControl();
      await refreshSessions();
      await switchToSession(result.file);
    }
  } catch (error) {
    if (revision === remoteRevision) showErrorToast("Codex 对话", errorText(error));
  } finally {
    if (revision === remoteRevision) {
      remoteOperation = "";
      renderRemoteControl();
    }
  }
}

function renderNativeThreads(modal) {
  const busy = remoteOperation === "openThread" || remoteOperation === "listThreads";
  modal.append(remoteOption("继续项目中的 Codex 对话", "查看当前项目最近的 30 条对话。首次打开时会在 PI Desktop 保存一份本地记录。",
    nativeButton(busy ? "正在读取…" : remoteThreads ? "刷新列表" : "查看对话", () => loadNativeThreads(), !remoteThreads)));
  if (!remoteThreads) return;
  const list = document.createElement("div");
  list.className = "remote-thread-list";
  list.append(remoteText("span", "remote-thread-label", remoteThreads.project + " · " + remoteThreads.threads.length + " 条对话"));
  for (const thread of remoteThreads.threads) {
    const row = remoteButton("", "remote-thread", () => loadNativeThreads(thread.id));
    row.disabled = busy;
    row.append(remoteText("span", "", thread.title), remoteText("time", "", thread.running ? "运行中" : new Date(thread.updatedAt).toLocaleDateString("zh-CN")));
    list.append(row);
  }
  modal.append(list);
}

function renderNativeControl(modal) {
  const status = nativeRemote || {};
  const enabled = !!status.enabled || ["connected", "connecting"].includes(status.status);
  const labels = { disabled: "未开启", connecting: "连接中", connected: "主机在线", errored: "连接异常" };
  const banner = document.createElement("div");
  banner.className = "remote-control-status-row remote-native-state";
  const connecting = remoteOperation && remoteOperation !== "poll";
  const label = connecting ? "正在处理…" : labels[status.status] || "正在检测 Codex…";
  const dot = status.status === "connected" ? "connected" : enabled ? "waiting" : "";
  banner.append(remoteText("i", "remote-control-dot " + dot, ""), remoteText("strong", "", status.serverName || "这台电脑"),
    remoteText("span", "", [label, status.version ? "Codex " + status.version : ""].filter(Boolean).join(" · ")),
    nativeButton("刷新", () => runNativeAction("status")));
  modal.append(banner);
  if (status.error) modal.append(remoteText("p", "remote-control-error", status.error));
  if (!status.signedIn && !enabled && !connecting) {
    modal.append(remoteOption("登录 Codex", "使用与手机相同的 ChatGPT 账号和工作区。", nativeButton("订阅账号", () => {
      closeRemoteControl();
      openProviderManager({ page: "accounts" });
    }, true)));
  }
  const allow = nativeSwitch("允许连接", enabled, () => {
    if (enabled) return runNativeAction("disable");
    remoteConfirm = "enable";
    renderRemoteControl();
  });
  allow.disabled ||= !status.signedIn && !enabled;
  modal.append(remoteOption("允许连接", "通过官方 Codex 服务访问本机项目和对话。电脑需保持联网并运行 PI Desktop。", allow));
  if (remoteConfirm === "enable") {
    modal.append(remoteConfirmation("已配对的设备可使用本机 Codex 的文件、工具与权限。下次启动会在同一账号下恢复连接。", "允许连接", () => runNativeAction("enable")));
  }
  if (enabled && status.status !== "connected" && !connecting) {
    if (status.status !== "connecting") modal.append(remoteOption("重新连接", "检查本机账号或工作区权限后再试。", nativeButton("重试", () => runNativeAction("enable"))));
    else remotePoll = setTimeout(() => runNativeAction("status"), 3500);
  }
  if (status.status === "connected") {
    const section = document.createElement("div");
    section.className = "remote-devices";
    section.append(remoteOption("可控制此电脑的设备", "在支持配对码的客户端中添加这台电脑。", nativeButton("添加设备", () => runNativeAction("pair"), true)));
    if (nativePair && nativePair.expiresAt > Date.now()) {
      const pairing = document.createElement("div");
      pairing.className = "remote-native-pair";
      pairing.append(remoteText("strong", "remote-pair-code", nativePair.code),
        remoteText("span", "", "有效至 " + new Date(nativePair.expiresAt).toLocaleTimeString("zh-CN") + "，仅在自己的设备上输入。"),
        nativeButton("收起", () => { dismissNativePair(); renderRemoteControl(); }));
      section.append(pairing);
      remotePoll = setTimeout(() => runNativeAction("poll"), 3000);
    } else if (nativePair) dismissNativePair();
    for (const device of status.devices || []) {
      const remove = nativeButton("撤销", () => { remoteConfirm = device; renderRemoteControl(); });
      section.append(remoteOption(device.name, [device.platform, deviceWhen(device.lastSeen)].filter(Boolean).join(" · "), remove));
      if (remoteConfirm?.id === device.id) {
        section.append(remoteConfirmation("撤销「" + device.name + "」的远程访问权限？", "撤销", () => runNativeAction("revoke", device.id)));
      }
    }
    modal.append(section);
  }
  modal.append(remoteOption("保持电脑唤醒", status.awake ? "已生效，允许屏幕自然熄灭。" : "接通电源且允许远程连接时防止电脑休眠。",
    nativeSwitch("保持电脑唤醒", !!status.keepAwake, () => runNativeAction("keepAwake", !status.keepAwake))));
  modal.append(remoteOption("手机扫码", "如果 ChatGPT 手机端只支持扫码，请到官方桌面应用完成配对。", nativeButton("打开官方设置 ↗", () => openCodexConnections("computer"))));
  if (status.hasThread) {
    modal.append(remoteOption("在 Codex 中继续", "在官方桌面应用中打开当前对话，方便从已配对设备继续。", nativeButton("打开当前会话 ↗", () => openCodexConnections("thread"))));
  }
}

function renderRemoteControl() {
  clearTimeout(remotePoll);
  const status = remoteControlStatus || {};
  const modal = els.remoteControlModal;
  modal.replaceChildren();
  const head = document.createElement("div");
  head.className = "ui-dialog-row-head";
  const title = document.createElement("h3");
  title.textContent = "远程连接";
  const close = remoteButton("", "ui-dialog-close", closeRemoteControl);
  close.setAttribute("aria-label", "关闭");
  close.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  head.append(title, close);
  const tabs = document.createElement("div");
  tabs.className = "ui-seg remote-tabs";
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "连接方式");
  for (const [page, text] of [["web", "PI 手机端"], ["computer", "Codex 官方连接"], ["devices", "其他设备"]]) {
    const tab = remoteButton(text, "", () => {
      if (page === remotePage) return;
      dismissNativePair();
      remotePage = page;
      remoteRevision++;
      remoteOperation = "";
      renderRemoteControl();
      if (page === "computer") void runNativeAction("status");
      if (page === "devices") void runHostAction({ action: "list" });
    });
    tab.setAttribute("aria-pressed", String(remotePage === page));
    tabs.append(tab);
  }
  modal.append(head, tabs);
  if (remotePage === "computer") return renderNativeControl(modal);
  if (remotePage === "devices") {
    renderRemoteHosts(modal);
    renderNativeThreads(modal);
    modal.append(remoteOption("控制其他设备", "在官方桌面应用中选择已配对的电脑，继续处理那台电脑上的 Codex 对话。", nativeButton("打开 Codex ↗", () => openCodexConnections("devices"))));
    modal.append(remoteOption("SSH 项目", "在远端主机上运行 Codex，使用远端文件、依赖和登录。", nativeButton("Codex SSH ↗", () => openCodexConnections("ssh"))));
    modal.append(remoteOption("PI 的 SSH 工作区", "使用已有的 SSH 连接、终端和文件管理器。", nativeButton("打开 SSH", () => { closeRemoteControl(); els.btnSsh.click(); })));
    return;
  }
  if (!status.active) modal.append(remoteStatusRow(status));
  modal.append(remoteOption("PI Remote 安卓端", "扫码后可用手机继续 Codex、Google 和 Pi 对话，也可以用浏览器扫码。运行任务时请保持这台电脑在线。",
    remoteButton("下载安卓应用 ↗", "btn", () => api.openExternal(REMOTE_ANDROID_URL))));
  if (status.lastError) {
    const error = document.createElement("p");
    error.className = "remote-control-error";
    error.textContent = status.lastError;
    modal.appendChild(error);
  }
  if (status.active) modal.appendChild(remotePairingView(status));
  if (status.active && status.screen?.supported) {
    const state = status.screen;
    const detail = state.enabled
      ? "请在手机上关闭此模式以亮屏。停止配对也会结束熄屏和保活。"
      : "在手机的「电脑电源」中开启。熄屏期间电脑保持运行，手机断开后仍生效。";
    const label = !state.enabled ? "未开启" : state.display === "off" ? "已熄屏"
      : ["error", "unconfirmed"].includes(state.display) ? "熄屏未确认" : "正在熄屏";
    modal.append(remoteOption("熄屏在线", detail, remoteText("span", "remote-control-transports", label)));
  }
  modal.append(remoteOption("保持电脑唤醒", status.screen?.enabled ? "熄屏在线期间已防止自动睡眠。此处设置在结束熄屏后生效。"
    : status.awake ? "已生效，屏幕可正常熄灭。" : "启用手机配对且电脑接通电源时，防止电脑休眠。",
    nativeSwitch("手机远程时保持电脑唤醒", !!status.keepAwake, async () => {
      const result = await api.remoteControlKeepAwake(!status.keepAwake);
      if (!result?.ok) showErrorToast("唤醒设置失败", result?.error || "请稍后重试");
    })));
  const fields = document.createElement("div");
  fields.className = "remote-control-fields";
  const relay = remoteField("中继 WebSocket", status.relayUrl || DEFAULT_REMOTE_RELAY_URL, "wss://example.com/remote-ws");
  const lan = remoteField("局域网中继（可选，直连加速）", status.lanRelayUrl || "", "ws://relay.local:18789/remote-ws");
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
  const advanced = document.createElement("details");
  advanced.className = "remote-advanced";
  advanced.append(remoteText("summary", "", "高级设置"), fields, remoteMuteToggle(status));
  if (!status.active) advanced.appendChild(remoteButton("保存配置", "btn btn-save", () => saveRemoteConfigurationFromForm(relay.input, lan.input, web.input)));
  modal.appendChild(advanced);
  const watching = remoteWatchingRow(status);
  if (watching) modal.appendChild(watching);
  modal.appendChild(remoteDeviceList(status));
  const buttons = document.createElement("div");
  buttons.className = "modal-buttons";
  if (status.active) {
    buttons.appendChild(remoteButton("停止远程控制", "btn btn-stop", stopRemotePairing));
  } else {
    buttons.appendChild(remoteButton("生成配对二维码", "btn btn-send", () => startRemotePairing(relay.input, lan.input, web.input)));
  }
  modal.appendChild(buttons);
  syncRemoteBadge();
}

async function openRemoteControl() {
  PiTooltip.hide();
  const result = await api.remoteControlStatus();
  if (!result || !result.ok) {
    showErrorToast("远程控制状态读取失败", (result && result.error) || "未知错误");
    return;
  }
  remoteControlStatus = result;
  remotePage = "web";
  els.remoteControlOverlay.classList.remove("hidden");
  els.btnRemoteControl.setAttribute("aria-expanded", "true");
  renderRemoteControl();
}

els.btnRemoteControl.addEventListener("click", openRemoteControl);
els.remoteControlOverlay.addEventListener("click", (event) => {
  if (event.target === els.remoteControlOverlay) closeRemoteControl();
});
api.onRemoteControlStatus((status) => {
  if (!status.active || status.deviceCount > remoteControlStatus?.deviceCount) revealPairingCode = false;
  remoteControlStatus = status;
  syncRemoteBadge();
  if (remotePage === "web" && !els.remoteControlOverlay.classList.contains("hidden")) renderRemoteControl();
});
api.onCodexRemoteChanged((status) => {
  const online = nativeRemote?.status !== "connected" && status.status === "connected";
  nativeRemote = status;
  syncRemoteBadge();
  if (remotePage !== "computer" || els.remoteControlOverlay.classList.contains("hidden")) return;
  if (online && !remoteOperation) void runNativeAction("status");
  else renderRemoteControl();
});
