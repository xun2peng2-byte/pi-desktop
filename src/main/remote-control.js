"use strict";

const { randomBytes } = require("node:crypto");
const QRCode = require("qrcode");
const {
  createPairingSecret,
  encodeBase64Url,
  encryptPayload,
  decryptPayload,
  importPairingKey,
} = require("./remote-crypto");

const PAIRING_TTL_MS = 60 * 60 * 1000;
const RECONNECT_DELAY_MS = 2000;
const SESSION_ID_BYTES = 18;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_SEEN_MESSAGE_IDS = 1024;
const REMOTE_ACTIONS = new Set(["switch_project", "switch_session", "edit_message"]);

function messageOf(error) {
  return String(error && error.message ? error.message : error || "未知错误");
}

function localhost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function normalizeEndpoint(value, kind) {
  const url = new URL(String(value || "").trim());
  const secure = kind === "relay" ? url.protocol === "wss:" : url.protocol === "https:";
  const local = localhost(url.hostname) && (url.protocol === "ws:" || url.protocol === "http:");
  if (!secure && !local) throw new TypeError(`${kind === "relay" ? "中继" : "手机页面"}必须使用 HTTPS/WSS`);
  url.hash = "";
  if (kind === "web" && !url.pathname.endsWith("/")) url.pathname += "/";
  return kind === "relay" ? url.toString().replace(/\/$/, "") : url.toString();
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
  return value && Object.hasOwn(value, "data") ? value.data : value;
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

function remoteBundle(bundle) {
  if (!bundle || typeof bundle !== "object") return null;
  const messages = Array.isArray(bundle.messages) ? bundle.messages.map((message) => {
    if (!message || message.role !== "user") return message;
    return { ...message, remoteSelector: { entryId: message.__historyEntryId || "", rawText: userText(message) } };
  }) : [];
  return { ...bundle, messages };
}

function safeNavigation(value) {
  const projects = Array.isArray(value && value.projects) ? value.projects.filter((cwd) => typeof cwd === "string") : [];
  const sessions = Array.isArray(value && value.sessions) ? value.sessions.map((session) => ({
    file: typeof session.file === "string" ? session.file : "",
    cwd: typeof session.cwd === "string" ? session.cwd : "",
    title: typeof session.title === "string" ? session.title : "",
    name: typeof session.name === "string" ? session.name : "",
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
  const text = typeof command.message === "string" ? command.message.trim() : "";
  if (!text || text.length > MAX_PROMPT_CHARS) throw new TypeError("编辑后的消息内容无效");
  const messages = Array.isArray(bundle && bundle.messages) ? bundle.messages : [];
  const source = messages.find((message) => {
    if (!message || message.role !== "user") return false;
    if (command.entryId) return message.__historyEntryId === command.entryId;
    return command.rawText && userText(message) === command.rawText;
  });
  if (!source) throw new TypeError("可编辑消息已不在当前会话中");
  return {
    type: command.type,
    selector: { entryId: source.__historyEntryId || "", rawText: userText(source) },
    message: text,
  };
}

class RemoteControlManager {
  constructor(options) {
    this.configStore = options.configStore;
    this.sendToRenderer = options.sendToRenderer;
    this.getSnapshot = options.getSnapshot;
    this.getNavigation = options.getNavigation;
    this.getPendingUi = options.getPendingUi;
    this.sendCommand = options.sendCommand;
    this.switchProject = options.switchProject;
    this.switchSession = options.switchSession;
    this.editMessage = options.editMessage;
    this.isActiveSession = options.isActiveSession;
    this.WebSocket = options.WebSocket || globalThis.WebSocket;
    this.randomBytes = options.randomBytes || randomBytes;
    this.qrcode = options.qrcode || QRCode;
    this.now = options.now || Date.now;
    this.setTimeout = options.setTimeout || setTimeout;
    this.clearTimeout = options.clearTimeout || clearTimeout;
    const stored = this.configStore.read().remoteControl || {};
    this.relayUrl = stored.relayUrl || options.defaultRelayUrl || "";
    this.webUrl = stored.webUrl || options.defaultWebUrl || "";
    this.pairing = null;
    this.socket = null;
    this.expiryTimer = null;
    this.reconnectTimer = null;
    this.mobileConnected = false;
    this.lastError = "";
    this.pendingUi = new Map();
    this.seenMessageIds = new Set();
  }

  registerIpc(ipcMain) {
    ipcMain.handle("remoteControl:status", () => ({ ok: true, ...this.status() }));
    ipcMain.handle("remoteControl:configure", async (_event, config) => this.result(() => this.configure(config)));
    ipcMain.handle("remoteControl:start", async () => this.result(() => this.startPairing()));
    ipcMain.handle("remoteControl:stop", () => ({ ok: true, ...this.stopPairing() }));
  }

  async result(action) {
    try {
      return { ok: true, ...(await action()) };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  status() {
    return {
      configured: !!(this.relayUrl && this.webUrl),
      active: !!this.pairing,
      relayUrl: this.relayUrl,
      webUrl: this.webUrl,
      pairUrl: this.pairing ? this.pairing.pairUrl : "",
      qrDataUrl: this.pairing ? this.pairing.qrDataUrl : "",
      expiresAt: this.pairing ? this.pairing.expiresAt : null,
      mobileConnected: this.mobileConnected,
      lastError: this.lastError,
    };
  }

  emitStatus() {
    this.sendToRenderer("remote-control:status", this.status());
  }

  configure(config) {
    const relayUrl = normalizeEndpoint(config && config.relayUrl, "relay");
    const webUrl = normalizeEndpoint(config && config.webUrl, "web");
    this.configStore.update((value) => { value.remoteControl = { relayUrl, webUrl }; });
    this.relayUrl = relayUrl;
    this.webUrl = webUrl;
    this.lastError = "";
    this.emitStatus();
    return this.status();
  }

  async startPairing() {
    const relayUrl = normalizeEndpoint(this.relayUrl, "relay");
    const webUrl = normalizeEndpoint(this.webUrl, "web");
    if (!this.WebSocket) throw new Error("当前运行时不支持 WebSocket");
    this.stopPairing();
    const sessionId = encodeBase64Url(this.randomBytes(SESSION_ID_BYTES));
    const secret = createPairingSecret(this.randomBytes);
    const token = encodeBase64Url(Buffer.from(JSON.stringify({ sessionId, secret, relayUrl })));
    const url = pairingUrl(webUrl, token);
    this.pairing = {
      sessionId,
      relayUrl,
      key: await importPairingKey(secret),
      pairUrl: url,
      qrDataUrl: await this.qrcode.toDataURL(url, {
        margin: 4,
        width: 320,
        color: { dark: "#000000ff", light: "#ffffffff" },
      }),
      expiresAt: this.now() + PAIRING_TTL_MS,
    };
    this.expiryTimer = this.setTimeout(() => this.stopPairing(), PAIRING_TTL_MS);
    if (this.expiryTimer && typeof this.expiryTimer.unref === "function") this.expiryTimer.unref();
    this.connect();
    this.emitStatus();
    return this.status();
  }

  stopPairing() {
    if (this.expiryTimer) this.clearTimeout(this.expiryTimer);
    if (this.reconnectTimer) this.clearTimeout(this.reconnectTimer);
    this.expiryTimer = null;
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && typeof socket.close === "function") socket.close();
    this.pairing = null;
    this.mobileConnected = false;
    this.pendingUi.clear();
    this.seenMessageIds.clear();
    this.lastError = "";
    this.emitStatus();
    return this.status();
  }

  connect() {
    if (!this.pairing || this.socket) return;
    try {
      const socket = new this.WebSocket(this.pairing.relayUrl);
      this.socket = socket;
      listen(socket, "open", () => this.onOpen(socket));
      listen(socket, "message", (event) => this.onMessage(socketData(event)).catch((error) => this.onError(error)));
      listen(socket, "close", () => this.onClose(socket));
      listen(socket, "error", (error) => this.onError(error));
    } catch (error) {
      this.onError(error);
      this.scheduleReconnect();
    }
  }

  onOpen(socket) {
    if (socket !== this.socket || !this.pairing) return;
    this.lastError = "";
    this.sendPlain({ type: "join", sessionId: this.pairing.sessionId, role: "desktop" });
    this.emitStatus();
  }

  onClose(socket) {
    if (socket !== this.socket) return;
    this.socket = null;
    this.mobileConnected = false;
    this.emitStatus();
    this.scheduleReconnect();
  }

  onError(error) {
    this.lastError = messageOf(error);
    this.emitStatus();
  }

  scheduleReconnect() {
    if (!this.pairing || this.reconnectTimer || this.now() >= this.pairing.expiresAt) return;
    this.reconnectTimer = this.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_DELAY_MS);
    if (this.reconnectTimer && typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  async onMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message.type === "peer" && message.role === "mobile") {
      this.mobileConnected = !!message.connected;
      this.emitStatus();
      if (this.mobileConnected) {
        try {
          await this.sendSnapshot();
        } catch (error) {
          this.onError(error);
        }
      }
      return;
    }
    if (message.type !== "data" || !this.pairing) return;
    try {
      const decrypted = await decryptPayload(this.pairing.key, message.data);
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

  sendPlain(payload) {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  async sendEncrypted(payload) {
    if (!this.pairing || !this.socket || this.socket.readyState !== 1) return false;
    return this.sendPlain({ type: "data", data: await encryptPayload(this.pairing.key, payload, this.randomBytes) });
  }

  transmit(payload) {
    this.sendEncrypted(payload).catch((error) => this.onError(error));
  }

  async sendSnapshot() {
    this.syncPendingUi();
    const [rawBundle, rawNavigation] = await Promise.all([this.getSnapshot(), this.getNavigation ? this.getNavigation() : null]);
    const bundle = remoteBundle(rawBundle);
    const navigation = safeNavigation(rawNavigation);
    const interactions = [...this.pendingUi.values()];
    await this.sendEncrypted({ type: "snapshot", bundle, navigation, interactions });
  }

  async handlePayload(payload) {
    if (payload.type === "request_snapshot") return this.sendSnapshot();
    if (payload.type !== "command") return undefined;
    this.syncPendingUi();
    try {
      if (REMOTE_ACTIONS.has(payload.command && payload.command.type)) return await this.handleRemoteAction(payload.command);
      const command = remoteCommand(payload.command, this.pendingUi);
      const response = await this.sendCommand(command);
      if (response && response.success && command.type === "extension_ui_response") this.pendingUi.delete(command.id);
      return this.sendEncrypted({ type: "command_result", response });
    } catch (error) {
      return this.sendEncrypted({ type: "command_result", response: { success: false, error: messageOf(error) } });
    }
  }

  async handleRemoteAction(input) {
    const isEdit = input && input.type === "edit_message";
    try {
      const [rawBundle, rawNavigation] = await Promise.all([this.getSnapshot(), this.getNavigation()]);
      const bundle = remoteBundle(rawBundle);
      const command = validateRemoteAction(input, safeNavigation(rawNavigation), bundle);
      let response;
      if (command.type === "switch_project") response = await this.switchProject(command.cwd);
      else if (command.type === "switch_session") response = await this.switchSession(command.file);
      else response = await this.editMessage(command);
      await this.sendEncrypted({ type: "command_result", response: { success: true, data: response } });
      if (!isEdit) return this.sendSnapshot();
    } finally {
      if (isEdit) {
        try { await this.sendSnapshot(); } catch (error) { this.onError(error); }
      }
    }
  }

  forwardChannelEvent({ sessionFile, event }) {
    if (!event || !this.pairing || !this.isActiveSession(sessionFile)) return;
    if (event.type === "extension_ui_request" && event.id) this.pendingUi.set(event.id, event);
    this.transmit({ type: "event", event });
    if (["session_start", "agent_start", "agent_settled"].includes(event.type)) {
      this.sendSnapshot().catch((error) => this.onError(error));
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
    this.stopPairing();
  }
}

module.exports = { RemoteControlManager, normalizeEndpoint, remoteCommand, safeNavigation, validateRemoteAction };
