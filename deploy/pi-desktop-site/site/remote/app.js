"use strict";

const AES_NAME = "AES-GCM";
const ASSOCIATED_DATA = new TextEncoder().encode("pi-desktop-remote-v1");
const MAX_ENCRYPTED_BYTES = 8 * 1024 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_SEEN_IDS = 1024;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 20000;
const PROBE_TIMEOUT_MS = 2500;
const INDEX_RETRY_MS = 4000;
const RENDER_LIMIT = 150;
// 流式渲染节流：桌面每 30ms 发一批，这里最多每 90ms 重绘一次。
// 眼睛看不出 11fps 与 30fps 的差别，但 Markdown 解析量少了三分之二。
const RENDER_MIN_MS = 90;
const SAVE_DEBOUNCE_MS = 900;
const STATE_LABEL = { attention: "待确认", running: "运行中", error: "出错", idle: "空闲" };

const state = {
  socket: null,
  candidate: 0,
  probeTimer: null,
  key: null,
  pairing: null,
  device: null,
  relaySeq: 0,
  seq: 0,
  view: "list",
  current: "",
  index: { revision: 0, projects: [], activeFile: "", sessions: [] },
  indexTimer: null,
  desktopOnline: false,
  revoked: false,
  sessions: new Map(),
  seen: new Set(),
  reconnectTimer: null,
  reconnectAttempt: 0,
  renderQueued: false,
  fullRebuild: true,
  nodes: [],
  renderedKeys: [],
  anchorStart: 0,
  detailsNode: null,
  moreNode: null,
  expandedHistory: false,
  pendingEditor: null,
  navigationBusy: false,
  vapidKey: "",
  lastRenderAt: 0,
  renderTimer: null,
  rows: new Map(),
  saveTimers: new Map(),
  detailsSignature: "",
  greeted: false,
};

const $ = (id) => document.getElementById(id);
const elements = {
  state: $("connection-state"),
  back: $("back-to-list"),
  pairRequired: $("pair-required"),
  list: $("session-list"),
  listBody: $("list-body"),
  listEmpty: $("list-empty"),
  listFoot: $("list-foot"),
  workspace: $("remote-workspace"),
  project: $("project-label"),
  title: $("session-title"),
  notice: $("remote-notice"),
  conversation: $("conversation"),
  interaction: $("interaction"),
  form: $("prompt-form"),
  prompt: $("prompt"),
  abort: $("abort"),
  refresh: $("refresh-session"),
};

// --- 编解码与配对 ---------------------------------------------------------

function bytesFromBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("配对信息格式无效");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function base64Url(value) {
  let text = "";
  for (const byte of value) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBytes(size) {
  const value = new Uint8Array(size);
  crypto.getRandomValues(value);
  return value;
}

function assertRelayUrl(relayUrl) {
  const relay = new URL(relayUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(relay.hostname)
    || /\.local$/.test(relay.hostname) || /^10\./.test(relay.hostname) || /^192\.168\./.test(relay.hostname);
  if (relay.protocol !== "wss:" && !(local && relay.protocol === "ws:")) throw new Error("中继必须使用 WSS");
  return relayUrl;
}

function pairingFromHash() {
  const token = new URLSearchParams(location.hash.slice(1)).get("pair");
  if (!token) return null;
  const pairing = JSON.parse(new TextDecoder().decode(bytesFromBase64Url(token)));
  if (!pairing || typeof pairing.sessionId !== "string" || typeof pairing.secret !== "string") {
    throw new Error("配对信息不完整");
  }
  if (!SESSION_ID_PATTERN.test(pairing.sessionId)) throw new Error("配对会话无效");
  const relayUrls = Array.isArray(pairing.relayUrls) && pairing.relayUrls.length ? pairing.relayUrls : [pairing.relayUrl];
  for (const relayUrl of relayUrls) assertRelayUrl(relayUrl);
  return { sessionId: pairing.sessionId, secret: pairing.secret, relayUrls };
}

function pairingStorageKey() {
  return "pi-remote-pairing";
}

/** 配对信息只在本机保存，链接可以从地址栏清掉，刷新后依然能用。 */
function rememberPairing(pairing) {
  try {
    localStorage.setItem(pairingStorageKey(), JSON.stringify(pairing));
  } catch {
    // 隐私模式下不缓存，扫码链接仍可直接使用
  }
}

function recallPairing() {
  try {
    const raw = localStorage.getItem(pairingStorageKey());
    if (!raw) return null;
    const pairing = JSON.parse(raw);
    if (!pairing || !SESSION_ID_PATTERN.test(pairing.sessionId) || typeof pairing.secret !== "string") return null;
    for (const relayUrl of pairing.relayUrls || []) assertRelayUrl(relayUrl);
    return pairing;
  } catch {
    return null;
  }
}

function forgetPairing() {
  try {
    localStorage.removeItem(pairingStorageKey());
  } catch {
    // 忽略
  }
}

async function importKey(secret) {
  const raw = bytesFromBase64Url(secret);
  if (raw.byteLength !== 32) throw new Error("配对密钥长度无效");
  return crypto.subtle.importKey("raw", raw, { name: AES_NAME }, false, ["encrypt", "decrypt"]);
}

async function encrypt(payload) {
  const iv = randomBytes(12);
  const message = { id: base64Url(randomBytes(16)), payload };
  const plain = new TextEncoder().encode(JSON.stringify(message));
  const cipher = await crypto.subtle.encrypt({ name: AES_NAME, iv, additionalData: ASSOCIATED_DATA }, state.key, plain);
  return { v: 1, iv: base64Url(iv), data: base64Url(new Uint8Array(cipher)) };
}

async function decrypt(envelope) {
  if (!envelope || envelope.v !== 1) throw new Error("远程控制协议版本无效");
  const iv = bytesFromBase64Url(envelope.iv);
  const data = bytesFromBase64Url(envelope.data);
  if (iv.byteLength !== 12 || data.byteLength > MAX_ENCRYPTED_BYTES) throw new Error("远程密文大小无效");
  const plain = await crypto.subtle.decrypt({ name: AES_NAME, iv, additionalData: ASSOCIATED_DATA }, state.key, data);
  const message = JSON.parse(new TextDecoder().decode(plain));
  if (!message || typeof message.id !== "string" || !message.payload || typeof message.payload !== "object") {
    throw new Error("远程消息无效");
  }
  return message;
}

function remember(id) {
  state.seen.add(id);
  if (state.seen.size > MAX_SEEN_IDS) state.seen.delete(state.seen.values().next().value);
}

// --- 界面状态 -------------------------------------------------------------

function setConnection(text, kind = "") {
  elements.state.textContent = text;
  elements.state.className = `connection-state ${kind}`;
}

function showNotice(text, kind = "") {
  elements.notice.hidden = !text;
  elements.notice.className = `remote-notice ${kind}`;
  elements.notice.textContent = text || "";
}

function sessionState(file) {
  let entry = state.sessions.get(file);
  if (!entry) {
    entry = { file, bundle: null, messages: [], activity: [], interaction: null, pendingEcho: [], loaded: false, error: "" };
    state.sessions.set(file, entry);
  }
  return entry;
}

function currentSession() {
  return state.current ? sessionState(state.current) : null;
}

function indexEntry(file) {
  return state.index.sessions.find((session) => session.file === file) || null;
}

// --- 连接与协议 -----------------------------------------------------------

function sendPlain(payload) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify(payload));
  return true;
}

