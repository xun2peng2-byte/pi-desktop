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
const LIST_PAGE = 40;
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
  drafts: new Map(),
  seen: new Set(),
  reconnectTimer: null,
  reconnectAttempt: 0,
  renderQueued: false,
  fullRebuild: true,
  turnNodes: [],
  turnSignatures: [],
  turnStart: 0,
  jumpOnOpen: false,
  turnUi: new Map(),
  moreNode: null,
  expandedHistory: false,
  projectFilter: "",
  query: "",
  pageLimits: new Map(),
  picker: null,
  filePreview: null,
  awaitingNewSession: false,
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
  search: $("session-search"),
  listEmpty: $("list-empty"),
  listFoot: $("list-foot"),
  workspace: $("remote-workspace"),
  project: $("project-label"),
  title: $("session-title"),
  notice: $("remote-notice"),
  conversation: $("conversation"),
  latest: $("jump-latest"),
  interaction: $("interaction"),
  interactionScrim: $("interaction-scrim"),
  form: $("prompt-form"),
  prompt: $("prompt"),
  abort: $("abort"),
  submit: $("send-message"),
  host: $("host-label"),
  sessionBack: $("session-back"),
  sessionCreate: $("session-create"),
  sessionMenu: $("session-menu"),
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

function migrateRelay(relay) {
  return /^wss:\/\/140\.233\.175\.39\/pi-desktop\/remote-ws$/.test(relay)
    ? "wss://sub.superlower.bond/pi-desktop/remote-ws" : relay;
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
  // Consume the fragment once. Copying this page's address must not grant
  // another device control of the computer, even for a malformed link.
  history.replaceState(null, "", location.pathname + location.search);
  const pairing = JSON.parse(new TextDecoder().decode(bytesFromBase64Url(token)));
  if (!pairing || typeof pairing.sessionId !== "string" || typeof pairing.secret !== "string") {
    throw new Error("配对信息不完整");
  }
  if (!SESSION_ID_PATTERN.test(pairing.sessionId)) throw new Error("配对会话无效");
  const relayUrls = Array.isArray(pairing.relayUrls) && pairing.relayUrls.length ? pairing.relayUrls : [pairing.relayUrl];
  for (const relayUrl of relayUrls) assertRelayUrl(relayUrl);
  return { sessionId: pairing.sessionId, secret: pairing.secret, relayUrls: relayUrls.map(migrateRelay), hostName: pairing.hostName };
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
    pairing.relayUrls = (pairing.relayUrls || []).map(migrateRelay);
    for (const relayUrl of pairing.relayUrls) assertRelayUrl(relayUrl);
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
  for (const timer of state.saveTimers.values()) clearTimeout(timer);
  state.saveTimers.clear();
  return RemoteStore.clear().catch(() => false);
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
  elements.sessionPicker.classList.toggle("online", kind === "connected");
  elements.sessionPicker.title = text;
  if (state.view === "session") renderComposer();
}

function showNotice(text, kind = "") {
  elements.notice.hidden = !text;
  elements.notice.className = `remote-notice ${kind}`;
  elements.notice.textContent = text || "";
}

