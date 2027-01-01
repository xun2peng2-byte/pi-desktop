"use strict";

// 「其他设备」中的 PI Desktop 电脑列表。配对密钥留在主进程，界面只拿到名称和状态。
let remoteHostList = [];
let remoteHostBusy = false;
let remoteHostEditing = null;
let remoteHostRemoving = null;
const remoteHostDraft = { link: "", name: "" };

async function runHostAction(request) {
  if (remoteHostBusy) return false;
  remoteHostBusy = true;
  renderHostsIfOpen();
  let result;
  try { result = await api.remoteHosts(request); }
  catch (error) { result = { ok: false, error: errorText(error), hosts: remoteHostList }; }
  remoteHostBusy = false;
  remoteHostList = result.hosts;
  if (!result.ok) showErrorToast("其他电脑", result.error);
  else if (request.action === "check") toast(`连接正常 · ${result.hostName || "PI Desktop"} · ${result.projects} 个项目`, "success", 3000);
  renderHostsIfOpen();
  return result.ok;
}

function renderHostsIfOpen() {
  if (remotePage === "devices" && !els.remoteControlOverlay.classList.contains("hidden")) renderRemoteControl();
}

function hostButton(label, action) {
  const button = remoteButton(label, "btn btn-small", action);
  button.disabled = remoteHostBusy;
  return button;
}

function hostField({ label, placeholder, value, type = "text", onInput }) {
  const field = remoteField(label, value, placeholder);
  field.input.type = type;
  field.input.autocomplete = "off";
  field.input.addEventListener("input", () => onInput(field.input.value));
  return field.wrapper;
}

function remoteHostActions(host) {
  const actions = document.createElement("div");
  actions.className = "remote-device-actions";
  actions.append(
    hostButton("检查连接", () => runHostAction({ action: "check", id: host.id })),
    hostButton("重命名", () => { remoteHostEditing = { id: host.id, name: host.name }; renderRemoteControl(); }),
    hostButton("移除", () => { remoteHostRemoving = host.id; renderRemoteControl(); }));
  return actions;
}

function remoteHostRename() {
  const box = remoteText("div", "remote-control-fields", "");
  box.append(hostField({ label: "电脑名称", value: remoteHostEditing.name, placeholder: "办公室电脑",
    onInput: value => { remoteHostEditing.name = value; } }),
  hostButton("保存", async () => {
    if (await runHostAction({ action: "rename", ...remoteHostEditing })) remoteHostEditing = null;
    renderHostsIfOpen();
  }), hostButton("取消", () => { remoteHostEditing = null; renderRemoteControl(); }));
  return box;
}

function remoteHostRemoval(host) {
  const box = remoteText("div", "remote-confirm", "");
  box.append(remoteText("p", "", `移除「${host.name}」？那台电脑上已开始的任务会继续运行。`),
    hostButton("取消", () => { remoteHostRemoving = null; renderRemoteControl(); }),
    hostButton("移除", () => { remoteHostRemoving = null; void runHostAction({ action: "remove", id: host.id }); }));
  return box;
}

function remoteHostForm() {
  const form = document.createElement("details");
  form.className = "remote-advanced";
  form.open = !remoteHostList.length || !!remoteHostDraft.link;
  const fields = remoteText("div", "remote-control-fields", "");
  fields.append(
    hostField({ label: "配对链接", value: remoteHostDraft.link, type: "password", placeholder: "在另一台电脑的「PI 手机端」复制",
      onInput: value => { remoteHostDraft.link = value; } }),
    hostField({ label: "名称（可选）", value: remoteHostDraft.name, placeholder: "办公室电脑",
      onInput: value => { remoteHostDraft.name = value; } }));
  const add = hostButton("添加", async () => {
    if (!await runHostAction({ action: "add", ...remoteHostDraft })) return;
    remoteHostDraft.link = remoteHostDraft.name = "";
    renderHostsIfOpen();
  });
  form.append(remoteText("summary", "", "添加电脑"), fields,
    remoteText("p", "remote-device-empty", "在那台电脑点「添加手机 → 复制配对链接」，不要重新生成配对。链接等同于那台电脑的远程访问权限，请只添加自己的电脑。"), add);
  return form;
}

function renderRemoteHosts(modal) {
  const section = remoteText("div", "remote-device-list", "");
  section.append(remoteText("h4", "", `PI Desktop 电脑 · ${remoteHostList.length}`),
    remoteText("p", "remote-device-empty", "添加后，可在会话中直接说明要让哪台电脑做什么，例如「让办公室电脑运行测试」。"));
  for (const host of remoteHostList) {
    const row = remoteText("div", "remote-device-row", "");
    const info = remoteText("div", "remote-device-info", "");
    info.append(remoteText("strong", "", host.name), remoteText("span", "", host.connected ? "已连接" : "使用时自动连接"));
    row.append(info, remoteHostActions(host));
    section.append(row);
    if (remoteHostEditing?.id === host.id) section.append(remoteHostRename());
    if (remoteHostRemoving === host.id) section.append(remoteHostRemoval(host));
  }
  section.append(remoteHostForm());
  modal.append(section);
}