async function sendEncrypted(payload) {
  if (!state.key) throw new Error("尚未建立配对连接");
  const withDevice = state.device ? { ...payload, deviceId: state.device.id } : payload;
  return sendPlain({ type: "data", data: await encrypt(withDevice) });
}

async function send(payload) {
  try {
    if (!await sendEncrypted(payload)) throw new Error("手机连接已断开");
    return true;
  } catch (error) {
    showNotice(error.message || String(error), "error");
    return false;
  }
}

function requestIndex() {
  return send({ type: "request_index" });
}

function subscribeSession(file) {
  return send({ type: "subscribe", file });
}

function unsubscribeSession(file) {
  if (!file) return Promise.resolve(false);
  return send({ type: "unsubscribe", file });
}

function requestResync() {
  if (!state.seq) return requestIndex();
  return send({ type: "resync", lastSeq: state.seq });
}

function clearIndexRetry() {
  if (state.indexTimer) clearTimeout(state.indexTimer);
  state.indexTimer = null;
}

function scheduleIndexRetry() {
  if (state.indexTimer || state.index.sessions.length) return;
  state.indexTimer = setTimeout(() => {
    state.indexTimer = null;
    if (!state.index.sessions.length && state.socket && state.socket.readyState === WebSocket.OPEN) {
      requestIndex();
      scheduleIndexRetry();
    }
  }, INDEX_RETRY_MS);
}

/** 指数退避重连，页面回到前台立刻重试一次。 */
function scheduleReconnect() {
  if (state.reconnectTimer || state.revoked) return;
  const attempt = Math.min(state.reconnectAttempt, 5);
  const delay = Math.min(RECONNECT_BASE_MS * (2 ** attempt), RECONNECT_MAX_MS);
  state.reconnectAttempt = attempt + 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, delay);
}

function relayCandidates() {
  return state.pairing && state.pairing.relayUrls ? state.pairing.relayUrls : [];
}

function candidateUrl() {
  const urls = relayCandidates();
  return urls[state.candidate % urls.length];
}

function clearProbe() {
  if (state.probeTimer) clearTimeout(state.probeTimer);
  state.probeTimer = null;
}

async function connect() {
  if (!state.pairing || state.socket || state.revoked) return;
  try {
    state.key = state.key || await importKey(state.pairing.secret);
    const url = candidateUrl();
    const socket = new WebSocket(url);
    state.socket = socket;
    // 局域网中继连不上时快速切到公网中继，不必等系统 TCP 超时。
    clearProbe();
    if (relayCandidates().length > 1) {
      state.probeTimer = setTimeout(() => {
        if (state.socket === socket && socket.readyState !== WebSocket.OPEN) {
          state.candidate += 1;
          try {
            socket.close();
          } catch {
            // 忽略
          }
        }
      }, PROBE_TIMEOUT_MS);
    }
    socket.addEventListener("open", () => {
      clearProbe();
      state.reconnectAttempt = 0;
      sendPlain({
        type: "hello",
        sessionId: state.pairing.sessionId,
        role: "mobile",
        deviceId: state.device ? state.device.id : "mobile",
        lastRelaySeq: state.relaySeq,
      });
      setConnection("同步中", "waiting");
      // 不等桌面 presence 再握手：中继一旦转发得到就立刻有数据回来，省一个往返。
      hello();
    });
    socket.addEventListener("message", (event) => receive(event.data));
    socket.addEventListener("close", () => closeSocket(socket));
    socket.addEventListener("error", () => showNotice("中继连接失败，正在重试。", "error"));
    setConnection("正在连接");
  } catch (error) {
    state.socket = null;
    showNotice(String(error && error.message ? error.message : error), "error");
    setConnection("连接失败", "error");
    scheduleReconnect();
  }
}

function closeSocket(socket) {
  if (socket !== state.socket) return;
  state.socket = null;
  clearProbe();
  clearIndexRetry();
  state.desktopOnline = false;
  // 被撤销时保留原因，不要被普通断线文案盖掉。
  if (state.revoked) setConnection("已被撤销", "error");
  else setConnection("连接已断开", "waiting");
  renderList();
  scheduleReconnect();
}

function noteRelaySeq(relaySeq) {
  if (typeof relaySeq === "number" && relaySeq > state.relaySeq) state.relaySeq = relaySeq;
}