function sessionState(file) {
  let entry = state.sessions.get(file);
  if (!entry) {
    entry = { file, bundle: null, messages: [], streaming: null, interaction: null, pendingEcho: [], loaded: false, error: "" };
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
  clearHostTools();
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
    clearHostTools();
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
    lightSettings: true,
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

const messageCache = new WeakMap();
let messageId = 0;

function messageView(message) {
  const filter = message.role === "assistant" && window.PiRemoteThinkingFilter;
  const cached = messageCache.get(message);
  if (cached && cached.source === message.content && cached.filter === filter) return cached;
  const source = message.content;
  const text = filter ? filter.visibleMessageText(message)
    : typeof source === "string" ? source
    : Array.isArray(source) ? source.filter(part => part?.type === "text").map(part => part.text).filter(Boolean).join("\n") : "";
  const view = { id: ++messageId, source, filter, text };
  messageCache.set(message, view);
  return view;
}

function textOf(message) { return message ? messageView(message).text : ""; }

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
  if (payload.ephemeral && payload.deviceId !== state.device?.id) return;
  if (!acceptSeq(payload)) return undefined;
  if (payload.type === "screen_state") return updateScreen(payload.screen);
  if (payload.type === "session_index") return applyIndex(payload.index);
  if (payload.type === "agent_status" && payload.file === state.current) {
    if (payload.alert) { showNotice("协作任务 · " + payload.alert); notifyUser(payload.alert); }
    return;
  }
  if (payload.type === "automation_result") {
    showNotice(payload.title + " · " + payload.status);
    notifyUser(payload.title + " · " + payload.status);
    return;
  }
  if (payload.type === "session_snapshot") return applySessionSnapshot(payload);
  if (payload.type === "session_settings") return applySessionSettings(payload.file, payload.settings);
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
  updateScreen(payload.screen);
  if (payload.hostName) elements.host.textContent = payload.hostName;
  showNotice("");
  return undefined;
}

function applyRevoked(payload) {
  if (payload.deviceId && payload.deviceId !== state.device.id) return undefined;
  state.revoked = true;
  void forgetPairing();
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
  const current = currentSession();
  if (current) current.running = indexEntry(current.file)?.running;
  clearIndexRetry();
  showNotice("");
  renderList();
  if (state.view === "session") renderSessionHeader();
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
  entry.bundle = bundle ? { ...bundle, messages: undefined } : null;
  const messages = bundle && Array.isArray(bundle.messages) ? bundle.messages : [];
  entry.messages = messages;
  entry.running = bundle?.state?.isStreaming;
  const last = messages.at(-1);
  entry.streaming = bundle?.state?.isStreaming && last?.role === "assistant" && !last.stopReason ? last : null;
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
  if (state.revoked || state.saveTimers.has(entry.file)) return;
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

function applySessionSettings(file, settings) {
  if (!file || !settings || typeof settings !== "object") return undefined;
  const entry = sessionState(file);
  if (!entry.bundle?.state) return undefined;
  const { thinkingLevels, ...statePatch } = settings;
  Object.assign(entry.bundle.state, statePatch);
  if (Array.isArray(thinkingLevels)) entry.bundle.thinkingLevels = thinkingLevels;
  queueSave(entry);
  if (state.current === file) renderSessionHeader();
  return undefined;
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

function updateMessage(entry, message, start) {
  if (!message || !message.role) return;
  const last = entry.messages.at(-1);
  if (message.role === "assistant") {
    if (!start && last && last === entry.streaming) entry.messages[entry.messages.length - 1] = message;
    else entry.messages.push(message);
    entry.streaming = message;
    return;
  }
  entry.streaming = null;
  if (last === message || sameUserMessage(last, message)) {
    entry.messages[entry.messages.length - 1] = message;
    return;
  }
  entry.messages.push(message);
}

function applyAssistantEvent(entry, event) {
  if (!event || !["text_start", "text_delta", "text_end"].includes(event.type)) return false;
  const last = entry.messages.at(-1);
  const message = last && last === entry.streaming ? last : { role: "assistant", content: [] };
  entry.streaming = message;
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
  if (event.type === "agent_start" || event.type === "prompt_sent") entry.running = true;
  if (event.type === "agent_settled" || event.type === "agent_end" || event.type === "__rpc_exit__") entry.running = false;
  if (event.type === "message_start" || event.type === "message_end") {
    dropEcho(entry, event.message);
    updateMessage(entry, event.message, event.type === "message_start");
    if (event.type === "message_end") entry.streaming = null;
  }
  if (event.type === "message_update") {
    if (event.message) {
      dropEcho(entry, event.message);
      updateMessage(entry, event.message);
    } else {
      applyAssistantEvent(entry, event.assistantMessageEvent);
    }
  }
  if (event.type === "agent_settled" || event.type === "agent_end") entry.streaming = null;
  if (event.type.startsWith("tool_execution_") && event.command) {
    const command = event.command;
    const old = command.ref && entry.messages.findLast(m => m.commands?.some(c => c.ref === command.ref));
    if (old) {
      old.commands = old.commands.map(c => c.ref === command.ref && c.revision < command.revision ? command : c);
    } else {
      entry.messages.push({ role: "assistant", content: "", commands: [command] });
      entry.streaming = null;
    }
  }
  if (["agent_end", "agent_settled", "__rpc_exit__"].includes(event.type)) {
    for (const message of entry.messages) {
      for (const command of message.commands || []) {
        if (command.running) Object.assign(command, { running: false, stopped: true, revision: command.revision + 1 });
      }
    }
  }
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

// Resolve each result by localId. Another device's file, approval or session
// request must not complete this phone's pending action.
const requests = new Map();

function requestDesktop(command, file = "") {
  const localId = "request-" + base64Url(randomBytes(12));
  const request = {};
  const timeout = ["screen_status", "set_screen_mode", "command_details"].includes(command.type) ? 12000
    : ["read_file", "download_file"].includes(command.type) ? 25000 : 45000;
  request.promise = new Promise((resolve, reject) => {
    request.resolve = resolve;
    request.reject = reject;
    request.timer = setTimeout(() => reject(new Error("电脑未响应，请重新同步后检查结果")), timeout);
  }).finally(() => {
    requests.delete(localId);
    clearTimeout(request.timer);
  });
  requests.set(localId, request);
  send({ type: "command", localId, file, command }).then(sent => {
    if (!sent) request.reject(new Error("电脑未连接，请稍后重试"));
  });
  return request;
}

function applyCommandResult(payload) {
  const response = payload.response;
  if (payload.localId?.startsWith("request-")) {
    const request = requests.get(payload.localId);
    if (!request) return;
    if (response?.success) request.resolve(response.data);
    else request.reject(new Error(response?.error || "电脑未完成操作"));
    return;
  }
  const entry = state.sessions.get(payload.file || state.current);
  if (payload.localId && !entry?.pendingEcho.some(echo => echo.__echoId === payload.localId)) return;
  if (!response || response.success === false) {
    const failed = entry?.pendingEcho.find(echo => echo.__echoId === payload.localId);
    if (failed) failed.__failed = true;
    if (entry === currentSession()) showNotice(response?.error || "桌面端拒绝了该操作", "error");
  } else if (entry === currentSession()) showNotice("");
  scheduleRender();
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
  powerPanel = null;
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
  if (powerPanel) closePicker();
  state.picker = title;
  elements.picker.replaceChildren();
  const heading = document.createElement("h2");
  heading.className = "picker-title";
  heading.textContent = title;
  const list = document.createElement("div");
  list.className = "picker-list";
  if (list.setAttribute) list.setAttribute("role", "listbox");
  elements.picker.appendChild(heading);
  function draw(items, start = 0) {
    if (!start) { list.replaceChildren(); list.scrollTop = 0; }
    if (!items.length) {
      const none = document.createElement("p");
      none.className = "picker-empty";
      none.textContent = options.length ? "没有匹配项" : empty || "暂时没有可选项";
      list.appendChild(none);
    }
    const end = Math.min(start + LIST_PAGE, items.length);
    for (let i = start; i < end; i++) list.appendChild(pickerRow(items[i], value, onPick));
    if (end < items.length) {
      const more = buttonFor("显示更多 · 还有 " + (items.length - end) + " 项", () => {
        more.remove();
        draw(items, end);
      }, "quiet");
      list.appendChild(more);
    }
  }
  if (options.length > LIST_PAGE) {
    const search = document.createElement("input");
    search.type = "search";
    search.className = "list-search";
    search.placeholder = "搜索";
    search.setAttribute("aria-label", "搜索" + title);
    bindSearch(search, query => draw(query ? options.filter(item => matchesQuery(query, item.label, item.note)) : options),
      () => list.querySelector(".picker-row")?.click());
    elements.picker.appendChild(search);
  }
  draw(options);
  elements.picker.appendChild(list);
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
  const { projectFilter, query } = state;
  if (!projectFilter && !query) return state.index.sessions;
  return state.index.sessions.filter(session => (!projectFilter || session.cwd === projectFilter)
    && (!query || matchesQuery(query, session.title, session.project, session.preview)));
}

function matchesQuery(query, ...values) {
  return values.some(value => value && value.toLowerCase().includes(query));
}

function bindSearch(input, update, confirm) {
  let last = "";
  const change = event => {
    if (event.isComposing) return;
    const value = input.value.trim().toLowerCase();
    if (value === last) return;
    last = value;
    update(value);
  };
  input.addEventListener("input", change);
  input.addEventListener("compositionend", change);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      input.blur();
      confirm();
    }
  });
}

function renderProjectFilter() {
  const button = elements.projectFilter;
  if (!button) return;
  const entries = projectEntries();
  // 只有一个项目时筛选没有意义，整条工具栏收起来。
  const useless = entries.length < 2;
  button.hidden = useless;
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
      state.pageLimits.clear();
      elements.listBody.scrollTop = 0;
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
  const origin = state.current;
  state.awaitingNewSession = true;
  elements.newSession.disabled = elements.sessionCreate.disabled = true;
  showNotice("正在桌面端新建会话…");
  try {
    const created = await requestDesktop({ type: "new_session", cwd: cwd || "" }).promise;
    if (created?.file && state.current === origin) openSession(created.file);
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    state.awaitingNewSession = false;
    elements.newSession.disabled = elements.sessionCreate.disabled = false;
  }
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
    const limit = state.pageLimits.get(label) || LIST_PAGE;
    for (const session of items.slice(0, limit)) wanted.push({ key: `s:${session.file}`, session });
    if (items.length > limit) wanted.push({ key: "more:" + label, more: items.length - limit, label });
  }
  const body = elements.listBody;
  const previous = state.rows;
  const next = new Map();
  let cursor = body.firstChild;
  for (const item of wanted) {
    let node = previous.get(item.key);
    if (item.more) {
      if (!node) node = buttonFor("", () => {
        const limit = state.pageLimits.get(item.label) || LIST_PAGE;
        state.pageLimits.set(item.label, limit + LIST_PAGE);
        renderList();
      }, "list-more");
      node.textContent = "显示更多 · 还有 " + item.more + " 个会话";
    }
    else if (node && item.session) paintRow(node, item.session);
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
  elements.listEmpty.textContent = state.query ? "没有匹配的会话" : state.projectFilter
    ? "这个项目下还没有会话。点顶栏的「+」可以直接新建一个。"
    : "桌面端还没有会话。点顶栏的「+」可以直接新建一个。";
  renderListFoot();
}

function renderListFoot() {
  elements.listFoot.replaceChildren();
  const status = document.createElement("button");
  status.type = "button";
  status.setAttribute("aria-label", "电脑电源");
  status.addEventListener("click", openPower);
  status.disabled = !state.desktopOnline;
  status.className = `foot-status ${state.desktopOnline ? "online" : "offline"}`;
  status.textContent = !state.desktopOnline ? "桌面离线" : screenState?.enabled ? "熄屏在线 ›" : "电脑电源 ›";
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
  const forget = document.createElement("button");
  forget.type = "button";
  forget.className = "foot-toggle";
  forget.textContent = "移除配对";
  forget.addEventListener("click", async () => {
    if (!window.confirm("清除这个浏览器中的配对和会话缓存？电脑上的会话会保留。")) return;
    state.revoked = true;
    state.socket?.close();
    await forgetPairing();
    location.reload();
  });
  elements.listFoot.append(status, toggle, forget);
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
  if (state.current) unsubscribeSession(state.current);
  rememberDraft();
  state.current = "";
  state.view = "list";
  resetPictures();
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
      if (state.view !== "list") return;
      elements.workspace.hidden = true;
      elements.conversation.replaceChildren();
      state.turnNodes = [];
      state.turnSignatures = [];
    }, 300);
  } else {
    elements.workspace.hidden = true;
  }
  showNotice("");
  renderList();
}

