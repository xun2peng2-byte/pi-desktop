"use strict";

// Routes paired devices to desktop sessions and validates commands before forwarding them.

const { randomBytes } = require("node:crypto");
const {
  createPairingSecret,
  encodeBase64Url,
  encryptPayload,
  decryptPayload,
  importPairingKey,
} = require("./remote-crypto");
const { RemoteSessionIndex } = require("./remote-sessions");
const { RemoteDeviceRegistry, isDeviceId } = require("./remote-devices");
const { RemoteDisplay } = require("./remote-display");
const { readUsage } = require("./remote-usage");
const { RemoteUploads } = require("./remote-uploads");
const { CommandDetails } = require("./remote-debug");
const { errorText } = require("./error-text");
const { mobilePage, mobileEvent, remoteBundle, appendMobileEvent } = require("./remote-view");

// Only the fallback without secure storage has a time limit. Persisted pairings
// survive restart until the user explicitly stops or revokes them.
const SESSION_ONLY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const HEARTBEAT_MS = 25000;
// 事件合并窗口：流式 text_delta 在此窗口内只做一次加密发送，手机端一次渲染。
const BATCH_WINDOW_MS = 30;
// 会话清单合并窗口：状态抖动不至于每次都全量重发清单。
const INDEX_WINDOW_MS = 250;
const SESSION_ID_BYTES = 18;
const MAX_USAGE_LOCAL_ID = 64;
const MAX_PROMPT_IMAGES = 8;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_SEEN_MESSAGE_IDS = 1024;
// 断线续传窗口：保留最近 N 个已发布载荷，手机凭 lastSeq 补齐，超窗则全量快照。
const OUTBOX_LIMIT = 200;
const OUTBOX_BYTES = 12 * 1024 * 1024;
const NOTIFY_SETTLED_MIN_MS = 60 * 1000;
const EPOCH_BYTES = 8;
const MAX_WATCHED_SESSIONS = 8;
const MAX_PATH_CHARS = 1024;
const REMOTE_ACTIONS = new Set(["switch_project", "switch_session", "new_session", "edit_message", "read_file", "download_file"]);
// 手机可以在任意会话上直接执行的命令，均按会话文件定向路由。
const SESSION_COMMANDS = new Set(["prompt", "steer", "abort", "extension_ui_response", "set_model", "set_thinking_level", "set_fast_mode", "set_plan_mode", "set_codex_permission", "set_acp_mode", "set_full_access", "agents_list", "agent_control", "history"]);

const messageOf = (error) => errorText(error || "未知错误");

function localhost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function lanHost(hostname) {
  if (localhost(hostname)) return true;
  if (/(^|\.)local$/.test(hostname)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(hostname)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(hostname)) return true;
  const segment = hostname.match(/^172\.(\d+)\.\d+\.\d+$/);
  const block = segment ? Number(segment[1]) : -1;
  return block >= 16 && block <= 31;
}

function normalizeEndpoint(value, kind) {
  const url = new URL(String(value || "").trim());
  const secure = kind === "relay" ? url.protocol === "wss:" : url.protocol === "https:";
  // 中继只转发端到端密文，局域网明文 WS 不泄露内容，允许直连加速。
  const local = kind === "relay" ? lanHost(url.hostname) && url.protocol === "ws:" : localhost(url.hostname) && (url.protocol === "ws:" || url.protocol === "http:");
  if (!secure && !local) throw new TypeError(`${kind === "relay" ? "中继" : "手机页面"}必须使用 HTTPS/WSS`);
  url.hash = "";
  if (kind === "web" && !url.pathname.endsWith("/")) url.pathname += "/";
  return kind === "relay" ? url.toString().replace(/\/$/, "") : url.toString();
}

function normalizeOptionalRelay(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "";
  return normalizeEndpoint(value, "relay");
}

function pairingUrl(webUrl, pairing) {
  const url = new URL(webUrl);
  url.hash = `pair=${encodeURIComponent(pairing)}`;
  return url.toString();
}

function listen(socket, type, callback) {
  if (typeof socket.addEventListener === "function") socket.addEventListener(type, callback);
  else socket.on(type, callback);
}

function socketData(value) {
  if (typeof value === "string" || Buffer.isBuffer(value)) return value;
  if (value && typeof value === "object" && "data" in value) return value.data;
  return value;
}

function socketOpen(socket) {
  return !!socket && socket.readyState === 1;
}

function remoteCommand(command, pendingUi) {
  if (!command || typeof command !== "object") throw new TypeError("远程命令无效");
  if (command.type === "abort") return { type: "abort" };
  if (command.type === "prompt") {
    if (typeof command.message !== "string" || !command.message.trim() || command.message.length > MAX_PROMPT_CHARS) {
      throw new TypeError("远程消息内容无效");
    }
    return { type: "prompt", message: command.message };
  }
  if (command.type !== "extension_ui_response" || !pendingUi.has(command.id)) throw new TypeError("远程命令不被允许");
  const response = { type: "extension_ui_response", id: command.id };
  if (typeof command.confirmed === "boolean") response.confirmed = command.confirmed;
  else if (typeof command.cancelled === "boolean") response.cancelled = command.cancelled;
  else if (typeof command.value === "string" && command.value.length <= MAX_PROMPT_CHARS) response.value = command.value;
  else throw new TypeError("远程交互响应无效");
  return response;
}

