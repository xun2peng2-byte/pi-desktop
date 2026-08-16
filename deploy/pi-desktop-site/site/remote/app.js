"use strict";

const AES_NAME = "AES-GCM";
const ASSOCIATED_DATA = new TextEncoder().encode("pi-desktop-remote-v1");
const MAX_ENCRYPTED_BYTES = 8 * 1024 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_SEEN_IDS = 1024;
const RECONNECT_DELAY_MS = 2000;
const SNAPSHOT_RETRY_MS = 3000;
const state = { socket: null, key: null, pairing: null, bundle: null, navigation: { projects: [], sessions: [] }, navigationBusy: false, pendingEditor: null, messages: [], activity: [], interaction: null, seen: new Set(), reconnectTimer: null, snapshotTimer: null };
const $ = (id) => document.getElementById(id);
const elements = {
  state: $("connection-state"), pairRequired: $("pair-required"), workspace: $("remote-workspace"),
  project: $("project-label"), title: $("session-title"), notice: $("remote-notice"), conversation: $("conversation"),
  projectSelect: $("project-select"), sessionSelect: $("session-select"),
  activity: $("activity"), activityList: $("activity-list"), interaction: $("interaction"), form: $("prompt-form"), prompt: $("prompt"), abort: $("abort"), refresh: $("refresh-session"),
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

function clearSnapshotRetry() {
  if (state.snapshotTimer) clearTimeout(state.snapshotTimer);
  state.snapshotTimer = null;
}

function scheduleSnapshotRetry() {
  if (state.bundle || state.snapshotTimer) return;
  state.snapshotTimer = setTimeout(async () => {
    state.snapshotTimer = null;
    if (state.bundle || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
    await requestSnapshot();
    scheduleSnapshotRetry();
  }, SNAPSHOT_RETRY_MS);
}

async function requestSnapshot() {
  try {
    if (!await sendEncrypted({ type: "request_snapshot" })) throw new Error("手机连接已断开");
  } catch (error) {
    showNotice(error.message || String(error), "error");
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
  clearSnapshotRetry();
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
    if (message.connected) {
      showNotice("正在同步桌面会话…");
      await requestSnapshot();
      scheduleSnapshotRetry();
    } else {
      clearSnapshotRetry();
    }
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
    state.navigationBusy = false;
    state.pendingEditor = null;
    state.bundle = payload.bundle || null;
    state.navigation = payload.navigation || { projects: [], sessions: [] };
    state.messages = state.bundle && Array.isArray(state.bundle.messages) ? state.bundle.messages : [];
    state.activity = [];
    state.interaction = payload.interactions && payload.interactions.at(-1) || null;
    if (state.bundle) {
      clearSnapshotRetry();
      showNotice("");
    } else {
      showNotice("桌面端当前没有活动会话。请在 PI Desktop 中打开一个会话，页面会自动同步。");
      scheduleSnapshotRetry();
    }
    renderWorkspace();
  } else if (payload.type === "event") applyEvent(payload.event);
  else if (payload.type === "command_result") {
    state.navigationBusy = false;
    renderNavigation();
    if (!payload.response || payload.response.success === false) {
      if (state.pendingEditor) state.pendingEditor.querySelectorAll("button, textarea").forEach((control) => { control.disabled = false; });
      showNotice((payload.response && payload.response.error) || "桌面端拒绝了该操作", "error");
    }
  }
}

function userEditable(message) {
  if (!message || message.role !== "user" || !textOf(message).trim()) return false;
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
    const sent = await sendRemoteCommand({ type: "edit_message", ...selector, message: value });
    if (!sent) {
      state.pendingEditor = null;
      editor.querySelectorAll("button, textarea").forEach((control) => { control.disabled = false; });
    }
  });
  block.appendChild(editor);
  input.focus();
}

function appendMessage(message) {
  const text = textOf(message).trim();
  if (!text || !["user", "assistant"].includes(message.role)) return;
  const block = document.createElement("article");
  block.className = `message ${message.role}`;
  const label = document.createElement("strong");
  label.textContent = message.role === "assistant" ? "PI" : "你";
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
    edit.addEventListener("click", () => {
      if (!block.querySelector(".message-editor")) editUserMessage(message, block);
    });
    block.appendChild(edit);
  }
  elements.conversation.appendChild(block);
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

