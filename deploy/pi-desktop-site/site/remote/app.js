"use strict";

const AES_NAME = "AES-GCM";
const ASSOCIATED_DATA = new TextEncoder().encode("pi-desktop-remote-v1");
const MAX_ENCRYPTED_BYTES = 8 * 1024 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_SEEN_IDS = 1024;
const RECONNECT_DELAY_MS = 2000;
const state = { socket: null, key: null, pairing: null, bundle: null, messages: [], activity: [], interaction: null, seen: new Set(), reconnectTimer: null };
const $ = (id) => document.getElementById(id);
const elements = {
  state: $("connection-state"), pairRequired: $("pair-required"), workspace: $("remote-workspace"),
  project: $("project-label"), title: $("session-title"), notice: $("remote-notice"), conversation: $("conversation"),
  activity: $("activity"), interaction: $("interaction"), form: $("prompt-form"), prompt: $("prompt"), abort: $("abort"), refresh: $("refresh-session"),
};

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

function pairingFromHash() {
  const token = new URLSearchParams(location.hash.slice(1)).get("pair");
  if (!token) return null;
  const pairing = JSON.parse(new TextDecoder().decode(bytesFromBase64Url(token)));
  if (!pairing || typeof pairing.sessionId !== "string" || typeof pairing.secret !== "string" || typeof pairing.relayUrl !== "string") {
    throw new Error("配对信息不完整");
  }
  if (!SESSION_ID_PATTERN.test(pairing.sessionId)) throw new Error("配对会话无效");
  const relay = new URL(pairing.relayUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(relay.hostname);
  if (relay.protocol !== "wss:" && !(local && relay.protocol === "ws:")) throw new Error("中继必须使用 WSS");
  return pairing;
}

function setConnection(text, kind = "") {
  elements.state.textContent = text;
  elements.state.className = `connection-state ${kind}`;
}

function showNotice(text, kind = "") {
  elements.notice.hidden = !text;
  elements.notice.className = `remote-notice ${kind}`;
  elements.notice.textContent = text || "";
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
  if (!message || typeof message.id !== "string" || !message.payload || typeof message.payload !== "object") throw new Error("远程消息无效");
  return message;
}

function remember(id) {
  state.seen.add(id);
  if (state.seen.size > MAX_SEEN_IDS) state.seen.delete(state.seen.values().next().value);
}

function sendPlain(payload) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify(payload));
  return true;
}

async function sendEncrypted(payload) {
  if (!state.key) throw new Error("尚未建立配对连接");
  return sendPlain({ type: "data", data: await encrypt(payload) });
}

async function sendRemoteCommand(command) {
  try {
    if (!await sendEncrypted({ type: "command", command })) throw new Error("手机连接已断开");
    return true;
  } catch (error) {
    showNotice(error.message || String(error), "error");
    return false;
  }
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, RECONNECT_DELAY_MS);
}

async function connect() {
  if (!state.pairing || state.socket) return;
  try {
    state.key = await importKey(state.pairing.secret);
    const socket = new WebSocket(state.pairing.relayUrl);
    state.socket = socket;
    socket.addEventListener("open", () => sendPlain({ type: "join", sessionId: state.pairing.sessionId, role: "mobile" }));
    socket.addEventListener("message", (event) => receive(event.data));
    socket.addEventListener("close", () => closeSocket(socket));
    socket.addEventListener("error", () => showNotice("中继连接失败，正在重试。", "error"));
    setConnection("正在连接");
  } catch (error) {
    showNotice(String(error && error.message ? error.message : error), "error");
    setConnection("连接失败", "error");
    scheduleReconnect();
  }
}

function closeSocket(socket) {
  if (socket !== state.socket) return;
  state.socket = null;
  setConnection("连接已断开", "waiting");
  scheduleReconnect();
}

async function receive(raw) {
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (message.type === "peer" && message.role === "desktop") {
    setConnection(message.connected ? "已加密连接" : "等待桌面端", message.connected ? "connected" : "waiting");
    if (message.connected) await sendEncrypted({ type: "request_snapshot" });
    return;
  }
  if (message.type === "relay_error") {
    showNotice(message.error || "中继拒绝了连接", "error");
    return;
  }
  if (message.type !== "data") return;
  try {
    const decrypted = await decrypt(message.data);
    if (state.seen.has(decrypted.id)) return;
    remember(decrypted.id);
    applyPayload(decrypted.payload);
  } catch (error) {
    showNotice(`无法验证远程消息：${error.message}`, "error");
  }
}

function textOf(message) {
  if (!message) return "";
  if (message.role === "assistant" && window.PiRemoteThinkingFilter) return window.PiRemoteThinkingFilter.visibleMessageText(message);
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => {
    if (!part) return "";
    if (part.type === "text") return part.text || "";
    if (part.type === "toolCall") return `调用工具：${part.name || "未知工具"}`;
    if (part.type === "toolResult") return "工具执行完成";
    return "";
  }).filter(Boolean).join("\n");
}

function updateMessage(message) {
  if (!message || !message.role) return;
  const last = state.messages.at(-1);
  if (last && last.role === message.role && message.role === "assistant") state.messages[state.messages.length - 1] = message;
  else state.messages.push(message);
}

