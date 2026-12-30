// 设置中的独立账号空间与设备授权。页面退出时销毁表单并取消监听，凭据仅用于当前请求。
"use strict";

class SyncSettingsPage {
  /** 为容器 panel 绑定桥接 bridge，重新打开后不复用含凭据的 DOM。 */
  constructor(panel, bridge) {
    this.panel = panel;
    this.bridge = bridge;
    this.mode = "login";
    this.closed = false;
    this.pending = "";
    this.operationError = "";
    panel.innerHTML = SyncSettingsView.markup;
  }

  /** 返回当前面板内给定短 ID 的控件。 */
  field(id) { return this.panel.querySelector("#sync-" + id); }

  /** 更新状态或错误区域。仅在用户触发的请求失败时滚动，后台同步不打断编辑。 */
  message(id, text, reveal = false) {
    const node = this.field(id);
    node.textContent = text || "";
    node.hidden = !text;
    if (text && reveal) node.scrollIntoView({ block: "nearest" });
  }

  /** 切换账号和密钥表单，并移除非当前方式的必填校验及秘密。 */
  selectMode(next) {
    this.mode = next;
    const byKey = next === "key";
    for (const button of this.panel.querySelectorAll("[data-mode]")) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === next));
    }
    for (const id of ["username", "password", "device"]) this.field(id).disabled = byKey;
    this.clearCredentials();
    this.field("account").hidden = byKey;
    this.field("key-row").hidden = !byKey;
    this.field("key").disabled = !byKey;
    this.field("submit").textContent = SyncSettingsView.authModes[next].button;
    this.field("hint").textContent = SyncSettingsView.authModes[next].hint;
    this.operationError = "";
    this.message("error", "");
  }

  /** 移除上一次登录材料，并恢复因完整连接码而临时禁用的地址框。 */
  clearCredentials() {
    for (const id of ["password", "key"]) this.field(id).value = "";
    this.field("server").disabled = false;
  }

  /** 仅初始化一次服务器和设备名，防止后台通知覆盖用户输入。 */
  renderAuth(status) {
    this.field("controls").hidden = false;
    this.field("auth").hidden = status.connected;
    this.field("space").hidden = !status.connected;
    this.field("server").value = status.server;
    this.field("device").value = status.device;
  }

  /** 将最新账号与同步进度显示在固定控件中，保持密钥表单及焦点。 */
  renderSpace(status) {
    this.field("username-label").textContent = status.username;
    this.field("endpoint").textContent = status.device + " · " + status.server;
    this.field("auto").setAttribute("aria-pressed", String(status.auto));
    const previous = status.lastSync ? "上次成功同步于 " + new Date(status.lastSync).toLocaleString() : "尚未完成首次同步";
    this.field("status").textContent = status.busy ? "正在同步…" : previous;
    if (status.devices) this.renderDevices(status.devices);
  }

  /** 授权列表变化时才重建行，避免后台同步让键盘焦点离开撤销按钮。 */
  renderDevices(devices) {
    const signature = JSON.stringify(devices);
    if (signature === this.devicesSignature) return;
    this.devicesSignature = signature;
    const items = devices.map(device => SyncSettingsView.deviceRow(device, value => this.revoke(value)));
    this.field("device-list").replaceChildren(...items);
  }

  /** 设备清单单独读取，网络不可用时也能在本机断开，不必等待列表请求超时。 */
  async refreshDevices() {
    this.field("devices").disabled = true;
    this.field("devices").textContent = "正在刷新…";
    const previous = this.devicesSignature;
    try {
      const result = await this.bridge.syncAction({ action: "devices" });
      if (this.closed || previous !== this.devicesSignature) return;
      if (!result.ok) throw new Error(result.error);
      this.renderDevices(result.devices);
      this.message("devices-error", "");
    } catch (error) {
      if (!this.closed) this.message("devices-error", error.message);
    } finally {
      if (!this.closed) {
        this.field("devices").disabled = false;
        this.field("devices").textContent = "刷新设备";
      }
    }
  }

  /** 根据前后台任务状态排除冲突操作，自动同步期间仍可填写设备表单。 */
  blockConflictingActions() {
    this.field("controls").disabled = !!this.pending || !!this.latest?.restarting;
    for (const id of ["run", "import", "logout", "disconnect"]) this.field(id).disabled = !!this.latest?.busy;
    this.field("controls").setAttribute("aria-busy", String(!!this.pending || !!this.latest?.busy));
    this.field("submit").textContent = this.pending ? "正在连接…" : SyncSettingsView.authModes[this.mode].button;
    this.field("run").textContent = this.latest?.busy ? "正在同步…" : "立即同步";
  }

  /** 接收主进程通知，忽略已离开页签的回复。一次性连接码只由发起请求的窗口呈现。 */
  render(status) {
    if (this.closed) return;
    if (!this.latest || this.latest.connected !== status.connected) this.renderAuth(status);
    if (status.connected) this.renderSpace(status);
    this.latest = status;
    this.message("error", this.operationError || status.error);
    this.message("notice", status.restarting ? "正在重启，切换工作空间…" : status.notice);
    this.blockConflictingActions();
  }

  /** 把一次性连接码置于密码框中，离开页面或明确完成后清空。 */
  showCode(code) {
    this.field("code").value = code;
    this.field("issued").hidden = !code;
    this.field("create-key").disabled = !!code;
    if (code) {
      this.field("new-device").value = "";
      this.field("issued").scrollIntoView({ block: "nearest" });
      this.field("copy").focus();
    }
  }

  /** 向原始页签显示操作结果，离开后只提醒已签发的连接码需要重新生成。 */
  applyResult(result) {
    if (!result.ok) throw new Error(result.error);
    if (this.closed) {
      if (result.code) toast("连接码已生成但页面已关闭，请在多端同步中撤销该设备并重新生成。", "warning");
      return;
    }
    const { code, ...status } = result;
    this.pending = "";
    this.render(status);
    if (code) this.showCode(code);
  }

  /** 发出单次 IPC 操作并显示真实结果。已关闭的页签不接收延迟返回的密钥。 */
  async perform(request) {
    if (this.closed || this.pending) return;
    this.pending = request.action;
    this.operationError = "";
    this.blockConflictingActions();
    this.message("error", "");
    try {
      this.applyResult(await this.bridge.syncAction(request));
    } catch (error) {
      if (this.closed) return showErrorToast("同步操作失败", error.message);
      // 同步失败也由主进程广播，下一次自动同步成功后应随状态一起消失。
      this.operationError = error.message === this.latest.error ? "" : error.message;
      this.message("error", error.message, true);
    } finally {
      this.pending = "";
      if (!this.closed) this.blockConflictingActions();
    }
  }

  /** 在切换账号、导入或退出前明确确认目标和影响；取消时不发送凭据。 */
  async confirmAction(request) {
    try {
      const details = SyncSettingsView.confirmation(request, this.latest.username);
      if (await confirmDialog(details)) await this.perform(request);
    } catch (error) {
      if (!this.closed) this.message("error", error.message, true);
    }
  }

  /** 设备撤销需要账号密码和明确确认，按服务端设备 ID 提交。 */
  async revoke(device) {
    const password = this.field("verify");
    if (!password.reportValidity()) return;
    const confirmed = await confirmDialog({
      title: "撤销设备授权？", okText: "撤销", danger: true,
      message: `「${device.label}」将不能再同步，已下载的本地副本仍会保留。`,
    });
    if (!confirmed || this.closed) return;
    const request = { action: "revoke", id: device.id, password: password.value };
    password.value = "";
    await this.perform(request);
  }

  /** 发起登录确认后清空表单中的秘密。 */
  authenticate(event) {
    event.preventDefault();
    const fields = ["username", "password", "device", "key", "server"];
    const request = SyncSettingsView.authRequest(this.mode, Object.fromEntries(fields.map(id => [id, this.field(id).value])));
    this.clearCredentials();
    this.confirmAction(request);
  }

  /** 新设备首次分配密钥，密码按原文传递，避免裁掉首尾空格。 */
  issueKey(event) {
    event.preventDefault();
    if (!this.field("issued").hidden) return;
    const password = this.field("verify").value;
    this.field("verify").value = "";
    this.perform({ action: "createKey", password, device: this.field("new-device").value.trim() });
  }

  /** 绑定面板内的操作，读取当前状态并在已连接时刷新设备列表。 */
  async start() {
    this.selectMode(this.mode);
    for (const button of this.panel.querySelectorAll("[data-mode]")) button.onclick = () => this.selectMode(button.dataset.mode);
    this.field("auth").onsubmit = event => this.authenticate(event);
    this.field("key").oninput = event => { this.field("server").disabled = event.target.value.includes("#"); };
    this.field("manage").onsubmit = event => this.issueKey(event);
    this.field("auto").onclick = () => this.perform({ action: "auto", enabled: !this.latest.auto });
    this.field("copy").onclick = () => copyText(this.field("code").value, "已复制连接码");
    this.field("dismiss").onclick = () => this.showCode("");
    this.field("run").onclick = () => this.perform({ action: "run" });
    this.field("devices").onclick = () => this.refreshDevices();
    for (const action of ["import", "logout", "disconnect"]) this.field(action).onclick = () => this.confirmAction({ action });
    try {
      const initial = await this.bridge.syncStatus();
      if (this.closed) return;
      if (!initial.ok) throw new Error(initial.error);
      this.render(initial);
      this.unsubscribe = this.bridge.onSyncStatus(status => this.render(status));
      if (initial.connected) await this.refreshDevices();
    } catch (error) {
      if (this.closed) return;
      this.message("notice", "");
      this.message("error", error.message, true);
    }
  }

  /** 结束本页会话，移除订阅、密码和一次性连接码。 */
  dispose() {
    this.closed = true;
    this.unsubscribe?.();
    this.panel.replaceChildren();
  }
}

const SyncSettings = (() => {
  let active;

  /** 打开同步页签。重复点击时保留当前表单。 */
  function open(panel) {
    if (active) return;
    active = new SyncSettingsPage(panel, api);
    return active.start();
  }

  /** 离开当前同步页签或整个设置窗口时销毁表单。 */
  function close() {
    active?.dispose();
    active = undefined;
  }

  return { open, close };
})();