async function receive(raw) {
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (message.type === "ping") {
    sendPlain({ type: "pong" });
    return;
  }
  if (message.type === "pong") return;
  if (message.type === "push_config" && typeof message.vapidPublicKey === "string") {
    state.vapidKey = message.vapidPublicKey;
    subscribePush();
    return;
  }
  if (message.type === "push") {
    notifyUser(message.kind === "approval" ? "有一步需要你确认" : "任务已完成");
    return;
  }
  if (message.type === "peer" && message.role === "desktop") {
    onDesktopPresence(!!message.connected);
    return;
  }
  if (message.type === "presence" && Array.isArray(message.devices)) {
    noteRelaySeq(message.relaySeq);
    onDesktopPresence(message.devices.some((device) => device && device.role === "desktop"));
    return;
  }
  if (message.type === "relay_error") {
    showNotice(message.error || "中继拒绝了连接", "error");
    return;
  }
  if (message.type === "resync_required") {
    state.seq = 0;
    await requestIndex();
    return;
  }
  if (message.type === "catchup" && Array.isArray(message.items)) {
    for (const item of message.items) {
      noteRelaySeq(item && item.relaySeq);
      if (item && item.data) await receiveEnvelope(item.data);
    }
    return;
  }
  if (message.type !== "data") return;
  noteRelaySeq(message.relaySeq);
  await receiveEnvelope(message.data);
}

function onDesktopPresence(connected) {
  state.desktopOnline = connected;
  if (connected) {
    setConnection("已加密连接", "connected");
    hello();
  } else {
    setConnection("等待桌面端", "waiting");
    showNotice("桌面端离线。PI Desktop 打开后会自动接上，这里显示的是本机缓存。");
  }
  renderList();
}

async function hello() {
  if (state.revoked) return;
  await send({
    type: "hello_device",
    deviceId: state.device.id,
    name: state.device.name,
    platform: state.device.platform,
  });
  if (state.seq) await requestResync();
  else await requestIndex();
  if (state.current) await subscribeSession(state.current);
  scheduleIndexRetry();
}

async function receiveEnvelope(envelope) {
  try {
    const decrypted = await decrypt(envelope);
    if (state.seen.has(decrypted.id)) return;
    remember(decrypted.id);
    applyPayload(decrypted.payload);
  } catch (error) {
    showNotice(`无法验证远程消息：${error.message}`, "error");
  }
}

// --- 载荷处理 -------------------------------------------------------------

function textOf(message) {
  if (!message) return "";
  if (message.role === "assistant" && window.PiRemoteThinkingFilter) return window.PiRemoteThinkingFilter.visibleMessageText(message);
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => (part && part.type === "text" ? part.text || "" : "")).filter(Boolean).join("\n");
}

// 全量载荷（清单/快照）任何时候都能直接应用；增量必须严格连续，
// 否则说明断线期间有遗漏——此时请桌面从最后一个连续序号补发，并丢弃这条越序的。
// 补发的载荷会重新加密，信封 id 与首次不同，所以去重必须靠 seq 而不是信封 id。
const FULL_STATE_PAYLOADS = new Set(["session_index", "session_snapshot", "snapshot"]);

function acceptSeq(payload) {
  const seq = typeof payload.seq === "number" ? payload.seq : 0;
  if (!seq) return true;
  if (FULL_STATE_PAYLOADS.has(payload.type)) {
    if (seq > state.seq) state.seq = seq;
    return true;
  }
  if (!state.seq) {
    state.seq = seq;
    return true;
  }
  if (seq <= state.seq) return false;
  if (seq === state.seq + 1) {
    state.seq = seq;
    return true;
  }
  requestResync();
  return false;
}

function applyPayload(payload) {
  if (!acceptSeq(payload)) return undefined;
  if (payload.type === "session_index") return applyIndex(payload.index);
  if (payload.type === "session_snapshot") return applySessionSnapshot(payload);
  if (payload.type === "snapshot") return applyDesktopSnapshot(payload);
  if (payload.type === "events") return applyEvents(payload);
  if (payload.type === "command_result") return applyCommandResult(payload);
  if (payload.type === "device_ready") return applyDeviceReady(payload);
  if (payload.type === "revoked") return applyRevoked(payload);
  return undefined;
}

function applyDeviceReady(payload) {
  if (payload.deviceId !== state.device.id) return undefined;
  state.revoked = false;
  showNotice("");
  return undefined;
}

function applyRevoked(payload) {
  if (payload.deviceId && payload.deviceId !== state.device.id) return undefined;
  state.revoked = true;
  setConnection("已被撤销", "error");
  showNotice("这台设备已在桌面端被撤销。请重新扫码配对。", "error");
  if (state.socket) {
    try {
      state.socket.close();
    } catch {
      // 忽略
    }
  }
  return undefined;
}

function applyIndex(index) {
  if (!index || typeof index !== "object") return undefined;
  state.index = {
    revision: index.revision || 0,
    projects: Array.isArray(index.projects) ? index.projects : [],
    activeFile: index.activeFile || "",
    sessions: Array.isArray(index.sessions) ? index.sessions : [],
  };
  state.greeted = true;
  clearIndexRetry();
  showNotice("");
  renderList();
  if (state.view === "session") renderWorkspace();
  return undefined;
}

function adoptBundle(entry, bundle) {
  entry.bundle = bundle || null;
  entry.messages = bundle && Array.isArray(bundle.messages) ? bundle.messages : [];
  entry.loaded = !!bundle;
  // 快照回来后把还没被桌面回显的乐观消息接回队尾，避免闪烁掉字。
  for (const echo of entry.pendingEcho) entry.messages.push(echo);
  if (bundle) queueSave(entry);
}

/** 写 IndexedDB 是主线程可感知的开销：合并到空闲后一次写入。 */
function queueSave(entry) {
  if (state.saveTimers.has(entry.file)) return;
  const timer = setTimeout(() => {
    state.saveTimers.delete(entry.file);
    const bundle = entry.bundle;
    if (!bundle) return;
    RemoteStore.saveSession(entry.file, {
      bundle,
      messages: entry.messages.filter((message) => !message.__pending),
      title: (bundle.state && bundle.state.sessionName) || "",
      cwd: bundle.cwd || "",
    });
  }, SAVE_DEBOUNCE_MS);
  if (typeof timer.unref === "function") timer.unref();
  state.saveTimers.set(entry.file, timer);
}

function applySessionSnapshot(payload) {
  const file = payload.file || "";
  if (!file) return undefined;
  const entry = sessionState(file);
  entry.error = payload.error || "";
  adoptBundle(entry, payload.bundle);
  entry.interaction = Array.isArray(payload.interactions) && payload.interactions.length
    ? payload.interactions[payload.interactions.length - 1]
    : null;
  if (state.current === file) {
    state.fullRebuild = true;
    state.expandedHistory = false;
    showNotice(entry.error || "");
    renderWorkspace();
  }
  return undefined;
}

