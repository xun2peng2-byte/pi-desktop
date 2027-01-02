"use strict";

// Routes paired devices to desktop sessions and validates commands before forwarding them.

const { randomBytes } = require("node:crypto");
const {
  createPairingSecret,
  encodeBase64Url,
  encryptPayloadWithSize,
  decryptPayload,
  importPairingKey,
} = require("./remote-crypto");
const { RemoteSessionIndex, diffSessionIndex } = require("./remote-sessions");
const { RemoteDeviceRegistry, isDeviceId, normalizePreferences } = require("./remote-devices");
const { providerBackend } = require("./chat-kernels");
const { RemoteDisplay } = require("./remote-display");
const { readUsage } = require("./remote-usage");
const { RemoteUploads } = require("./remote-uploads");
const { CommandDetails } = require("./remote-debug");
const { errorText } = require("./error-text");
const { mobilePage, mobileEvent, mobileTurnPhase, publicModel, remoteBundle, remoteSettings, appendMobileEvent } = require("./remote-view");
const { isLocalLookup } = require("../renderer/tool-visibility");

// Only the fallback without secure storage has a time limit. Persisted pairings
// survive restart until the user explicitly stops or revokes them.
const SESSION_ONLY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const HEARTBEAT_MS = 20000;
const PONG_TIMEOUT_MS = 8000;
const RESUME_PROBE_MS = 2000;
// 事件合并窗口：首包通过 setImmediate 0ms 立即刷出，连续流式 delta 按 16ms 帧率窗口合并加密发送。
const BATCH_WINDOW_MS = 16;
// 会话清单合并窗口：状态切换快速推送，流式预览文本抖动合并防刷屏。
const INDEX_FAST_MS = 20;
const INDEX_WINDOW_MS = 250;
const BULK_BACKPRESSURE_BYTES = 256 * 1024;
const BULK_BACKPRESSURE_POLL_MS = 10;
const BULK_BACKPRESSURE_MAX_WAIT_MS = 2000;
const OUTBOX_LIVE = Symbol("inOutbox");
const SESSION_ID_BYTES = 18;
const MAX_USAGE_LOCAL_ID = 64;
const MAX_CLIENT_MSG_ID_CHARS = 128;
const MAX_PROMPT_IMAGES = 8;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_SEEN_MESSAGE_IDS = 1024;
// 断线续传窗口：保留最近 N 个已发布载荷，手机凭 lastSeq 补齐，超窗则全量快照。
const OUTBOX_LIMIT = 1000;
const OUTBOX_BYTES = 12 * 1024 * 1024;
// 短暂切屏断线期间保留近期关注会话的 outbox 缓冲窗口，避免回屏重连被迫回退全量快照。
const RECENT_WATCH_GRACE_MS = 90 * 1000;
const MAX_RECENT_WATCH_FILES = 32;
const THINKING_CAP_BYTES = 24 * 1024;
const PROTOCOL_VERSION = 3;
const NOTIFY_SETTLED_MIN_MS = 60 * 1000;
const EPOCH_BYTES = 8;
const MAX_WATCHED_SESSIONS = 8;
const MAX_PATH_CHARS = 1024;
const IMMEDIATE_EVENTS = new Set(["agent_start", "agent_settled", "extension_ui_request", "__rpc_exit__"]);
const REMOTE_ACTIONS = new Set(["switch_project", "switch_session", "new_session", "edit_message", "read_file", "download_file"]);
// 手机可以在任意会话上直接执行的命令，均按会话文件定向路由。
const SESSION_COMMANDS = new Set(["prompt", "steer", "abort", "extension_ui_response", "set_model", "set_thinking_level", "set_fast_mode", "set_plan_mode", "set_codex_permission", "set_acp_mode", "set_acp_swarm_mode", "set_full_access", "agents_list", "agent_control", "history"]);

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
  const pinned = Array.isArray(value && value.pinned) ? value.pinned.filter((file) => typeof file === "string" && file) : [];
  const archived = Array.isArray(value && value.archived) ? value.archived.filter((file) => typeof file === "string" && file) : [];
  const sessions = Array.isArray(value && value.sessions) ? value.sessions.map((session) => ({
    file: typeof session.file === "string" ? session.file : "",
    cwd: typeof session.cwd === "string" ? session.cwd : "",
    title: typeof session.title === "string" ? session.title : "",
    name: typeof session.name === "string" ? session.name : "",
    backend: typeof session.backend === "string" ? session.backend : "pi",
    mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
    ...(session.pinned === true ? { pinned: true } : {}),
    ...(session.archived === true ? { archived: true } : {}),
  })).filter((session) => session.file && session.cwd) : [];
  return { projects, sessions, pinned, archived };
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
    const preferred = normalizePreferences({ model: command.model, thinkingLevel: command.thinkingLevel });
    return { type: command.type, cwd, ...(preferred ? { preferred } : {}) };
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
    if (typeof command.clientMsgId === "string" && command.clientMsgId.trim() && command.clientMsgId.length <= MAX_CLIENT_MSG_ID_CHARS) {
      prompt.clientMsgId = command.clientMsgId.trim();
    }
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
  if (command.type === "set_acp_swarm_mode") {
    if (typeof command.enabled !== "boolean") throw new TypeError("蜂群模式参数无效");
    return { type: command.type, enabled: command.enabled };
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
    this.readInitialPage = options.readInitialPage || null;
    this.readSessionHeader = options.readSessionHeader || null;
    this.isSessionPooled = options.isSessionPooled || null;
    this.isPlanMode = options.isPlanMode || null;
    this.getKernels = options.getKernels || null;
    this.getAcpCache = options.getAcpCache || null;
    this.navCacheTtlMs = Number.isFinite(options.navCacheTtlMs) && options.navCacheTtlMs > 0 ? options.navCacheTtlMs : 0;
    this.recentWatchGraceMs = Number.isFinite(options.recentWatchGraceMs) && options.recentWatchGraceMs >= 0
      ? options.recentWatchGraceMs
      : RECENT_WATCH_GRACE_MS;
    this.navCache = null;
    this.navInflight = null;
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
    this.powerEvents = ["on-ac", "on-battery", "lock-screen", "unlock-screen"];
    this.onPower = () => { this.updatePower(); this.powerChanged(); };
    this.onResume = () => { this.onPower(); this.probeOnResume(); };
    for (const event of this.powerEvents) this.power?.on(event, this.onPower);
    this.power?.on("resume", this.onResume);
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
    this.customTimers = !!(options.setTimeout || options.clearTimeout);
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
    this.lastRelaySeqByUrl = new Map();
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.batchTimer = null;
    this.batchImmediate = false;
    this.lastBatchFlushAt = 0;
    this.deviceBatchTimer = null;
    this.deviceBatchImmediate = false;
    this.lastDeviceBatchFlushAt = 0;
    this.indexTimer = null;
    this.indexImmediate = false;
    this.heartbeatTimer = null;
    this.pongTimer = null;
    this.resumeProbeTimer = null;
    this.batch = new Map();
    this.deviceBatch = new Map();
    this.outbox = [];
    this.bufferBytes = 0;
    this.delivery = Promise.resolve();
    this.bulkDelivery = Promise.resolve();
    this.seq = 0;
    // 代际标记：桌面每起一次进程就换一个值。seq 是随进程从 0 重新数的，
    // 手机据此知道「对面换了一条新的流」，把自己的游标重置掉，
    // 否则重启后所有增量载荷都会因为 seq 比旧游标小而被静默丢弃。
    this.epoch = encodeBase64Url(this.randomBytes(EPOCH_BYTES));
    this.mobileCount = 0;
    this.lastError = "";
    this.lastSettledNotify = 0;
    this.lastScreenKey = "";
    this.lastPublishedIndex = null;
    this.indexRevision = 0;
    this.pendingUi = new Map();
    this.seenMessageIds = new Set();
    this.sessionIndex = new RemoteSessionIndex({ now: this.now });
    this.commandDetails = new CommandDetails(this.now);
    this.deviceRegistry = new RemoteDeviceRegistry({ configStore: this.configStore, now: this.now });
    this.deviceSubs = new Map();
    this.deviceCaps = new Map();
    this.lightSettingsDevices = new Set();
    this.turnState = new Map();
    this.backgroundMounts = new Map();
    this.eventTick = 0;
    this.unwatchedFileTick = new Map();
    this.deviceSyncedTick = new Map();
    this.deviceFileSyncedTick = new Map();
    this.recentWatchExpiry = new Map();
    this.recentWatchTimer = null;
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
      const screen = this.screenStatus();
      const key = JSON.stringify(screen);
      if (key === this.lastScreenKey) return;
      this.lastScreenKey = key;
      this.deliver({ type: "screen_state", screen }, { ephemeral: true }).catch(error => this.onError(error));
    }
  }

  /** 系统休眠唤醒后立即探测已有中继连接，半开连接在 2 秒内强制重连。 */
  probeOnResume() {
    if (!this.pairing || this.expired()) return;
    this.reconnectAttempt = 0;
    this.clearTimer("reconnectTimer");
    this.clearTimer("resumeProbeTimer");
    this.connectAll();
    const probing = [];
    for (const [url, socket] of this.sockets.entries()) {
      if (!socketOpen(socket)) continue;
      const meta = this.socketMeta.get(url);
      if (meta) meta.alive = false;
      this.sendTo(url, { type: "ping" });
      probing.push([url, socket]);
    }
    if (!probing.length) return;
    this.resumeProbeTimer = this.later(RESUME_PROBE_MS, () => {
      this.resumeProbeTimer = null;
      if (!this.pairing) return;
      for (const [url, socket] of probing) {
        if (this.sockets.get(url) !== socket) continue;
        const meta = this.socketMeta.get(url);
        if (meta && meta.alive === false) {
          try { if (typeof socket.close === "function") socket.close(); } catch { /* ignore */ }
          this.onClose(url, socket);
        }
      }
    });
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
      localId: String(localId || "").slice(0, MAX_USAGE_LOCAL_ID), response }, { bulk: true, toDeviceId: deviceId });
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
    this.deviceCaps.clear();
    this.lightSettingsDevices.clear();
    this.lastPublishedIndex = null;
    this.lastScreenKey = "";
    this.turnState.clear();
    this.backgroundMounts.clear();
    this.eventTick = 0;
    this.unwatchedFileTick.clear();
    this.deviceSyncedTick.clear();
    this.deviceFileSyncedTick.clear();
    this.clearTimer("recentWatchTimer");
    this.recentWatchExpiry.clear();
    this.deviceBatch.clear();
    this.lastRelaySeqByUrl.clear();
    this.navCache = null;
    this.navInflight = null;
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
    this.clearTimer("deviceBatchTimer");
    this.clearTimer("indexTimer");
    this.clearTimer("heartbeatTimer");
    this.clearTimer("pongTimer");
    this.clearTimer("resumeProbeTimer");
    this.pairing = null;
    this.closeSockets();
    this.clearTimer("recentWatchTimer");
    this.recentWatchExpiry.clear();
    this.updatePower({ wake: true });
    this.commandDetails.clear();
    this.mobileCount = 0;
    this.batch.clear();
    this.deviceBatch.clear();
    this.lastRelaySeqByUrl.clear();
    this.batchImmediate = false;
    this.deviceBatchImmediate = false;
    this.indexImmediate = false;
    this.outbox = [];
    this.bufferBytes = 0;
    this.seq = 0;
    this.reconnectAttempt = 0;
    this.deviceSubs.clear();
    this.deviceCaps.clear();
    this.lightSettingsDevices.clear();
    this.lastPublishedIndex = null;
    this.lastScreenKey = "";
    this.turnState.clear();
    this.backgroundMounts.clear();
    this.eventTick = 0;
    this.unwatchedFileTick.clear();
    this.deviceSyncedTick.clear();
    this.deviceFileSyncedTick.clear();
    this.recentWatchExpiry.clear();
    this.navCache = null;
    this.navInflight = null;
    this.pendingUi.clear();
    this.seenMessageIds.clear();
    this.lastError = "";
    this.lastSettledNotify = 0;
    this.persist();
    this.emitStatus();
    return this.status();
  }

  clearTimer(name) {
    const timer = this[name];
    if (!timer) return;
    if (timer.__immediate && typeof clearImmediate === "function") clearImmediate(timer.handle);
    else this.clearTimeout(timer);
    this[name] = null;
  }

  later(ms, callback) {
    const timer = this.setTimeout(callback, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    return timer;
  }

  laterImmediate(callback) {
    if (!this.customTimers && typeof setImmediate === "function") {
      // Do NOT call .unref() on setImmediate: libuv only forces a 0ms poll timeout
      // when immediate_ref_count > 0; unref'd immediates can stall in epoll/IOCP
      // until an unrelated timer or socket event wakes the loop!
      const handle = setImmediate(callback);
      return { __immediate: true, handle };
    }
    return this.later(0, callback);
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
      this.socketMeta.set(url, { lastRelaySeq: this.lastRelaySeqByUrl.get(url) || 0, alive: false, mobileCount: 0 });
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
      const probed = [];
      for (const [url, socket] of [...this.sockets.entries()]) {
        if (!socketOpen(socket)) continue;
        const meta = this.socketMeta.get(url);
        if (meta && meta.alive === false) {
          // 上一轮心跳未收到响应：判定半开僵尸连接，强制关闭并触发退避重连
          try { if (typeof socket.close === "function") socket.close(); } catch { /* ignore */ }
          this.onClose(url, socket);
          continue;
        }
        if (meta) meta.alive = false;
        this.sendTo(url, { type: "ping" });
        probed.push([url, socket]);
      }
      if (probed.length) {
        this.clearTimer("pongTimer");
        this.pongTimer = this.later(PONG_TIMEOUT_MS, () => {
          this.pongTimer = null;
          if (!this.pairing) return;
          for (const [url, socket] of probed) {
            if (this.sockets.get(url) !== socket) continue;
            const meta = this.socketMeta.get(url);
            if (meta && meta.alive === false) {
              try { if (typeof socket.close === "function") socket.close(); } catch { /* ignore */ }
              this.onClose(url, socket);
            }
          }
        });
      }
      this.ensureHeartbeat();
    }, HEARTBEAT_MS);
    if (this.heartbeatTimer && typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }

  refreshPresence() {
    const was = this.mobileCount > 0;
    this.mobileCount = [...this.socketMeta.values()].reduce((sum, meta) => sum + (meta.mobileCount || 0), 0);
    if (!this.mobileCount) {
      this.rememberRecentWatchesFromSubs();
      this.deviceSubs.clear();
      this.deviceCaps.clear();
      this.lightSettingsDevices.clear();
      this.lastScreenKey = "";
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

  sendRawTo(url, raw) {
    const socket = this.sockets.get(url);
    if (!socketOpen(socket)) return false;
    try {
      socket.send(raw);
      return true;
    } catch {
      return false;
    }
  }

  sendTo(url, payload) {
    return this.sendRawTo(url, JSON.stringify(payload));
  }

  targetUrlsFor({ onlyWithMobile = false, toDeviceId = "" } = {}) {
    const urls = [...this.sockets.keys()];
    if (toDeviceId && urls.length > 1) {
      const targeted = urls.filter((url) => this.socketMeta.get(url)?.phones?.has(toDeviceId));
      if (targeted.length) return targeted;
    }
    const filter = onlyWithMobile && this.mobileCount > 0 && urls.length > 1;
    return filter ? urls.filter((url) => this.socketMeta.get(url)?.mobileCount > 0) : urls;
  }

  broadcastPlain(payload, { onlyWithMobile = false, toDeviceId = "" } = {}) {
    const urls = this.targetUrlsFor({ onlyWithMobile, toDeviceId });
    if (!urls.length) return 0;
    const raw = JSON.stringify(payload);
    let sent = 0;
    for (const url of urls) {
      if (this.sendRawTo(url, raw)) sent += 1;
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
    const liveMeta = this.socketMeta.get(url);
    if (liveMeta) liveMeta.alive = true;
    if (message.type === "ping") {
      this.sendTo(url, { type: "pong" });
      return;
    }
    if (message.type === "pong") {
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
    const prev = this.lastRelaySeqByUrl.get(url) || 0;
    if (relaySeq > prev) this.lastRelaySeqByUrl.set(url, relaySeq);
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

  capabilitiesOf(deviceId) {
    return deviceId ? (this.deviceCaps.get(deviceId) || null) : null;
  }

  activeDeviceIds() {
    const ids = new Set();
    for (const meta of this.socketMeta.values()) {
      if (meta?.phones) for (const id of meta.phones) ids.add(id);
    }
    for (const id of this.deviceSubs.keys()) ids.add(id);
    if (!ids.size) {
      for (const id of this.deviceCaps.keys()) ids.add(id);
    }
    return [...ids];
  }

  allConnectedDevicesSupport(flag, expected = true) {
    if (!this.deviceCaps.size) return false;
    const ids = this.activeDeviceIds();
    if (!ids.length) return false;
    return ids.every((id) => this.deviceCaps.get(id)?.[flag] === expected);
  }

  canCompress(toDeviceId, payload) {
    if (!payload || ["device_rejected", "revoked"].includes(payload.type)) return false;
    if (toDeviceId) return this.deviceCaps.get(toDeviceId)?.compress === "deflate";
    return this.allConnectedDevicesSupport("compress", "deflate");
  }

  async waitForBulkDrain(toDeviceId, pairing) {
    const deadline = this.now() + BULK_BACKPRESSURE_MAX_WAIT_MS;
    while (this.pairing === pairing && this.now() < deadline) {
      const urls = this.targetUrlsFor({ onlyWithMobile: true, toDeviceId });
      const congested = urls.some((url) => {
        const socket = this.sockets.get(url);
        return socketOpen(socket) && typeof socket.bufferedAmount === "number" && socket.bufferedAmount > BULK_BACKPRESSURE_BYTES;
      });
      if (!congested) return;
      await new Promise((resolve) => this.setTimeout(resolve, BULK_BACKPRESSURE_POLL_MS));
    }
  }

  async deliver(payload, options = null) {
    const pairing = this.pairing;
    if (!pairing) return false;
    const toDeviceId = options?.toDeviceId || (payload.ephemeral && payload.deviceId ? payload.deviceId : "");
    const ephemeral = options?.ephemeral === true || payload.ephemeral === true || options?.bulk === true;
    const compress = options?.compress ?? this.canCompress(toDeviceId, payload);
    const bulk = options?.bulk === true;
    // Keep seq order on the main lane while isolating large ephemeral file transfers on the bulk lane.
    const lane = bulk ? "bulkDelivery" : "delivery";
    const sent = this[lane].then(async () => {
      if (this.pairing !== pairing) return false;
      const { envelope, plainBytes } = await encryptPayloadWithSize(pairing.key, payload, this.randomBytes, { compress });
      if (typeof options?.onSize === "function") options.onSize(plainBytes);
      if (this.pairing !== pairing) return false;
      if (bulk) await this.waitForBulkDrain(toDeviceId, pairing);
      if (this.pairing !== pairing) return false;
      return this.broadcastPlain({
        type: "data",
        data: envelope,
        ...(toDeviceId ? { toDeviceId } : {}),
        ...(ephemeral ? { ephemeral: true } : {}),
      }, { onlyWithMobile: true, toDeviceId });
    });
    this[lane] = sent.catch(() => {});
    return sent;
  }

  trimOutbox() {
    while (this.outbox.length > OUTBOX_LIMIT || this.bufferBytes > OUTBOX_BYTES) {
      const removed = this.outbox.shift();
      if (removed) removed[OUTBOX_LIVE] = false;
      this.bufferBytes -= (removed && removed.outboxBytes) || 0;
    }
  }

  async publish(payload, options = null) {
    if (!this.pairing) return 0;
    this.seq += 1;
    const versioned = { ...payload, seq: this.seq, epoch: this.epoch };
    let trackedBytes = 0;
    Object.defineProperty(versioned, "outboxBytes", {
      get: () => trackedBytes,
      set: (value) => { trackedBytes = value; },
    });
    versioned[OUTBOX_LIVE] = true;
    this.outbox.push(versioned);
    this.trimOutbox();
    if (options?.bufferOnly) {
      const bytes = Buffer.byteLength(JSON.stringify(versioned), "utf8");
      if (versioned[OUTBOX_LIVE]) {
        versioned.outboxBytes = bytes;
        this.bufferBytes += bytes;
        this.trimOutbox();
      }
      return versioned.seq;
    }
    await this.deliver(versioned, {
      ...options,
      onSize: (bytes) => {
        if (!versioned[OUTBOX_LIVE]) return;
        versioned.outboxBytes = bytes;
        this.bufferBytes += bytes;
        this.trimOutbox();
      },
    });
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

  pruneRecentWatches() {
    this.clearTimer("recentWatchTimer");
    if (!this.recentWatchExpiry.size) return;
    const current = this.now();
    let nextExpiry = Infinity;
    for (const [file, entry] of [...this.recentWatchExpiry.entries()]) {
      if (!entry || current >= entry.expiresAt) this.recentWatchExpiry.delete(file);
      else if (entry.expiresAt < nextExpiry) nextExpiry = entry.expiresAt;
    }
    if (Number.isFinite(nextExpiry) && this.pairing) {
      const delay = Math.max(1, nextExpiry - current);
      this.recentWatchTimer = this.later(delay, () => this.pruneRecentWatches());
    }
  }

  rememberRecentWatch(file, caps = null) {
    if (!file || !this.pairing || this.recentWatchGraceMs <= 0) return;
    const current = this.now();
    for (const [key, entry] of [...this.recentWatchExpiry.entries()]) {
      if (!entry || current >= entry.expiresAt) this.recentWatchExpiry.delete(key);
    }
    const existing = this.recentWatchExpiry.get(file);
    this.recentWatchExpiry.delete(file);
    this.recentWatchExpiry.set(file, {
      expiresAt: current + this.recentWatchGraceMs,
      turnPhase: caps ? caps.turnPhase === true : existing?.turnPhase === true,
      lightEvents: caps ? caps.lightEvents === true : existing?.lightEvents === true,
    });
    while (this.recentWatchExpiry.size > MAX_RECENT_WATCH_FILES) {
      this.recentWatchExpiry.delete(this.recentWatchExpiry.keys().next().value);
    }
    if (!this.recentWatchTimer) {
      const first = this.recentWatchExpiry.values().next().value;
      if (first) {
        this.recentWatchTimer = this.later(Math.max(1, first.expiresAt - current), () => this.pruneRecentWatches());
      }
    }
  }

  rememberRecentWatchesFromSubs(deviceId = "") {
    if (this.recentWatchGraceMs <= 0) return;
    if (deviceId) {
      const set = this.deviceSubs.get(deviceId);
      if (!set || !set.size) return;
      const caps = this.deviceCaps.get(deviceId) || null;
      for (const file of set) this.rememberRecentWatch(file, caps);
      return;
    }
    for (const [id, set] of this.deviceSubs.entries()) {
      const caps = this.deviceCaps.get(id) || null;
      for (const file of set) this.rememberRecentWatch(file, caps);
    }
  }

  isRecentlyWatched(file) {
    if (!file) return false;
    const entry = this.recentWatchExpiry.get(file);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.recentWatchExpiry.delete(file);
      return false;
    }
    return true;
  }

  dropDevice(deviceId) {
    this.rememberRecentWatchesFromSubs(deviceId);
    this.uploads?.cancel(deviceId);
    this.deviceCaps.delete(deviceId);
    this.lightSettingsDevices.delete(deviceId);
    this.deviceBatch.delete(deviceId);
    for (const state of this.turnState.values()) {
      state?.deltaWatchers?.delete(deviceId);
    }
    if (this.deviceSubs.delete(deviceId)) this.scheduleIndex();
  }

  markDeviceSynced(deviceId, file = "") {
    if (!deviceId) return;
    this.deviceSyncedTick.set(deviceId, this.eventTick);
    if (file) {
      let byFile = this.deviceFileSyncedTick.get(deviceId);
      if (!byFile) {
        byFile = new Map();
        this.deviceFileSyncedTick.set(deviceId, byFile);
      }
      byFile.set(file, this.eventTick);
    }
  }

  getDeviceSyncedTick(deviceId, file = "") {
    if (!deviceId) return 0;
    if (file) {
      const byFile = this.deviceFileSyncedTick.get(deviceId);
      if (byFile) return byFile.get(file) || 0;
    }
    return this.deviceSyncedTick.get(deviceId) || 0;
  }

  invalidateTurnDelta(file) {
    if (!file) return;
    const state = this.turnState.get(file);
    if (!state) return;
    state.snapshotInvalidated = true;
    state.deltaWatchers?.clear();
  }

  notifySessionsChanged({ deletedFiles = [] } = {}) {
    this.invalidateNavCache();
    for (const file of deletedFiles) {
      if (typeof file === "string" && file) {
        this.sessionIndex.forget(file);
        this.unwatchedFileTick.delete(file);
        this.recentWatchExpiry.delete(file);
        this.turnState.delete(file);
        for (const [deviceId, set] of this.deviceSubs.entries()) {
          if (set.delete(file)) this.uploads?.cancel(deviceId, file);
        }
      }
    }
    this.scheduleIndex();
  }

  activeFileFromChannels(channels) {
    const entry = (channels || []).find((channel) => channel && channel.active);
    return entry ? entry.file : "";
  }

  invalidateNavCache() {
    this.navCache = null;
  }

  patchNavCache(file, { title, backend } = {}) {
    if (!file || !this.navCache?.value?.sessions) return false;
    const item = this.navCache.value.sessions.find((s) => s.file === file);
    if (!item) return false;
    if (typeof title === "string" && title.trim()) {
      item.name = title.trim();
      item.title = title.trim();
    }
    if (typeof backend === "string" && backend) item.backend = backend;
    return true;
  }

  async readNavigation({ force = false } = {}) {
    if (!this.getNavigation) return safeNavigation(null);
    if (!force && this.navCacheTtlMs > 0 && this.navCache && (this.now() - this.navCache.at) < this.navCacheTtlMs) {
      return this.navCache.value;
    }
    if (!force && this.navInflight) return this.navInflight;
    const task = Promise.resolve()
      .then(() => this.getNavigation())
      .then((raw) => {
        const value = safeNavigation(raw);
        if (this.navCacheTtlMs > 0) this.navCache = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        if (this.navInflight === task) this.navInflight = null;
      });
    this.navInflight = task;
    return task;
  }

  async buildIndexWithDiff({ forceNav = false } = {}) {
    const navigation = await this.readNavigation({ force: forceNav });
    const channels = this.channelStates() || [];
    this.sessionIndex.syncAttention(this.pendingUiByFile() || new Map());
    const built = this.sessionIndex.build({
      navigation,
      channels,
      activeFile: this.activeFileFromChannels(channels),
      subscriptions: [...this.watched()],
    });
    const diff = diffSessionIndex(this.lastPublishedIndex, built);
    if (!this.lastPublishedIndex || diff.changed) {
      built.revision = this.indexRevision + 1;
    } else {
      built.revision = this.indexRevision;
    }
    return { index: built, diff };
  }

  async buildIndex({ forceNav = false } = {}) {
    return (await this.buildIndexWithDiff({ forceNav })).index;
  }

  async publishIndex({ full = true, forceNav = false, clientRevision = null, deviceId = "" } = {}) {
    if (!this.pairing) return 0;
    const { index, diff } = await this.buildIndexWithDiff({ forceNav });
    if (!this.lastPublishedIndex || diff.changed) {
      this.indexRevision += 1;
      index.revision = this.indexRevision;
      if (diff.delta) diff.delta.revision = this.indexRevision;
    } else {
      index.revision = this.indexRevision;
    }
    if (full && Number.isSafeInteger(clientRevision) && this.lastPublishedIndex && !diff.changed
        && clientRevision === index.revision && deviceId && this.capabilitiesOf(deviceId)?.deltaIndex) {
      await this.deliver({
        type: "session_index_unchanged",
        ephemeral: true,
        revision: index.revision,
        deviceId,
      }, { toDeviceId: deviceId, ephemeral: true });
      return 0;
    }
    if (!full && this.lastPublishedIndex && !diff.changed) return 0;
    this.lastPublishedIndex = index;
    if (!full && diff.delta && this.allConnectedDevicesSupport("deltaIndex", true)) {
      return this.publish({ type: "session_index_delta", ...diff.delta });
    }
    if (full && deviceId) {
      await this.deliver({
        type: "session_index",
        index,
        ephemeral: true,
        deviceId,
        epoch: this.epoch,
      }, { toDeviceId: deviceId, ephemeral: true });
      return 0;
    }
    return this.publish({ type: "session_index", index }, { ephemeral: true });
  }

  scheduleIndex({ immediate = false } = {}) {
    if (!this.pairing || !this.mobileCount) return;
    if (this.indexTimer) {
      if (immediate && !this.indexImmediate) {
        this.clearTimer("indexTimer");
      } else {
        return;
      }
    }
    this.indexImmediate = immediate;
    this.indexTimer = this.later(immediate ? INDEX_FAST_MS : INDEX_WINDOW_MS, () => {
      this.indexTimer = null;
      this.indexImmediate = false;
      if (!this.mobileCount) return;
      this.publishIndex({ full: false, forceNav: false }).catch((error) => this.onError(error));
    });
  }

  sessionPending(file) {
    if (typeof this.getSessionPendingUi === "function" && file) return this.getSessionPendingUi(file) || [];
    this.syncPendingUi();
    return [...this.pendingUi.values()];
  }

  /** 挂载并下发某个会话的完整快照；桌面当前显示的会话不会因此改变。 */
  async sendSessionSnapshot(file, options = null) {
    if (!this.pairing || !file) return 0;
    this.invalidateTurnDelta(file);
    let bundle = null;
    let error = "";
    try {
      if (typeof this.mountSession === "function") bundle = await this.mountSession(file);
      else if (typeof this.getSessionBundle === "function") bundle = await this.getSessionBundle(file);
      else if (this.isActive(file)) bundle = await this.getSnapshot();
    } catch (failure) {
      error = messageOf(failure);
    }
    const payload = this.snapshotPayload(file, bundle, error, options);
    const toDeviceId = options?.deviceId || "";
    if (toDeviceId) {
      await this.deliver({
        ...payload,
        deviceId: toDeviceId,
        ephemeral: true,
        epoch: this.epoch,
        headSeq: this.seq,
      }, { toDeviceId, ephemeral: true });
      return 0;
    }
    return this.publish(payload);
  }

  /** Serialize only the mobile view, including the same capabilities for new and existing sessions. */
  snapshotPayload(file, bundle, error = "", options = null) {
    const view = remoteBundle(bundle, this.commandDetails.history(file, bundle?.cwd), options);
    const swarmModeSupported = !!this.changeRemoteSetting && view?.state?.backend === "antigravity-acp";
    return {
      type: "session_snapshot",
      file,
      bundle: view,
      fileUploads: !!this.uploads,
      steerAttachments: true,
      composerTools: !!this.composerTools,
      planModeSupported: !!this.changeRemoteSetting,
      swarmModeSupported,
      fullAccessSupported: !!this.setFullAccess,
      interactions: this.sessionPending(file),
      error,
    };
  }

  /** 两阶段会话打开：先直接读本地 JSONL 立即下发预览快照，后台再挂载 ACP 并补发 session_ready。 */
  async sendFastPreviewAndMount(file, listed, caps, deviceId = "") {
    const pairing = this.pairing;
    if (!pairing || !file) return 0;
    let page = null;
    let header = null;
    try {
      [page, header] = await Promise.all([
        this.readInitialPage(file),
        typeof this.readSessionHeader === "function" ? this.readSessionHeader(file).catch(() => null) : Promise.resolve(null),
      ]);
    } catch {
      return this.sendSessionSnapshot(file, { omitSelector: !!caps?.lightEvents, deviceId });
    }
    if (!page || this.pairing !== pairing) {
      return this.sendSessionSnapshot(file, { omitSelector: !!caps?.lightEvents, deviceId });
    }
    const cwd = header?.cwd || listed?.cwd || "";
    const backend = header?.backend || listed?.backend || "pi";
    const defaults = typeof this.composerDefaults === "function" ? (this.composerDefaults() || {}) : {};
    const acpCache = typeof this.getAcpCache === "function" ? this.getAcpCache() : null;
    const acpModes = defaults.acpModes || (Array.isArray(acpCache?.modes) ? acpCache.modes : undefined);
    const previewModel = defaults.model && (!defaults.model.provider || providerBackend(defaults.model.provider) === backend)
      ? defaults.model
      : null;
    const planMode = typeof this.isPlanMode === "function" ? !!this.isPlanMode(file) : false;
    const previewStreaming = this.channelStates().some((c) => c.file === file && !c.dead && c.busy);
    const previewBundle = {
      cwd,
      state: {
        sessionFile: file,
        sessionName: listed?.name || listed?.title || "",
        backend,
        model: previewModel,
        isStreaming: previewStreaming,
        planMode,
        thinkingLevel: previewModel ? (defaults.effort || "off") : "off",
        ...(backend === "antigravity-acp" ? {
          acpMode: defaults.acpMode,
          acpModes,
          swarmMode: header?.swarmMode === true || header?.lastSwarmMode === true,
          swarmModeSupported: true,
        } : {}),
      },
      history: {
        revision: page.revision,
        cursor: page.cursor,
        hasMore: page.hasMore,
        total: page.total,
        remaining: page.remaining,
        partialStart: page.partialStart,
        partialEnd: page.partialEnd,
      },
      models: defaults.models || [],
      providerNames: {},
      thinkingLevels: defaults.thinkingLevels || defaults.levels || [],
      messages: page.messages || [],
    };
    const omitSelector = !!(caps?.lightEvents) || backend !== "pi";
    this.invalidateTurnDelta(file);
    const previewPayload = {
      ...this.snapshotPayload(file, previewBundle, "", { omitSelector }),
      preview: true,
      ephemeral: true,
      ...(deviceId ? { deviceId } : {}),
      epoch: this.epoch,
      headSeq: this.seq,
    };
    await this.deliver(previewPayload, { toDeviceId: deviceId, ephemeral: true });
    let mount = this.backgroundMounts.get(file);
    if (!mount) {
      mount = Promise.resolve().then(() => this.mountSession(file)).finally(() => {
        if (this.backgroundMounts.get(file) === mount) this.backgroundMounts.delete(file);
      });
      this.backgroundMounts.set(file, mount);
    }
    mount.then(async (bundle) => {
      if (this.pairing !== pairing || !this.isWatched(file) || !bundle) return;
      const watchers = this.watchersOf(file);
      const targetDevice = watchers.length === 1 ? watchers[0] : "";
      const streamingNow = bundle.state?.isStreaming === true || !!bundle.liveTurn;
      if (streamingNow) {
        // 挂载期间会话已开始流式输出：回退下发完整快照（携带 liveTurn 与最新消息），避免手机卡在空闲态。
        this.invalidateTurnDelta(file);
        const fullPayload = this.snapshotPayload(file, bundle, "", { omitSelector });
        if (targetDevice) {
          await this.deliver({ ...fullPayload, deviceId: targetDevice, ephemeral: true, epoch: this.epoch, headSeq: this.seq }, { toDeviceId: targetDevice, ephemeral: true });
        } else {
          await this.publish(fullPayload);
        }
        return;
      }
      const models = Array.isArray(bundle.models) ? bundle.models.map(publicModel).filter(Boolean) : null;
      const providerNames = bundle.providerNames || null;
      const effectiveBackend = bundle.state?.backend || backend;
      const readyPayload = {
        type: "session_ready",
        file,
        isStreaming: false,
        settings: remoteSettings(bundle.state, bundle.thinkingLevels),
        capabilities: {
          forkSupported: effectiveBackend === "pi",
          swarmModeSupported: !!this.changeRemoteSetting && effectiveBackend === "antigravity-acp",
        },
        interactions: this.sessionPending(file),
        ...(models ? { models } : {}),
        ...(providerNames ? { providerNames } : {}),
      };
      if (targetDevice) {
        await this.deliver({ ...readyPayload, deviceId: targetDevice, ephemeral: true, epoch: this.epoch }, { toDeviceId: targetDevice, ephemeral: true });
      } else {
        await this.publish(readyPayload);
      }
    }, (error) => {
      if (this.pairing !== pairing || !this.isWatched(file)) return;
      const watchers = this.watchersOf(file);
      const targetDevice = watchers.length === 1 ? watchers[0] : "";
      this.publish({ type: "session_ready", file, error: messageOf(error) }, targetDevice ? { toDeviceId: targetDevice } : null)
        .catch((err) => this.onError(err));
    });
    return undefined;
  }

  /** Register a validated session before the client receives its snapshot. */
  watch(deviceId, file) {
    const key = deviceId || "mobile";
    const set = new Set(this.deviceSubs.get(key));
    if (!set.has(file)) {
      while (set.size >= MAX_WATCHED_SESSIONS) set.delete(set.values().next().value);
      set.add(file);
    }
    this.recentWatchExpiry.delete(file);
    this.deviceSubs.set(key, set);
    this.emitStatus();
  }

  async subscribe(deviceId, file, { skipIndex = false } = {}) {
    if (!file) throw new TypeError("远程会话标识无效");
    const listed = await this.checkSession(file);
    this.watch(deviceId, file);
    const caps = this.capabilitiesOf(deviceId);
    const pooled = typeof this.isSessionPooled === "function"
      ? this.isSessionPooled(file)
      : this.channelStates().some((c) => c.file === file && !c.dead);
    if (caps?.fastPreview && !pooled && typeof this.readInitialPage === "function" && typeof this.mountSession === "function") {
      await this.sendFastPreviewAndMount(file, listed, caps, deviceId || "");
    } else {
      await this.sendSessionSnapshot(file, {
        ...(caps?.lightEvents ? { omitSelector: true } : {}),
        ...(deviceId ? { deviceId } : {}),
      });
    }
    this.markDeviceSynced(deviceId, file);
    if (!skipIndex) this.scheduleIndex({ immediate: true });
    return undefined;
  }

  unsubscribe(deviceId, file, { skipIndex = false } = {}) {
    this.uploads?.cancel(deviceId || "mobile", file);
    const set = this.deviceSubs.get(deviceId || "mobile");
    if (!set) return undefined;
    if (file) set.delete(file);
    else set.clear();
    this.emitStatus();
    if (!skipIndex) this.scheduleIndex({ immediate: true });
    return undefined;
  }

  async switchWatch(payload) {
    const fromFile = sessionFileOf(payload.fromFile);
    const toFile = sessionFileOf(payload.toFile);
    if (fromFile && fromFile !== toFile) this.unsubscribe(payload.deviceId, fromFile, { skipIndex: true });
    if (toFile) return this.subscribeSafely({ deviceId: payload.deviceId, file: toFile });
    this.markDeviceSynced(payload.deviceId);
    this.scheduleIndex({ immediate: true });
    return undefined;
  }

  serverCapabilities() {
    return {
      fastPreview: !!(this.readInitialPage && this.mountSession),
      deltaIndex: true,
      turnPhase: true,
      lightEvents: true,
      resync: true,
      switchWatch: true,
      streamThinking: true,
      compress: "deflate",
    };
  }

  resolvedDevicePreferences(deviceId, hint = null) {
    const saved = deviceId ? this.deviceRegistry.getPreferences(deviceId) : null;
    const parsedHint = normalizePreferences(hint);
    if (!saved && !parsedHint) return null;
    return normalizePreferences({
      model: parsedHint?.model || saved?.model || null,
      thinkingLevel: parsedHint?.thinkingLevel || saved?.thinkingLevel || "",
    });
  }

  applyComposerPreference(defaults, preferred) {
    if (!defaults || !preferred) return defaults;
    const models = Array.isArray(defaults.models) ? defaults.models : [];
    const next = { ...defaults };
    if (preferred.model && models.length) {
      const matched = models.find((m) => m && m.provider === preferred.model.provider && m.id === preferred.model.modelId);
      if (matched) {
        next.model = matched;
        next.backend = providerBackend(matched.provider);
        if (Array.isArray(matched.levels) && matched.levels.length) {
          next.levels = matched.levels;
          next.thinkingLevels = matched.levels;
        }
      }
    }
    if (preferred.thinkingLevel) {
      const levels = Array.isArray(next.thinkingLevels) ? next.thinkingLevels : (Array.isArray(next.levels) ? next.levels : []);
      if (!levels.length || levels.includes(preferred.thinkingLevel)) {
        next.effort = preferred.thinkingLevel;
      }
    }
    return next;
  }

  async handleDeviceHello(payload) {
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
    const rawCaps = payload.capabilities && typeof payload.capabilities === "object" ? payload.capabilities : {};
    const caps = {
      protocol: Number(payload.protocol) || 2,
      lightSettings: payload.lightSettings === true || rawCaps.lightSettings === true,
      fastPreview: rawCaps.fastPreview === true,
      deltaIndex: rawCaps.deltaIndex === true,
      turnPhase: rawCaps.turnPhase === true,
      lightEvents: rawCaps.lightEvents === true,
      resync: rawCaps.resync === true,
      switchWatch: rawCaps.switchWatch === true,
      streamThinking: rawCaps.streamThinking === true,
      compress: rawCaps.compress === "deflate" ? "deflate" : "",
    };
    if (payload.deviceId) {
      this.deviceCaps.set(payload.deviceId, caps);
      if (caps.lightSettings) this.lightSettingsDevices.add(payload.deviceId);
      else this.lightSettingsDevices.delete(payload.deviceId);
    }
    const helloPrefs = normalizePreferences({
      model: payload.preferredModel,
      thinkingLevel: payload.preferredThinking,
    });
    const devicePrefs = this.resolvedDevicePreferences(payload.deviceId, helloPrefs);
    const wantComposer = payload.composer === true || (payload.composer === false && payload.lastEpoch !== this.epoch);
    let composerPayload;
    if (wantComposer && this.prepareRemoteSession) {
      const rawDefaults = typeof this.composerDefaults === "function" ? (this.composerDefaults(devicePrefs) || {}) : {};
      const defaults = this.applyComposerPreference(rawDefaults, devicePrefs);
      const kernels = defaults.kernels || (typeof this.getKernels === "function" ? this.getKernels() : null);
      composerPayload = {
        projects: this.getProjects(),
        ...defaults,
        ...(kernels ? { kernels } : {}),
      };
    }
    if (this.batch.size || this.deviceBatch.size) {
      this.clearTimer("batchTimer");
      this.flushEventBatch();
    }
    const seqBeforeHello = this.seq;
    const subscribeFile = sessionFileOf(payload.subscribeFile);
    const lastSyncedTick = payload.deviceId ? this.getDeviceSyncedTick(payload.deviceId, subscribeFile) : 0;
    const changedWhileUnwatched = !!(subscribeFile && (this.unwatchedFileTick.get(subscribeFile) || 0) > lastSyncedTick);
    const willTryReplay = Boolean(
      subscribeFile
      && !changedWhileUnwatched
      && payload.lastEpoch === this.epoch
      && Number.isFinite(payload.lastSeq)
      && payload.lastSeq >= 0
    );
    const readyPayload = {
      type: "device_ready",
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
      epoch: this.epoch,
      headSeq: seqBeforeHello,
      ...(!willTryReplay ? { syncHead: true } : {}),
      screen: this.screenStatus(),
      hostName: this.hostName,
      protocol: PROTOCOL_VERSION,
      capabilities: this.serverCapabilities(),
      ...(composerPayload ? { composer: composerPayload } : {}),
      device: seen.device,
    };
    const readyPromise = this.deliver(
      readyPayload,
      payload.deviceId ? { toDeviceId: payload.deviceId, ephemeral: true } : { ephemeral: true },
    );
    let preWatched = false;
    if (subscribeFile && payload.wantIndex === true) {
      try {
        await this.checkSession(subscribeFile);
        this.watch(payload.deviceId, subscribeFile);
        preWatched = true;
      } catch {
        preWatched = false;
      }
    }
    const indexTask = payload.wantIndex === true
      ? this.publishIndex({
        full: true,
        forceNav: false,
        clientRevision: payload.lastEpoch === this.epoch ? payload.indexRevision : null,
        deviceId: payload.deviceId,
      })
      : Promise.resolve();
    const subscribeTask = subscribeFile
      ? (async () => {
        let resumed = false;
        if (willTryReplay) {
          try {
            if (!preWatched) {
              await this.checkSession(subscribeFile);
              this.watch(payload.deviceId, subscribeFile);
            }
            resumed = await this.tryReplay(payload.lastSeq, { deviceId: payload.deviceId, maxSeq: seqBeforeHello });
          } catch {
            resumed = false;
          }
        }
        if (!resumed) {
          await this.subscribeSafely({ deviceId: payload.deviceId, file: subscribeFile, skipIndex: payload.wantIndex === true });
        }
      })()
      : Promise.resolve();
    await Promise.all([readyPromise, indexTask, subscribeTask]);
    this.markDeviceSynced(payload.deviceId, subscribeFile);
    return seqBeforeHello;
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

  flushDeviceBatch(onlyFile = "") {
    if (!onlyFile) {
      this.clearTimer("deviceBatchTimer");
      this.deviceBatchImmediate = false;
    }
    if (!this.deviceBatch.size) return;
    this.lastDeviceBatchFlushAt = this.now();
    for (const [targetDevice, files] of [...this.deviceBatch.entries()]) {
      for (const [groupFile, events] of [...files.entries()]) {
        if (onlyFile && groupFile !== onlyFile) continue;
        files.delete(groupFile);
        if (!events.length) continue;
        // 定向思考流不占全局 seq、不进共享 outbox，避免干扰其他设备的序号连续性或泄漏思考内容。
        this.deliver({ type: "events", ephemeral: true, file: groupFile, deviceId: targetDevice, events }, { toDeviceId: targetDevice, ephemeral: true })
          .catch((error) => this.onError(error));
      }
      if (!files.size) this.deviceBatch.delete(targetDevice);
    }
  }

  flushEventBatch() {
    this.batchTimer = null;
    this.batchImmediate = false;
    this.lastBatchFlushAt = this.now();
    // 先把挂起的定向思考增量排入 delivery 队列，确保它们严格早于 text_start / agent_settled 到达。
    this.flushDeviceBatch();
    const groups = [...this.batch.entries()];
    this.batch.clear();
    const bufferOnly = !this.mobileCount;
    for (const [groupFile, events] of groups) {
      if (!events.length) continue;
      this.publish({ type: "events", file: groupFile, events }, bufferOnly ? { bufferOnly: true } : null).catch((error) => this.onError(error));
    }
  }

  transmitEvent(file, event, { immediate = false } = {}) {
    if (!this.pairing) return;
    const key = file || "";
    const list = this.batch.get(key) || [];
    appendMobileEvent(list, event);
    this.batch.set(key, list);
    const leading = immediate || IMMEDIATE_EVENTS.has(event.type) || (this.now() - this.lastBatchFlushAt >= BATCH_WINDOW_MS);
    if (this.batchTimer) {
      if (leading && !this.batchImmediate) {
        this.clearTimer("batchTimer");
        this.batchImmediate = true;
        this.batchTimer = this.laterImmediate(() => this.flushEventBatch());
      }
      return;
    }
    this.batchImmediate = leading;
    this.batchTimer = leading
      ? this.laterImmediate(() => this.flushEventBatch())
      : this.later(BATCH_WINDOW_MS, () => this.flushEventBatch());
  }

  /** 向开启了 streamThinking 的特定设备定向推送思考增量，未开启的设备绝不收到原文。 */
  transmitDeviceEvent(deviceId, file, event) {
    if (!this.pairing || !deviceId) return;
    const byFile = this.deviceBatch.get(deviceId) || new Map();
    const key = file || "";
    const list = byFile.get(key) || [];
    appendMobileEvent(list, event);
    byFile.set(key, list);
    this.deviceBatch.set(deviceId, byFile);
    const leading = this.now() - this.lastDeviceBatchFlushAt >= BATCH_WINDOW_MS;
    if (this.deviceBatchTimer) {
      if (leading && !this.deviceBatchImmediate) {
        this.clearTimer("deviceBatchTimer");
        this.deviceBatchImmediate = true;
        this.deviceBatchTimer = this.laterImmediate(() => this.flushDeviceBatch());
      }
      return;
    }
    this.deviceBatchImmediate = leading;
    this.deviceBatchTimer = leading
      ? this.laterImmediate(() => this.flushDeviceBatch())
      : this.later(BATCH_WINDOW_MS, () => this.flushDeviceBatch());
  }

  async sendSnapshot() {
    this.syncPendingUi();
    const [rawBundle, rawNavigation] = await Promise.all([this.getSnapshot(), this.getNavigation ? this.getNavigation() : null]);
    if (rawBundle?.state?.sessionFile) this.invalidateTurnDelta(rawBundle.state.sessionFile);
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
        localId: String(localId || "").slice(0, 64), response }, { bulk: true, toDeviceId: deviceId });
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
        localId: String(localId || "").slice(0, 64), response }, { bulk: true, toDeviceId: deviceId });
    }
    if (payload.type === "command" && ["screen_status", "set_screen_mode"].includes(payload.command?.type)) {
      return this.handleScreenCommand(payload);
    }
    if (this.deviceBlocked(payload)) return undefined;
    if (payload.type === "command" && payload.command?.type === "prepare_session")
      return this.prepareComposer(payload);
    if (payload.type === "request_snapshot") return this.sendSnapshot();
    if (payload.type === "request_index") {
      return this.publishIndex({
        full: true,
        forceNav: true,
        clientRevision: (!payload.lastEpoch || payload.lastEpoch === this.epoch) ? payload.indexRevision : null,
        deviceId: payload.deviceId || "",
      });
    }
    if (payload.type === "subscribe") return this.subscribeSafely(payload);
    if (payload.type === "unsubscribe") return this.unsubscribe(payload.deviceId, sessionFileOf(payload.file));
    if (payload.type === "switch_watch") return this.switchWatch(payload);
    if (payload.type === "resync" && Number.isFinite(payload.lastSeq)) {
      return this.replay(payload.lastSeq, { epoch: payload.epoch, deviceId: payload.deviceId || "" });
    }
    if (payload.type !== "command") return undefined;
    if (sessionFileOf(payload.file)) return this.handleSessionCommand(payload);
    this.syncPendingUi();
    const localId = typeof payload.localId === "string" ? payload.localId.slice(0, 64) : "";
    const isReadAction = payload.command && (payload.command.type === "read_file" || payload.command.type === "download_file");
    try {
      if (REMOTE_ACTIONS.has(payload.command && payload.command.type)) {
        return await this.handleRemoteAction(payload.command, localId, payload.deviceId || "");
      }
      const command = remoteCommand(payload.command, this.pendingUi);
      const response = await this.sendCommand(command);
      if (response && response.success && command.type === "extension_ui_response") {
        this.pendingUi.delete(command.id);
        this.scheduleIndex();
      }
      return await this.publish({ type: "command_result", localId, response });
    } catch (error) {
      const errorResponse = { success: false, error: messageOf(error) };
      if (isReadAction) {
        const deviceId = payload.deviceId || "";
        return await this.deliver({
          type: "command_result",
          ephemeral: true,
          ...(deviceId ? { deviceId } : {}),
          localId,
          response: errorResponse,
        }, { bulk: true, toDeviceId: deviceId });
      }
      return await this.publish({ type: "command_result", localId, response: errorResponse });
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
      const preferred = this.resolvedDevicePreferences(deviceId, {
        model: command.model,
        thinkingLevel: command.thinkingLevel,
      });
      const { file, backend, bundle } = preferred
        ? await this.prepareRemoteSession(deviceId, cwd, command.interactive === true, preferred)
        : await this.prepareRemoteSession(deviceId, cwd, command.interactive === true);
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
      localId: String(localId || "").slice(0, 64), response }, { bulk: true, toDeviceId: deviceId });
  }

  async subscribeSafely(payload) {
    try {
      return await this.subscribe(payload.deviceId, sessionFileOf(payload.file), { skipIndex: payload.skipIndex === true });
    } catch (error) {
      return this.publish({
        type: "session_snapshot",
        file: sessionFileOf(payload.file),
        bundle: null,
        interactions: [],
        ...(error?.code === "REMOTE_SESSION_MISSING" ? { sessionMissing: true } : {}),
        error: messageOf(error),
      }, payload.deviceId ? { toDeviceId: payload.deviceId } : null);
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
      const setting = ["set_model", "set_thinking_level", "set_fast_mode", "set_plan_mode", "set_codex_permission", "set_acp_mode", "set_acp_swarm_mode"].includes(command.type);
      if (withTool && !allowed()) return;
      const fullAccess = command.type === "set_full_access";
      if ((agent || setting || fullAccess) && !allowed()) throw new Error("请在已配对设备上打开目标会话");
      if (command.type === "set_fast_mode" && (!this.changeRemoteSetting
          || !this.deviceRegistry.allowed(payload.deviceId) || !this.deviceSubs.get(payload.deviceId)?.has(file)))
        throw new Error("请在已配对的手机上打开支持快速模式的会话");
      if (command.type === "set_acp_swarm_mode" && (!this.changeRemoteSetting
          || !this.deviceRegistry.allowed(payload.deviceId) || !this.deviceSubs.get(payload.deviceId)?.has(file)))
        throw new Error("请在已配对的手机上打开支持蜂群模式的会话");
      if (command.type === "history") {
        if (!this.readOlderPage) throw new Error("桌面端暂不支持加载更多历史消息");
        const page = await this.readOlderPage(file, command.cursor);
        const omitSelector = !!(this.capabilitiesOf(payload.deviceId)?.lightEvents) || (!!session?.backend && session.backend !== "pi");
        response = { success: true, data: { messages: mobilePage(page.messages, session?.cwd, this.commandDetails.history(file, session?.cwd), { omitSelector }), cursor: page.cursor, hasMore: page.hasMore } };
      } else if (agent) {
        response = { success: true, data: await this.coordinator.handle(file, session?.cwd, command, allowed) };
      } else if (fullAccess) {
        // 不要求会话空闲：任务运行时也必须能立即撤销。
        if (!this.setFullAccess) throw new Error("当前桌面版本不支持远程设置完全权限");
        this.setFullAccess(command.enabled, command.confirmed);
        response = { success: true, data: { fullAccess: command.enabled } };
        const watchedFiles = [...this.watched()];
        const allLight = watchedFiles.length > 0 && watchedFiles.every((f) => {
          const watchers = this.watchersOf(f);
          return watchers.length > 0 && watchers.every((id) => this.lightSettingsDevices.has(id));
        });
        if (allLight) {
          for (const watchedFile of watchedFiles) {
            let settings = { fullAccess: command.enabled };
            try {
              const bundle = typeof this.getSessionBundle === "function" ? await this.getSessionBundle(watchedFile) : null;
              if (bundle?.state) settings = remoteSettings(bundle.state, bundle.thinkingLevels);
            } catch { /* fallback to minimal fullAccess update */ }
            await this.publish({ type: "session_settings", file: watchedFile, settings });
          }
        } else {
          this.refreshPhones();
        }
      } else if (setting && this.changeRemoteSetting) {
        const result = await this.changeRemoteSetting(file, command, allowed);
        const { bundle: changedBundle, ...clean } = result && typeof result === "object" ? result : {};
        response = clean;
        if (response?.success && payload.deviceId) {
          if (command.type === "set_model") {
            const appliedModel = response.data?.settings?.model || changedBundle?.state?.model
              || { provider: command.provider, id: command.modelId };
            this.deviceRegistry.rememberPreferences(payload.deviceId, {
              model: { provider: appliedModel.provider || command.provider, modelId: appliedModel.id || appliedModel.modelId || command.modelId },
            });
          } else if (command.type === "set_thinking_level") {
            const appliedThinking = response.data?.settings?.thinkingLevel || command.level;
            this.deviceRegistry.rememberPreferences(payload.deviceId, { thinkingLevel: appliedThinking });
          }
        }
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
          this.invalidateNavCache();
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
        const clientMsgId = command.clientMsgId || "";
        if ((localId || clientMsgId) && (command.type === "prompt" || command.type === "steer")) {
          command.__clientMessageId = clientMsgId || localId;
        }
        const result = await this.sendCommand({ ...command, __sessionFile: file });
        const disposition = result?.data?.disposition;
        response = {
          success: !!result?.success,
          error: result?.error,
          ...((clientMsgId || disposition)
            ? { data: { ...(clientMsgId ? { clientMsgId } : {}), ...(disposition ? { disposition } : {}) } }
            : {}),
        };
      }
      if (response && response.success && command.type === "extension_ui_response") {
        this.pendingUi.delete(command.id);
        this.scheduleIndex({ immediate: true });
      }
      return await this.publish(
        { type: "command_result", file, localId, response },
        payload.deviceId ? { toDeviceId: payload.deviceId } : null,
      );
    } catch (error) {
      return await this.publish({
        type: "command_result",
        file,
        localId,
        response: {
          success: false,
          ...(error?.code === "REMOTE_SESSION_MISSING" ? { sessionMissing: true } : {}),
          error: messageOf(error),
        },
      }, payload.deviceId ? { toDeviceId: payload.deviceId } : null);
    }
  }

  async tryReplay(lastSeq, { deviceId = "", maxSeq = this.seq } = {}) {
    if (lastSeq >= maxSeq) return true;
    const missed = this.outbox.filter((entry) => entry.seq > lastSeq && entry.seq <= maxSeq);
    if (!missed.length || missed.length >= OUTBOX_LIMIT || missed[0].seq !== lastSeq + 1) return false;
    for (const entry of missed) {
      if (["device_ready", "device_rejected", "revoked"].includes(entry.type)) continue;
      if (entry.deviceId && deviceId && entry.deviceId !== deviceId) continue;
      try {
        await this.deliver(entry, deviceId ? { toDeviceId: deviceId } : null);
      } catch (error) {
        this.onError(error);
        return false;
      }
    }
    return true;
  }

  async replay(lastSeq, { epoch = "", deviceId = "" } = {}) {
    if (epoch && epoch !== this.epoch) return this.greetMobile();
    const ok = await this.tryReplay(lastSeq, { deviceId });
    if (!ok) return this.greetMobile();
    return undefined;
  }

  async requireListedSession(file) {
    const session = this.listedSession ? await this.listedSession(file)
      : safeNavigation(await this.getNavigation()).sessions.find(item => item.file === file);
    if (!session?.cwd) {
      const error = new TypeError("远程会话不在桌面会话列表中");
      error.code = "REMOTE_SESSION_MISSING";
      throw error;
    }
    return session;
  }

  async checkSession(file) {
    const channel = this.channelStates().find(c => c.file === file && !c.dead);
    if (!this.getNavigation || this.isActive(file) || channel?.remoteDraft) return channel;
    return this.requireListedSession(file);
  }

  /** 由桌面会话池单独创建，不打断本地导航。旧客户端适配器仍可走原有接口。 */
  async createSession(cwd, deviceId = "", preferred = null) {
    this.invalidateNavCache();
    const resolvedPref = this.resolvedDevicePreferences(deviceId, preferred);
    if (this.createRemoteSession) {
      const result = resolvedPref
        ? await this.createRemoteSession(cwd, resolvedPref.model || null, resolvedPref.thinkingLevel || null)
        : await this.createRemoteSession(cwd);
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

  async handleRemoteAction(input, localId = "", deviceId = "") {
    const isEdit = input && input.type === "edit_message";
    const isRead = input && (input.type === "read_file" || input.type === "download_file");
    try {
      const [rawBundle, rawNavigation] = await Promise.all([
        isEdit ? this.getSnapshot() : null,
        isRead ? this.requireListedSession(input.file).then(session => ({ sessions: [session] })) : this.readNavigation({ force: true }),
      ]);
      const bundle = isEdit ? remoteBundle(rawBundle) : null;
      const command = validateRemoteAction(input, safeNavigation(rawNavigation), bundle);
      let response;
      if (command.type === "switch_project") response = await this.switchProject(command.cwd);
      else if (command.type === "switch_session") { this.invalidateNavCache(); response = await this.switchSession(command.file); }
      else if (command.type === "new_session") response = await this.createSession(command.cwd, deviceId, command.preferred || null);
      else if (command.type === "read_file") response = await this.readProjectFile(command);
      else if (command.type === "download_file") response = await this.readProjectFileChunk(command);
      else { this.invalidateNavCache(); response = await this.editMessage(command); }
      if (isRead) {
        // 文件预览与分块下载只给请求设备，绝不进入 outbox 挤掉流式事件或广播给其他手机。
        await this.deliver({
          type: "command_result",
          ephemeral: true,
          ...(deviceId ? { deviceId } : {}),
          localId,
          response: { success: true, data: response },
        }, { bulk: true, toDeviceId: deviceId });
        return undefined;
      }
      await this.publish(
        { type: "command_result", localId, response: { success: true, data: response } },
        deviceId ? { toDeviceId: deviceId } : null,
      );
      if (command.type === "new_session" && this.createRemoteSession) return undefined;
      if (!isEdit) return this.sendSnapshot();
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
  forwardChannelEvent({ sessionFile, cwd, backend, event }) {
    if (!event || !this.pairing) return;
    if (event.type === "extension_ui_request" && !["confirm", "select", "input", "editor"].includes(event.method)) return;
    const file = sessionFileOf(sessionFile);
    if (event.type === "session_meta_update") {
      const metaChanged = file && this.sessionIndex.updateMeta(file, { title: event.title, backend: event.backend || backend });
      if (metaChanged || (file && event.title !== undefined)) {
        if (!this.patchNavCache(file, { title: event.title, backend: event.backend || backend })) {
          this.invalidateNavCache();
        }
        this.scheduleIndex();
      }
      const mirror = !this.mountSession && this.isActive(file);
      const watching = this.isWatched(file);
      const graced = !watching && this.isRecentlyWatched(file);
      if ((!this.mobileCount && !graced) || (!mirror && !watching && !graced)) {
        if (file) this.unwatchedFileTick.set(file, ++this.eventTick);
        return;
      }
      if (mirror || watching || graced) {
        const effectiveBackend = event.backend || event.settings?.backend || backend;
        const rawSettings = event.settings || (event.model || event.thinkingLevel !== undefined || event.permissionMode !== undefined || event.acpMode !== undefined || event.swarmMode !== undefined
          ? {
            ...(event.backend ? { backend: event.backend } : {}),
            ...(event.model ? { model: event.model } : {}),
            ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
            ...(event.permissionMode !== undefined ? { permissionMode: event.permissionMode } : {}),
            ...(event.acpMode !== undefined ? { acpMode: event.acpMode } : {}),
            ...(Array.isArray(event.acpModes) ? { acpModes: event.acpModes } : {}),
            ...(event.swarmMode !== undefined ? {
              swarmMode: event.swarmMode === true && effectiveBackend === "antigravity-acp",
              swarmModeSupported: effectiveBackend === "antigravity-acp",
            } : {}),
          }
          : null);
        const settings = rawSettings ? remoteSettings(rawSettings, event.thinkingLevels, { partial: true }) : null;
        const payload = {
          type: "session_meta_update",
          file,
          ...(typeof event.title === "string" && event.title.trim() ? { title: event.title.trim().slice(0, 200) } : {}),
          ...(settings ? { settings } : {}),
        };
        if (payload.title || payload.settings) {
          this.publish(payload, !this.mobileCount ? { bufferOnly: true } : null).catch((error) => this.onError(error));
        }
      }
      return;
    }
    const command = this.commandDetails.record(file, event, cwd);
    const urgentIndexEvent = event.type === "agent_start" || event.type === "prompt_sent"
      || event.type === "agent_settled" || event.type === "__rpc_exit__"
      || event.type === "extension_ui_request" || event.type === "extension_ui_resolved";
    if (file && this.sessionIndex.ingest(file, event)) this.scheduleIndex({ immediate: urgentIndexEvent });
    if (event.type === "extension_ui_request" && event.id) {
      if (this.isActive(file)) this.pendingUi.set(event.id, event);
      if (file) this.sessionIndex.entry(file).attention = true;
      this.scheduleIndex({ immediate: true });
      this.notify("approval", file);
    }
    if (event.type === "extension_ui_resolved" && event.id) {
      this.pendingUi.delete(event.id);
      this.scheduleIndex({ immediate: true });
    }
    if (event.type === "agent_settled" || event.type === "__rpc_exit__") {
      this.turnState.delete(file);
      this.scheduleIndex({ immediate: true });
      if (event.type === "agent_settled" && !event.aborted) this.notify("settled", file);
    }
    const mirror = !this.mountSession && this.isActive(file);
    const watching = this.isWatched(file);
    const graced = !watching && this.isRecentlyWatched(file);
    if (!this.mobileCount && !graced) {
      if (file) this.unwatchedFileTick.set(file, ++this.eventTick);
      return;
    }
    if (event.type === "session_start") {
      this.invalidateNavCache();
      this.scheduleIndex();
      if (mirror && this.mobileCount) this.sendSnapshot().catch((error) => this.onError(error));
      else if (watching && this.mobileCount) this.sendSessionSnapshot(file).catch((error) => this.onError(error));
      else if (file) this.unwatchedFileTick.set(file, ++this.eventTick);
      return;
    }
    if (!mirror && !watching && !graced) {
      if (file) this.unwatchedFileTick.set(file, ++this.eventTick);
      return;
    }

    const watchers = this.watchersOf(file);
    const graceMeta = graced ? this.recentWatchExpiry.get(file) : null;
    for (const id of watchers) this.markDeviceSynced(id, file);

    let state = this.turnState.get(file);
    if (event.type === "agent_start") {
      state = {
        streamedText: false,
        snapshotInvalidated: false,
        deltaWatchers: new Set(watchers),
        textThinkingState: { depth: 0, pending: "" },
        sawDcpTag: false,
        suppressedToolIds: new Set(),
        thinkingBytes: 0,
        lastPhase: "",
        lastPhaseLabel: "",
        lastPhaseTarget: "",
      };
      this.turnState.set(file, state);
    } else if (event.type === "message_start" && event.message?.role === "assistant") {
      state = {
        streamedText: false,
        snapshotInvalidated: false,
        deltaWatchers: new Set(watchers),
        textThinkingState: { depth: 0, pending: "" },
        sawDcpTag: false,
        suppressedToolIds: state?.suppressedToolIds || new Set(),
        thinkingBytes: state?.thinkingBytes || 0,
        lastPhase: state?.lastPhase || "",
        lastPhaseLabel: state?.lastPhaseLabel || "",
        lastPhaseTarget: state?.lastPhaseTarget || "",
      };
      this.turnState.set(file, state);
    } else if (!state) {
      state = {
        streamedText: false,
        snapshotInvalidated: true,
        deltaWatchers: new Set(),
        textThinkingState: { depth: 0, pending: "" },
        sawDcpTag: false,
        suppressedToolIds: new Set(),
        thinkingBytes: 0,
        lastPhase: "",
        lastPhaseLabel: "",
        lastPhaseTarget: "",
      };
      this.turnState.set(file, state);
    }
    const anyTurnPhase = watchers.some((id) => this.deviceCaps.get(id)?.turnPhase === true)
      || (watchers.length === 0 && graceMeta?.turnPhase === true);
    if (anyTurnPhase) {
      const phase = mobileTurnPhase(event, cwd, this.now());
      if (phase) {
        const samePhase = phase.phase === state.lastPhase
          && (phase.phase !== "tool" || (phase.label === state.lastPhaseLabel && (phase.target || "") === state.lastPhaseTarget));
        if (!samePhase) {
          state.lastPhase = phase.phase;
          state.lastPhaseLabel = phase.label || "";
          state.lastPhaseTarget = phase.target || "";
          this.transmitEvent(file, phase);
        }
      }
    }

    const changeType = event.type === "message_update" ? event.assistantMessageEvent?.type : "";
    if (changeType === "thinking_start" || changeType === "thinking_delta" || changeType === "thinking_end") {
      const thinkingWatchers = watchers.filter((id) => this.deviceCaps.get(id)?.streamThinking === true);
      if (thinkingWatchers.length) {
        let allowed = true;
        let eventToSend = event;
        if (changeType === "thinking_delta" && typeof event.assistantMessageEvent.delta === "string") {
          const remaining = THINKING_CAP_BYTES - state.thinkingBytes;
          if (remaining <= 0) {
            allowed = false;
          } else {
            const deltaBytes = Buffer.byteLength(event.assistantMessageEvent.delta);
            if (deltaBytes > remaining) {
              const clipped = Buffer.from(event.assistantMessageEvent.delta).subarray(0, remaining).toString("utf8");
              eventToSend = { ...event, assistantMessageEvent: { ...event.assistantMessageEvent, delta: clipped } };
              state.thinkingBytes = THINKING_CAP_BYTES;
            } else {
              state.thinkingBytes += deltaBytes;
            }
          }
        }
        if (allowed) {
          const thinkingView = mobileEvent(eventToSend, cwd, null, null, { streamThinking: true });
          if (thinkingView) {
            for (const targetDevice of thinkingWatchers) {
              this.transmitDeviceEvent(targetDevice, file, thinkingView);
            }
          }
        }
      }
      return;
    }

    if (event.type === "agent_end" || event.type === "agent_settled" || event.type === "__rpc_exit__"
        || (event.type === "message_update" && event.assistantMessageEvent?.type === "text_start")) {
      this.flushDeviceBatch(file);
    }

    if (event.type === "tool_execution_start" && event.toolCallId && isLocalLookup({ name: event.toolName, args: event.args })) {
      state.suppressedToolIds.add(event.toolCallId);
      return;
    }
    if (event.type === "tool_execution_update" && event.toolCallId && state.suppressedToolIds.has(event.toolCallId)) {
      return;
    }
    if (event.type === "tool_execution_end" && event.toolCallId && state.suppressedToolIds.delete(event.toolCallId)) {
      return;
    }

    if (changeType === "text_delta" && typeof event.assistantMessageEvent?.delta === "string"
        && event.assistantMessageEvent.delta.includes("<dcp-")) {
      state.sawDcpTag = true;
    }

    const allLightEvents = watchers.length > 0
      ? watchers.every((id) => this.deviceCaps.get(id)?.lightEvents === true)
      : graceMeta?.lightEvents === true;
    const continuousWatchers = watchers.length > 0
      && !state.snapshotInvalidated
      && state.deltaWatchers
      && watchers.every((id) => state.deltaWatchers.has(id));
    const cleanFilterState = !state.sawDcpTag
      && !state.textThinkingState?.pending
      && (state.textThinkingState?.depth || 0) === 0;
    const view = mobileEvent(event, cwd, null, command, {
      lightEvents: allLightEvents,
      deltaComplete: !!(allLightEvents && state.streamedText && continuousWatchers && cleanFilterState),
      omitSelector: allLightEvents || (!!backend && backend !== "pi"),
      thinkingState: changeType === "text_delta" ? state.textThinkingState : null,
    });
    if (changeType === "text_delta" && view?.assistantMessageEvent?.delta) {
      state.streamedText = true;
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      state.streamedText = false;
      state.snapshotInvalidated = false;
      state.textThinkingState = { depth: 0, pending: "" };
      state.sawDcpTag = false;
    }
    if (view) this.transmitEvent(file, view);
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
    for (const name of ["reconnectTimer", "batchTimer", "deviceBatchTimer", "indexTimer", "heartbeatTimer", "pongTimer", "resumeProbeTimer", "recentWatchTimer"]) this.clearTimer(name);
    this.pairing = null;
    this.closeSockets();
    this.clearTimer("recentWatchTimer");
    this.recentWatchExpiry.clear();
    this.updatePower({ wake: true });
    this.commandDetails.clear();
    for (const event of this.powerEvents) this.power?.off(event, this.onPower);
    this.power?.off("resume", this.onResume);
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