function rememberDraft() {
  if (!state.current) return;
  if (elements.prompt.value) state.drafts.set(state.current, elements.prompt.value);
  else state.drafts.delete(state.current);
}

async function openSession(file, preloaded = false) {
  if (!file || state.current === file && state.view === "session") return;
  tap(8);
  const previous = state.current;
  rememberDraft();
  resetPictures();
  closeFilePreview(false);
  elements.prompt.value = state.drafts.get(file) || "";
  state.current = file;
  state.view = "session";
  state.jumpOnOpen = true;
  state.fullRebuild = true;
  state.expandedHistory = false;
  // 折叠状态按轮次记在 key 上，换会话时不能让上一会话的 key 串过来。
  if (previous !== file) { state.turnUi.clear(); expandedCommands.clear(); }
  setViewClass("session");
  elements.workspace.hidden = false;
  growComposer();
  elements.workspace.classList.add("enter-right");
  elements.back.hidden = false;
  // 强制一帧后再落位，动画才会真正播出来。
  void elements.workspace.offsetWidth;
  elements.workspace.classList.remove("enter-right");
  elements.workspace.classList.add("settled");
  elements.list.classList.add("pushed");
  elements.conversation.scrollTop = 0;
  try {
    if (previous) history.replaceState({ session: file }, "");
    else history.pushState({ session: file }, "");
  } catch {
    // 某些内置浏览器禁用 pushState，退化为只用返回按钮
  }
  const entry = sessionState(file);
  state.sessions.delete(file);
  state.sessions.set(file, entry);
  // Keep recent sessions hot. Pending sends and approvals must survive a switch.
  for (const [key, cached] of state.sessions) {
    if (state.sessions.size <= 5) break;
    if (key !== file && !cached.interaction && !cached.pendingEcho.length) state.sessions.delete(key);
  }
  renderNow();
  // 订阅、渲染模块、本机缓存三件事并行，谁也不等谁。
  const subscribing = preloaded ? Promise.resolve(true) : subscribeSession(file);
  // 渲染模块到位前先用纯文本显示，到位后再整块升级为 Markdown，绝不卡住打开动作。
  ensureRenderers().then(() => {
    if (state.view !== "session" || state.current !== file) return;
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
    if (state.current !== file) return;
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
  if (state.index.activeFile !== state.current) return false;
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
    const file = state.current;
    showNotice("正在从这条消息创建新分支并重新发送…");
    const selector = message.remoteSelector || { entryId: message.__historyEntryId || "", rawText: text };
    try {
      await requestDesktop({ type: "edit_message", file, ...selector, message: value }).promise;
      editor.remove();
      if (state.current === file) showNotice("");
    } catch (error) {
      if (state.current === file) showNotice(error.message, "error");
      editor.querySelectorAll("button, textarea").forEach(control => { control.disabled = false; });
    }
  });
  block.appendChild(editor);
  input.focus();
}

function buildMessageNode(message) {
  if (message.commandGroup) return commandGroupNode(message.commandGroup);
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
  if (message.role === "assistant" && window.Markdown) {
    content.innerHTML = window.Markdown.renderCached(text);
    for (const ref of content.querySelectorAll("[data-file-path]")) {
      ref.setAttribute("role", "button");
      ref.tabIndex = 0;
    }
  }
  else content.textContent = text;
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (isPicture(part)) content.appendChild(new RemotePicture(part, state.current));
    }
  }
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

// A detail belongs to the command instance on screen. It is never serialized
// with a message, including when IndexedDB saves a streaming conversation.
const expandedCommands = new Set();
const commandDetails = new WeakMap();
const isOperation = step => /^(窗口|浏览器)/.test(step.label);

function commandHeading(steps) {
  const count = steps.length;
  const operations = steps.some(isOperation);
  if (steps.some(step => step.running)) return operations ? "正在执行操作" : "正在运行命令";
  const failed = steps.filter(step => step.failed).length;
  const stopped = steps.some(step => step.stopped);
  let text = count === 1 ? "已运行命令" : "已运行 " + count + " 条命令";
  if (operations) text = count === 1 ? steps[0].label : (failed || stopped ? "共 " : "已完成 ") + count + " 项操作";
  if (failed) text += " · " + (count === 1 ? "" : failed + (operations ? " 项" : " 条")) + "失败";
  return text + (stopped ? " · 已停止" : "");
}