function applyAssistantEvent(event) {
  if (!event || !["text_start", "text_delta", "text_end"].includes(event.type)) return false;
  const message = state.messages.at(-1) && state.messages.at(-1).role === "assistant"
    ? state.messages.at(-1)
    : { role: "assistant", content: [] };
  if (state.messages.at(-1) !== message) state.messages.push(message);
  if (!message || message.role !== "assistant") return false;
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

function addActivity(text) {
  state.activity.push(text);
  renderActivity();
}

function applyEvent(event) {
  if (!event || !event.type) return;
  if (event.type === "message_start" || event.type === "message_end") updateMessage(event.message);
  if (event.type === "message_update") {
    if (event.message) updateMessage(event.message);
    else applyAssistantEvent(event.assistantMessageEvent);
  }
  if (event.type === "agent_start") setConnection("任务进行中", "connected");
  if (event.type === "agent_settled") setConnection("已加密连接", "connected");
  if (event.type === "tool_execution_start") addActivity(`正在执行：${event.toolName || "工具"}`);
  if (event.type === "tool_execution_end") addActivity(`${event.toolName || "工具"}：${event.isError ? "失败" : "完成"}`);
  if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) state.interaction = event;
  renderWorkspace();
}

function applyPayload(payload) {
  if (payload.type === "snapshot") {
    state.bundle = payload.bundle || null;
    state.messages = state.bundle && Array.isArray(state.bundle.messages) ? state.bundle.messages : [];
    state.activity = [];
    state.interaction = payload.interactions && payload.interactions.at(-1) || null;
    renderWorkspace();
  } else if (payload.type === "event") applyEvent(payload.event);
  else if (payload.type === "command_result" && (!payload.response || payload.response.success === false)) {
    showNotice((payload.response && payload.response.error) || "桌面端拒绝了该操作", "error");
  }
}

function renderMessages() {
  elements.conversation.replaceChildren();
  for (const message of state.messages) {
    const block = document.createElement("article");
    block.className = `message ${message.role || "system"}`;
    const label = document.createElement("strong");
    label.textContent = message.role === "assistant" ? "PI" : message.role === "user" ? "你" : "工具";
    const content = document.createElement("pre");
    content.textContent = textOf(message) || "…";
    block.append(label, content);
    elements.conversation.appendChild(block);
  }
  elements.conversation.scrollTop = elements.conversation.scrollHeight;
}

function renderActivity() {
  elements.activity.hidden = !state.activity.length;
  elements.activity.textContent = state.activity.join("\n");
}

function respondInteraction(response) {
  if (!state.interaction) return;
  sendRemoteCommand({ type: "extension_ui_response", id: state.interaction.id, ...response }).then((sent) => {
    if (!sent) return;
    state.interaction = null;
    renderInteraction();
  });
}

function renderInteraction() {
  const request = state.interaction;
  elements.interaction.hidden = !request;
  elements.interaction.replaceChildren();
  if (!request) return;
  const title = document.createElement("strong");
  title.textContent = request.title || "需要确认";
  const message = document.createElement("p");
  message.textContent = request.message || "";
  elements.interaction.append(title, message);
  if (request.method === "select") {
    for (const option of request.options || []) elements.interaction.appendChild(buttonFor(option, () => respondInteraction({ value: option })));
  } else if (request.method === "confirm") {
    elements.interaction.append(buttonFor("否", () => respondInteraction({ confirmed: false })), buttonFor("是", () => respondInteraction({ confirmed: true }), "primary"));
  } else {
    const input = document.createElement(request.method === "editor" ? "textarea" : "input");
    input.value = request.prefill || "";
    input.placeholder = request.placeholder || "";
    elements.interaction.append(input, buttonFor("取消", () => respondInteraction({ cancelled: true })), buttonFor("确定", () => respondInteraction({ value: input.value }), "primary"));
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
  const bundle = state.bundle;
  elements.workspace.hidden = !bundle;
  if (!bundle) return;
  const session = bundle.state || {};
  elements.project.textContent = bundle.cwd || "PI Desktop";
  elements.title.textContent = session.sessionName || "当前会话";
  renderMessages();
  renderActivity();
  renderInteraction();
}

elements.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = elements.prompt.value.trim();
  if (!message) return;
  if (await sendRemoteCommand({ type: "prompt", message })) elements.prompt.value = "";
});
elements.abort.addEventListener("click", () => sendRemoteCommand({ type: "abort" }));
elements.refresh.addEventListener("click", async () => {
  try {
    if (!await sendEncrypted({ type: "request_snapshot" })) showNotice("手机连接已断开", "error");
  } catch (error) {
    showNotice(error.message || String(error), "error");
  }
});

try {
  if (!window.isSecureContext || !crypto.subtle) throw new Error("手机控制页面必须通过 HTTPS 打开");
  state.pairing = pairingFromHash();
  if (!state.pairing) elements.pairRequired.hidden = false;
  else connect();
} catch (error) {
  elements.pairRequired.hidden = false;
  elements.pairRequired.querySelector("p").textContent = String(error && error.message ? error.message : error);
  setConnection("无法建立安全连接", "error");
}
