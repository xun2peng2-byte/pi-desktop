// 多端同步设置的固定表单与展示文案。账号、设备及服务端返回值只通过文本接口显示。
"use strict";

class SyncSettingsView {
  static markup = `
    <p id="sync-error" role="alert" class="general-settings-error" hidden></p>
    <p id="sync-notice" role="status" class="general-settings-status">正在读取同步状态…</p>
    <fieldset id="sync-controls" hidden>
      <form id="sync-auth" autocomplete="off">
        <h4>在其他设备上继续对话</h4>
        <p>使用同一个 PI Desktop 账号，同步聊天记录、内置主题、模型选择、推理等级和通用偏好。</p>
        <div class="sync-modes" role="group" aria-label="连接方式">
          <button type="button" data-mode="login" aria-pressed="true">账号登录</button>
          <button type="button" data-mode="key" aria-pressed="false">密钥登录</button>
        </div>
        <label>服务器地址<input id="sync-server" type="url" required spellcheck="false" placeholder="https://"></label>
        <div id="sync-account" class="sync-fields">
          <label>账号<input id="sync-username" type="text" required spellcheck="false" autocomplete="username"></label>
          <label>密码<input id="sync-password" type="password" required autocomplete="current-password"></label>
          <label>本机名称<input id="sync-device" type="text" required></label>
        </div>
        <label id="sync-key-row" hidden>设备密钥<input id="sync-key" type="password" required placeholder="粘贴密钥或完整连接码（服务器地址#密钥）"></label>
        <p id="sync-hint"></p>
        <button type="submit" id="sync-submit" class="btn btn-send">登录并重启</button>
      </form>
      <section id="sync-space" hidden>
        <div class="sync-line">
          <div><h4 id="sync-username-label"></h4><p id="sync-endpoint"></p></div>
          <button type="button" class="btn btn-send" id="sync-run">立即同步</button>
        </div>
        <div class="sync-line">
          <div><strong>自动同步</strong><p id="sync-status" role="status"></p></div>
          <button type="button" id="sync-auto" class="btn general-settings-toggle" aria-label="自动同步" aria-pressed="false"></button>
        </div>
        <div class="sync-line">
          <div><strong>导入本机会话与偏好</strong><p>将登录前的资料复制到当前账号，原件留在本机。</p></div>
          <button type="button" class="btn" id="sync-import">导入本机数据</button>
        </div>
        <div class="sync-line">
          <div><strong>已授权设备</strong><p>每台设备使用独立密钥。撤销授权后，设备仍保留离线副本。</p></div>
          <button type="button" class="btn" id="sync-devices">刷新设备</button>
        </div>
        <div id="sync-devices-error" role="alert" class="general-settings-error" hidden></div>
        <ul id="sync-device-list" aria-label="已授权设备"></ul>
        <form id="sync-manage" autocomplete="off">
          <label>账号密码<input id="sync-verify" type="password" autocomplete="current-password" required placeholder="生成连接码或撤销授权时验证"></label>
          <div class="sync-line">
            <label>新设备名称<input id="sync-new-device" type="text" required placeholder="例如，家里的电脑"></label>
            <button type="submit" class="btn" id="sync-create-key">生成连接码</button>
          </div>
        </form>
        <section id="sync-issued" hidden>
          <p>连接码可读写账号数据，仅在此处显示一次。请复制到新设备，选择「密钥登录」。</p>
          <div class="sync-line">
            <input type="password" readonly id="sync-code" aria-label="新设备连接码">
            <button type="button" class="btn" id="sync-copy">复制连接码</button>
            <button type="button" class="btn" id="sync-dismiss">完成</button>
          </div>
        </section>
        <div class="sync-line">
          <div><strong>返回本机空间</strong><p>退出会撤销本机密钥。离线断开仅清除本机登录。两者都会重启应用，保留账号的离线数据。</p></div>
          <button type="button" class="btn" id="sync-disconnect">离线断开</button>
          <button type="button" class="btn" id="sync-logout">退出账号</button>
        </div>
      </section>
      <p class="sync-privacy">聊天和工具结果可能含敏感信息，服务器可读取同步内容。项目文件和本机保存的登录凭据不会上传。每条同步记录的 JSON 默认上限为 64 MiB。</p>
    </fieldset>`;

  static authModes = {
    login: { button: "登录并重启", hint: "账号由管理员在服务器上创建。登录后进入独立账号空间，本机原有资料需要手动导入。" },
    key: { button: "连接并重启", hint: "在已登录的设备上生成连接码。完整连接码包含服务器地址，单独的密钥使用上方地址。" },
  };

  /** 根据登录方式和当前表单值构建请求，切换方式后不发送已隐藏的凭据。 */
  static authRequest(mode, values) {
    const server = values.server.trim();
    if (mode === "key") return { action: mode, server, key: values.key.trim() };
    return { action: mode, server, username: values.username.trim(), password: values.password, device: values.device.trim() };
  }

  /** 从请求获取确认框显示的目标地址。含身份字段或查询参数的地址不应进入提示。 */
  static connectionTarget(request) {
    const code = request.key || "";
    const address = code.includes("#") ? code.split("#")[0] : request.server;
    if (!URL.canParse(address)) throw new Error("请填写有效的服务器地址");
    const url = new URL(address);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error("请使用 HTTPS 同步服务器");
    if (url.username || url.password || url.search || url.hash) throw new Error("服务器地址不能包含登录信息、查询参数或密钥");
    return url.origin + url.pathname;
  }

  /** 为目标账号的切换、导入或退出返回影响说明，避免将密钥放入确认消息。 */
  static confirmation(request, username) {
    if (Object.hasOwn(this.authModes, request.action)) {
      return {
        title: "进入独立账号空间？", okText: this.authModes[request.action].button,
        message: `请确认信任此服务器。\n${this.connectionTarget(request)}\n\n应用将重启并同步账号内的聊天与偏好。本机原有资料不会自动上传，退出账号后可继续使用。`,
      };
    }
    if (request.action === "import") return {
      title: "导入本机会话与偏好？", okText: "确认导入",
      message: `将登录前的会话和偏好复制到「${username}」并同步。账号内同名偏好会被覆盖，有冲突的聊天会保留副本。\n\n导入的会话可在无项目目录中用 Pi 继续。Codex 和 ACP 仅导入本地历史，原 CLI 线程和项目文件不会迁移。`,
    };
    const offline = request.action === "disconnect";
    return {
      title: `${offline ? "离线断开" : "退出账号"}「${username}」？`, okText: offline ? "断开并重启" : "退出并重启", danger: true,
      message: (offline ? "本机登录会清除，密钥仍有效，可在其他设备上撤销。" : "服务器会撤销本机密钥。") +
        "应用将重启并返回本机空间。账号离线数据仍保留，未同步的更改需要重新登录后才能上传。",
    };
  }

  /** 将设备信息转换为列表项，当前设备仅能通过退出撤销。 */
  static deviceRow(device, revoke) {
    const row = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = device.label;
    const since = document.createElement("small");
    since.textContent = new Date(device.created).toLocaleString();
    row.append(label, since);
    if (device.current) {
      const current = document.createElement("strong");
      current.textContent = "本机";
      row.append(current);
      return row;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.textContent = "撤销";
    button.setAttribute("aria-label", "撤销 " + device.label);
    button.onclick = () => revoke(device);
    row.append(button);
    return row;
  }
}