function commandGroupNode(steps) {
  const file = state.current;
  const key = steps[0].ref;
  const group = hostText("section", "", "command-group");
  const toggle = hostText("button", commandHeading(steps), "command-summary");
  toggle.type = "button";
  if (steps.some(step => step.failed)) {
    const [heading, failure] = toggle.textContent.split(" · ");
    if (failure) toggle.replaceChildren(hostText("span", heading), hostText("span", failure, "failure-count"));
  }
  const body = hostText("div", "", "command-body");
  group.append(toggle, body);
  function paint(loading) {
    body.replaceChildren();
    if (!steps.some(step => step.ref)) {
      const counts = new Map();
      for (const step of steps) counts.set(step.label, (counts.get(step.label) || 0) + 1);
      for (const [label, n] of counts) body.append(hostText("div", label + "　" + n + " 条"));
      return;
    }
    for (const step of steps) {
      const item = commandDetails.get(step);
      const detail = hostText("div", "", "command-step");
      const header = hostText("div", "", "command-heading");
      const status = step.stopped ? "已停止" : step.failed ? "失败" : step.running ? "运行中" : "完成";
      const duration = item?.elapsed >= 1000 ? (item.elapsed / 1000).toFixed(1) + " 秒" : item?.elapsed + " ms";
      header.append(hostText("span", step.label), hostText("span", status + (item?.elapsed == null ? "" : " · " + duration)));
      if (step.failed) header.classList.add("has-failure");
      detail.append(header);
      if (!item) detail.append(hostText("span", loading ? "正在读取…" : "暂无详情"));
      if (item?.command && !item.image) detail.append(hostText("pre", (isOperation(step) ? "" : "$ ") + item.command));
      if (item?.image) {
        const image = hostText("button", "查看截图", "command-image");
        image.type = "button";
        image.addEventListener("click", () => openFilePreview(item.image));
        detail.append(image);
      } else if (item?.output) {
        detail.append(hostText("pre", item.output, step.failed ? "has-failure" : "command-output"));
      }
      body.append(detail);
    }
  }
  let requestId = 0;
  async function show(open) {
    const id = ++requestId;
    toggle.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
    if (!open) {
      expandedCommands.delete(key);
      body.replaceChildren();
      return;
    }
    if (key) expandedCommands.add(key);
    const missing = steps.filter(step => step.ref && !commandDetails.has(step)).slice(-128);
    paint(missing.length > 0);
    if (!missing.length) return;
    try {
      const data = await requestDesktop({ type: "command_details", refs: missing.map(step => step.ref) }, file).promise;
      if (requestId !== id || !group.isConnected || file !== state.current) return;
      const byRef = new Map(data.entries.map(item => [item.ref, item]));
      for (const step of missing) {
        const item = byRef.get(step.ref);
        if (item && item.revision >= step.revision) commandDetails.set(step, item);
      }
      paint(false);
    } catch {
      if (requestId !== id || !group.isConnected || file !== state.current) return;
      paint(false);
      body.append(buttonFor("详情暂不可用，点此重试", () => show(true), "quiet"));
    }
  }
  toggle.addEventListener("click", () => show(body.hidden));
  show(!!key && expandedCommands.has(key));
  return group;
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
      const text = textOf(message).trim();
      if ((!text && !hasPicture(message)) || /\[\[pi-desktop:(?:auto-retry|restart-recovery)\]\]/.test(text)) return;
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
      if (text || hasPicture(message)) {
        turn.items.push({ kind: "note", message, text });
        group = null;
      }
      if (message.commands?.length) {
        let item = turn.items.at(-1);
        if (!item?.message?.commandGroup) {
          item = { kind: "note", message: { commandGroup: [] }, text: "" };
          turn.items.push(item);
        }
        for (const command of message.commands) {
          item.message.commandGroup.push(command);
          item.text += [command.label, command.ref, command.revision, command.failed, command.stopped].join("/") + ";";
        }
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
  if (turn.user) parts.push(messageView(turn.user).id, !!turn.user.__pending, !!turn.user.__failed);
  for (const item of turn.items) {
    if (item.kind === "activity") parts.push(`a${item.tools.map((tool) => `${tool.name}${tool.status[0]}`).join(",")}`);
    else parts.push(item.kind, item.kind === "note" && !item.message.commandGroup ? messageView(item.message).id : item.text);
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
    if (item.message?.commandGroup) return body.appendChild(commandGroupNode(item.message.commandGroup));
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

async function showEarlierMessages() {
  const entry = currentSession();
  const bundle = entry.bundle;
  if (entry.loadingHistory) return;
  if (state.turnStart === 0) {
    entry.loadingHistory = true;
    state.moreNode.disabled = true;
    state.moreNode.textContent = "正在加载…";
    try {
      const page = await requestDesktop({ type: "history", cursor: bundle.history.cursor }, entry.file).promise;
      if (entry !== currentSession() || entry.bundle !== bundle) return;
      entry.messages = page.messages.concat(entry.messages);
      bundle.history = { cursor: page.cursor, hasMore: page.hasMore };
    } catch (error) {
      if (entry === currentSession()) showNotice(error.message, "error");
      return;
    } finally {
      entry.loadingHistory = false;
      if (entry === currentSession() && state.moreNode) {
        state.moreNode.disabled = false;
        state.moreNode.textContent = "加载更早的消息";
      }
    }
  }
  const list = elements.conversation;
  const distance = list.scrollHeight - list.scrollTop;
  state.expandedHistory = true;
  state.fullRebuild = true;
  renderMessages();
  list.scrollTop = list.scrollHeight - distance;
  refreshJump();
}

function updateMoreButton(start) {
  const entry = currentSession();
  const history = entry?.bundle?.history;
  if (start || (entry?.loaded && history?.hasMore && history.cursor)) {
    if (!state.moreNode) {
      state.moreNode = buttonFor("", showEarlierMessages, "show-more");
      elements.conversation.prepend(state.moreNode);
    }
    if (!entry.loadingHistory) state.moreNode.textContent = start ? "显示更早的 " + start + " 轮对话" : "加载更早的消息";
  } else if (state.moreNode) {
    state.moreNode.remove();
    state.moreNode = null;
  }
}

function refreshJump() { elements.latest.hidden = nearBottom(); }

elements.conversation.addEventListener("scroll", refreshJump, { passive: true });
elements.latest.addEventListener("click", () => {
  elements.conversation.scrollTop = elements.conversation.scrollHeight;
  refreshJump();
});

/** 只重画签名变了的轮次：流式追加时通常只有最后一轮在动。 */
function renderMessages() {
  const stick = state.jumpOnOpen || nearBottom();
  state.jumpOnOpen = false;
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
  refreshJump();
  state.fullRebuild = false;
}

async function respondInteraction(response) {
  const entry = currentSession();
  if (!entry?.interaction || entry.responding) return;
  const id = entry.interaction.id;
  entry.responding = id;
  renderInteraction();
  try {
    await requestDesktop({ type: "extension_ui_response", id, ...response }, entry.file).promise;
    if (entry.interaction?.id === id) entry.interaction = null;
  } catch (error) {
    if (entry === currentSession()) showNotice(error.message, "error");
  } finally {
    entry.responding = null;
    if (entry === currentSession()) { renderInteraction(); renderComposer(entry); }
  }
}

/** 底部抽屉：选择项做成一张分组选项卡，确认类操作并排成一个动作行。 */
function renderInteraction() {
  const entry = currentSession();
  const request = entry ? entry.interaction : null;
  const key = request ? entry.file + "\0" + request.id : "";
  const panel = elements.interaction;
  // Index updates and streaming text must not reset an in-progress reply.
  if (panel.requestKey === key) {
    if (request) panel.querySelectorAll("button, input, textarea").forEach(control => {
      control.disabled = !!entry.responding;
    });
    return;
  }
  panel.requestKey = key;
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

// Power settings are read from the current desktop.
let powerPanel = null;
let screenState = null;
let powerRequest = null;

function clearHostTools() {
  if (powerPanel) closePicker();
  screenState = powerRequest = null;
}

function updateScreen(value) {
  screenState = value || null;
  if (powerPanel) renderPower();
  if (state.view === "list") renderListFoot();
}

function hostText(tag, text, className) {
  const node = document.createElement(tag);
  node.className = className || "";
  node.textContent = text;
  return node;
}

function openPower() {
  const title = "电脑电源";
  closePicker();
  const heading = hostText("div", "", "host-heading");
  const close = buttonFor("关闭", closePicker, "quiet");
  heading.append(hostText("h2", title, "picker-title"), close);
  const body = hostText("div", "", "host-body");
  elements.picker.setAttribute("aria-label", title);
  elements.picker.append(heading, body);
  elements.picker.hidden = elements.pickerScrim.hidden = false;
  state.picker = title;
  powerPanel = body;
  close.focus({ preventScroll: true });
  renderPower();
}

function renderPower(error) {
  const box = powerPanel;
  const info = screenState;
  box.replaceChildren();
  if (!state.desktopOnline || !info?.supported) {
    box.append(hostText("p", !state.desktopOnline ? "请先连接电脑。" :
      info ? "熄屏在线需要 Windows 电脑。" : "请更新并重启电脑上的 PI Desktop，然后重新连接。"));
    return;
  }
  const labels = { off: "已熄屏", rearming: "正在重新熄屏", unconfirmed: "Windows 未确认熄屏", error: "熄屏服务异常" };
  const title = info.enabled ? labels[info.display] || "正在请求熄屏" : "跟随系统设置";
  const failed = ["error", "unconfirmed"].includes(info.display);
  const status = hostText("div", "", "host-card");
  status.setAttribute("role", "status");
  status.append(hostText("strong", title, failed ? "host-error" : info.enabled ? "host-ok" : ""),
    hostText("div", [elements.host.textContent, info.onBattery ? "电池供电" : "已接电源",
      info.awake && "防休眠已开启"].filter(Boolean).join(" · ")));
  box.append(status,
    hostText("p", "熄屏后电脑持续运行，手机断开也生效。键鼠可能短暂唤亮屏幕，随后自动熄屏。回到这里可关闭并亮屏。"),
    hostText("p", info.sessionOnly ? "电脑无法保存配对，本次设置仅在退出 PI Desktop 前有效。" :
      "重启 PI Desktop 后自动恢复，停止配对后失效。电池供电时也会防止自动睡眠，建议接通电源。"));
  if (info.locked) box.append(hostText("p", "Windows 已锁定，部分桌面操作需在电脑上解锁。后台测试仍可继续。"));
  if (failed) box.append(hostText("p", "电脑会自动重试。熄屏不会锁定电脑，也不能保证屏幕内容始终不可见。"));
  if (error) box.append(hostText("p", error, "host-error"));
  const toggle = buttonFor(powerRequest ? "正在应用…" : info.enabled ? "关闭熄屏并亮屏" : "开启熄屏在线",
    () => setPower(!info.enabled, info.version), "primary");
  toggle.disabled = !!powerRequest;
  box.append(toggle);
  if (failed && !powerRequest) box.append(buttonFor("立即重试熄屏", () => setPower(true, info.version), "quiet"));
}

async function setPower(enabled, version) {
  if (powerRequest || !state.desktopOnline) return;
  const request = powerRequest = requestDesktop({ type: "set_screen_mode", enabled, version });
  renderPower();
  let error;
  try {
    const result = await request.promise;
    if (powerRequest === request) updateScreen(result);
  } catch (failure) {
    error = failure.message;
    if (powerRequest !== request || !state.desktopOnline) return;
    try {
      const fresh = await requestDesktop({ type: "screen_status" }).promise;
      if (powerRequest === request) updateScreen(fresh);
    } catch { /* Never resend a write that may have succeeded. */ }
  } finally {
    if (powerRequest === request) {
      powerRequest = null;
      if (powerPanel) renderPower(error);
    }
  }
}

// --- 文件预览与下载 -------------------------------------------------------
// 桌面只放行「该会话项目目录内」的文件，手机这边负责展示：
// 文本直接看，图片直接显示；超限文件按需分块下载，不进单条加密消息。

// Remote pictures are loaded only near the viewport. The cache holds original
// compressed bytes for the current session, never data URLs in IndexedDB.
const pictureObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const picture = entry.target;
    if (entry.isIntersecting) picture.load();
    else picture.unload();
  }
}, { root: elements.conversation, rootMargin: "320px 0px" });
const fileReads = new Map();
const pictures = new Map();
const pictureQueue = new Set();
let pictureBytes = 0;

function isPicture(part) {
  return (part?.type === "remoteImage" && !!part.path)
    || (part?.type === "image" && !!part.data && /^image\/(jpeg|png|gif|webp)$/i.test(part.mimeType));
}

function hasPicture(message) {
  return Array.isArray(message?.content) && message.content.some(isPicture);
}

function remotePath(path) {
  const cwd = currentSession()?.bundle?.cwd || indexEntry(state.current)?.cwd;
  if (!path || !cwd || /^(?:[a-z]:|[\\/])/i.test(path)) return path;
  const separator = cwd.includes("\\") ? "\\" : "/";
  return cwd.replace(/[\\/]$/, "") + separator + path;
}

function inlinePicture(part) {
  const { data, mimeType, path = "" } = part;
  const extension = mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6);
  const name = path.split(/[\\/]/).pop() || "图片." + extension;
  const size = Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  return { kind: "image", mediaType: mimeType, name, data, size, path };
}