/** 兼容桌面发来的「当前会话」快照：把它并入对应会话的状态。 */
function applyDesktopSnapshot(payload) {
  const bundle = payload.bundle;
  const file = bundle && bundle.state && bundle.state.sessionFile;
  if (!file) return undefined;
  return applySessionSnapshot({
    file,
    bundle,
    interactions: payload.interactions,
  });
}

function updateMessage(entry, message) {
  if (!message || !message.role) return;
  const last = entry.messages.at(-1);
  if (last && last.role === message.role && message.role === "assistant") entry.messages[entry.messages.length - 1] = message;
  else entry.messages.push(message);
}

function applyAssistantEvent(entry, event) {
  if (!event || !["text_start", "text_delta", "text_end"].includes(event.type)) return false;
  const last = entry.messages.at(-1);
  const message = last && last.role === "assistant" ? last : { role: "assistant", content: [] };
  if (entry.messages.at(-1) !== message) entry.messages.push(message);
  const content = Array.isArray(message.content) ? [...message.content] : [];
  const index = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
  const part = content[index] && content[index].type === "text" ? content[index] : { type: "text", text: "" };
  if (event.type === "text_start") part.text = "";
  if (event.type === "text_end" && typeof event.content === "string") part.text = event.content;
  if (event.type === "text_delta" && typeof event.delta === "string") part.text = `${part.text || ""}${event.delta}`;
  content[index] = part;
  message.content = content;
  return true;
}

function dropEcho(entry, message) {
  if (!entry.pendingEcho.length || !message || message.role !== "user") return;
  const text = textOf(message).trim();
  const match = entry.pendingEcho.find((echo) => textOf(echo).trim() === text);
  if (!match) return;
  entry.pendingEcho = entry.pendingEcho.filter((echo) => echo !== match);
  entry.messages = entry.messages.filter((item) => item !== match);
}

function applyEvent(entry, event) {
  if (!event || !event.type) return;
  if (event.type === "message_start" || event.type === "message_end") {
    dropEcho(entry, event.message);
    updateMessage(entry, event.message);
  }
  if (event.type === "message_update") {
    if (event.message) {
      dropEcho(entry, event.message);
      updateMessage(entry, event.message);
    } else {
      applyAssistantEvent(entry, event.assistantMessageEvent);
    }
  }
  if (event.type === "tool_execution_start") entry.activity.push(`正在执行：${event.toolName || "工具"}`);
  if (event.type === "tool_execution_end") entry.activity.push(`${event.toolName || "工具"}：${event.isError ? "失败" : "完成"}`);
  if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) {
    entry.interaction = event;
  }
}

function applyEvents(payload) {
  const file = payload.file || state.index.activeFile || state.current;
  if (!file) return undefined;
  const entry = sessionState(file);
  for (const event of Array.isArray(payload.events) ? payload.events : []) applyEvent(entry, event);
  if (entry.bundle) queueSave(entry);
  if (state.current === file) scheduleRender();
  return undefined;
}

function applyCommandResult(payload) {
  const response = payload.response;
  const file = payload.file || state.current;
  const entry = file ? sessionState(file) : null;
  state.navigationBusy = false;
  if (!response || response.success === false) {
    if (state.pendingEditor) {
      state.pendingEditor.querySelectorAll("button, textarea").forEach((control) => { control.disabled = false; });
      state.pendingEditor = null;
    }
    if (entry && payload.localId) {
      const failed = entry.pendingEcho.find((echo) => echo.__echoId === payload.localId);
      if (failed) {
        failed.__failed = true;
        scheduleRender();
      }
    }
    showNotice((response && response.error) || "桌面端拒绝了该操作", "error");
    return undefined;
  }
  showNotice("");
  scheduleRender();
  return undefined;
}

function notifyUser(text) {
  try {
    if (!RemoteStore.settings().notifications) return;
    if (document.visibilityState === "visible") return;
    if (window.Notification && Notification.permission === "granted") {
      new Notification("PI Desktop", { body: text, tag: "pi-remote" });
    }
  } catch {
    // 通知失败不打断主流程
  }
}

async function subscribePush() {
  try {
    if (!state.vapidKey || !navigator.serviceWorker || !window.PushManager) return;
    if (!RemoteStore.settings().notifications) return;
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const subscription = existing || await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: bytesFromBase64Url(state.vapidKey),
    });
    const raw = subscription.toJSON();
    sendPlain({ type: "push_subscribe", subscription: { endpoint: raw.endpoint, keys: raw.keys } });
  } catch {
    // 不支持推送时保持纯 WebSocket 唤醒
  }
}

// --- 会话清单 -------------------------------------------------------------