function userText(message) {
  if (!message || message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
}

function safeNavigation(value) {
  const projects = Array.isArray(value && value.projects) ? value.projects.filter((cwd) => typeof cwd === "string") : [];
  const sessions = Array.isArray(value && value.sessions) ? value.sessions.map((session) => ({
    file: typeof session.file === "string" ? session.file : "",
    cwd: typeof session.cwd === "string" ? session.cwd : "",
    title: typeof session.title === "string" ? session.title : "",
    name: typeof session.name === "string" ? session.name : "",
    backend: typeof session.backend === "string" ? session.backend : "pi",
    mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
  })).filter((session) => session.file && session.cwd) : [];
  return { projects, sessions };
}

function validateRemoteAction(command, navigation, bundle) {
  if (!command || !REMOTE_ACTIONS.has(command.type)) throw new TypeError("远程操作无效");
  if (command.type === "switch_project") {
    if (!navigation.projects.includes(command.cwd)) throw new TypeError("远程项目不在桌面项目列表中");
    return { type: command.type, cwd: command.cwd };
  }
  if (command.type === "switch_session") {
    if (!navigation.sessions.some((session) => session.file === command.file)) throw new TypeError("远程会话不在桌面会话列表中");
    return { type: command.type, file: command.file };
  }
  if (command.type === "read_file" || command.type === "download_file") {
    // 预览始终绑定一个会话：项目目录由桌面的会话清单说了算，手机说了不算。
    const session = navigation.sessions.find((item) => item.file === command.file);
    if (!session) throw new TypeError("远程会话不在桌面会话列表中");
    const target = typeof command.path === "string" ? command.path.trim() : "";
    if (!target || target.length > MAX_PATH_CHARS) throw new TypeError("远程文件路径无效");
    if (command.type === "download_file") {
      if (!Number.isSafeInteger(command.offset) || command.offset < 0 ||
          !Number.isSafeInteger(command.expectedSize) || !Number.isFinite(command.expectedMtime)) throw new TypeError("下载位置或文件信息无效");
      return { type: command.type, file: command.file, path: target, cwd: session.cwd,
        offset: command.offset, expectedSize: command.expectedSize, expectedMtime: command.expectedMtime };
    }
    return { type: command.type, file: command.file, path: target, cwd: session.cwd };
  }
  if (command.type === "new_session") {
    // 不带 cwd 表示「在桌面当前项目里新建」；带了就必须是桌面已打开的项目。
    const cwd = typeof command.cwd === "string" ? command.cwd : "";
    if (cwd && !navigation.projects.includes(cwd)) throw new TypeError("远程项目不在桌面项目列表中");
    return { type: command.type, cwd };
  }
  const text = typeof command.message === "string" ? command.message.trim() : "";
  if (!text || text.length > MAX_PROMPT_CHARS) throw new TypeError("编辑后的消息内容无效");
  const sessionFile = bundle?.state?.sessionFile;
  if (command.file && command.file !== sessionFile) throw new TypeError("电脑当前会话已切换，请重新确认后再编辑");
  const messages = Array.isArray(bundle && bundle.messages) ? bundle.messages : [];
  const source = messages.find((message) => {
    if (!message || message.role !== "user") return false;
    if (command.entryId) return message.__historyEntryId === command.entryId;
    return command.rawText && userText(message) === command.rawText;
  });
  if (!source) throw new TypeError("可编辑消息已不在当前会话中");
  return {
    type: command.type,
    selector: { sessionFile, entryId: source.__historyEntryId || "", rawText: userText(source) },
    message: text,
  };
}

/** 会话级命令：只放行手机真正需要的几种，并按会话文件定向。 */
function sessionCommand(command, pendingUi) {
  if (!command || typeof command !== "object" || !SESSION_COMMANDS.has(command.type)) {
    throw new TypeError("远程命令不被允许");
  }
  if (command.type === "abort") return { type: "abort" };
  if (["set_plan_mode", "set_codex_permission", "set_acp_mode"].includes(command.type))
    return require("./desktop-policy").settingRequest(command);
  if (command.type === "set_full_access") {
    if (typeof command.enabled !== "boolean") throw new TypeError("完全权限参数无效");
    if (command.enabled && command.confirmed !== true) throw new Error("请先确认开启完全权限");
    return { type: command.type, enabled: command.enabled, confirmed: command.confirmed === true };
  }
  if (command.type === "agents_list") return { type: "agents_list" };
  if (command.type === "agent_control") {
    if (typeof command.id !== "string" || !command.id || command.id.length > 256 || !["nudge", "switch-model"].includes(command.action))
      throw new TypeError("协作任务指令无效");
    return { type: command.type, id: command.id, action: command.action,
      model: typeof command.model === "string" ? command.model.slice(0, 200) : "" };
  }
  if (command.type === "history") {
    const { position, leafId } = command.cursor || {};
    if (!Number.isSafeInteger(position) || position < 0 || !(leafId === null || (typeof leafId === "string" && leafId.length && leafId.length <= 256))) {
      throw new TypeError("会话历史游标无效");
    }
    return { type: "history", cursor: { position, leafId } };
  }
  if (command.type === "prompt" || command.type === "steer") {
    if (typeof command.message !== "string" || !command.message.trim() || command.message.length > MAX_PROMPT_CHARS) {
      throw new TypeError("远程消息内容无效");
    }
    const prompt = { type: command.type, message: command.message };
    if (Array.isArray(command.images) && command.images.length) {
      if (command.images.length > MAX_PROMPT_IMAGES) throw new TypeError("本次操作不能附带这些图片");
      let size = 0;
      prompt.images = command.images.map((image) => {
        const mimeType = image?.mediaType || image?.mimeType;
        if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType) || typeof image?.data !== "string"
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) || (size += image.data.length) > 4 * 1024 * 1024) {
          throw new TypeError("图片格式无效或体积过大");
        }
        return { type: "image", data: image.data, mimeType, mediaType: mimeType };
      });
    }
    return prompt;
  }
  if (command.type === "set_model") {
    if (typeof command.provider !== "string" || typeof command.modelId !== "string") throw new TypeError("远程模型选择无效");
    return { type: "set_model", provider: command.provider, modelId: command.modelId };
  }
  if (command.type === "set_fast_mode") {
    if (typeof command.enabled !== "boolean" || typeof command.modelId !== "string" || !command.modelId)
      throw new TypeError("速度设置无效");
    return { type: command.type, enabled: command.enabled, modelId: command.modelId };
  }
  if (command.type === "set_thinking_level") {
    if (typeof command.level !== "string" || !command.level) throw new TypeError("远程思考级别无效");
    return { type: "set_thinking_level", level: command.level };
  }
  return remoteCommand(command, pendingUi);
}

function sessionFileOf(value) {
  return typeof value === "string" && value ? value : "";
}

class RemoteControlManager {
  constructor(options) {
    this.configStore = options.configStore;
    this.codec = options.codec || null;
    this.sendToRenderer = options.sendToRenderer;
    this.getSnapshot = options.getSnapshot;
    this.getNavigation = options.getNavigation;
    this.listedSession = options.listedSession;
    this.getPendingUi = options.getPendingUi;
    this.sendCommand = options.sendCommand;
    this.switchProject = options.switchProject;
    this.switchSession = options.switchSession;
    this.newSession = options.newSession || null;
    this.createRemoteSession = options.createRemoteSession;
    this.getProjects = options.getProjects;
    this.composerDefaults = options.composerDefaults;
    this.prepareRemoteSession = options.prepareRemoteSession;
    this.setFullAccess = options.setFullAccess;
    this.changeRemoteSetting = options.changeRemoteSetting;
    this.composerTools = options.composerTools;
    this.readOlderPage = options.readOlderPage;
    this.queryUsage = options.queryUsage;
    this.uploads = options.attachmentRoot ? new RemoteUploads(options.attachmentRoot) : null;
    this.hostName = options.hostName;
    this.power = options.powerMonitor;
    this.blocker = options.powerSaveBlocker;
    this.screenRevision = 0;
    this.screenSupported = (options.platform || process.platform) === "win32" && !!this.blocker;
    this.display = new RemoteDisplay({
      onChange: () => this.powerChanged(), start: options.startDisplay,
      setTimeout: options.setTimeout, clearTimeout: options.clearTimeout,
    });
    this.powerEvents = ["on-ac", "on-battery", "resume", "lock-screen", "unlock-screen"];
    this.onPower = () => { this.updatePower(); this.powerChanged(); };
    for (const event of this.powerEvents) this.power?.on(event, this.onPower);
    this.readProjectFile = options.readProjectFile || null;
    this.readProjectFileChunk = options.readProjectFileChunk || null;
    this.editMessage = options.editMessage;
    this.isActiveSession = options.isActiveSession;
    // 多会话能力：缺省时退回「只跟随桌面当前会话」的旧行为。
    this.mountSession = options.mountSession || null;
    this.getSessionBundle = options.getSessionBundle || null;
    this.getSessionPendingUi = options.getSessionPendingUi || null;
    this.channelStates = options.channelStates || (() => []);
    this.pendingUiByFile = options.pendingUiByFile || (() => new Map());
    this.isDesktopFocused = options.isDesktopFocused || (() => false);
    this.WebSocket = options.WebSocket || globalThis.WebSocket;
    this.randomBytes = options.randomBytes || randomBytes;
    // qrcode（连同 pngjs）加载约 10 ms，只有展示配对二维码时才需要。
    this.qrcode = options.qrcode || null;
    this.now = options.now || Date.now;
    this.setTimeout = options.setTimeout || setTimeout;
    this.clearTimeout = options.clearTimeout || clearTimeout;
    const stored = this.configStore.read().remoteControl || {};
    // Only replace the former public endpoints. Custom hosts, LAN routes and pairing keys stay intact.
    this.upgradeEndpoint = require("./site-endpoints").migrateEndpoint;
    const oldDefaults = !stored.pairing && stored.relayUrl === "wss://routercode.top/remote-ws"
      && stored.webUrl === "https://routercode.top/remote/";
    this.relayUrl = (!oldDefaults && this.upgradeEndpoint(stored.relayUrl)) || options.defaultRelayUrl || "";
    this.lanRelayUrl = stored.lanRelayUrl || options.defaultLanRelayUrl || "";
    this.webUrl = (!oldDefaults && this.upgradeEndpoint(stored.webUrl)) || options.defaultWebUrl || "";
    this.muteWhenFocused = stored.muteWhenFocused !== false;
    this.keepAwake = !!stored.keepAwake;
    this.sessionOnly = false;
    this.pairing = null;
    this.pairingRevision = 0;
    this.sockets = new Map();
    this.socketMeta = new Map();
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.batchTimer = null;
    this.indexTimer = null;
    this.heartbeatTimer = null;
    this.batch = new Map();
    this.outbox = [];
    this.bufferBytes = 0;
    this.delivery = Promise.resolve();
    this.seq = 0;
    // 代际标记：桌面每起一次进程就换一个值。seq 是随进程从 0 重新数的，
    // 手机据此知道「对面换了一条新的流」，把自己的游标重置掉，
    // 否则重启后所有增量载荷都会因为 seq 比旧游标小而被静默丢弃。
    this.epoch = encodeBase64Url(this.randomBytes(EPOCH_BYTES));
    this.mobileCount = 0;
    this.lastError = "";
    this.lastSettledNotify = 0;
    this.pendingUi = new Map();
    this.seenMessageIds = new Set();
    this.sessionIndex = new RemoteSessionIndex({ now: this.now });
    this.commandDetails = new CommandDetails(this.now);
    this.deviceRegistry = new RemoteDeviceRegistry({ configStore: this.configStore, now: this.now });
    this.deviceSubs = new Map();
    this.lightSettingsDevices = new Set();
  }