function resetPictures() {
  pictureQueue.clear();
  pictures.clear();
  pictureBytes = 0;
  for (const request of fileReads.values()) request.reject(new Error("已切换会话"));
  fileReads.clear();
}

function readRemoteFile(file, path) {
  if (fileReads.has(path)) return fileReads.get(path).promise;
  const request = requestDesktop({ type: "read_file", file, path });
  request.promise = request.promise.then(info => {
    if (!info) throw new Error("电脑未返回文件内容");
    return info;
  }).finally(() => {
    if (fileReads.get(path) === request) fileReads.delete(path);
    pumpPictures();
  });
  fileReads.set(path, request);
  return request.promise;
}

function pumpPictures() {
  while (fileReads.size < 2 && pictureQueue.size) {
    const picture = pictureQueue.values().next().value;
    pictureQueue.delete(picture);
    if (picture.isConnected && picture.visible) picture.read();
  }
}

class RemotePicture extends HTMLElement {
  constructor(part, file) {
    super();
    this.attachment = part;
    this.file = file;
    this.button = document.createElement("button");
    this.button.type = "button";
    this.button.className = "remote-picture";
    this.button.textContent = "正在读取图片…";
    this.button.addEventListener("click", () => openFilePreview(this.attachment.path || "", this.info));
    this.appendChild(this.button);
  }