function projectName(cwd) {
  return String(cwd || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "未命名项目";
}

function relativeTime(value) {
  if (!value) return "";
  const delta = Date.now() - value;
  if (delta < 60000) return "刚刚";
  if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`;
  return `${Math.floor(delta / 86400000)} 天前`;
}

function sessionRow(session) {
  const row = document.createElement("button");
  row.type = "button";
  row.dataset.file = session.file;
  const dot = document.createElement("span");
  dot.className = "session-dot";
  const body = document.createElement("span");
  body.className = "session-body";
  const head = document.createElement("span");
  head.className = "session-head";
  const title = document.createElement("strong");
  const when = document.createElement("em");
  head.append(title, when);
  const meta = document.createElement("span");
  meta.className = "session-meta";
  const project = document.createElement("span");
  project.className = "session-project";
  meta.appendChild(project);
  const preview = document.createElement("span");
  preview.className = "session-preview";
  body.append(head, meta, preview);
  row.append(dot, body);
  row.addEventListener("click", () => openSession(session.file));
  row.parts = { dot, title, when, meta, project, preview };
  paintRow(row, session);
  return row;
}

function rowSignature(session) {
  return [session.state, session.title, session.project, session.preview, session.active, Math.floor((session.updatedAt || 0) / 30000)].join("|");
}

/** 只写真正变了的属性：清单每 250ms 会刷新一次，重建 DOM 会明显掉帧。 */
function paintRow(row, session) {
  const signature = rowSignature(session);
  if (row.signature === signature) return;
  row.signature = signature;
  const parts = row.parts;
  row.className = `session-row ${session.state}`;
  parts.dot.className = `session-dot ${session.state}`;
  parts.dot.title = STATE_LABEL[session.state] || "";
  parts.title.textContent = session.title || "未命名对话";
  parts.when.textContent = relativeTime(session.updatedAt);
  parts.project.textContent = session.project || projectName(session.cwd);
  const badges = [];
  if (session.state !== "idle") badges.push([session.state, STATE_LABEL[session.state]]);
  if (session.active) badges.push(["desktop", "桌面正在看"]);
  while (parts.meta.children.length > 1) parts.meta.lastChild.remove();
  for (const [kind, label] of badges) {
    const badge = document.createElement("span");
    badge.className = `session-badge ${kind}`;
    badge.textContent = label;
    parts.meta.appendChild(badge);
  }
  parts.preview.textContent = session.preview || "";
  parts.preview.hidden = !session.preview;
}

function groupTitle(text, count) {
  const heading = document.createElement("h2");
  heading.className = "list-group";
  heading.textContent = `${text} · ${count}`;
  return heading;
}

function renderList() {
  if (state.view !== "list") return;
  const sessions = state.index.sessions;
  // 还没拿到任何数据时保留骨架屏，不要先闪一下空白。
  if (!state.greeted && !sessions.length) return;
  const groups = [
    ["待你确认", sessions.filter((session) => session.state === "attention")],
    ["运行中", sessions.filter((session) => session.state === "running")],
    ["全部会话", sessions.filter((session) => session.state !== "attention" && session.state !== "running")],
  ].filter(([, items]) => items.length);
  const wanted = [];
  for (const [label, items] of groups) {
    wanted.push({ key: `g:${label}`, label, count: items.length });
    for (const session of items) wanted.push({ key: `s:${session.file}`, session });
  }
  const body = elements.listBody;
  const previous = state.rows;
  const next = new Map();
  let cursor = body.firstChild;
  for (const item of wanted) {
    let node = previous.get(item.key);
    if (node && item.session) paintRow(node, item.session);
    else if (node) node.textContent = `${item.label} · ${item.count}`;
    else node = item.session ? sessionRow(item.session) : groupTitle(item.label, item.count);
    if (cursor === node) cursor = cursor.nextSibling;
    else body.insertBefore(node, cursor);
    next.set(item.key, node);
  }
  while (cursor) {
    const dead = cursor;
    cursor = cursor.nextSibling;
    dead.remove();
  }
  state.rows = next;
  elements.listEmpty.hidden = sessions.length > 0 || !state.greeted;
  renderListFoot();
}

function renderListFoot() {
  elements.listFoot.replaceChildren();
  const status = document.createElement("span");
  status.className = `foot-status ${state.desktopOnline ? "online" : "offline"}`;
  status.textContent = state.desktopOnline ? "桌面在线" : "桌面离线";
  const settings = RemoteStore.settings();
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = `foot-toggle ${settings.notifications ? "on" : ""}`;
  toggle.textContent = settings.notifications ? "通知已开" : "通知已关";
  toggle.addEventListener("click", async () => {
    const next = !RemoteStore.settings().notifications;
    RemoteStore.saveSettings({ notifications: next });
    if (next && window.Notification && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // 用户拒绝即保持关闭
      }
    }
    if (next) subscribePush();
    renderListFoot();
  });
  const device = document.createElement("span");
  device.className = "foot-device";
  device.textContent = state.device ? state.device.name : "";
  elements.listFoot.append(status, toggle, device);
}

function tap(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    // 不支持震动就静默跳过
  }
}

/** 会话页从右侧推入、清单向左退让，返回时反向；与原生栈式导航一致。 */
function showList() {
  const leaving = state.view === "session";
  state.view = "list";
  elements.list.hidden = false;
  elements.list.classList.remove("pushed");
  elements.back.hidden = true;
  if (leaving) {
    elements.workspace.classList.remove("settled");
    elements.workspace.classList.add("enter-right");
    setTimeout(() => {
      if (state.view === "list") elements.workspace.hidden = true;
    }, 300);
  } else {
    elements.workspace.hidden = true;
  }
  showNotice("");
  renderList();
  requestIndex();
}

async function openSession(file) {
  if (!file || state.current === file && state.view === "session") return;
  tap(8);
  const previous = state.current;
  state.current = file;
  state.view = "session";
  state.fullRebuild = true;
  state.expandedHistory = false;
  elements.workspace.hidden = false;
  elements.workspace.classList.add("enter-right");
  elements.back.hidden = false;
  // 强制一帧后再落位，动画才会真正播出来。
  void elements.workspace.offsetWidth;
  elements.workspace.classList.remove("enter-right");
  elements.workspace.classList.add("settled");
  elements.list.classList.add("pushed");
  elements.conversation.scrollTop = 0;
  try {
    history.pushState({ session: file }, "");
  } catch {
    // 某些内置浏览器禁用 pushState，退化为只用返回按钮
  }
  const entry = sessionState(file);
  // 订阅、渲染模块、本机缓存三件事并行，谁也不等谁。
  const subscribing = subscribeSession(file);
  // 渲染模块到位前先用纯文本显示，到位后再整块升级为 Markdown，绝不卡住打开动作。
  ensureRenderers().then(() => {
    if (state.view !== "session") return;
    state.fullRebuild = true;
    renderNow();
  });
  if (previous && previous !== file) unsubscribeSession(previous);
  if (!entry.loaded) {
    const meta = indexEntry(file);
    if (meta) {
      elements.project.textContent = meta.project || "";
      elements.title.textContent = meta.title || "会话";
    }
    const cached = await RemoteStore.loadSession(file);
    if (cached && cached.bundle && state.current === file && !entry.loaded) {
      entry.bundle = cached.bundle;
      entry.messages = Array.isArray(cached.messages) ? cached.messages : [];
      showNotice("本机缓存，正在同步最新内容…");
    }
  }
  renderNow();
  await subscribing;
}

// --- 会话视图 -------------------------------------------------------------

function messageKey(message, index) {
  const entry = message.__historyEntryId || (message.remoteSelector && message.remoteSelector.entryId) || "";
  const status = message.__failed ? "failed" : message.__pending ? "pending" : "done";
  return `${message.role}:${entry || index}:${textOf(message).length}:${Array.isArray(message.content) ? message.content.length : 1}:${status}`;
}

function runRender() {
  state.renderQueued = false;
  state.lastRenderAt = Date.now();
  if (state.view === "session") renderWorkspace();
  else renderList();
}

/** 合并高频重绘：流式增量按 RENDER_MIN_MS 节流，用户操作走 renderNow。 */
function scheduleRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  const wait = Math.max(0, RENDER_MIN_MS - (Date.now() - state.lastRenderAt));
  if (wait > 0) {
    state.renderTimer = setTimeout(runRender, wait);
    return;
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(runRender);
  else setTimeout(runRender, 16);
}

function renderNow() {
  if (state.renderTimer) clearTimeout(state.renderTimer);
  state.renderTimer = null;
  runRender();
}

function nearBottom() {
  return elements.conversation.scrollHeight - elements.conversation.scrollTop - elements.conversation.clientHeight < 160;
}

function userEditable(message) {
  if (!message || message.role !== "user" || message.__pending || !textOf(message).trim()) return false;
  return !Array.isArray(message.content) || message.content.every((part) => part && part.type === "text");
}

function editUserMessage(message, block) {
  const text = textOf(message);
  const editor = document.createElement("form");
  editor.className = "message-editor";
  editor.innerHTML = '<textarea rows="3" aria-label="编辑消息"></textarea><div><button type="button" class="button quiet">取消</button><button class="button primary" type="submit">发送修改</button></div>';
  const input = editor.querySelector("textarea");
  input.value = text;
  editor.querySelector('[type="button"]').addEventListener("click", () => editor.remove());
  editor.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) return;
    editor.querySelectorAll("button, textarea").forEach((control) => { control.disabled = true; });
    state.pendingEditor = editor;
    showNotice("正在从这条消息创建新分支并重新发送…");
    const selector = message.remoteSelector || { entryId: message.__historyEntryId || "", rawText: text };
    const sent = await send({ type: "command", command: { type: "edit_message", ...selector, message: value } });
    if (!sent) {
      state.pendingEditor = null;
      editor.querySelectorAll("button, textarea").forEach((control) => { control.disabled = false; });
    }
  });
  block.appendChild(editor);
  input.focus();
}

function buildMessageNode(message) {
  const text = textOf(message).trim();
  const failed = !!message.__failed;
  const block = document.createElement("article");
  block.className = `message ${message.role}${message.__pending && !failed ? " pending" : ""}${failed ? " failed" : ""}`;
  const label = document.createElement("strong");
  label.textContent = message.role === "assistant"
    ? "PI"
    : failed ? "你 · 发送失败" : message.__pending ? "你 · 发送中" : "你";
  const content = document.createElement("div");
  content.className = "message-content";
  if (message.role === "assistant" && window.Markdown) content.innerHTML = window.Markdown.renderCached(text);
  else content.textContent = text;
  block.append(label, content);
  if (userEditable(message)) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "message-edit";
    edit.textContent = "编辑";
    edit.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!block.querySelector(".message-editor")) editUserMessage(message, block);
    });
    block.appendChild(edit);
    // 默认收起，点一下气泡才露出操作，避免每条消息都挂一个按钮。
    content.addEventListener("click", () => {
      const showing = block.className.includes("acting");
      block.className = showing ? block.className.replace(" acting", "") : `${block.className} acting`;
      if (!showing) tap(4);
    });
  }
  return block;
}

function visibleMessages() {
  const entry = currentSession();
  if (!entry) return [];
  return entry.messages.filter((message) => message && ["user", "assistant"].includes(message.role) && textOf(message).trim());
}

function insertBeforeDetails(node) {
  if (state.detailsNode) elements.conversation.insertBefore(node, state.detailsNode);
  else elements.conversation.appendChild(node);
}

function updateMoreButton(start) {
  if (start > 0 && !state.expandedHistory) {
    if (!state.moreNode) {
      state.moreNode = document.createElement("button");
      state.moreNode.type = "button";
      state.moreNode.className = "show-more";
      state.moreNode.addEventListener("click", () => {
        state.expandedHistory = true;
        state.fullRebuild = true;
        scheduleRender();
      });
      elements.conversation.prepend(state.moreNode);
    }
    state.moreNode.textContent = `显示更早 ${start} 条消息`;
  } else if (state.moreNode) {
    state.moreNode.remove();
    state.moreNode = null;
  }
}

function renderMessages() {
  const stick = nearBottom();
  const messages = visibleMessages();
  const start = state.expandedHistory ? 0 : Math.max(0, messages.length - RENDER_LIMIT);
  if (state.fullRebuild || messages.length < state.anchorStart + state.nodes.length || start < state.anchorStart) {
    elements.conversation.replaceChildren();
    state.nodes = [];
    state.renderedKeys = [];
    state.anchorStart = start;
    state.detailsNode = null;
    state.moreNode = null;
    state.detailsSignature = "";
  }
  while (state.anchorStart < start && state.nodes.length) {
    state.nodes.shift().remove();
    state.renderedKeys.shift();
    state.anchorStart += 1;
  }
  updateMoreButton(start);
  for (let index = state.anchorStart + state.nodes.length; index < messages.length; index += 1) {
    const node = buildMessageNode(messages[index]);
    insertBeforeDetails(node);
    state.nodes.push(node);
    state.renderedKeys.push(messageKey(messages[index], index));
  }
  const last = messages.length - 1;
  if (last >= state.anchorStart && state.nodes.length) {
    const key = messageKey(messages[last], last);
    const slot = last - state.anchorStart;
    if (state.renderedKeys[slot] !== key) {
      const node = buildMessageNode(messages[last]);
      state.nodes[slot].replaceWith(node);
      state.nodes[slot] = node;
      state.renderedKeys[slot] = key;
    }
  }
  renderDetails();
  if (stick) elements.conversation.scrollTop = elements.conversation.scrollHeight;
  state.fullRebuild = false;
}

function detailsSignature(messages) {
  const last = messages.at(-1);
  return `${messages.length}:${last ? last.role : ""}:${Array.isArray(last && last.content) ? last.content.length : 0}`;
}

function renderDetails() {
  const entry = currentSession();
  const messages = entry ? entry.messages : [];
  // 工具与文件清单只随消息结构变化，流式追加文字时不必重算。
  const signature = detailsSignature(messages);
  if (signature === state.detailsSignature && state.detailsNode) return;
  state.detailsSignature = signature;
  const details = toolDetails(messages);
  if (!details.tools.length && !details.files.length) {
    if (state.detailsNode) {
      state.detailsNode.remove();
      state.detailsNode = null;
    }
    return;
  }
  if (!state.detailsNode) {
    state.detailsNode = document.createElement("div");
    state.detailsNode.className = "conversation-foot";
    elements.conversation.appendChild(state.detailsNode);
  }
  state.detailsNode.replaceChildren();
  appendCollapsed(state.detailsNode, "分析与执行过程", details.tools, "process");
  appendCollapsed(state.detailsNode, "文件变更", details.files, "files");
}

function toolDetails(messages) {
  const tools = [];
  const files = [];
  for (const message of messages) {
    const parts = Array.isArray(message && message.content) ? message.content : [];
    for (const part of parts) {
      if (!part || part.type !== "toolCall") continue;
      const name = part.name || "工具";
      tools.push(name);
      const args = part.arguments || part.input || part.args || {};
      if (["apply_patch", "edit", "write"].includes(name)) {
        const path = args.path || args.file_path || args.filePath;
        if (path) files.push(String(path));
      }
    }
    if (message && ["toolResult", "bashExecution", "custom"].includes(message.role)) tools.push(message.toolName || "执行结果");
  }
  return { tools, files: [...new Set(files)] };
}

function appendCollapsed(root, title, items, className) {
  if (!items.length) return;
  const details = document.createElement("details");
  details.className = `conversation-details ${className}`;
  const summary = document.createElement("summary");
  summary.textContent = `${title} · ${items.length}`;
  const list = document.createElement("ul");
  for (const item of items) {
    const row = document.createElement("li");
    row.textContent = item;
    list.appendChild(row);
  }
  details.append(summary, list);
  root.appendChild(details);
}

function respondInteraction(response) {
  const entry = currentSession();
  if (!entry || !entry.interaction) return;
  const id = entry.interaction.id;
  sendSessionCommand({ type: "extension_ui_response", id, ...response }).then((sent) => {
    if (!sent) return;
    entry.interaction = null;
    renderInteraction();
  });
}

function renderInteraction() {
  const entry = currentSession();
  const request = entry ? entry.interaction : null;
  elements.interaction.hidden = !request;
  elements.interaction.replaceChildren();
  if (!request) return;
  const title = document.createElement("strong");
  title.textContent = request.title || "需要确认";
  const message = document.createElement("p");
  message.textContent = request.message || "";
  elements.interaction.append(title, message);
  if (request.method === "select") {
    for (const value of request.options || []) elements.interaction.appendChild(buttonFor(value, () => respondInteraction({ value })));
  } else if (request.method === "confirm") {
    elements.interaction.append(
      buttonFor("否", () => respondInteraction({ confirmed: false })),
      buttonFor("是", () => respondInteraction({ confirmed: true }), "primary")
    );
  } else {
    const input = document.createElement(request.method === "editor" ? "textarea" : "input");
    input.value = request.prefill || "";
    input.placeholder = request.placeholder || "";
    elements.interaction.append(
      input,
      buttonFor("取消", () => respondInteraction({ cancelled: true })),
      buttonFor("确定", () => respondInteraction({ value: input.value }), "primary")
    );
  }
}

function buttonFor(label, action, style = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button ${style}`;
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function renderWorkspace() {
  if (state.view !== "session") return;
  const entry = currentSession();
  const bundle = entry ? entry.bundle : null;
  const meta = indexEntry(state.current);
  elements.workspace.hidden = false;
  for (const control of elements.form.elements) control.disabled = !entry;
  const session = (bundle && bundle.state) || {};
  elements.project.textContent = (meta && meta.project) || projectName(bundle && bundle.cwd) || "PI Desktop";
  elements.title.textContent = session.sessionName || (meta && meta.title) || "会话";
  elements.title.dataset.state = meta ? meta.state : "idle";
  renderMessages();
  renderInteraction();
}

// --- 发送与启动 -----------------------------------------------------------

/** 会话级命令：始终带上目标会话文件，桌面据此定向到对应频道。 */
async function sendSessionCommand(command, options = {}) {
  const file = state.current;
  if (!file) return false;
  const entry = sessionState(file);
  const localId = options.echo ? options.echo.__echoId : "";
  if (options.echo) {
    entry.pendingEcho.push(options.echo);
    entry.messages.push(options.echo);
    renderNow();
  }
  const sent = await send({ type: "command", file, localId, command });
  if (!sent && options.echo) {
    entry.pendingEcho = entry.pendingEcho.filter((item) => item !== options.echo);
    entry.messages = entry.messages.filter((item) => item !== options.echo);
    renderNow();
  }
  return sent;
}

let renderersPromise = null;

function loadScript(src) {
  return new Promise((resolve) => {
    const node = document.createElement("script");
    node.src = src;
    node.async = false;
    node.addEventListener("load", () => resolve(true));
    node.addEventListener("error", () => resolve(false));
    const host = document.head || document.body;
    if (!host) return resolve(false);
    host.appendChild(node);
    return undefined;
  });
}

/** 会话页才需要的渲染模块：首屏不下载，打开会话前或空闲时补上。 */
function ensureRenderers() {
  if (renderersPromise) return renderersPromise;
  renderersPromise = Promise.all([
    window.PiRemoteThinkingFilter ? true : loadScript("thinking-filter.js"),
    window.Markdown ? true : loadScript("markdown.js"),
  ]);
  return renderersPromise;
}

function prefetchRenderers() {
  const start = () => ensureRenderers();
  if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 2500 });
  else setTimeout(start, 1200);
}