  registerIpc(ipcMain) {
    ipcMain.handle("remoteControl:status", () => ({ ok: true, ...this.status() }));
    ipcMain.handle("remoteControl:configure", async (_event, config) => this.result(() => this.configure(config)));
    ipcMain.handle("remoteControl:start", async () => this.result(() => this.startPairing()));
    ipcMain.handle("remoteControl:stop", () => ({ ok: true, ...this.stopPairing() }));
    ipcMain.handle("remoteControl:revokeDevice", (_event, id) => this.deviceAction("revoke", id));
    ipcMain.handle("remoteControl:restoreDevice", (_event, id) => this.deviceAction("restore", id));
    ipcMain.handle("remoteControl:removeDevice", (_event, id) => this.deviceAction("remove", id));
    ipcMain.handle("remoteControl:setMute", (_event, value) => ({ ok: true, ...this.setMute(value) }));
    ipcMain.handle("remoteControl:keepAwake", (_event, value) => this.result(() => {
      this.keepAwake = value === true;
      this.updatePower();
      this.persist();
      this.powerChanged();
      return this.status();
    }));
  }

  screenModeEnabled() {
    return this.screenSupported && this.pairing?.screenMode === true;
  }

  updatePower({ retry = false, wake = false } = {}) {
    const screen = this.screenModeEnabled();
    const awake = this.pairing && (screen || (this.keepAwake && !this.power?.isOnBatteryPower()));
    if (this.blockId != null && this.blocker.isStarted?.(this.blockId) === false) this.blockId = null;
    if (awake && this.blockId == null) this.blockId = this.blocker?.start("prevent-app-suspension");
    if (!awake && this.blockId != null) {
      this.blocker.stop(this.blockId);
      this.blockId = null;
    }
    if (screen && this.blockId != null) this.display.enable(retry);
    else if (this.display.active) this.display.stop(wake);
  }

  // Only these fields may travel to a phone. status() contains pairing secrets.
  screenStatus() {
    return {
      version: this.epoch + "-" + this.screenRevision,
      supported: this.screenSupported, enabled: this.screenModeEnabled(),
      onBattery: !!this.power?.isOnBatteryPower(), awake: this.blockId != null, keepAwake: this.keepAwake,
      sessionOnly: this.sessionOnly, display: this.display.state,
      locked: this.power?.getSystemIdleState?.(60) === "locked",
    };
  }

  powerChanged() {
    this.emitStatus();
    if (this.pairing && this.mobileCount) {
      this.publish({ type: "screen_state", screen: this.screenStatus() }).catch(error => this.onError(error));
    }
  }

  setScreenMode(enabled) {
    if (!this.pairing || this.expired()) throw new Error("请先完成手机配对");
    if (!this.screenSupported) throw new Error("熄屏在线需要 Windows 桌面端");
    if (typeof enabled !== "boolean") throw new TypeError("熄屏设置无效");
    const previous = this.pairing.screenMode;
    this.pairing.screenMode = enabled;
    try {
      // Acquire sleep prevention before requesting display power-off. A failed
      // preference write must never leave a local user unable to wake the panel.
      if (enabled && this.blockId == null) this.blockId = this.blocker.start("prevent-app-suspension");
      this.persist();
    } catch (error) {
      if (enabled) this.pairing.screenMode = previous;
      this.screenRevision++;
      this.updatePower({ wake: !enabled });
      this.powerChanged();
      throw new Error(enabled ? "无法开启熄屏在线，请检查电脑电源服务与配置文件" : "已停止熄屏，但无法保存。请在电脑上检查配置文件。", { cause: error });
    }
    this.screenRevision++;
    this.updatePower({ retry: enabled, wake: !enabled });
    this.powerChanged();
  }

  /** 仅向发起全局查询的已登记设备返回临时结果，扫描期间更换配对或撤销设备即丢弃。 */
  async handleUsageCommand({ command, deviceId, localId, file }) {
    const pairing = this.pairing;
    const allowed = () => pairing && this.pairing === pairing && !this.expired() && this.deviceRegistry.allowed(deviceId);
    if (!allowed()) return;
    let response;
    try {
      if (file !== "") throw new TypeError("用量查询不能指定会话");
      response = { success: true, data: await readUsage(this.queryUsage, command.range, this.now()) };
    } catch (error) {
      // 文件系统异常可能包含本机路径。保留桌面诊断信息，手机只收到公开错误。
      this.onError(error);
      response = { success: false, error: "无法读取用量，请检查电脑端的用量面板" };
    }
    if (!allowed()) return;
    return this.deliver({ type: "command_result", ephemeral: true, deviceId,
      localId: String(localId || "").slice(0, MAX_USAGE_LOCAL_ID), response });
  }

  handleScreenCommand({ command, deviceId, localId, file }) {
    let response;
    try {
      if (file || !this.pairing || !this.deviceRegistry.allowed(deviceId)) throw new Error("请重新连接已配对的电脑");
      if (command.type === "set_screen_mode") {
        // Reject old writes after a restart or a change on a different device.
        if (command.version !== this.screenStatus().version) throw new Error("设置已变化，请刷新后重试");
        this.setScreenMode(command.enabled);
      }
      response = { success: true, data: this.screenStatus() };
    } catch (error) {
      response = { success: false, error: messageOf(error) };
    }
    return this.publish({ type: "command_result", localId: String(localId || "").slice(0, 64), response });
  }

  deviceAction(action, id) {
    const result = this.deviceRegistry[action](id);
    if (!result.ok) return { ok: false, error: result.error };
    const invalidatesKey = action === "revoke" || action === "remove";
    const requiresRePairing = invalidatesKey && !!(this.pairing || this.configStore.read().remoteControl?.pairing);
    // All devices share the pairing key. Revoking an ID alone cannot revoke its copy of that key.
    if (invalidatesKey) this.stopPairing();
    this.emitStatus();
    return { ok: true, devices: this.deviceRegistry.list(), requiresRePairing };
  }

  setMute(value) {
    this.muteWhenFocused = !!value;
    this.persist();
    this.emitStatus();
    return this.status();
  }