  connectedCallback() { pictureObserver.observe(this); }

  disconnectedCallback() {
    pictureObserver.unobserve(this);
    this.unload();
  }

  unload() {
    this.visible = false;
    pictureQueue.delete(this);
    if (!this.info) return;
    this.button.textContent = this.info.name;
    this.info = null;
  }

  load() {
    if (!this.isConnected || state.current !== this.file || this.visible) return;
    this.visible = true;
    if (this.attachment.data) this.display(inlinePicture(this.attachment));
    else if (pictures.has(this.attachment.path)) this.display(pictures.get(this.attachment.path));
    else {
      pictureQueue.add(this);
      pumpPictures();
    }
  }

  async read() {
    const path = this.attachment.path;
    try {
      const info = await readRemoteFile(this.file, path);
      if (!this.isConnected || !this.visible || state.current !== this.file) return;
      if (info.kind !== "image" && !info.thumbnail) {
        this.button.textContent = info.name + " · 查看文件";
        return;
      }
      if (!pictures.has(path)) {
        pictures.set(path, info);
        pictureBytes += (info.thumbnail || info.data).length;
        while (pictureBytes > 3 * 1024 * 1024 || pictures.size > 12) {
          const key = pictures.keys().next().value;
          const old = pictures.get(key);
          pictureBytes -= (old.thumbnail || old.data).length;
          pictures.delete(key);
        }
      }
      this.display(info);
    } catch {
      if (this.isConnected) this.button.textContent = path.split(/[\\/]/).pop() + " · 点击重试";
    }
  }

  display(info) {
    this.info = info;
    const image = new Image();
    image.alt = info.name;
    image.decoding = "async";
    image.onload = () => {
      if (this.info !== info || !this.visible) return;
      const stick = nearBottom();
      this.button.style.aspectRatio = image.naturalWidth + " / " + image.naturalHeight;
      this.button.replaceChildren(image);
      if (stick) elements.conversation.scrollTop = elements.conversation.scrollHeight;
    };
    image.onerror = () => { this.button.textContent = info.name + " · 查看文件"; };
    image.src = pictureURL(info);
  }
}
customElements.define("pi-remote-picture", RemotePicture);

function pictureURL(info) {
  return info.thumbnail ? "data:image/jpeg;base64," + info.thumbnail : "data:" + info.mediaType + ";base64," + info.data;
}

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m5-5-5 5-5-5M4 20h16"/></svg>';

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function closeFilePreview(pop = true) {
  const current = state.filePreview;
  if (!current) return;
  current.pendingChunk?.reject(new Error("下载已取消"));
  state.filePreview = null;
  elements.filePreview.hidden = true;
  elements.filePreview.replaceChildren();
  elements.filePreviewScrim.hidden = true;
  elements.workspace.inert = false;
  current.trigger?.focus({ preventScroll: true });
  if (pop && history.state?.filePreview) history.back();
}

function binaryBytes(data) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data);
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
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
      : binaryBytes(info.data);
    return saveFileBlob([bytes], info);
  } catch { return false; }
}

function requestFileChunk(current, offset) {
  current.pendingChunk = requestDesktop({
    type: "download_file", file: current.file, path: current.path, offset,
    expectedSize: current.info.size, expectedMtime: current.info.mtimeMs,
  });
  return current.pendingChunk.promise.finally(() => { current.pendingChunk = null; });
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
      const bytes = binaryBytes(part.data);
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
    if (state.filePreview === current) current.error = error.message;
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
  if (info.kind === "image" || info.thumbnail) {
    const image = document.createElement("img");
    image.className = "file-preview-image";
    image.alt = info.name;
    image.tabIndex = 0;
    image.setAttribute("role", "button");
    image.setAttribute("aria-label", "放大图片");
    const toggle = event => {
      const area = image.parentElement;
      const bounds = image.getBoundingClientRect();
      const x = event.clientX ? (event.clientX - bounds.x) / bounds.width : .5;
      const y = event.clientY ? (event.clientY - bounds.y) / bounds.height : .5;
      const zoom = area.classList.toggle("zoomed");
      image.setAttribute("aria-label", zoom ? "还原图片" : "放大图片");
      image.style.width = zoom ? Math.max(image.naturalWidth, bounds.width * 2) + "px" : "";
      area.scrollLeft = zoom ? image.clientWidth * x - area.clientWidth / 2 : 0;
      area.scrollTop = zoom ? image.clientHeight * y - area.clientHeight / 2 : 0;
    };
    image.addEventListener("click", toggle);
    image.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(event); }
    });
    image.src = pictureURL(info);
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
  const current = state.filePreview;
  const sheet = elements.filePreview;
  const info = current.info;
  const opening = sheet.hidden;
  sheet.hidden = false;
  elements.filePreviewScrim.hidden = false;
  elements.workspace.inert = true;
  const head = document.createElement("div");
  head.className = "file-preview-head";
  const title = document.createElement("strong");
  title.textContent = "远程文件";
  head.appendChild(title);
  if (info && (info.kind !== "too-large" || info.size <= info.downloadLimit)) {
    const download = document.createElement("button");
    download.type = "button";
    download.className = "file-download";
    download.title = "下载文件";
    download.setAttribute("aria-label", download.title);
    download.innerHTML = DOWNLOAD_ICON;
    download.disabled = !!current.downloading;
    download.addEventListener("click", () => {
      if (info.kind === "too-large") downloadLargeFile(current);
      else if (!saveFile(info)) {
        current.error = "浏览器不允许直接下载，请长按内容另存。";
        renderFilePreview();
      }
    });
    head.appendChild(download);
  }
  const close = buttonFor("关闭预览", () => closeFilePreview(), "preview-close");
  head.appendChild(close);
  const body = document.createElement("div");
  body.className = "file-preview-body";
  if (info) {
    body.classList.toggle("with-image", info.kind === "image" || !!info.thumbnail);
    body.appendChild(filePreviewBody(info));
  }
  if (current.error || !info) {
    const note = document.createElement("p");
    note.className = "file-preview-note";
    note.textContent = current.error || "正在从电脑读取…";
    body.appendChild(note);
    if (current.error && !info) body.appendChild(buttonFor("重试", () => openFilePreview(current.path), "quiet"));
  }
  const details = document.createElement("div");
  details.className = "file-preview-details";
  const meta = document.createElement("span");
  meta.className = "file-preview-meta";
  meta.textContent = info ? info.name + " (" + formatSize(info.size) + ")" : "";
  details.appendChild(meta);
  const path = info?.fullPath || remotePath(info?.path || current.path);
  if (path) {
    const location = document.createElement("span");
    location.className = "file-preview-path";
    location.textContent = path;
    details.appendChild(location);
  }
  if (info?.kind === "text") {
    const copy = buttonFor("复制全文", () => copyFileText(info, copy), "quiet");
    details.appendChild(copy);
  }
  body.appendChild(details);
  sheet.replaceChildren(head, body);
  if (opening) sheet.focus({ preventScroll: true });
}