function registerServiceWorker() {
  try {
    if (!navigator.serviceWorker || !window.isSecureContext) return;
    navigator.serviceWorker.register(new URL("sw.js", location.href)).catch(() => {});
    if (window.Notification && Notification.permission === "default") {
      document.addEventListener("pointerdown", function allow() {
        document.removeEventListener("pointerdown", allow);
        Notification.requestPermission().catch(() => {});
      });
    }
  } catch {
    // 不支持 Service Worker 时保持纯网页模式
  }
}

/** 无网络或桌面离线时，先用本机缓存把清单画出来，绝不白屏。 */
async function renderCachedList() {
  const rows = await RemoteStore.listSessions();
  // 真实清单已经到了就不要用缓存盖回去。
  if (!rows.length || state.greeted) return false;
  state.index = {
    revision: 0,
    projects: [],
    activeFile: "",
    sessions: rows.map((row) => ({
      file: row.file,
      cwd: row.cwd || "",
      project: projectName(row.cwd),
      title: row.title || "未命名对话",
      state: "idle",
      running: false,
      attention: false,
      preview: "",
      loaded: false,
      active: false,
      updatedAt: row.savedAt || 0,
    })),
  };
  renderList();
  return true;
}

elements.back.addEventListener("click", () => {
  tap(6);
  if (history.state && history.state.session) {
    history.back();
    return;
  }
  if (state.current) unsubscribeSession(state.current);
  state.current = "";
  showList();
});