function appendCollapsed(title, items, className) {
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
  elements.conversation.appendChild(details);
}

function renderMessages() {
  elements.conversation.replaceChildren();
  for (const message of state.messages) appendMessage(message);
  const details = toolDetails(state.messages);
  appendCollapsed("分析与执行过程", details.tools, "process");
  appendCollapsed("文件变更", details.files, "files");
  elements.conversation.scrollTop = elements.conversation.scrollHeight;
}

function renderActivity() {
  elements.activity.hidden = !state.activity.length;
  elements.activityList.replaceChildren(...state.activity.map((text) => {
    const row = document.createElement("div");
    row.textContent = text;
    return row;
  }));
  elements.activity.querySelector("summary").textContent = `分析与执行过程 · ${state.activity.length}`;
}

function projectName(cwd) {
  return String(cwd || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "未命名项目";
}

function option(value, label) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  return item;
}

function renderNavigation() {
  const cwd = state.bundle && state.bundle.cwd || "";
  const file = state.bundle && state.bundle.state && state.bundle.state.sessionFile || "";
  elements.projectSelect.replaceChildren(...state.navigation.projects.map((project) => option(project, projectName(project))));
  elements.projectSelect.value = cwd;
  const sessions = state.navigation.sessions.filter((session) => session.cwd === cwd);
  elements.sessionSelect.replaceChildren(...sessions.map((session) => option(session.file, session.name || session.title || "未命名对话")));
  elements.sessionSelect.value = file;
  elements.projectSelect.disabled = !state.bundle || state.navigationBusy;
  elements.sessionSelect.disabled = !state.bundle || !sessions.length || state.navigationBusy;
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
  elements.workspace.hidden = false;
  for (const control of elements.form.elements) control.disabled = !bundle;
  if (!bundle) {
    elements.project.textContent = "PI Desktop";
    elements.title.textContent = "等待桌面会话";
    renderMessages();
    renderActivity();
    renderInteraction();
    renderNavigation();
    return;
  }
  const session = bundle.state || {};
  elements.project.textContent = bundle.cwd || "PI Desktop";
  elements.title.textContent = session.sessionName || "当前会话";
  renderMessages();
  renderActivity();
  renderInteraction();
  renderNavigation();
}

async function navigate(command) {
  state.navigationBusy = true;
  renderNavigation();
  showNotice("正在切换桌面会话…");
  if (!await sendRemoteCommand(command)) {
    state.navigationBusy = false;
    renderNavigation();
  }
}

elements.projectSelect.addEventListener("change", () => navigate({ type: "switch_project", cwd: elements.projectSelect.value }));
elements.sessionSelect.addEventListener("change", () => navigate({ type: "switch_session", file: elements.sessionSelect.value }));

elements.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = elements.prompt.value.trim();
  if (!message) return;
  if (await sendRemoteCommand({ type: "prompt", message })) elements.prompt.value = "";
});
elements.abort.addEventListener("click", () => sendRemoteCommand({ type: "abort" }));
elements.refresh.addEventListener("click", async () => {
  showNotice("正在同步桌面会话…");
  await requestSnapshot();
  scheduleSnapshotRetry();
});

try {
  if (!window.isSecureContext || !crypto.subtle) throw new Error("手机控制页面必须通过 HTTPS 打开");
  if (/MicroMessenger/i.test(navigator.userAgent)) document.body.classList.add("wechat-browser");
  state.pairing = pairingFromHash();
  if (!state.pairing) elements.pairRequired.hidden = false;
  else {
    renderWorkspace();
    showNotice("正在连接桌面端…");
    connect();
  }
} catch (error) {
  elements.pairRequired.hidden = false;
  elements.pairRequired.querySelector("p").textContent = String(error && error.message ? error.message : error);
  setConnection("无法建立安全连接", "error");
}