async function openFilePreview(path, info = null) {
  if ((!path && !info) || !state.current) return;
  if (!state.filePreview) {
    try { history.pushState({ session: state.current, filePreview: true }, ""); }
    catch { /* Some embedded browsers have no history. */ }
  }
  const current = {
    file: state.current, path, info, error: "",
    trigger: state.filePreview?.trigger || document.activeElement,
  };
  state.filePreview = current;
  renderFilePreview();
  tap(6);
  if (info) return;
  try {
    current.info = await readRemoteFile(current.file, path);
  } catch (error) {
    current.error = error.message;
  }
  if (state.filePreview === current) renderFilePreview();
}

function openMessageFile(element) {
  let path = element.dataset.filePath.replace(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/i, "");
  if (/^file:\/\//i.test(path)) path = path.slice(7).replace(/^\/([a-z]:\/)/i, "$1");
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
  try { path = decodeURIComponent(path); } catch { /* Literal percent in filename. */ }
  openFilePreview(path);
}

let dragStart = null;
elements.filePreview.addEventListener("pointerdown", event => {
  if (!event.target.closest(".file-preview-head") || event.target.closest("button")) return;
  dragStart = event.clientY;
  elements.filePreview.setPointerCapture(event.pointerId);
});
elements.filePreview.addEventListener("pointermove", event => {
  if (dragStart === null) return;
  elements.filePreview.style.translate = "0 " + Math.max(0, event.clientY - dragStart) + "px";
});
function finishDrag(event) {
  if (dragStart === null) return;
  if (event.type === "pointerup" && event.clientY - dragStart > 64) closeFilePreview();
  elements.filePreview.style.translate = "";
  dragStart = null;
}
elements.filePreview.addEventListener("pointerup", finishDrag);
elements.filePreview.addEventListener("pointercancel", finishDrag);

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (elements.filePreview.querySelector(".zoomed")) elements.filePreview.querySelector("img").click();
    else if (state.filePreview) closeFilePreview();
    else if (state.picker) closePicker();
  } else if ((event.key === "Enter" || event.key === " ") && event.target.matches("[data-file-path]")) {
    event.preventDefault();
    openMessageFile(event.target);
  }
});

function renderWorkspace() {
  if (state.view !== "session") return;
  renderSessionHeader();
  renderMessages();
  renderInteraction();
}

function renderSessionHeader() {
  const entry = currentSession();
  const bundle = entry ? entry.bundle : null;
  const meta = indexEntry(state.current);
  elements.workspace.hidden = false;
  renderComposer(entry);
  const session = (bundle && bundle.state) || {};
  elements.project.textContent = (meta && meta.project) || projectName(bundle && bundle.cwd) || "PI Desktop";
  elements.title.textContent = session.sessionName || (meta && meta.title) || "会话";
  elements.title.dataset.state = meta ? meta.state : "idle";
  // 流式光标只在会话真的在跑时出现，跟着索引里的状态走。
  elements.workspace.classList.toggle("running", !!entry?.running);
}