// 安卓返回键与手势返回：先退回清单，而不是直接离开页面。
window.addEventListener("popstate", () => {
  if (state.view !== "session") return;
  if (state.current) unsubscribeSession(state.current);
  state.current = "";
  showList();
});

/** 输入框跟着内容长高，最多到 38dvh，和原生聊天输入一致。 */
function growComposer() {
  const box = elements.prompt;
  box.style.height = "auto";
  box.style.height = `${Math.min(box.scrollHeight, Math.round(window.innerHeight * 0.38))}px`;
}

function submitPrompt() {
  const message = elements.prompt.value.trim();
  if (!message) return;
  const echo = {
    role: "user",
    content: [{ type: "text", text: message }],
    __pending: true,
    __echoId: base64Url(randomBytes(8)),
  };
  elements.prompt.value = "";
  growComposer();
  tap(10);
  sendSessionCommand({ type: "prompt", message }, { echo });
}

elements.form.addEventListener("submit", (event) => {
  event.preventDefault();
  submitPrompt();
});

elements.prompt.addEventListener("input", growComposer);

// 手机软键盘的回车即发送；需要换行用 Shift+Enter（外接键盘）。
elements.prompt.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  submitPrompt();
});

// Markdown 渲染出的代码块自带复制按钮，这里补上手机端的实际复制动作。
elements.conversation.addEventListener("click", async (event) => {
  const button = event.target && event.target.closest ? event.target.closest("[data-copy]") : null;
  if (!button) return;
  const block = button.closest("pre");
  const code = block && block.querySelector("code");
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code.textContent || "");
    button.textContent = "已复制";
    tap(6);
    setTimeout(() => { button.textContent = "复制"; }, 1400);
  } catch {
    button.textContent = "复制失败";
    setTimeout(() => { button.textContent = "复制"; }, 1400);
  }
});

