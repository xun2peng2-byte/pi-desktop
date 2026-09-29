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
// 一屏最多铺 40 轮对话，更早的留给「显示更早」按钮按需展开。
const TURN_LIMIT = 40;
// 流式渲染节流：桌面每 30ms 发一批，这里最多每 90ms 重绘一次。
// 眼睛看不出 11fps 与 30fps 的差别，但 Markdown 解析量少了三分之二。
const RENDER_MIN_MS = 90;
const SAVE_DEBOUNCE_MS = 900;
// 桌面没在这个时间内回显，就把乐观占位判成发送失败。
const ECHO_TIMEOUT_MS = 25000;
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
  epoch: "",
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
  turnNodes: [],
  turnSignatures: [],
  turnStart: 0,
  turnUi: new Map(),
  moreNode: null,
  expandedHistory: false,
  projectFilter: "",
  picker: null,
  filePreview: null,
  awaitingNewSession: false,
  pendingEditor: null,
  navigationBusy: false,
  vapidKey: "",
  lastRenderAt: 0,
  renderTimer: null,
  rows: new Map(),
  saveTimers: new Map(),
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
  interactionScrim: $("interaction-scrim"),
  form: $("prompt-form"),
  prompt: $("prompt"),
  abort: $("abort"),
  refresh: $("refresh-session"),
  newSession: $("new-session"),
  themeToggle: $("theme-toggle"),
  projectFilter: $("project-filter"),
  projectFilterLabel: $("project-filter-label"),
  sessionPicker: $("session-picker"),
  picker: $("picker"),
  pickerScrim: $("picker-scrim"),
  filePreview: $("file-preview"),
  filePreviewScrim: $("file-preview-scrim"),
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
  // 桌面每起一次进程就换一个 epoch，序号也随之从头数。
  // 不认这件事的话，重启后所有增量载荷都会因为「序号比旧游标小」被当成重复丢掉，
  // 手机看着还连着，其实再也收不到任何事件。
  if (payload.epoch && payload.epoch !== state.epoch) {
    adoptDesktopGeneration(payload.epoch, seq);
    return true;
  }
  if (!seq) return true;
  if (FULL_STATE_PAYLOADS.has(payload.type)) {
    // 全量载荷自带完整状态，可以把游标拉回它的位置。
    // 旧版桌面不带 epoch，重启后也靠这一条自愈。
    state.seq = seq;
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

/** 桌面换了一条新的流（多半是重启）：游标归零、重新订阅，未确认的消息按失败处理。 */
function adoptDesktopGeneration(epoch, seq) {
  const first = !state.epoch;
  state.epoch = epoch;
  state.seq = seq;
  if (first) return;
  // 桌面重启后订阅关系没了，不重新订阅就收不到当前会话的流。
  requestIndex();
  if (state.current) subscribeSession(state.current);
  // 重启前没被确认的消息已经随旧进程消失，别再挂着「发送中」。
  for (const entry of state.sessions.values()) failPendingEchoes(entry);
  scheduleRender();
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

/** 快照是桌面的真相：已经落进快照的乐观占位必须核销，否则同一条消息会显示两遍。
 *  按条数核销而不是按内容去重，用户真的连发两条一样的消息时不会被误消。 */
function reconcileEchoes(entry, messages) {
  if (!entry.pendingEcho.length) return;
  const landed = new Map();
  for (const message of messages) {
    if (!message || message.role !== "user" || message.__pending) continue;
    const text = textOf(message).trim();
    if (text) landed.set(text, (landed.get(text) || 0) + 1);
  }
  // 留下来的才会被 adoptBundle 重新接回队尾，核销掉的自然就消失了。
  entry.pendingEcho = entry.pendingEcho.filter((echo) => {
    const text = textOf(echo).trim();
    const left = landed.get(text) || 0;
    if (!left) return true;
    landed.set(text, left - 1);
    return false;
  });
}

function adoptBundle(entry, bundle) {
  entry.bundle = bundle || null;
  const messages = bundle && Array.isArray(bundle.messages) ? bundle.messages : [];
  entry.messages = messages;
  entry.loaded = !!bundle;
  if (bundle) reconcileEchoes(entry, messages);
  // 快照回来后把还没被桌面回显的乐观消息接回队尾，避免闪烁掉字。
  for (const echo of entry.pendingEcho) entry.messages.push(echo);
  if (bundle) queueSave(entry);
}

/** 迟迟等不到桌面回显：标成发送失败并给出重发入口，不要一直挂着「发送中」。
 *  标记失败后仍然留在 pendingEcho 里，万一后来快照证明它其实送达了，还能被核销掉。 */
function failPendingEchoes(entry) {
  if (!entry || !entry.pendingEcho.length) return false;
  let changed = false;
  for (const echo of entry.pendingEcho) {
    if (echo.__failed) continue;
    echo.__failed = true;
    changed = true;
  }
  return changed;
}

function armEchoTimeout(entry, echo) {
  const timer = setTimeout(() => {
    if (!entry.pendingEcho.includes(echo) || echo.__failed) return;
    echo.__failed = true;
    if (state.current === entry.file) renderNow();
  }, ECHO_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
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

/** dsh / codex 适配器会把同一条用户消息连发 message_start 和 message_end，
 *  两次经过中继后是两个内容相同的对象；靠时间戳 + 正文认出来，只上一次屏。 */
function sameUserMessage(a, b) {
  if (!a || !b || a.role !== "user" || b.role !== "user") return false;
  if (!a.timestamp || !b.timestamp || a.timestamp !== b.timestamp) return false;
  return textOf(a).trim() === textOf(b).trim();
}

function updateMessage(entry, message) {
  if (!message || !message.role) return;
  const last = entry.messages.at(-1);
  if (last && last.role === message.role && message.role === "assistant") {
    entry.messages[entry.messages.length - 1] = message;
    return;
  }
  if (last === message || sameUserMessage(last, message)) {
    entry.messages[entry.messages.length - 1] = message;
    return;
  }
  entry.messages.push(message);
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

/** 返回 true 表示这条事件要立刻上屏，不能等流式节流的下一帧。 */
function applyEvent(entry, event) {
  if (!event || !event.type) return false;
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
    // 待确认的抽屉是在等人回答，晚 90ms 出现会让人以为没反应。
    return true;
  }
  if ((event.type === "extension_ui_resolved" || event.type === "codex_ui_resolved") && entry.interaction?.id === event.id) {
    entry.interaction = null;
    return true;
  }
  return false;
}

function applyEvents(payload) {
  const file = payload.file || state.index.activeFile || state.current;
  if (!file) return undefined;
  const entry = sessionState(file);
  let urgent = false;
  for (const event of Array.isArray(payload.events) ? payload.events : []) {
    if (applyEvent(entry, event)) urgent = true;
  }
  if (entry.bundle) queueSave(entry);
  if (state.current !== file) return undefined;
  if (urgent) renderNow();
  else scheduleRender();
  return undefined;
}

function applyCommandResult(payload) {
  if (applyFilePreviewResult(payload)) return undefined;
  const response = payload.response;
  const file = payload.file || state.current;
  const entry = file ? sessionState(file) : null;
  state.navigationBusy = false;
  if (!response || response.success === false) {
    if (state.awaitingNewSession) {
      state.awaitingNewSession = false;
      if (elements.newSession) elements.newSession.disabled = false;
    }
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
  if (state.awaitingNewSession) {
    state.awaitingNewSession = false;
    if (elements.newSession) elements.newSession.disabled = false;
    const created = response.data && response.data.file;
    // 桌面回执里带着新会话的文件名，直接推进会话页，不必等清单刷新。
    if (created) openSession(created);
  }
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

// --- 主题切换 -------------------------------------------------------------
// 顺序是「跟随系统 → 浅色 → 深色」，选择存在本机，首屏由 remote-store.js 直接落到 <html>。

const THEME_ORDER = ["auto", "light", "dark"];
const THEME_LABEL = { auto: "跟随系统", light: "浅色", dark: "深色" };
const THEME_ICON = {
  auto: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/></svg>',
  light: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M4.2 12H2M22 12h-2.2M6.3 6.3 4.8 4.8M19.2 19.2l-1.5-1.5M6.3 17.7l-1.5 1.5M19.2 4.8l-1.5 1.5"/></svg>',
  dark: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.2A8.4 8.4 0 0 1 9.8 4a8.6 8.6 0 1 0 10.2 10.2z"/></svg>',
};

function renderThemeButton() {
  const button = elements.themeToggle;
  if (!button) return;
  const theme = RemoteStore.settings().theme;
  button.innerHTML = THEME_ICON[theme] || THEME_ICON.auto;
  const label = `主题：${THEME_LABEL[theme] || THEME_LABEL.auto}`;
  button.title = label;
  if (button.setAttribute) button.setAttribute("aria-label", label);
}

function cycleTheme() {
  const current = RemoteStore.settings().theme;
  const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length];
  RemoteStore.saveSettings({ theme: next });
  renderThemeButton();
  tap(6);
}

/** 「跟随系统」时，系统在浅深之间切换要立刻跟上。 */
function watchSystemTheme() {
  if (!window.matchMedia) return;
  const query = window.matchMedia("(prefers-color-scheme: light)");
  const follow = () => {
    if (RemoteStore.settings().theme === "auto") RemoteStore.applyTheme("auto");
  };
  if (query.addEventListener) query.addEventListener("change", follow);
  else if (query.addListener) query.addListener(follow);
}

// --- 选择抽屉：项目筛选、会话切换、新建会话都用这一套 ----------------------
// 系统原生的 <select> 在安卓上是一张灰白弹窗，和整页的观感割裂，
// 所以统一走自绘的底部抽屉：一行一项、当前项打勾、点抽屉外即取消。

const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

function closePicker() {
  state.picker = null;
  if (elements.picker) {
    elements.picker.hidden = true;
    elements.picker.replaceChildren();
  }
  if (elements.pickerScrim) elements.pickerScrim.hidden = true;
}

function pickerRow(option, value, onPick) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `picker-row${option.value === value ? " selected" : ""}`;
  if (row.setAttribute) row.setAttribute("role", "option");
  const body = document.createElement("span");
  body.className = "picker-row-body";
  const label = document.createElement("span");
  label.className = "picker-row-label";
  label.textContent = option.label;
  body.appendChild(label);
  if (option.note) {
    const note = document.createElement("span");
    note.className = "picker-row-note";
    note.textContent = option.note;
    body.appendChild(note);
  }
  const check = document.createElement("span");
  check.className = "picker-row-check";
  check.innerHTML = CHECK_ICON;
  row.append(body, check);
  row.addEventListener("click", () => {
    closePicker();
    tap(6);
    onPick(option.value);
  });
  return row;
}

function openPicker({ title, options, value, empty, onPick }) {
  if (!elements.picker) return;
  state.picker = title;
  elements.picker.replaceChildren();
  const heading = document.createElement("h2");
  heading.className = "picker-title";
  heading.textContent = title;
  const list = document.createElement("div");
  list.className = "picker-list";
  if (list.setAttribute) list.setAttribute("role", "listbox");
  if (!options.length) {
    const none = document.createElement("p");
    none.className = "picker-empty";
    none.textContent = empty || "暂时没有可选项";
    list.appendChild(none);
  }
  for (const option of options) list.appendChild(pickerRow(option, value, onPick));
  elements.picker.append(heading, list);
  elements.picker.hidden = false;
  if (elements.pickerScrim) elements.pickerScrim.hidden = false;
  tap(4);
}

// --- 项目筛选 -------------------------------------------------------------

/** 桌面已打开的项目，加上会话里出现过的目录，按会话数给出注脚。 */
function projectEntries() {
  const counts = new Map();
  for (const session of state.index.sessions) {
    const cwd = session.cwd || "";
    if (cwd) counts.set(cwd, (counts.get(cwd) || 0) + 1);
  }
  const cwds = [...new Set([...state.index.projects, ...counts.keys()])];
  return cwds.map((cwd) => ({ cwd, label: projectName(cwd), count: counts.get(cwd) || 0 }));
}

function filteredSessions() {
  if (!state.projectFilter) return state.index.sessions;
  return state.index.sessions.filter((session) => (session.cwd || "") === state.projectFilter);
}

function renderProjectFilter() {
  const button = elements.projectFilter;
  if (!button) return;
  const entries = projectEntries();
  // 只有一个项目时筛选没有意义，整条工具栏收起来。
  const useless = entries.length < 2;
  button.hidden = useless;
  if (button.parentElement) button.parentElement.hidden = useless;
  if (useless && state.projectFilter) state.projectFilter = "";
  button.className = `picker-button${state.projectFilter ? " filtered" : ""}`;
  if (!elements.projectFilterLabel) return;
  const picked = entries.find((entry) => entry.cwd === state.projectFilter);
  elements.projectFilterLabel.textContent = picked ? picked.label : "全部项目";
}

function openProjectFilter() {
  const all = { value: "", label: "全部项目", note: `${state.index.sessions.length} 个会话` };
  const options = projectEntries().map((entry) => ({
    value: entry.cwd,
    label: entry.label,
    note: `${entry.count} 个会话 · ${entry.cwd}`,
  }));
  openPicker({
    title: "筛选项目",
    value: state.projectFilter,
    options: [all, ...options],
    empty: "桌面端还没有打开任何项目",
    onPick: (cwd) => {
      state.projectFilter = cwd;
      renderProjectFilter();
      renderList();
    },
  });
}

// --- 会话切换 -------------------------------------------------------------

function sessionOption(session) {
  return {
    value: session.file,
    label: session.title || "未命名对话",
    note: [
      session.project || projectName(session.cwd),
      session.state !== "idle" ? STATE_LABEL[session.state] : "",
      relativeTime(session.updatedAt),
    ].filter(Boolean).join(" · "),
  };
}

function openSessionPicker() {
  const meta = indexEntry(state.current);
  const cwd = meta ? meta.cwd || "" : "";
  // 同项目的会话排在前面：切会话多半是在同一个项目里来回跳。
  const sessions = state.index.sessions;
  const near = sessions.filter((session) => (session.cwd || "") === cwd);
  const far = sessions.filter((session) => (session.cwd || "") !== cwd);
  openPicker({
    title: "切换会话",
    value: state.current,
    options: [...near, ...far].map(sessionOption),
    empty: "桌面端还没有会话",
    onPick: (file) => openSession(file),
  });
}

// --- 新建会话 -------------------------------------------------------------

async function sendNewSession(cwd) {
  state.awaitingNewSession = true;
  if (elements.newSession) elements.newSession.disabled = true;
  showNotice("正在桌面端新建会话…");
  const sent = await send({ type: "command", command: { type: "new_session", cwd: cwd || "" } });
  if (sent) return;
  state.awaitingNewSession = false;
  if (elements.newSession) elements.newSession.disabled = false;
  showNotice("桌面端离线，暂时无法新建会话", "error");
}

/** 多个项目时先问在哪个项目里建；只有一个项目就直接建。 */
function requestNewSession() {
  if (state.awaitingNewSession) return undefined;
  const entries = projectEntries();
  if (entries.length < 2) return sendNewSession(entries.length ? entries[0].cwd : "");
  const meta = indexEntry(state.current);
  const preferred = state.projectFilter || (meta && meta.cwd) || "";
  return openPicker({
    title: "在哪个项目里新建会话",
    value: preferred,
    options: entries.map((entry) => ({ value: entry.cwd, label: entry.label, note: entry.cwd })),
    empty: "桌面端还没有打开任何项目",
    onPick: (cwd) => sendNewSession(cwd),
  });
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
  renderProjectFilter();
  const sessions = filteredSessions();
  // 还没拿到任何数据时保留骨架屏，不要先闪一下空白。
  if (!state.greeted && !state.index.sessions.length) return;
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
  elements.listEmpty.textContent = state.projectFilter
    ? "这个项目下还没有会话。点顶栏的「+」可以直接新建一个。"
    : "桌面端还没有会话。点顶栏的「+」可以直接新建一个。";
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

/** 顶栏在会话页要给标题让位：用 body 类而不是逐个元素改 hidden。 */
function setViewClass(view) {
  const body = document.body;
  if (!body || !body.classList) return;
  body.classList.toggle("session-view", view === "session");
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
  closePicker();
  closeFilePreview();
  setViewClass("list");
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
  // 折叠状态按轮次记在 key 上，换会话时不能让上一会话的 key 串过来。
  if (previous !== file) state.turnUi.clear();
  setViewClass("session");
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
  if (failed) {
    // 发送失败的消息要能救回来：点一下原地重发，不必重新打字。
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "message-edit";
    retry.textContent = "重发";
    retry.addEventListener("click", (event) => {
      event.stopPropagation();
      resendMessage(message);
    });
    block.appendChild(retry);
  }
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

// --- 分析与执行过程：与桌面端同一套分组与折叠方式 -------------------------
// 桌面把「思考 / 阶段说明 / 工具批次」收进每一轮的折叠区，只把最终答复留在正文；
// 手机端沿用同一套结构，工具图标也取自共享的 tool-icons.js，两端看到的是同一件事。

const CHEVRON_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
const TERMINAL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2"/></svg>';
const FILES_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg>';
const FILE_TOOLS = new Set(["edit", "write", "apply_patch"]);
const REASONING_SUMMARY_LIMIT = 180;

/** 共享的工具图标与中文动作名；懒加载还没到位时退回纯文字，绝不卡住首屏。 */
function toolIcons() {
  return window.PiToolIcons || null;
}

function toolLabelOf(name) {
  const icons = toolIcons();
  return icons ? icons.toolRowLabel(name) : name || "工具";
}

function toolPreviewOf(tool) {
  const icons = toolIcons();
  return icons ? icons.toolKeyArg(tool.args, tool.name) : "";
}

function iconSpan(svg, extra = "") {
  const span = document.createElement("span");
  span.className = `tool-leading${extra ? ` ${extra}` : ""}`;
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = svg;
  return span;
}

function toolIconSpan(name) {
  const icons = toolIcons();
  if (!icons) return iconSpan(TERMINAL_ICON, "stroked");
  return iconSpan(icons.toolIconSvg(icons.toolIconName(name)));
}

function chevronSpan() {
  const span = document.createElement("span");
  span.className = "turn-chevron";
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = CHEVRON_ICON;
  return span;
}

/** 折叠区的开合状态按轮次记住：重绘（流式追加）不会把用户展开的内容收回去。 */
function turnUi(key) {
  let ui = state.turnUi.get(key);
  if (!ui) {
    ui = { process: false, files: false, open: new Set() };
    state.turnUi.set(key, ui);
  }
  return ui;
}

function collectTurnFile(turn, tool) {
  if (!FILE_TOOLS.has(tool.name)) return;
  const args = tool.args || {};
  const path = args.path || args.file_path || args.filePath || toolPreviewOf(tool);
  if (path && !turn.files.includes(path)) turn.files.push(path);
}

function thinkingParts(message) {
  const parts = Array.isArray(message && message.content) ? message.content : [];
  return parts
    .filter((part) => part && part.type === "thinking" && !part.redacted && String(part.thinking || "").trim())
    .map((part) => String(part.thinking));
}

/** 一轮里排在最后、且没有被工具打断的助手文字就是最终答复，其余都算过程。 */
function splitTurn(turn) {
  let cut = turn.items.length;
  while (cut > 0 && turn.items[cut - 1].kind === "note") cut -= 1;
  turn.process = turn.items.slice(0, cut);
  turn.answer = turn.items.slice(cut);
  turn.notes = turn.process.filter((item) => item.kind !== "activity").length;
  turn.ops = turn.process.reduce((sum, item) => sum + (item.kind === "activity" ? item.tools.length : 0), 0);
}

/** 消息流 → 轮次。与桌面 chat-history.js 的分块规则保持一致。 */
/** 重发一条失败的消息：清掉旧占位，按新的一条重新走发送流程。 */
function resendMessage(message) {
  const entry = currentSession();
  const text = textOf(message).trim();
  if (!entry || !text) return;
  entry.messages = entry.messages.filter((item) => item !== message);
  entry.pendingEcho = entry.pendingEcho.filter((item) => item !== message);
  state.fullRebuild = true;
  tap(8);
  const echo = {
    role: "user",
    content: [{ type: "text", text }],
    __pending: true,
    __echoId: base64Url(randomBytes(8)),
  };
  sendSessionCommand({ type: "prompt", message: text }, { echo });
}

function buildTurns(messages) {
  const turns = [];
  const byId = new Map();
  let turn = null;
  let group = null;
  const openTurn = (key) => {
    turn = { key, user: null, items: [], files: [], process: [], answer: [], notes: 0, ops: 0, running: false };
    turns.push(turn);
    group = null;
    return turn;
  };
  const openGroup = () => {
    if (group) return group;
    group = { kind: "activity", tools: [] };
    turn.items.push(group);
    return group;
  };
  messages.forEach((message, index) => {
    if (!message || !message.role) return;
    if (message.role === "user") {
      if (!textOf(message).trim() || /\[\[pi-desktop:(?:auto-retry|restart-recovery)\]\]/.test(textOf(message))) return;
      openTurn(message.__historyEntryId || (message.remoteSelector && message.remoteSelector.entryId) || `u${index}`);
      turn.user = message;
      return;
    }
    if (!turn) openTurn(`t${index}`);
    if (message.role === "assistant") {
      for (const text of thinkingParts(message)) {
        turn.items.push({ kind: "think", text });
        group = null;
      }
      const text = textOf(message).trim();
      if (text) {
        turn.items.push({ kind: "note", message, text });
        group = null;
      }
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (!part || part.type !== "toolCall") continue;
        const tool = {
          id: part.id || "",
          name: part.name || "工具",
          args: part.arguments || part.input || part.args || {},
          status: "running",
        };
        openGroup().tools.push(tool);
        if (tool.id) byId.set(tool.id, tool);
        collectTurnFile(turn, tool);
      }
      return;
    }
    if (message.role === "toolResult") {
      const known = byId.get(message.toolCallId);
      if (known) {
        known.status = message.isError ? "error" : "done";
        return;
      }
      const tool = {
        id: message.toolCallId || "",
        name: message.toolName || "工具",
        args: message.args && typeof message.args === "object" ? message.args : {},
        status: message.isError ? "error" : "done",
      };
      openGroup().tools.push(tool);
      if (tool.id) byId.set(tool.id, tool);
      collectTurnFile(turn, tool);
      return;
    }
    if (message.role === "bashExecution") {
      const failed = !!message.cancelled || (message.exitCode != null && message.exitCode !== 0);
      openGroup().tools.push({
        id: "",
        name: "bash",
        args: { command: message.command || "" },
        status: failed ? "error" : "done",
      });
    }
  });
  for (const item of turns) splitTurn(item);
  return turns;
}

function turnSignature(turn) {
  const parts = [turn.key, turn.answer.length, turn.files.length, turn.running ? "r" : ""];
  for (const item of turn.items) {
    if (item.kind === "activity") parts.push(`a${item.tools.map((tool) => `${tool.name}${tool.status[0]}`).join(",")}`);
    else parts.push(`${item.kind[0]}${item.text.length}`);
  }
  return parts.join("|");
}

function reasoningSummary(text) {
  const line = String(text || "").replaceAll("**", "").trim();
  if (!line) return "";
  const first = line.split("\n")[0];
  return first.length > REASONING_SUMMARY_LIMIT ? `${first.slice(0, REASONING_SUMMARY_LIMIT)}…` : first;
}

/** 折叠行的通用骨架：左侧折叠箭头 + 图标 + 标题，点整行开合。 */
function foldRow(className, labelClass, icon, title, onToggle) {
  const header = document.createElement("button");
  header.type = "button";
  header.className = className;
  header.setAttribute("aria-expanded", "false");
  const label = document.createElement("span");
  label.className = labelClass;
  label.textContent = title;
  header.append(chevronSpan(), icon, label);
  header.addEventListener("click", onToggle);
  return { header, label };
}

function buildThinkNode(item, ui, key) {
  const row = document.createElement("div");
  const body = document.createElement("div");
  body.className = "reasoning-body";
  body.textContent = item.text;
  const header = document.createElement("button");
  header.type = "button";
  header.className = "reasoning-header";
  const title = document.createElement("span");
  title.className = "reasoning-title";
  title.textContent = "思考";
  const summary = document.createElement("span");
  summary.className = "reasoning-summary";
  summary.textContent = reasoningSummary(item.text);
  const sep = document.createElement("span");
  sep.className = "tool-sep";
  header.append(chevronSpan(), toolIconSpan("think"), title, sep, summary);
  const paint = () => {
    const open = ui.open.has(key);
    row.className = `reasoning-row${open ? " expanded" : ""}`;
    header.setAttribute("aria-expanded", open ? "true" : "false");
  };
  header.addEventListener("click", () => {
    if (ui.open.has(key)) ui.open.delete(key);
    else ui.open.add(key);
    tap(4);
    paint();
  });
  row.append(header, body);
  paint();
  return row;
}

const PATH_TOOLS = new Set(["read", "edit", "write", "apply_patch", "read_image"]);

function buildToolRow(tool) {
  const preview = toolPreviewOf(tool);
  // 读过写过的文件，点一下就能在手机上看内容。
  const openable = PATH_TOOLS.has(tool.name) && preview && !preview.includes(" ");
  const row = document.createElement(openable ? "button" : "div");
  if (openable) {
    row.type = "button";
    row.addEventListener("click", () => openFilePreview(preview));
  }
  row.className = `tool-row st-${tool.status}${openable ? " openable" : ""}`;
  const label = document.createElement("span");
  label.className = "tool-row-label";
  label.textContent = toolLabelOf(tool.name);
  const target = document.createElement("span");
  target.className = "tool-row-preview";
  target.textContent = preview;
  const sep = document.createElement("span");
  sep.className = "tool-sep";
  row.append(toolIconSpan(tool.name), label, sep, target);
  return row;
}

function buildActivityNode(group, ui, key) {
  const box = document.createElement("div");
  const body = document.createElement("div");
  body.className = "activity-body";
  for (const tool of group.tools) body.appendChild(buildToolRow(tool));
  const running = group.tools.some((tool) => tool.status === "running");
  const failed = group.tools.some((tool) => tool.status === "error");
  const summary = running ? `正在执行 ${group.tools.length} 项操作` : `已执行 ${group.tools.length} 项操作`;
  const { header } = foldRow("activity-header", "activity-summary", iconSpan(TERMINAL_ICON, "stroked"), summary, () => {
    if (ui.open.has(key)) ui.open.delete(key);
    else ui.open.add(key);
    tap(4);
    paint();
  });
  const status = running ? "running" : failed ? "error" : "done";
  const paint = () => {
    const open = ui.open.has(key);
    box.className = `activity-group st-${status}${open ? " expanded" : ""}`;
    header.setAttribute("aria-expanded", open ? "true" : "false");
  };
  box.append(header, body);
  paint();
  return box;
}

function buildFilesNode(turn, ui) {
  const box = document.createElement("div");
  const list = document.createElement("ul");
  list.className = "turn-files-list";
  for (const path of turn.files) {
    const row = document.createElement("li");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "turn-file";
    const name = document.createElement("span");
    name.className = "turn-file-path";
    name.textContent = path;
    const go = document.createElement("span");
    go.className = "turn-chevron open";
    go.setAttribute("aria-hidden", "true");
    go.innerHTML = CHEVRON_ICON;
    open.append(toolIconSpan("edit"), name, go);
    open.addEventListener("click", () => openFilePreview(path));
    row.appendChild(open);
    list.appendChild(row);
  }
  const { header } = foldRow("turn-files-header", "turn-files-title", iconSpan(FILES_ICON, "stroked"), `文件变更 · ${turn.files.length} 个文件`, () => {
    ui.files = !ui.files;
    tap(4);
    paint();
  });
  const paint = () => {
    box.className = `turn-files${ui.files ? " expanded" : ""}`;
    header.setAttribute("aria-expanded", ui.files ? "true" : "false");
  };
  box.append(header, list);
  paint();
  return box;
}

function processLabel(turn) {
  const parts = [];
  if (turn.notes) parts.push(`${turn.notes} 条说明`);
  if (turn.ops) parts.push(`${turn.ops} 项操作`);
  if (turn.running) parts.push("进行中");
  return parts.length ? `分析与执行过程 · ${parts.join(" · ")}` : "分析与执行过程";
}

function buildProcessNode(turn, ui) {
  const box = document.createElement("div");
  const body = document.createElement("div");
  body.className = "turn-process-body";
  turn.process.forEach((item, index) => {
    const key = `${index}`;
    if (item.kind === "think") return body.appendChild(buildThinkNode(item, ui, key));
    if (item.kind === "activity") return body.appendChild(buildActivityNode(item, ui, key));
    const note = document.createElement("div");
    note.className = "process-note";
    if (window.Markdown) note.innerHTML = window.Markdown.renderCached(item.text);
    else note.textContent = item.text;
    return body.appendChild(note);
  });
  const { header } = foldRow("turn-process-header", "turn-process-label", iconSpan(TERMINAL_ICON, "stroked"), processLabel(turn), () => {
    ui.process = !ui.process;
    tap(4);
    paint();
  });
  const paint = () => {
    box.className = `turn-process${ui.process ? " expanded" : ""}`;
    header.setAttribute("aria-expanded", ui.process ? "true" : "false");
  };
  box.append(header, body);
  paint();
  return box;
}

function buildTurnNode(turn) {
  const ui = turnUi(turn.key);
  const node = document.createElement("div");
  node.className = "turn";
  if (turn.user) node.appendChild(buildMessageNode(turn.user));
  if (turn.process.length) node.appendChild(buildProcessNode(turn, ui));
  for (const item of turn.answer) node.appendChild(buildMessageNode(item.message));
  if (turn.files.length) node.appendChild(buildFilesNode(turn, ui));
  return node;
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
    state.moreNode.textContent = `显示更早的 ${start} 轮对话`;
  } else if (state.moreNode) {
    state.moreNode.remove();
    state.moreNode = null;
  }
}

/** 只重画签名变了的轮次：流式追加时通常只有最后一轮在动。 */
function renderMessages() {
  const stick = nearBottom();
  const entry = currentSession();
  const meta = indexEntry(state.current);
  const turns = buildTurns(entry ? entry.messages : []);
  const last = turns.at(-1);
  if (last && meta && meta.state === "running") last.running = true;
  const start = state.expandedHistory ? 0 : Math.max(0, turns.length - TURN_LIMIT);
  const visible = turns.slice(start);
  const signatures = visible.map(turnSignature);
  if (state.fullRebuild || state.turnStart !== start || state.turnNodes.length > visible.length) {
    elements.conversation.replaceChildren();
    state.turnNodes = [];
    state.turnSignatures = [];
    state.turnStart = start;
    state.moreNode = null;
  }
  updateMoreButton(start);
  for (let index = 0; index < visible.length; index += 1) {
    if (index < state.turnNodes.length) {
      if (state.turnSignatures[index] === signatures[index]) continue;
      const node = buildTurnNode(visible[index]);
      state.turnNodes[index].replaceWith(node);
      state.turnNodes[index] = node;
      state.turnSignatures[index] = signatures[index];
      continue;
    }
    const node = buildTurnNode(visible[index]);
    elements.conversation.appendChild(node);
    state.turnNodes.push(node);
    state.turnSignatures.push(signatures[index]);
  }
  if (stick) elements.conversation.scrollTop = elements.conversation.scrollHeight;
  state.fullRebuild = false;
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

/** 底部抽屉：选择项做成一张分组选项卡，确认类操作并排成一个动作行。 */
function renderInteraction() {
  const entry = currentSession();
  const request = entry ? entry.interaction : null;
  elements.interaction.hidden = !request;
  if (elements.interactionScrim) elements.interactionScrim.hidden = !request;
  elements.interaction.replaceChildren();
  if (!request) return;
  const head = document.createElement("div");
  head.className = "sheet-head";
  const title = document.createElement("strong");
  title.textContent = request.title || "需要确认";
  head.appendChild(title);
  if (request.message) {
    const message = document.createElement("p");
    message.textContent = request.message;
    head.appendChild(message);
  }
  elements.interaction.appendChild(head);
  if (request.method === "select") {
    const list = document.createElement("div");
    list.className = "option-list";
    for (const value of request.options || []) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "option-row";
      const label = document.createElement("span");
      label.className = "option-label";
      label.textContent = value;
      const go = document.createElement("span");
      go.className = "option-go";
      row.append(label, go);
      row.addEventListener("click", () => respondInteraction({ value }));
      list.appendChild(row);
    }
    elements.interaction.appendChild(list);
    elements.interaction.appendChild(sheetActions(buttonFor("取消", () => respondInteraction({ cancelled: true }), "quiet")));
  } else if (request.method === "confirm") {
    elements.interaction.appendChild(sheetActions(
      buttonFor("否", () => respondInteraction({ confirmed: false }), "quiet"),
      buttonFor("是", () => respondInteraction({ confirmed: true }), "primary")
    ));
  } else {
    const input = document.createElement(request.method === "editor" ? "textarea" : "input");
    input.value = request.prefill || "";
    input.placeholder = request.placeholder || "";
    elements.interaction.append(
      input,
      sheetActions(
        buttonFor("取消", () => respondInteraction({ cancelled: true }), "quiet"),
        buttonFor("确定", () => respondInteraction({ value: input.value }), "primary")
      )
    );
  }
}

function sheetActions(...buttons) {
  const row = document.createElement("div");
  row.className = "sheet-actions";
  row.append(...buttons);
  return row;
}

function buttonFor(label, action, style = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button ${style}`;
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

// --- 文件预览与下载 -------------------------------------------------------
// 桌面只放行「该会话项目目录内」的文件，手机这边负责展示：
// 文本直接看，图片直接显示；超限文件按需分块下载，不进单条加密消息。

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0 4.5-4.5M12 15l-4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function closeFilePreview() {
  state.filePreview?.pendingChunk?.reject(new Error("下载已取消"));
  state.filePreview = null;
  if (elements.filePreview) {
    elements.filePreview.hidden = true;
    elements.filePreview.replaceChildren();
  }
  if (elements.filePreviewScrim) elements.filePreviewScrim.hidden = true;
}

/** 手机浏览器差异大：能触发下载就下载，不能就退回到复制文本 / 长按存图。 */
function saveFileBlob(parts, info) {
  try {
    const blob = new Blob(parts, { type: info.mediaType || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = info.name;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    tap(8);
    return true;
  } catch {
    return false;
  }
}

function saveFile(info) {
  try {
    const bytes = info.kind === "text"
      ? new TextEncoder().encode(info.text)
      : Uint8Array.from(atob(info.data || ""), (character) => character.charCodeAt(0));
    return saveFileBlob([bytes], info);
  } catch { return false; }
}

function requestFileChunk(current, offset) {
  const localId = base64Url(randomBytes(8));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => current.pendingChunk?.localId === localId && current.pendingChunk.reject(new Error("下载超时，请重试")), 25000);
    current.pendingChunk = {
      localId,
      resolve: (value) => { clearTimeout(timer); current.pendingChunk = null; resolve(value); },
      reject: (error) => { clearTimeout(timer); current.pendingChunk = null; reject(error); },
    };
    send({ type: "command", localId, command: {
      type: "download_file", file: current.file, path: current.path, offset,
      expectedSize: current.info.size, expectedMtime: current.info.mtimeMs,
    } }).then((sent) => { if (!sent && current.pendingChunk?.localId === localId) current.pendingChunk.reject(new Error("电脑已离线，请重试")); });
  });
}

async function downloadLargeFile(current) {
  if (current.downloading || current.info.size > current.info.downloadLimit) return;
  current.downloading = true;
  renderFilePreview();
  const chunks = [];
  let offset = 0;
  try {
    // ponytail: 手机内存上限 64 MiB；再大的文件需要浏览器稳定支持流式保存后再开放。
    while (offset < current.info.size) {
      if (state.filePreview !== current) throw new Error("下载已取消");
      const part = await requestFileChunk(current, offset);
      const bytes = Uint8Array.from(atob(part.data || ""), (character) => character.charCodeAt(0));
      if (part.path !== current.info.path || part.size !== current.info.size || part.mtimeMs !== current.info.mtimeMs ||
          part.offset !== offset || !bytes.length || bytes.length > 128 * 1024 || offset + bytes.length > part.size) {
        throw new Error("收到的文件分块无效，请重新下载");
      }
      chunks.push(bytes);
      offset += bytes.length;
      const meta = elements.filePreview.querySelector(".file-preview-meta");
      if (meta) meta.textContent = `正在下载 ${formatSize(offset)} / ${formatSize(part.size)}`;
    }
    if (state.filePreview === current && !saveFileBlob(chunks, current.info)) throw new Error("浏览器不允许直接下载，请在电脑上打开");
  } catch (error) {
    if (state.filePreview === current) showNotice(error.message || String(error), "error");
  } finally {
    current.downloading = false;
    if (state.filePreview === current) renderFilePreview();
  }
}

async function copyFileText(info, button) {
  try {
    await navigator.clipboard.writeText(info.text || "");
    button.textContent = "已复制";
    tap(6);
  } catch {
    button.textContent = "复制失败";
  }
  setTimeout(() => { button.textContent = "复制全文"; }, 1400);
}

function filePreviewBody(info) {
  if (info.kind === "image") {
    const image = document.createElement("img");
    image.className = "file-preview-image";
    image.alt = info.name;
    image.src = `data:${info.mediaType};base64,${info.data}`;
    return image;
  }
  if (info.kind === "text") {
    const pre = document.createElement("pre");
    pre.className = "file-preview-text";
    const code = document.createElement("code");
    code.textContent = info.text;
    pre.appendChild(code);
    return pre;
  }
  const note = document.createElement("p");
  note.className = "file-preview-note";
  note.textContent = info.kind === "too-large"
    ? `文件有 ${formatSize(info.size)}，超过手机预览上限（${formatSize(info.limit)}）${info.size <= info.downloadLimit ? "，可下载到手机。" : `，也超过下载上限（${formatSize(info.downloadLimit)}），请在电脑上打开。`}`
    : "这是二进制文件，手机上不做预览，可以直接下载。";
  return note;
}

function renderFilePreview() {
  const sheet = elements.filePreview;
  if (!sheet) return;
  const current = state.filePreview;
  sheet.hidden = !current;
  if (elements.filePreviewScrim) elements.filePreviewScrim.hidden = !current;
  sheet.replaceChildren();
  if (!current) return;

  const head = document.createElement("div");
  head.className = "file-preview-head";
  const title = document.createElement("strong");
  title.className = "file-preview-name";
  title.textContent = current.info ? current.info.name : current.path.split(/[\\/]/).pop();
  const meta = document.createElement("span");
  meta.className = "file-preview-meta";
  meta.textContent = current.error
    ? current.error
    : current.info ? `${formatSize(current.info.size)} · ${current.info.path}` : "正在读取…";
  head.append(title, meta);
  sheet.appendChild(head);

  const body = document.createElement("div");
  body.className = "file-preview-body";
  if (current.error) {
    const note = document.createElement("p");
    note.className = "file-preview-note";
    note.textContent = current.error;
    body.appendChild(note);
  } else if (!current.info) {
    const note = document.createElement("p");
    note.className = "file-preview-note";
    note.textContent = "正在从电脑上读取…";
    body.appendChild(note);
  } else {
    body.appendChild(filePreviewBody(current.info));
  }
  sheet.appendChild(body);

  const actions = document.createElement("div");
  actions.className = "sheet-actions";
  actions.appendChild(buttonFor("关闭", () => closeFilePreview(), "quiet"));
  const info = current.info;
  if (info && info.kind === "text") {
    const copy = buttonFor("复制全文", () => copyFileText(info, copy), "quiet");
    actions.appendChild(copy);
  }
  if (info && (info.kind !== "too-large" || info.size <= info.downloadLimit)) {
    const download = buttonFor("下载", () => {
      if (info.kind === "too-large") downloadLargeFile(current);
      else if (!saveFile(info)) showNotice("这个浏览器不允许直接下载，长按内容另存即可。", "error");
    }, "primary");
    download.disabled = !!current.downloading;
    download.classList.add("with-icon");
    const icon = document.createElement("span");
    icon.className = "button-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = DOWNLOAD_ICON;
    download.prepend(icon);
    actions.appendChild(download);
  }
  sheet.appendChild(actions);
}

/** 打开预览：先把抽屉亮出来占位，内容等桌面回执再补。 */
async function openFilePreview(path) {
  if (!path || !state.current) return;
  const localId = base64Url(randomBytes(8));
  state.filePreview = { localId, file: state.current, path, info: null, error: "" };
  renderFilePreview();
  tap(6);
  const sent = await send({
    type: "command",
    localId,
    command: { type: "read_file", file: state.current, path },
  });
  if (sent || !state.filePreview || state.filePreview.localId !== localId) return;
  state.filePreview.error = "桌面端离线，暂时读不到这个文件。";
  renderFilePreview();
}

function applyFilePreviewResult(payload) {
  const current = state.filePreview;
  if (current?.pendingChunk && current.pendingChunk.localId === payload.localId) {
    const response = payload.response;
    if (response?.success) current.pendingChunk.resolve(response.data);
    else current.pendingChunk.reject(new Error(response?.error || "读取文件分块失败"));
    return true;
  }
  if (!current || !payload.localId || payload.localId !== current.localId) return false;
  const response = payload.response;
  if (!response || response.success === false) {
    current.error = (response && response.error) || "读取失败";
  } else {
    current.info = response.data || null;
    current.error = current.info ? "" : "文件内容为空";
  }
  renderFilePreview();
  return true;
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
  // 流式光标只在会话真的在跑时出现，跟着索引里的状态走。
  if (meta && meta.state === "running") elements.workspace.classList.add("running");
  else elements.workspace.classList.remove("running");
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
    armEchoTimeout(entry, options.echo);
    renderNow();
  }
  const sent = await send({ type: "command", file, localId, command });
  if (!sent && options.echo) {
    options.echo.__failed = true; // 保留原文与「重发」入口，断线时绝不丢输入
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
    window.PiToolIcons ? true : loadScript("tool-icons.js"),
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

// 审批只能由抽屉内的明确按钮回应，遮罩误触不能等同于拒绝。

if (elements.pickerScrim) elements.pickerScrim.addEventListener("click", () => closePicker());
if (elements.filePreviewScrim) elements.filePreviewScrim.addEventListener("click", () => closeFilePreview());
if (elements.projectFilter) elements.projectFilter.addEventListener("click", () => openProjectFilter());
if (elements.sessionPicker) elements.sessionPicker.addEventListener("click", () => openSessionPicker());
if (elements.newSession) elements.newSession.addEventListener("click", () => requestNewSession());
if (elements.themeToggle) elements.themeToggle.addEventListener("click", () => cycleTheme());

elements.back.addEventListener("click", () => {
  tap(6);
  if (state.filePreview) return closeFilePreview();
  if (state.picker) return closePicker();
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
  closePicker();
  closeFilePreview();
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

/**
 * 页面高度以 visualViewport 的实测值为准，而不是 100dvh。
 * 微信 / QQ 的内置浏览器里 dvh 会把浏览器自己的工具条算进来，页面比可视区域高，
 * 停靠在底部的输入框就被推到屏幕外；软键盘弹出时同一条路径也会收缩，正好复用。
 */
function fitViewport() {
  const view = window.visualViewport;
  const height = Math.round(view ? view.height : window.innerHeight);
  if (!height) return;
  const root = document.documentElement;
  if (root && root.style) root.style.setProperty("--app-height", `${height}px`);
  // 键盘顶上来时把最新一条留在视线里。
  if (state.view === "session") elements.conversation.scrollTop = elements.conversation.scrollHeight;
}

if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", fitViewport);
  window.visualViewport.addEventListener("scroll", fitViewport);
}
window.addEventListener("orientationchange", () => setTimeout(fitViewport, 120));
window.addEventListener("resize", fitViewport);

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
  fitViewport();
  renderThemeButton();
  watchSystemTheme();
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