  async result(action) {
    try {
      return { ok: true, ...(await action()) };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  relayUrls() {
    const urls = [];
    if (this.lanRelayUrl) urls.push(this.lanRelayUrl);
    if (this.relayUrl) urls.push(this.relayUrl);
    return [...new Set(urls)];
  }

  status() {
    return {
      configured: !!(this.relayUrl && this.webUrl),
      active: !!this.pairing,
      relayUrl: this.relayUrl,
      lanRelayUrl: this.lanRelayUrl,
      relayUrls: this.pairing ? this.pairing.relayUrls : this.relayUrls(),
      webUrl: this.webUrl,
      pairUrl: this.pairing ? this.pairing.pairUrl : "",
      qrDataUrl: this.pairing ? this.pairing.qrDataUrl : "",
      expiresAt: this.pairing ? this.pairing.expiresAt : null,
      paired: this.pairing?.paired === true,
      mobileConnected: this.mobileCount > 0,
      deviceCount: this.mobileCount,
      devices: this.deviceRegistry.list(),
      watching: [...this.watched()],
      muteWhenFocused: this.muteWhenFocused,
      keepAwake: this.keepAwake,
      awake: this.blockId != null,
      screen: this.screenStatus(),
      sessionOnly: this.sessionOnly,
      transports: [...this.sockets.keys()].map((url) => ({ url, connected: socketOpen(this.sockets.get(url)) })),
      lastError: this.lastError,
    };
  }

  emitStatus() {
    if (typeof this.sendToRenderer === "function") this.sendToRenderer("remote-control:status", this.status());
  }

  encodePairingSecret(secret) {
    if (this.codec && typeof this.codec.encrypt === "function") {
      try {
        const secretEncrypted = this.codec.encrypt(secret);
        if (secretEncrypted) return { secretEncrypted };
      } catch {
        // 无系统密钥环时仅保留本次进程的连接。
      }
    }
    return null;
  }

  decodePairingSecret(storedPairing) {
    if (!storedPairing || typeof storedPairing !== "object") return "";
    if (storedPairing.secretEncrypted && this.codec && typeof this.codec.decrypt === "function") {
      try {
        return this.codec.decrypt(storedPairing.secretEncrypted) || "";
      } catch {
        return "";
      }
    }
    return typeof storedPairing.secret === "string" ? storedPairing.secret : "";
  }

  persist() {
    const protectedKey = this.pairing && this.encodePairingSecret(this.pairing.secret);
    this.sessionOnly = !!this.pairing && !protectedKey;
    if (this.sessionOnly) this.pairing.expiresAt ??= this.now() + SESSION_ONLY_TTL_MS;
    else if (this.pairing) this.pairing.expiresAt = null;
    this.configStore.update((value) => {
      const previous = value.remoteControl || {};
      value.remoteControl = {
        ...previous,
        relayUrl: this.relayUrl,
        lanRelayUrl: this.lanRelayUrl,
        webUrl: this.webUrl,
        muteWhenFocused: this.muteWhenFocused,
        keepAwake: this.keepAwake,
        pairing: this.pairing && protectedKey ? {
          sessionId: this.pairing.sessionId,
          ...protectedKey,
          screenMode: this.screenModeEnabled(),
          relayUrls: this.pairing.relayUrls,
          persistent: true,
          paired: this.pairing.paired,
        } : null,
      };
    });
  }

  configure(config) {
    const relayUrl = normalizeEndpoint(config && config.relayUrl, "relay");
    const lanRelayUrl = normalizeOptionalRelay(config && (config.lanRelayUrl ?? this.lanRelayUrl));
    const webUrl = normalizeEndpoint(config && config.webUrl, "web");
    this.relayUrl = relayUrl;
    this.lanRelayUrl = lanRelayUrl;
    this.webUrl = webUrl;
    this.lastError = "";
    this.persist();
    this.emitStatus();
    return this.status();
  }

  async buildPairing(relayUrls, previous) {
    const sessionId = previous && previous.sessionId ? previous.sessionId : encodeBase64Url(this.randomBytes(SESSION_ID_BYTES));
    const secret = previous && previous.secret ? previous.secret : createPairingSecret(this.randomBytes);
    const webUrl = normalizeEndpoint(this.webUrl, "web");
    const token = encodeBase64Url(Buffer.from(JSON.stringify({
      sessionId,
      secret,
      hostName: this.hostName,
      relayUrl: relayUrls[relayUrls.length - 1],
      relayUrls,
    })));
    const url = pairingUrl(webUrl, token);
    return {
      sessionId,
      secret,
      relayUrls,
      screenMode: previous?.screenMode === true,
      key: await importPairingKey(secret),
      pairUrl: url,
      qrDataUrl: await (this.qrcode ||= require("qrcode")).toDataURL(url, {
        margin: 4,
        width: 320,
        color: { dark: "#000000ff", light: "#ffffffff" },
      }),
      paired: previous?.paired ?? (!!previous && this.deviceRegistry.list().some(device => !device.revoked)),
      expiresAt: null,
    };
  }

  async startPairing() {
    const relayUrls = this.relayUrls().map((url) => normalizeEndpoint(url, "relay"));
    if (!relayUrls.length) throw new Error("请先配置中继地址");
    if (!this.WebSocket) throw new Error("当前运行时不支持 WebSocket");
    this.closeSockets();
    const revision = ++this.pairingRevision;
    const pairing = await this.buildPairing(relayUrls, null);
    if (revision !== this.pairingRevision) throw new Error("配对已取消");
    this.pairing = pairing;
    this.screenRevision++;
    this.commandDetails.clear();
    this.seq = 0;
    this.outbox = [];
    this.bufferBytes = 0;
    this.deviceSubs.clear();
    this.lightSettingsDevices.clear();
    this.persist();
    this.updatePower();
    this.connectAll();
    this.ensureHeartbeat();
    this.emitStatus();
    return this.status();
  }

  async resume() {
    const saved = this.configStore.read().remoteControl || {};
    const savedSecret = this.decodePairingSecret(saved.pairing);
    if (this.pairing || !saved.pairing || !saved.pairing.sessionId || !savedSecret) return this.status();
    // Migrate still-valid legacy pairings without reviving expired credentials.
    if (saved.pairing.persistent !== true && !(saved.pairing.expiresAt > this.now())) return this.status();
    if (!this.WebSocket) return this.status();
    const revision = this.pairingRevision;
    const pairing = await this.buildPairing((saved.pairing.relayUrls || []).map(this.upgradeEndpoint), { ...saved.pairing, secret: savedSecret });
    const latestSecret = this.decodePairingSecret(this.configStore.read().remoteControl?.pairing);
    if (revision !== this.pairingRevision || latestSecret !== savedSecret) return this.status();
    this.pairing = pairing;
    if (saved.pairing.secret || !saved.pairing.persistent || saved.pairing.relayUrls?.some(url => this.upgradeEndpoint(url) !== url)) this.persist();
    this.updatePower();
    this.connectAll();
    this.ensureHeartbeat();
    this.emitStatus();
    return this.status();
  }

  stopPairing() {
    this.pairingRevision += 1;
    this.clearTimer("reconnectTimer");
    this.clearTimer("batchTimer");
    this.clearTimer("indexTimer");
    this.clearTimer("heartbeatTimer");
    this.closeSockets();
    this.pairing = null;
    this.updatePower({ wake: true });
    this.commandDetails.clear();
    this.mobileCount = 0;
    this.batch.clear();
    this.outbox = [];
    this.bufferBytes = 0;
    this.seq = 0;
    this.reconnectAttempt = 0;
    this.deviceSubs.clear();
    this.lightSettingsDevices.clear();
    this.pendingUi.clear();
    this.seenMessageIds.clear();
    this.lastError = "";
    this.lastSettledNotify = 0;
    this.persist();
    this.emitStatus();
    return this.status();
  }

  clearTimer(name) {
    if (this[name]) this.clearTimeout(this[name]);
    this[name] = null;
  }

  later(ms, callback) {
    const timer = this.setTimeout(callback, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    return timer;
  }

  closeSockets() {
    this.uploads?.cancel();
    for (const socket of this.sockets.values()) {
      try {
        if (typeof socket.close === "function") socket.close();
      } catch {
        // 忽略关闭时的二次异常
      }
    }
    this.sockets.clear();
    this.socketMeta.clear();
    this.refreshPresence();
  }

  connectAll() {
    if (!this.pairing || !this.WebSocket) return;
    for (const url of this.pairing.relayUrls) {
      if (!this.sockets.has(url)) this.connectOne(url);
    }
  }

  connectOne(url) {
    try {
      const socket = new this.WebSocket(url);
      this.sockets.set(url, socket);
      this.socketMeta.set(url, { lastRelaySeq: 0, alive: false, mobileCount: 0 });
      listen(socket, "open", () => this.onOpen(url, socket));
      listen(socket, "message", (event) => this.onSocketMessage(url, socket, socketData(event)).catch((error) => this.onError(error)));
      listen(socket, "close", () => this.onClose(url, socket));
      listen(socket, "error", (error) => this.onError(error));
    } catch (error) {
      this.sockets.delete(url);
      this.socketMeta.delete(url);
      this.onError(error);
      this.scheduleReconnect();
    }
  }

  onOpen(url, socket) {
    if (this.sockets.get(url) !== socket || !this.pairing) return;
    const meta = this.socketMeta.get(url);
    if (meta) meta.alive = true;
    this.lastError = "";
    this.reconnectAttempt = 0;
    // hello 对老中继完全兼容：老 join 校验只看 sessionId+role，多余字段直接忽略。
    this.sendTo(url, {
      type: "hello",
      sessionId: this.pairing.sessionId,
      role: "desktop",
      deviceId: "desktop",
      lastRelaySeq: this.socketMeta.get(url)?.lastRelaySeq || 0,
    });
    this.emitStatus();
  }

  onClose(url, socket) {
    if (this.sockets.get(url) !== socket) return;
    this.sockets.delete(url);
    this.socketMeta.delete(url);
    this.refreshPresence();
    this.emitStatus();
    this.scheduleReconnect();
  }

  onError(error) {
    this.lastError = messageOf(error);
    this.emitStatus();
  }

  /** 指数退避重连：抖动的移动网络下不再每 2 秒硬撞，恢复时又足够快。 */
  scheduleReconnect() {
    if (!this.pairing || this.reconnectTimer || this.expired()) return;
    const attempt = Math.min(this.reconnectAttempt, 5);
    const delay = Math.min(RECONNECT_BASE_MS * (2 ** attempt), RECONNECT_MAX_MS);
    this.reconnectAttempt = attempt + 1;
    this.reconnectTimer = this.later(delay, () => {
      this.reconnectTimer = null;
      this.connectAll();
    });
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer || !this.pairing) return;
    this.heartbeatTimer = this.setTimeout(() => {
      this.heartbeatTimer = null;
      if (!this.pairing) return;
      if (this.expired()) return this.stopPairing();
      if (!this.sockets.size) this.connectAll();
      for (const [url, socket] of [...this.sockets.entries()]) {
        if (!socketOpen(socket)) continue;
        const meta = this.socketMeta.get(url);
        if (meta && meta.alive === false) {
          // 上一轮心跳未收到 pong：判定半开僵尸连接，强制关闭并触发退避重连
          try { if (typeof socket.close === "function") socket.close(); } catch { /* ignore */ }
          this.onClose(url, socket);
          continue;
        }
        if (meta) meta.alive = false;
        this.sendTo(url, { type: "ping" });
      }
      this.ensureHeartbeat();
    }, HEARTBEAT_MS);
    if (this.heartbeatTimer && typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }

  refreshPresence() {
    const was = this.mobileCount > 0;
    this.mobileCount = [...this.socketMeta.values()].reduce((sum, meta) => sum + (meta.mobileCount || 0), 0);
    if (!this.mobileCount) {
      this.deviceSubs.clear();
      this.lightSettingsDevices.clear();
      this.uploads?.cancel();
    }
    this.emitStatus();
    return !was && this.mobileCount > 0;
  }

  setMobileCount(url, count) {
    const meta = this.socketMeta.get(url);
    if (!meta) return false;
    meta.mobileCount = Math.max(0, count);
    return this.refreshPresence();
  }

  sendTo(url, payload) {
    const socket = this.sockets.get(url);
    if (!socketOpen(socket)) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  broadcastPlain(payload) {
    let sent = 0;
    for (const url of this.sockets.keys()) {
      if (this.sendTo(url, payload)) sent += 1;
    }
    return sent;
  }

  async onMessage(data) {
    const entry = this.sockets.entries().next().value;
    if (!entry) return;
    return this.onSocketMessage(entry[0], entry[1], data);
  }

  async onSocketMessage(url, socket, data) {
    if (this.sockets.get(url) !== socket || !this.pairing) return;
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message.type === "ping") {
      this.sendTo(url, { type: "pong" });
      return;
    }
    if (message.type === "pong") {
      const meta = this.socketMeta.get(url);
      if (meta) meta.alive = true;
      return;
    }
    if (message.type === "peer" && message.role === "mobile") {
      // Current clients explicitly request an index after the encrypted
      // handshake. Only legacy active-session mirroring needs an eager push.
      if (this.setMobileCount(url, message.connected ? 1 : 0) && message.connected && !this.mountSession) await this.greetMobile();
      return;
    }
    if (message.type === "presence" && Array.isArray(message.devices)) {
      const phones = message.devices.filter((device) => device && device.role === "mobile");
      const meta = this.socketMeta.get(url);
      if (meta) meta.phones = new Set(phones.map(d => d.deviceId).filter(Boolean));
      if (this.setMobileCount(url, phones.length) && phones.length && !this.mountSession) await this.greetMobile();
      const links = [...this.socketMeta.values()];
      if (links.every(link => !link.mobileCount || link.phones?.size)) {
        for (const id of this.deviceSubs.keys()) {
          if (!links.some(link => link.phones?.has(id))) this.dropDevice(id);
        }
      }
      return;
    }
    if (message.type === "catchup" && Array.isArray(message.items)) {
      for (const item of message.items) {
        if (item && typeof item.relaySeq === "number") this.noteRelaySeq(url, item.relaySeq);
        if (item && item.data) await this.handleEnvelope(item.data);
      }
      return;
    }
    if (message.type === "resync_required") {
      await this.greetMobile();
      return;
    }
    if (message.type !== "data" || !this.pairing) return;
    if (typeof message.relaySeq === "number") this.noteRelaySeq(url, message.relaySeq);
    await this.handleEnvelope(message.data);
  }

  /** 恢复时只补发正在被手机查看的对话，不夹带桌面当前会话。 */
  async greetMobile() {
    try {
      await this.publishIndex();
      if (!this.mountSession) await this.sendSnapshot();
      else for (const file of this.watched()) await this.sendSessionSnapshot(file);
    } catch (error) {
      this.onError(error);
    }
  }

  /** 完全权限是全局设置，任一端修改后让所有正在查看的手机同步。 */
  refreshPhones() {
    if (this.pairing && this.mobileCount) this.greetMobile();
  }

  noteRelaySeq(url, relaySeq) {
    const meta = this.socketMeta.get(url);
    if (meta && relaySeq > meta.lastRelaySeq) meta.lastRelaySeq = relaySeq;
  }

  async handleEnvelope(envelope) {
    const pairing = this.pairing;
    if (!pairing) return;
    if (this.expired()) return this.stopPairing();
    try {
      const decrypted = await decryptPayload(pairing.key, envelope);
      if (this.pairing !== pairing) return;
      if (this.seenMessageIds.has(decrypted.id)) return;
      this.rememberMessage(decrypted.id);
      await this.handlePayload(decrypted.payload);
    } catch (error) {
      this.lastError = messageOf(error);
      this.emitStatus();
    }
  }

  rememberMessage(id) {
    this.seenMessageIds.add(id);
    if (this.seenMessageIds.size <= MAX_SEEN_MESSAGE_IDS) return;
    this.seenMessageIds.delete(this.seenMessageIds.values().next().value);
  }

  async deliver(payload) {
    const pairing = this.pairing;
    if (!pairing) return false;
    // Keep seq order even if encrypting a large image takes longer than a
    // subsequent text delta. Do not deliver to a later pairing.
    const sent = this.delivery.then(async () => {
      if (this.pairing !== pairing) return false;
      const envelope = await encryptPayload(pairing.key, payload, this.randomBytes);
      if (this.pairing !== pairing) return false;
      return this.broadcastPlain({ type: "data", data: envelope });
    });
    this.delivery = sent.catch(() => {});
    return sent;
  }

  async publish(payload) {
    if (!this.pairing) return 0;
    this.seq += 1;
    const versioned = { ...payload, seq: this.seq, epoch: this.epoch };
    const size = Buffer.byteLength(JSON.stringify(versioned));
    Object.defineProperty(versioned, "outboxBytes", { value: size });
    this.bufferBytes += size;
    this.outbox.push(versioned);
    while (this.outbox.length > OUTBOX_LIMIT || this.bufferBytes > OUTBOX_BYTES) {
      this.bufferBytes -= this.outbox.shift().outboxBytes;
    }
    await this.deliver(versioned);
    return versioned.seq;
  }

  // ---------------------------------------------------------------------------
  // 会话清单与订阅：手机看到的是整台机器的会话，而不是桌面当前那一个。
  // ---------------------------------------------------------------------------

  watched() {
    const files = new Set();
    for (const set of this.deviceSubs.values()) {
      for (const file of set) files.add(file);
    }
    return files;
  }

  isWatched(file) {
    if (!file) return false;
    for (const set of this.deviceSubs.values()) {
      if (set.has(file)) return true;
    }
    return false;
  }

  isActive(file) {
    if (!file) return false;
    if (typeof this.isActiveSession === "function") return !!this.isActiveSession(file);
    return false;
  }

  watchersOf(file) {
    if (!file) return [];
    const devices = [];
    for (const [id, set] of this.deviceSubs.entries()) {
      if (set.has(file)) devices.push(id);
    }
    return devices;
  }

  dropDevice(deviceId) {
    this.uploads?.cancel(deviceId);
    this.lightSettingsDevices.delete(deviceId);
    if (this.deviceSubs.delete(deviceId)) this.scheduleIndex();
  }

  activeFileFromChannels(channels) {
    const entry = (channels || []).find((channel) => channel && channel.active);
    return entry ? entry.file : "";
  }

  async buildIndex() {
    const navigation = safeNavigation(this.getNavigation ? await this.getNavigation() : null);
    const channels = this.channelStates() || [];
    this.sessionIndex.syncAttention(this.pendingUiByFile() || new Map());
    return this.sessionIndex.build({
      navigation,
      channels,
      activeFile: this.activeFileFromChannels(channels),
      subscriptions: [...this.watched()],
    });
  }

  async publishIndex() {
    if (!this.pairing) return 0;
    return this.publish({ type: "session_index", index: await this.buildIndex() });
  }

  scheduleIndex() {
    if (this.indexTimer || !this.pairing || !this.mobileCount) return;
    this.indexTimer = this.later(INDEX_WINDOW_MS, () => {
      this.indexTimer = null;
      if (!this.mobileCount) return;
      this.publishIndex().catch((error) => this.onError(error));
    });
  }

  sessionPending(file) {
    if (typeof this.getSessionPendingUi === "function" && file) return this.getSessionPendingUi(file) || [];
    this.syncPendingUi();
    return [...this.pendingUi.values()];
  }

  /** 挂载并下发某个会话的完整快照；桌面当前显示的会话不会因此改变。 */
  async sendSessionSnapshot(file) {
    if (!this.pairing || !file) return 0;
    let bundle = null;
    let error = "";
    try {
      if (typeof this.mountSession === "function") bundle = await this.mountSession(file);
      else if (typeof this.getSessionBundle === "function") bundle = await this.getSessionBundle(file);
      else if (this.isActive(file)) bundle = await this.getSnapshot();
    } catch (failure) {
      error = messageOf(failure);
    }
    return this.publish(this.snapshotPayload(file, bundle, error));
  }

  /** Serialize only the mobile view, including the same capabilities for new and existing sessions. */
  snapshotPayload(file, bundle, error = "") {
    return {
      type: "session_snapshot",
      file,
      bundle: remoteBundle(bundle, this.commandDetails.history(file, bundle?.cwd)),
      fileUploads: !!this.uploads,
      steerAttachments: true,
      composerTools: !!this.composerTools,
      planModeSupported: !!this.changeRemoteSetting,
      fullAccessSupported: !!this.setFullAccess,
      interactions: this.sessionPending(file),
      error,
    };
  }

  /** Register a validated session before the client receives its snapshot. */
  watch(deviceId, file) {
    const key = deviceId || "mobile";
    const set = new Set(this.deviceSubs.get(key));
    if (!set.has(file)) {
      while (set.size >= MAX_WATCHED_SESSIONS) set.delete(set.values().next().value);
      set.add(file);
    }
    this.deviceSubs.set(key, set);
    this.emitStatus();
  }

  async subscribe(deviceId, file) {
    if (!file) throw new TypeError("远程会话标识无效");
    await this.checkSession(file);
    this.watch(deviceId, file);
    await this.sendSessionSnapshot(file);
    this.scheduleIndex();
    return undefined;
  }

  unsubscribe(deviceId, file) {
    this.uploads?.cancel(deviceId || "mobile", file);
    const set = this.deviceSubs.get(deviceId || "mobile");
    if (!set) return undefined;
    if (file) set.delete(file);
    else set.clear();
    this.emitStatus();
    this.scheduleIndex();
    return undefined;
  }

  handleDeviceHello(payload) {
    const seen = this.deviceRegistry.seen({
      id: payload.deviceId,
      name: payload.name,
      platform: payload.platform,
    });
    if (!seen.ok) return this.publish({ type: "device_rejected", error: seen.error });
    if (!seen.revoked && this.pairing && !this.pairing.paired) {
      this.pairing.paired = true;
      this.persist();
    }
    this.emitStatus();
    if (seen.revoked) return this.publish({ type: "revoked", deviceId: payload.deviceId });
    if (payload.lightSettings === true && payload.deviceId) this.lightSettingsDevices.add(payload.deviceId);
    else if (payload.deviceId) this.lightSettingsDevices.delete(payload.deviceId);
    return this.publish({
      type: "device_ready",
      deviceId: payload.deviceId,
      screen: this.screenStatus(),
      hostName: this.hostName,
      protocol: 2,
      ...(payload.composer === true && this.prepareRemoteSession && { composer: { projects: this.getProjects(), ...this.composerDefaults() } }),
      device: seen.device,
    });
  }

  expired() {
    return this.pairing?.expiresAt != null && this.now() >= this.pairing.expiresAt;
  }

  /** 已撤销的手机拿不到任何数据，也发不出任何命令。 */
  deviceBlocked(payload) {
    const id = payload && payload.deviceId;
    if (!id) return false;
    if (!isDeviceId(id)) return true;
    const known = this.deviceRegistry.get(id);
    if (!known) {
      // 首次见到的设备已经持有配对密钥，登记即可；撤销才是拒绝的唯一理由。
      this.deviceRegistry.seen({ id, name: payload.name, platform: payload.platform });
      this.emitStatus();
      return false;
    }
    if (!known.revoked) {
      this.deviceRegistry.seen({ id });
      return false;
    }
    this.dropDevice(id);
    this.publish({ type: "revoked", deviceId: id }).catch(() => {});
    return true;
  }

  transmitEvent(file, event) {
    if (!this.pairing) return;
    const key = file || "";
    const list = this.batch.get(key) || [];
    appendMobileEvent(list, event);
    this.batch.set(key, list);
    if (this.batchTimer) return;
    this.batchTimer = this.later(BATCH_WINDOW_MS, () => {
      this.batchTimer = null;
      const groups = [...this.batch.entries()];
      this.batch.clear();
      for (const [groupFile, events] of groups) {
        if (!events.length) continue;
        this.publish({ type: "events", file: groupFile, events }).catch((error) => this.onError(error));
      }
    });
  }

  async sendSnapshot() {
    this.syncPendingUi();
    const [rawBundle, rawNavigation] = await Promise.all([this.getSnapshot(), this.getNavigation ? this.getNavigation() : null]);
    const bundle = remoteBundle(rawBundle, this.commandDetails.history(rawBundle?.state?.sessionFile, rawBundle?.cwd));
    const navigation = safeNavigation(rawNavigation);
    const interactions = [...this.pendingUi.values()];
    await this.publish({ type: "snapshot", bundle, navigation, interactions });
  }

  async handlePayload(payload) {
    if (!payload || typeof payload !== "object") return undefined;
    if (payload.type === "hello_device") return this.handleDeviceHello(payload);
    if (payload.type === "command" && payload.command?.type === "usage_summary")
      return this.handleUsageCommand(payload);
    if (payload.type === "command" && ["upload_start", "upload_chunk", "upload_cancel"].includes(payload.command?.type))
      return this.handleUpload(payload);
    if (payload.type === "command" && payload.command?.type === "composer_tools") {
      const { deviceId, file, localId } = payload;
      const pairing = this.pairing;
      const allowed = () => pairing && this.pairing === pairing && this.deviceRegistry.allowed(deviceId)
        && this.deviceSubs.get(deviceId)?.has(file);
      let response;
      try {
        if (!allowed() || !this.composerTools) throw new Error();
        const tools = await this.composerTools(file, false);
        if (!allowed()) return;
        response = { success: true, data: { tools: tools.map(({ id, name, kind, description }) => ({ id, name, kind, description })) } };
      } catch {
        response = { success: false, error: "无法读取插件与技能，请重新打开会话" };
      }
      if (this.pairing !== pairing) return;
      return this.deliver({ type: "command_result", ephemeral: true, deviceId,
        localId: String(localId || "").slice(0, 64), response });
    }
    if (payload.type === "command" && payload.command?.type === "command_details") {
      const { deviceId, file, localId, command } = payload;
      const allowed = this.deviceRegistry.allowed(deviceId) && this.deviceSubs.get(deviceId)?.has(file);
      let response;
      try {
        if (!allowed) throw new Error("请先在这台手机上打开会话");
        response = { success: true, data: this.commandDetails.read(file, command.refs) };
      } catch (error) {
        response = { success: false, error: messageOf(error) };
      }
      // Details are fetched on expansion only. Never replay them as chat history.
      return this.deliver({ type: "command_result", ephemeral: true, deviceId,
        localId: String(localId || "").slice(0, 64), response });
    }
    if (payload.type === "command" && ["screen_status", "set_screen_mode"].includes(payload.command?.type)) {
      return this.handleScreenCommand(payload);
    }
    if (this.deviceBlocked(payload)) return undefined;
    if (payload.type === "command" && payload.command?.type === "prepare_session")
      return this.prepareComposer(payload);
    if (payload.type === "request_snapshot") return this.sendSnapshot();
    if (payload.type === "request_index") return this.publishIndex();
    if (payload.type === "subscribe") return this.subscribeSafely(payload);
    if (payload.type === "unsubscribe") return this.unsubscribe(payload.deviceId, sessionFileOf(payload.file));
    if (payload.type === "resync" && Number.isFinite(payload.lastSeq)) return this.replay(payload.lastSeq);
    if (payload.type !== "command") return undefined;
    if (sessionFileOf(payload.file)) return this.handleSessionCommand(payload);
    this.syncPendingUi();
    const localId = typeof payload.localId === "string" ? payload.localId.slice(0, 64) : "";
    try {
      if (REMOTE_ACTIONS.has(payload.command && payload.command.type)) {
        return await this.handleRemoteAction(payload.command, localId);
      }
      const command = remoteCommand(payload.command, this.pendingUi);
      const response = await this.sendCommand(command);
      if (response && response.success && command.type === "extension_ui_response") {
        this.pendingUi.delete(command.id);
        this.scheduleIndex();
      }
      return await this.publish({ type: "command_result", localId, response });
    } catch (error) {
      return await this.publish({ type: "command_result", localId, response: { success: false, error: messageOf(error) } });
    }
  }

  /** Prepare a listed project without scanning history. Recheck pairing and project after the async launch. */
  async prepareComposer({ deviceId, command, localId }) {
    const pairing = this.pairing;
    const allowed = () => pairing && pairing === this.pairing && this.deviceRegistry.allowed(deviceId);
    if (!allowed()) return;
    // A new subscription, project choice or disconnect invalidates this pending page.
    const page = new Set(this.deviceSubs.get(deviceId));
    this.deviceSubs.set(deviceId, page);
    let response;
    try {
      const { cwd } = command;
      if (typeof cwd !== "string" || !cwd || !this.getProjects().includes(cwd))
        throw new Error("远程项目不在桌面项目列表中");
      const { file, backend, bundle } = await this.prepareRemoteSession(deviceId, cwd, command.interactive === true);
      if (!allowed() || this.deviceSubs.get(deviceId) !== page) return;
      if (!this.getProjects().includes(cwd)) throw new Error("项目已从电脑移除");
      const snapshot = this.snapshotPayload(file, bundle);
      this.watch(deviceId, file);
      response = { success: true, data: { file, cwd, backend, snapshot } };
    } catch (error) {
      response = { success: false, error: messageOf(error) };
    }
    if (!allowed()) return;
    return this.deliver({ type: "command_result", deviceId, ephemeral: true,
      localId: String(localId || "").slice(0, 64), response });
  }

  async handleUpload({ deviceId, file, command, localId }) {
    const pairing = this.pairing;
    const allowed = () => pairing && this.pairing === pairing && this.deviceRegistry.allowed(deviceId)
      && this.deviceSubs.get(deviceId)?.has(file);
    let response;
    try {
      if (!this.uploads || !allowed()) throw new Error("请先在手机上打开会话");
      let data;
      if (command.type === "upload_start") {
        await this.checkSession(file);
        if (!allowed()) throw new Error("会话已关闭");
        data = await this.uploads.begin(deviceId, file, command.files);
      } else if (command.type === "upload_chunk") {
        data = await this.uploads.write(deviceId, file, command);
      } else if (typeof command.uploadId === "string" && command.uploadId) {
        this.uploads.cancel(deviceId, file, command.uploadId);
      }
      response = { success: true, data };
    } catch (error) {
      response = { success: false, error: error.code ? "电脑无法保存附件，请检查存储空间" : messageOf(error) };
    }
    if (this.pairing !== pairing) return;
    return this.deliver({ type: "command_result", deviceId, ephemeral: true,
      localId: String(localId || "").slice(0, 64), response });
  }

  async subscribeSafely(payload) {
    try {
      return await this.subscribe(payload.deviceId, sessionFileOf(payload.file));
    } catch (error) {
      return this.publish({
        type: "session_snapshot",
        file: sessionFileOf(payload.file),
        bundle: null,
        interactions: [],
        error: messageOf(error),
      });
    }
  }

  /** 会话级命令：按会话文件定向到对应频道，不影响桌面当前会话。 */
  async handleSessionCommand(payload) {
    const file = sessionFileOf(payload.file);
    const pairing = this.pairing;
    const localId = typeof payload.localId === "string" ? payload.localId.slice(0, 64) : "";
    try {
      const session = await this.checkSession(file);
      if (this.pairing !== pairing) return;
      const pending = new Map(this.sessionPending(file).map((request) => [request.id, request]));
      const allowed = () => !!pairing && pairing === this.pairing && this.deviceRegistry.allowed(payload.deviceId) && this.deviceSubs.get(payload.deviceId)?.has(file);
      const withTool = payload.command?.type === "prompt_with_tool";
      const command = sessionCommand(withTool ? { ...payload.command, type: "prompt" } : payload.command, pending);
      if (withTool) {
        const id = payload.command.toolId;
        if (!allowed() || !this.composerTools || typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id))
          throw new Error("请在已配对设备上重新选择插件或技能");
        const tools = await this.composerTools(file, true);
        const tool = tools.find(entry => entry.id === id);
        if (!allowed() || !tool || this.sessionPending(file).length)
          throw new Error("插件、技能或会话状态已变化，请重新选择");
        if (typeof tool.input === "string") command.message = tool.input + " " + command.message;
        else command.composerInput = tool.input;
      }
      if (payload.command.uploadId != null) {
        if (!["prompt", "steer"].includes(command.type) || !this.uploads || !this.deviceRegistry.allowed(payload.deviceId)
            || !this.deviceSubs.get(payload.deviceId)?.has(file)) throw new Error("请在原会话发送附件");
        const files = await this.uploads.take(payload.deviceId, file, payload.command.uploadId);
        if (this.pairing !== pairing || !this.deviceSubs.get(payload.deviceId)?.has(file)) return;
        command.message += "\n\n" + files;
      }
      let response;
      const agent = ["agents_list", "agent_control"].includes(command.type);
      const setting = ["set_model", "set_thinking_level", "set_fast_mode", "set_plan_mode", "set_codex_permission", "set_acp_mode"].includes(command.type);
      if (withTool && !allowed()) return;
      const fullAccess = command.type === "set_full_access";
      if ((agent || setting || fullAccess) && !allowed()) throw new Error("请在已配对设备上打开目标会话");
      if (command.type === "set_fast_mode" && (!this.changeRemoteSetting
          || !this.deviceRegistry.allowed(payload.deviceId) || !this.deviceSubs.get(payload.deviceId)?.has(file)))
        throw new Error("请在已配对的手机上打开支持快速模式的会话");
      if (command.type === "history") {
        if (!this.readOlderPage) throw new Error("桌面端暂不支持加载更多历史消息");
        const page = await this.readOlderPage(file, command.cursor);
        response = { success: true, data: { messages: mobilePage(page.messages, session?.cwd, this.commandDetails.history(file, session?.cwd)), cursor: page.cursor, hasMore: page.hasMore } };
      } else if (agent) {
        response = { success: true, data: await this.coordinator.handle(file, session?.cwd, command, allowed) };
      } else if (fullAccess) {
        // 不要求会话空闲：任务运行时也必须能立即撤销。
        if (!this.setFullAccess) throw new Error("当前桌面版本不支持远程设置完全权限");
        this.setFullAccess(command.enabled, command.confirmed);
        response = { success: true, data: { fullAccess: command.enabled } };
        this.refreshPhones();
      } else if (setting && this.changeRemoteSetting) {
        const result = await this.changeRemoteSetting(file, command, allowed);
        const { bundle: changedBundle, ...clean } = result && typeof result === "object" ? result : {};
        response = clean;
        const nextFile = response?.success ? response.data?.file : "";
        if (allowed() && nextFile === file) {
          const settings = response.data?.settings;
          const watchers = this.watchersOf(file);
          const allLight = !!settings && watchers.length > 0 && watchers.every((id) => this.lightSettingsDevices.has(id));
          if (allLight) {
            if (watchers.some((id) => id !== payload.deviceId)) {
              await this.publish({ type: "session_settings", file, settings });
            }
          } else if (settings && this.lightSettingsDevices.has(payload.deviceId)) {
            await this.publish({ type: "command_result", file, localId, response });
            void this.sendSessionSnapshot(file).catch((error) => this.onError(error));
            return undefined;
          } else {
            await this.sendSessionSnapshot(file);
          }
        } else if (allowed() && nextFile && nextFile !== file) {
          if (changedBundle && this.lightSettingsDevices.has(payload.deviceId)) {
            this.watch(payload.deviceId, nextFile);
            response = {
              ...response,
              data: { ...response.data, snapshot: this.snapshotPayload(nextFile, changedBundle) },
            };
          }
          this.scheduleIndex();
        }
      } else {
        if (localId && (command.type === "prompt" || command.type === "steer")) command.__clientMessageId = localId;
        const result = await this.sendCommand({ ...command, __sessionFile: file });
        response = { success: !!result?.success, error: result?.error };
      }
      if (response && response.success && command.type === "extension_ui_response") {
        this.pendingUi.delete(command.id);
        this.scheduleIndex();
      }
      return await this.publish({ type: "command_result", file, localId, response });
    } catch (error) {
      return await this.publish({
        type: "command_result",
        file,
        localId,
        response: { success: false, error: messageOf(error) },
      });
    }
  }

  async replay(lastSeq) {
    const missed = this.outbox.filter((entry) => entry.seq > lastSeq);
    if (!missed.length || missed.length >= OUTBOX_LIMIT || missed[0].seq !== lastSeq + 1) return this.greetMobile();
    for (const entry of missed) {
      try {
        await this.deliver(entry);
      } catch (error) {
        this.onError(error);
        return this.greetMobile();
      }
    }
    return undefined;
  }

  async requireListedSession(file) {
    const session = this.listedSession ? await this.listedSession(file)
      : safeNavigation(await this.getNavigation()).sessions.find(item => item.file === file);
    if (!session?.cwd) throw new TypeError("远程会话不在桌面会话列表中");
    return session;
  }

  async checkSession(file) {
    const channel = this.channelStates().find(c => c.file === file && !c.dead);
    if (!this.getNavigation || this.isActive(file) || channel?.remoteDraft) return channel;
    return this.requireListedSession(file);
  }

  /** 由桌面会话池单独创建，不打断本地导航。旧客户端适配器仍可走原有接口。 */
  async createSession(cwd) {
    if (this.createRemoteSession) {
      const result = await this.createRemoteSession(cwd);
      this.scheduleIndex();
      return result;
    }
    if (typeof this.newSession !== "function") throw new TypeError("当前桌面版本不支持远程新建会话");
    if (cwd) await this.switchProject(cwd);
    const created = await this.newSession();
    if (created && created.cancelled) return { cancelled: true };
    const bundle = await this.getSnapshot();
    const file = sessionFileOf(bundle && bundle.state && bundle.state.sessionFile);
    return { file, cwd: sessionFileOf(bundle && bundle.cwd) || cwd };
  }

  async handleRemoteAction(input, localId = "") {
    const isEdit = input && input.type === "edit_message";
    const isRead = input && (input.type === "read_file" || input.type === "download_file");
    try {
      const [rawBundle, rawNavigation] = await Promise.all([
        isEdit ? this.getSnapshot() : null,
        isRead ? this.requireListedSession(input.file).then(session => ({ sessions: [session] })) : this.getNavigation(),
      ]);
      const bundle = isEdit ? remoteBundle(rawBundle) : null;
      const command = validateRemoteAction(input, safeNavigation(rawNavigation), bundle);
      let response;
      if (command.type === "switch_project") response = await this.switchProject(command.cwd);
      else if (command.type === "switch_session") response = await this.switchSession(command.file);
      else if (command.type === "new_session") response = await this.createSession(command.cwd);
      else if (command.type === "read_file") response = await this.readProjectFile(command);
      else if (command.type === "download_file") response = await this.readProjectFileChunk(command);
      else response = await this.editMessage(command);
      await this.publish({ type: "command_result", localId, response: { success: true, data: response } });
      if (command.type === "new_session" && this.createRemoteSession) return undefined;
      // 读文件不改变桌面状态，没必要顺带推一份快照回去。
      if (!isEdit && !isRead) return this.sendSnapshot();
      return undefined;
    } finally {
      if (isEdit) {
        try { await this.sendSnapshot(); } catch (error) { this.onError(error); }
      }
    }
  }

  notify(kind, file) {
    if (!this.pairing) return 0;
    // 人在电脑前时不打扰手机（对齐 Claude Code 的 presence 静音）。
    if (!this.screenModeEnabled() && this.muteWhenFocused && this.isDesktopFocused()) return 0;
    if (file && this.mobileCount) this.publish({ type: "phone_notice", kind, file }).catch(error => this.onError(error));
    // 明文信号只带类型不带内容：中继负责唤醒，内容仍走端到端加密。
    if (kind === "settled") {
      if (this.now() - this.lastSettledNotify < NOTIFY_SETTLED_MIN_MS) return 0;
      this.lastSettledNotify = this.now();
    }
    return this.broadcastPlain({ type: "notify", kind });
  }

  /** 所有频道的事件都进索引，只有手机正在查看的会话才推流。 */
  forwardChannelEvent({ sessionFile, cwd, event }) {
    if (!event || !this.pairing) return;
    if (event.type === "extension_ui_request" && !["confirm", "select", "input", "editor"].includes(event.method)) return;
    const file = sessionFileOf(sessionFile);
    const command = this.commandDetails.record(file, event, cwd);
    if (file && this.sessionIndex.ingest(file, event)) this.scheduleIndex();
    if (event.type === "extension_ui_request" && event.id) {
      if (this.isActive(file)) this.pendingUi.set(event.id, event);
      if (file) this.sessionIndex.entry(file).attention = true;
      this.scheduleIndex();
      this.notify("approval", file);
    }
    if (event.type === "extension_ui_resolved" && event.id) {
      this.pendingUi.delete(event.id);
      this.scheduleIndex();
    }
    if (event.type === "agent_settled") {
      this.scheduleIndex();
      if (!event.aborted) this.notify("settled", file);
    }
    if (!this.mobileCount) return;
    const mirror = !this.mountSession && this.isActive(file);
    const watching = this.isWatched(file);
    if (event.type === "session_start") {
      this.scheduleIndex();
      if (mirror) this.sendSnapshot().catch((error) => this.onError(error));
      else if (watching) this.sendSessionSnapshot(file).catch((error) => this.onError(error));
      return;
    }
    if (mirror || watching) {
      const view = mobileEvent(event, cwd, null, command);
      if (view) this.transmitEvent(file, view);
    }
  }

  syncPendingUi() {
    if (typeof this.getPendingUi !== "function") return;
    this.pendingUi.clear();
    for (const request of this.getPendingUi() || []) {
      if (request && request.id) this.pendingUi.set(request.id, request);
    }
  }

  shutdown() {
    // 退出只断线；只有用户主动关闭远程或撤销密钥才清除持久化配对。
    this.coordinator?.shutdown();
    this.pairingRevision += 1;
    for (const name of ["reconnectTimer", "batchTimer", "indexTimer", "heartbeatTimer"]) this.clearTimer(name);
    this.closeSockets();
    this.pairing = null;
    this.updatePower({ wake: true });
    this.commandDetails.clear();
    for (const event of this.powerEvents) this.power?.off(event, this.onPower);
  }
}

module.exports = {
  RemoteControlManager,
  normalizeEndpoint,
  remoteCommand,
  safeNavigation,
  sessionCommand,
  validateRemoteAction,
};