elements.abort.addEventListener("click", () => {
  tap(6);
  sendSessionCommand({ type: "abort" });
});

// 软键盘弹出时把可视高度还给页面，输入框不会被顶出屏幕。
if (window.visualViewport) {
  const fitKeyboard = () => {
    const overlap = Math.max(0, window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop);
    document.body.style.paddingBottom = overlap ? `${overlap}px` : "";
    if (state.view === "session" && overlap) elements.conversation.scrollTop = elements.conversation.scrollHeight;
  };
  window.visualViewport.addEventListener("resize", fitKeyboard);
  window.visualViewport.addEventListener("scroll", fitKeyboard);
}

// 下拉到顶再继续下拉：重新拉取会话清单。
let pullStart = 0;
elements.listBody.addEventListener("touchstart", (event) => {
  pullStart = elements.listBody.scrollTop <= 0 ? event.touches[0].clientY : 0;
}, { passive: true });
elements.listBody.addEventListener("touchmove", (event) => {
  if (!pullStart || elements.listBody.scrollTop > 0) return;
  if (event.touches[0].clientY - pullStart < 70) return;
  pullStart = 0;
  tap(8);
  setConnection("刷新中", "waiting");
  requestIndex();
}, { passive: true });

elements.refresh.addEventListener("click", async () => {
  if (!state.current) return;
  showNotice("正在同步会话…");
  await subscribeSession(state.current);
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  // 回到前台立刻重连并补齐，不等退避计时器。
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  state.reconnectAttempt = 0;
  if (!state.socket) connect();
  else if (state.desktopOnline) requestResync();
});

window.addEventListener("online", () => {
  state.reconnectAttempt = 0;
  if (!state.socket) connect();
});

async function boot() {
  if (!window.isSecureContext || !crypto.subtle) throw new Error("手机控制页面必须通过 HTTPS 打开");
  if (/MicroMessenger/i.test(navigator.userAgent)) document.body.classList.add("wechat-browser");
  registerServiceWorker();
  prefetchRenderers();
  state.device = RemoteStore.device();
  const fresh = pairingFromHash();
  if (fresh) rememberPairing(fresh);
  state.pairing = fresh || recallPairing();
  if (!state.pairing) {
    const cached = await renderCachedList();
    elements.pairRequired.hidden = cached;
    elements.list.hidden = !cached;
    if (cached) {
      setConnection("未配对", "waiting");
      showNotice("");
    }
    return;
  }
  state.view = "list";
  elements.list.hidden = false;
  setConnection("连接中");
  // 先起网络，再读本机缓存：磁盘和网络并行，握手不必等 IndexedDB 打开。
  connect();
  renderCachedList().catch(() => false);
}

boot().catch((error) => {
  elements.pairRequired.hidden = false;
  elements.pairRequired.querySelector("p").textContent = String(error && error.message ? error.message : error);
  setConnection("无法建立安全连接", "error");
});