function renderComposer(entry = currentSession()) {
  const online = state.desktopOnline && entry?.loaded;
  const running = !!entry?.running;
  const acp = entry?.bundle?.state?.backend === "antigravity-acp";
  const hasText = !!elements.prompt.value.trim();
  elements.abort.hidden = !running;
  elements.abort.disabled = !online;
  elements.submit.hidden = running && !hasText;
  elements.submit.disabled = !online || !!entry?.interaction || !hasText;
  elements.submit.setAttribute("aria-label", running ? "补充指令" : "发送");
  elements.prompt.placeholder = !online ? "等待电脑连接…" : entry.interaction ? "请先处理待确认请求"
    : running ? (acp ? "中断生成并补充指令" : "补充指令") : "发送消息";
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
bindSearch(elements.search, query => {
  state.query = query;
  state.pageLimits.clear();
  elements.listBody.scrollTop = 0;
  renderList();
}, () => elements.listBody.querySelector(".session-row")?.click());
if (elements.sessionPicker) elements.sessionPicker.addEventListener("click", () => openSessionPicker());
if (elements.newSession) elements.newSession.addEventListener("click", () => requestNewSession());
if (elements.themeToggle) elements.themeToggle.addEventListener("click", () => cycleTheme());
elements.sessionBack.addEventListener("click", () => elements.back.click());
elements.sessionCreate.addEventListener("click", requestNewSession);
async function remoteSetting(command, file) {
  try {
    const result = await requestDesktop(command, file).promise;
    if (file !== state.current) {
      if (result?.file && result.file !== file && result.snapshot) unsubscribeSession(result.file);
      return;
    }
    if (result?.file && result.file !== file) {
      if (result.snapshot) applySessionSnapshot(result.snapshot);
      return openSession(result.file, !!result.snapshot);
    }
    if (result?.settings) applySessionSettings(file, result.settings);
    showNotice("已更新");
  } catch (error) { showNotice(error.message, "error"); }
}

function sessionSettings() {
  const bundle = currentSession()?.bundle;
  const session = bundle?.state;
  if (!session) return;
  const file = state.current;
  const options = [{ value: "plan", label: session.planMode ? "关闭计划模式" : "开启计划模式" },
    { value: "model", label: "切换模型与内核", note: session.model?.name }];
  if (session.backend === "codex" && session.model?.fastAvailable) options.push({ value: "fast", label: session.fastMode ? "关闭快速模式" : "开启快速模式",
    note: "Fast" });
  if (bundle.thinkingLevels?.length > 1) options.push({ value: "thinking", label: "思考强度", note: session.thinkingLevel });
  const codex = session.backend === "codex";
  const modes = codex ? ["read-only", "workspace-write", "danger-full-access"].map(id => ({ id, name: id })) : session.acpModes;
  if (modes?.length) options.push({ value: "permissions", label: "会话权限", note: session.permissionMode || session.acpMode });
  openPicker({ title: "会话设置", options, onPick: key => {
    const apply = cmd => remoteSetting(cmd, file);
    if (key === "plan") return apply({ type: "set_plan_mode", enabled: !session.planMode });
    if (key === "fast") return apply({ type: "set_fast_mode", enabled: !session.fastMode, modelId: session.model.id });
    if (key === "model") return openPicker({ title: "切换模型 · 跨内核将新建会话",
      options: bundle.models.map((m, i) => ({ value: String(i), label: m.name || m.id, note: m.provider })),
      onPick: i => apply({ type: "set_model", provider: bundle.models[i].provider, modelId: bundle.models[i].id }) });
    if (key === "thinking") return openPicker({ title: "思考强度", options: bundle.thinkingLevels.map(level => ({ value: level, label: level })),
      onPick: level => apply({ type: "set_thinking_level", level }) });
    openPicker({ title: "会话权限", options: modes.map(m => ({ value: m.id, label: m.name || m.id })),
      onPick: mode => {
        const confirmed = ["danger-full-access", "auto"].includes(mode);
        if (confirmed && !window.confirm("该模式可能允许直接修改文件、执行命令和联网。确认提高权限？")) return;
        return apply({ type: codex ? "set_codex_permission" : "set_acp_mode", mode, confirmed });
      } });
  } });
}

async function mobileAgents() {
  const file = state.current;
  try {
    const data = await requestDesktop({ type: "agents_list" }, file).promise;
    if (file !== state.current) return;
    openPicker({ title: "协作任务 · " + data.budget.used + "/" + data.budget.limit + " 个进程",
      options: data.tasks.map(task => ({ value: task.id, label: task.name + (task.alert ? " · " + task.alert : ""), note: task.status + " · " + task.model })),
      empty: "此会话暂无协作任务", onPick: id => {
        const task = data.tasks.find(t => t.id === id);
        const control = (action, model) => remoteSetting({ type: "agent_control", id, action, model }, file);
        openPicker({ title: task.name, options: [{ value: "nudge", label: "催办" }, { value: "switch-model", label: "换模型并继续" }],
          onPick: action => {
            if (action === "nudge") return control(action);
            openPicker({ title: "选择模型 · 将中断并继续原任务", options: (task.kernel === "agy" ? data.swarmModels : data.models)
              .map(label => ({ value: label, label })), onPick: model => control(action, model) });
          } });
      } });
  } catch (error) { showNotice(error.message, "error"); }
}

elements.sessionMenu.addEventListener("click", () => openPicker({
  title: elements.host.textContent + " · " + elements.state.textContent,
  options: [
    { value: "refresh", label: "重新同步会话" },
    { value: "settings", label: "模型、权限与计划" },
    { value: "agents", label: "协作任务与蜂群" },
    { value: "power", label: "电脑电源", note: screenState?.enabled ? "熄屏在线已开启" : "熄屏在线" },
    { value: "theme", label: "切换主题", note: THEME_LABEL[RemoteStore.settings().theme] },
  ],
  onPick: value => {
    if (value === "power") return openPower();
    if (value === "settings") return sessionSettings();
    if (value === "agents") return mobileAgents();
    if (value === "theme") return cycleTheme();
    showNotice("正在同步会话…");
    subscribeSession(state.current);
  },
}));

elements.back.addEventListener("click", () => {
  tap(6);
  if (state.filePreview) return closeFilePreview();
  if (state.picker) return closePicker();
  if (history.state && history.state.session) {
    history.back();
    return;
  }
  showList();
});

// 安卓返回键与手势返回：先退回清单，而不是直接离开页面。
window.addEventListener("popstate", event => {
  closePicker();
  closeFilePreview(false);
  if (event.state?.session === state.current) return;
  if (state.view !== "session") return;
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
  if (!message || elements.submit.disabled) return;
  const echo = {
    role: "user",
    content: [{ type: "text", text: message }],
    __pending: true,
    __echoId: base64Url(randomBytes(8)),
  };
  elements.prompt.value = "";
  growComposer();
  tap(10);
  sendSessionCommand({ type: currentSession().running ? "steer" : "prompt", message }, { echo });
}

elements.form.addEventListener("submit", (event) => {
  event.preventDefault();
  submitPrompt();
});

elements.prompt.addEventListener("input", () => { growComposer(); renderComposer(); });

// 手机软键盘的回车即发送；需要换行用 Shift+Enter（外接键盘）。
elements.prompt.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submitPrompt();
});

// Markdown 渲染出的代码块自带复制按钮，这里补上手机端的实际复制动作。
elements.conversation.addEventListener("click", async (event) => {
  const ref = event.target.closest("[data-file-path]");
  if (ref) return openMessageFile(ref);
  const button = event.target.closest("[data-copy]");
  if (!button) return;
  const label = button.querySelector(".code-copy-label");
  const code = button.closest("pre").querySelector("code");
  try {
    await navigator.clipboard.writeText(code.textContent);
    label.textContent = "已复制";
    tap(6);
  } catch {
    label.textContent = "复制失败";
  }
  button.setAttribute("aria-label", label.textContent);
  setTimeout(() => {
    label.textContent = "复制";
    button.setAttribute("aria-label", "复制内容");
  }, 1400);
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
  if (fresh) {
    const saved = recallPairing();
    if (!saved || saved.sessionId !== fresh.sessionId || saved.secret !== fresh.secret) await forgetPairing();
    rememberPairing(fresh);
  }
  state.pairing = fresh || recallPairing();
  if (state.pairing?.hostName) elements.host.textContent = state.pairing.hostName;
  if (!state.pairing) {
    elements.pairRequired.hidden = false;
    elements.list.hidden = true;
    setConnection("未配对", "waiting");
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
