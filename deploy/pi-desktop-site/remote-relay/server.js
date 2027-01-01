"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 4096;
const HISTORY_LIMIT = 200;
const HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 2 * MAX_FRAME_BYTES;
const MAX_PEERS = 24;
const MAX_PUSH_SUBS = 20;
const EMPTY_SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_MS = 30 * 1000;
const DEAD_CLIENT_MS = 90 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const NOTIFY_KINDS = new Set(["approval", "settled"]);
const PUSH_TTL_SECONDS = 12 * 60 * 60;
const RECORD_SIZE = 4096;
const STATE_SAVE_MS = 2000;

function frame(payload, opcode = 1) {
  const body = Buffer.from(payload);
  if (body.length > MAX_FRAME_BYTES) throw new RangeError("frame too large");
  if (body.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
  if (body.length <= 0xffff) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
    return Buffer.concat([header, body]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeUInt32BE(0, 2);
  header.writeUInt32BE(body.length, 6);
  return Buffer.concat([header, body]);
}

function unmask(source, offset, length, mask) {
  const payload = Buffer.allocUnsafe(length);
  const mask32 = mask.readUInt32LE(0);
  const limit = length - (length & 3);
  for (let i = 0; i < limit; i += 4) {
    payload.writeUInt32LE((source.readUInt32LE(offset + i) ^ mask32) >>> 0, i);
  }
  for (let i = limit; i < length; i += 1) {
    payload[i] = source[offset + i] ^ mask[i & 3];
  }
  return payload;
}

function peekFrameLength(chunks, total) {
  if (total < 2) return 0;
  const header = chunks[0].length >= 10 ? chunks[0] : Buffer.concat(chunks, Math.min(total, 10));
  const second = header[1];
  if (!(second & 0x80)) throw new Error("invalid websocket frame");
  let offset = 2;
  let length = second & 0x7f;
  if (length === 126) {
    if (total < 4) return 0;
    length = header.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (total < 10) return 0;
    if (header.readUInt32BE(2) !== 0) throw new Error("frame too large");
    length = header.readUInt32BE(6);
    offset = 10;
  }
  if (length > MAX_FRAME_BYTES) throw new Error("frame too large");
  return offset + 4 + length;
}

function nextFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  if (!(second & 0x80)) throw new Error("invalid websocket frame");
  const fin = !!(first & 0x80);
  let offset = 2;
  let length = second & 0x7f;
  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    if (buffer.readUInt32BE(offset) !== 0) throw new Error("frame too large");
    length = buffer.readUInt32BE(offset + 4);
    offset += 8;
  }
  if (length > MAX_FRAME_BYTES) throw new Error("frame too large");
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  offset += 4;
  const payload = unmask(buffer, offset, length, mask);
  return { fin, opcode: first & 0x0f, payload, rest: buffer.subarray(offset + length) };
}

function writeWireFrame(client, wireFrame) {
  if (client.closed || client.socket.destroyed) return;
  if (client.socket.writableLength > MAX_BUFFERED_BYTES || wireFrame.length > MAX_FRAME_BYTES + 10) {
    client.socket.destroy();
    return;
  }
  client.socket.write(wireFrame);
}

function send(client, message) {
  if (client.closed || client.socket.destroyed) return;
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded) > MAX_FRAME_BYTES) {
    client.socket.destroy();
    return;
  }
  writeWireFrame(client, frame(encoded));
}

function close(client) {
  if (!client || client.closed) return;
  client.closed = true;
  detach(client);
  if (!client.socket.destroyed) client.socket.end(frame("", 8));
}

function detach(client) {
  const session = client.session;
  if (!session || !session.clients.has(client)) return;
  session.clients.delete(client);
  session.updatedAt = Date.now();
  broadcastPresence(session);
}

function roleCount(session, role) {
  let count = 0;
  for (const client of session.clients) {
    if (client.role === role) count += 1;
  }
  return count;
}

function devicesOf(session) {
  return [...session.clients].map((client) => ({ role: client.role, deviceId: client.deviceId }));
}

// 老客户端只懂 peer，新客户端看 presence：每次成员变化两者都发，保证兼容。
function broadcastPresence(session) {
  const mobiles = roleCount(session, "mobile") > 0;
  const desktops = roleCount(session, "desktop") > 0;
  const devices = devicesOf(session);
  for (const client of session.clients) {
    const peerRole = client.role === "desktop" ? "mobile" : "desktop";
    const connected = client.role === "desktop" ? mobiles : desktops;
    send(client, { type: "peer", role: peerRole, connected });
    send(client, { type: "presence", devices, relaySeq: session.relaySeq });
  }
}

function pushConfigOf(options) {
  if (!options || !options.vapidPublicKey) return null;
  return { type: "push_config", vapidPublicKey: options.vapidPublicKey };
}

function join(client, message, sessions, options) {
  const deviceId = typeof message.deviceId === "string" && DEVICE_ID_PATTERN.test(message.deviceId)
    ? message.deviceId
    : message.role;
  if (!message || !SESSION_ID_PATTERN.test(message.sessionId) || !["desktop", "mobile"].includes(message.role)) {
    send(client, { type: "relay_error", error: "invalid pairing session" });
    return close(client);
  }
  let session = sessions.get(message.sessionId);
  if (!session && message.role !== "desktop") {
    send(client, { type: "relay_error", error: "desktop is not connected" });
    return close(client);
  }
  if (session && session.clients.size >= MAX_PEERS) {
    send(client, { type: "relay_error", error: "too many devices" });
    return close(client);
  }
  if (!session && sessions.size >= MAX_SESSIONS) {
    send(client, { type: "relay_error", error: "relay is full" });
    return close(client);
  }
  if (!session) {
    session = { id: message.sessionId, clients: new Set(), relaySeq: 0, history: [], pushSubs: new Map(), updatedAt: Date.now() };
    sessions.set(session.id, session);
  }
  client.session = session;
  client.role = message.role;
  client.deviceId = deviceId;
  client.lastSeen = Date.now();
  session.clients.add(client);
  session.updatedAt = Date.now();
  broadcastPresence(session);
  const pushConfig = pushConfigOf(options);
  if (pushConfig) send(client, pushConfig);
  replayMissed(client, message.lastRelaySeq);
}

function replayMissed(client, lastRelaySeq) {
  const session = client.session;
  if (!session || !Number.isFinite(lastRelaySeq) || lastRelaySeq <= 0) return;
  if (lastRelaySeq === session.relaySeq) return;
  if (lastRelaySeq > session.relaySeq || !session.history.length || session.history[0].relaySeq > lastRelaySeq + 1) {
    send(client, { type: "resync_required" });
    return;
  }
  const items = session.history
    .filter((entry) => entry.relaySeq > lastRelaySeq
      && !(entry.fromRole === client.role && entry.fromDeviceId === client.deviceId)
      && (!entry.toDeviceId || entry.toDeviceId === client.deviceId))
    .map(({ relaySeq, data }) => ({ relaySeq, data }));
  if (items.length) send(client, { type: "catchup", items });
}

function forward(client, message) {
  const session = client.session;
  if (!session || !message || !message.data || typeof message.data !== "object") return;
  const toDeviceId = typeof message.toDeviceId === "string" && DEVICE_ID_PATTERN.test(message.toDeviceId)
    ? message.toDeviceId
    : "";
  const nextSeq = session.relaySeq + 1;
  const encoded = JSON.stringify({ type: "data", data: message.data, relaySeq: nextSeq });
  const bytes = Buffer.byteLength(encoded);
  if (bytes > MAX_FRAME_BYTES) return;
  session.relaySeq = nextSeq;
  session.updatedAt = Date.now();
  const wireFrame = frame(encoded);
  session.historyBytes = (session.historyBytes || 0) + bytes;
  session.history.push({
    relaySeq: session.relaySeq,
    data: message.data,
    bytes,
    fromRole: client.role,
    fromDeviceId: client.deviceId,
    toDeviceId,
  });
  while (session.history.length > HISTORY_LIMIT || session.historyBytes > HISTORY_BYTES) {
    session.historyBytes -= session.history.shift().bytes;
  }
  for (const peer of session.clients) {
    if (peer === client || peer.closed) continue;
    if (toDeviceId && peer.deviceId !== toDeviceId) continue;
    writeWireFrame(peer, wireFrame);
  }
}

function subscribePush(client, message, options) {
  const sub = message && message.subscription;
  const valid = sub && typeof sub.endpoint === "string" && sub.endpoint.startsWith("https://")
    && sub.keys && typeof sub.keys.p256dh === "string" && typeof sub.keys.auth === "string";
  if (!valid || !client.session) {
    send(client, { type: "relay_error", error: "invalid push subscription" });
    return;
  }
  if (client.session.pushSubs.size >= MAX_PUSH_SUBS) client.session.pushSubs.delete(client.session.pushSubs.keys().next().value);
  client.session.pushSubs.set(sub.endpoint, { endpoint: sub.endpoint, keys: sub.keys });
  if (options && typeof options.saveState === "function") options.saveState();
  send(client, { type: "push_subscribed" });
}

function fanoutNotify(client, message, options) {
  if (!client.session || client.role !== "desktop" || !NOTIFY_KINDS.has(message && message.kind)) return;
  // 唤醒信号只带类型：正文仍在端到端密文里，中继看不到内容。
  for (const peer of client.session.clients) {
    if (peer !== client && !peer.closed) send(peer, { type: "push", kind: message.kind });
  }
  pushToEndpoints(client.session, message.kind, options);
}

function handleFrame(client, message, sessions, options) {
  if (message.opcode === 8) return close(client);
  client.lastSeen = Date.now();
  if (message.opcode === 9) return client.socket.write(frame(message.payload, 10));
  if (message.opcode === 10) return undefined;
  let body = message.payload;
  if (!message.fin || message.opcode === 0) {
    if (message.opcode === 1) {
      if (client.fragChunks) return close(client);
      client.fragChunks = [message.payload];
      client.fragBytes = message.payload.length;
      return undefined;
    }
    if (message.opcode !== 0 || !client.fragChunks) return close(client);
    client.fragBytes += message.payload.length;
    if (client.fragBytes > MAX_FRAME_BYTES) return close(client);
    client.fragChunks.push(message.payload);
    if (!message.fin) return undefined;
    body = Buffer.concat(client.fragChunks, client.fragBytes);
    client.fragChunks = null;
    client.fragBytes = 0;
  } else if (message.opcode !== 1 || client.fragChunks) {
    return close(client);
  }
  let payload;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return close(client);
  }
  if (!payload || typeof payload !== "object") return close(client);
  if (!client.role) {
    if (payload && (payload.type === "hello" || payload.type === "join" || payload.sessionId)) return join(client, payload, sessions, options);
    return close(client);
  }
  if (payload.type === "ping") return send(client, { type: "pong" });
  if (payload.type === "pong") return undefined;
  if (payload.type === "data") return forward(client, payload);
  if (payload.type === "push_subscribe" && options.vapidPublicKey) return subscribePush(client, payload, options);
  if (payload.type === "notify") return fanoutNotify(client, payload, options);
  return undefined;
}

function consume(client, chunk, sessions, options) {
  if (chunk.length) {
    client.chunks.push(chunk);
    client.bufferedLength += chunk.length;
  }
  while (client.bufferedLength >= 2) {
    let needed;
    try {
      needed = peekFrameLength(client.chunks, client.bufferedLength);
    } catch {
      close(client);
      return;
    }
    if (!needed || client.bufferedLength < needed) return;
    const flat = client.chunks.length === 1 ? client.chunks[0] : Buffer.concat(client.chunks, client.bufferedLength);
    let message;
    try {
      message = nextFrame(flat);
    } catch {
      close(client);
      return;
    }
    if (!message) return;
    if (message.rest.length) {
      client.chunks = [message.rest];
      client.bufferedLength = message.rest.length;
    } else {
      client.chunks = [];
      client.bufferedLength = 0;
    }
    handleFrame(client, message, sessions, options);
    if (client.closed) return;
  }
}

function acceptUpgrade(request, socket, head, sessions, options) {
  if (new URL(request.url, "http://relay").pathname !== options.relayPath || !request.headers["sec-websocket-key"]) return socket.destroy();
  socket.setNoDelay(true);
  const accept = crypto.createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const client = { socket, chunks: [], bufferedLength: 0, fragChunks: null, fragBytes: 0, session: null, role: null, deviceId: "", lastSeen: Date.now(), closed: false };
  socket.setTimeout(DEAD_CLIENT_MS, () => socket.destroy());
  socket.on("data", (chunk) => consume(client, chunk, sessions, options));
  socket.on("close", () => close(client));
  socket.on("error", () => close(client));
  if (head.length) consume(client, head, sessions, options);
}

function reap(sessions, options) {
  const now = Date.now();
  for (const [id, session] of sessions) {
    for (const client of [...session.clients]) {
      if (client.closed || now - client.lastSeen > DEAD_CLIENT_MS) close(client);
    }
    // 还留着推送订阅的会话不回收：手机离线期间仍要能被唤醒。
    if (!session.clients.size && !session.pushSubs.size && now - session.updatedAt > (options.emptyTtlMs || EMPTY_SESSION_TTL_MS)) sessions.delete(id);
  }
}

function heartbeat(sessions) {
  for (const session of sessions.values()) {
    for (const client of session.clients) {
      if (!client.closed && !client.socket.destroyed) {
        try {
          client.socket.write(frame(JSON.stringify({ type: "ping" })));
        } catch {
          close(client);
        }
      }
    }
  }
}

// 推送订阅要跨中继重启存活：手机不会因为服务端重启就再也收不到唤醒。
// 只持久化订阅本身（很小），事件历史仍在内存里，断线补齐由桌面 outbox 负责。
function loadPushState(statePath) {
  if (!statePath) return new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const entries = Array.isArray(raw && raw.sessions) ? raw.sessions : [];
    const restored = new Map();
    for (const entry of entries) {
      if (!entry || !SESSION_ID_PATTERN.test(entry.id) || !Array.isArray(entry.pushSubs)) continue;
      const subs = new Map();
      for (const sub of entry.pushSubs.slice(0, MAX_PUSH_SUBS)) {
        if (sub && typeof sub.endpoint === "string" && sub.keys) subs.set(sub.endpoint, { endpoint: sub.endpoint, keys: sub.keys });
      }
      if (subs.size) restored.set(entry.id, subs);
    }
    return restored;
  } catch {
    return new Map();
  }
}

function savePushState(sessions, statePath) {
  if (!statePath) return false;
  const entries = [];
  for (const session of sessions.values()) {
    if (!session.pushSubs.size) continue;
    entries.push({ id: session.id, pushSubs: [...session.pushSubs.values()] });
  }
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const temporary = `${statePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, sessions: entries }));
    fs.renameSync(temporary, statePath);
    return true;
  } catch {
    return false;
  }
}

function createRelayServer({ relayPath = process.env.REMOTE_RELAY_PATH || "/remote-ws", emptyTtlMs, vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "", vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "", vapidContact = process.env.VAPID_CONTACT || "mailto:admin@example.com", fetchImpl, statePath = process.env.REMOTE_RELAY_STATE || "" } = {}) {
  const sessions = new Map();
  const options = { relayPath, emptyTtlMs, vapidPublicKey, vapidPrivateKey, vapidContact, fetchImpl, statePath, saveState: null };
  options.saveState = () => savePushState(sessions, statePath);
  for (const [id, pushSubs] of loadPushState(statePath)) {
    sessions.set(id, { id, clients: new Set(), relaySeq: 0, history: [], pushSubs, updatedAt: Date.now() });
  }
  const server = http.createServer((request, response) => {
    if (request.url === "/healthz") return response.end("ok\n");
    response.writeHead(404).end();
  });
  server.on("upgrade", (request, socket, head) => acceptUpgrade(request, socket, head, sessions, options));
  const sweeper = setInterval(() => {
    reap(sessions, options);
    heartbeat(sessions);
  }, SWEEP_MS);
  sweeper.unref();
  server.on("close", () => clearInterval(sweeper));
  return { server, sessions };
}

// --- Web Push（RFC8292 VAPID + RFC8291 aes128gcm），纯 node:crypto 实现 ---

function base64UrlDecode(value) {
  return Buffer.from(String(value).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function vapidKeysFromEnv(options) {
  if (!options || !options.vapidPublicKey || !options.vapidPrivateKey) return null;
  try {
    const publicRaw = base64UrlDecode(options.vapidPublicKey);
    const privateRaw = base64UrlDecode(options.vapidPrivateKey);
    if (publicRaw.length !== 65 || publicRaw[0] !== 0x04 || privateRaw.length !== 32) return null;
    return { publicRaw, privateRaw };
  } catch {
    return null;
  }
}

function vapidJwt(endpoint, vapid, nowMs) {
  const header = base64UrlEncode(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = base64UrlEncode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(nowMs / 1000) + PUSH_TTL_SECONDS,
    sub: vapid.contact,
  }));
  const data = `${header}.${body}`;
  const key = crypto.createPrivateKey({
    key: {
      kty: "EC", crv: "P-256",
      x: base64UrlEncode(vapid.publicRaw.subarray(1, 33)),
      y: base64UrlEncode(vapid.publicRaw.subarray(33, 65)),
      d: base64UrlEncode(vapid.privateRaw),
    },
    format: "jwk",
  });
  const signature = crypto.sign("sha256", Buffer.from(data), key);
  return `${data}.${base64UrlEncode(signature)}`;
}

// RFC 8291 aes128gcm：浏览器推送服务只认这一套派生，不能混用旧的 aesgcm 上下文。
function encryptPushBody(p256dh, auth, plaintext, salt = crypto.randomBytes(16), server = null) {
  const clientKey = base64UrlDecode(p256dh);
  const authSecret = base64UrlDecode(auth);
  const ecdh = server || crypto.createECDH("prime256v1");
  if (!server) ecdh.generateKeys();
  const serverKey = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(clientKey);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\u0000", "utf8"), clientKey, serverKey]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\u0000", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\u0000", "utf8"), 12));
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(serverKey.length, 20);
  return { payload: Buffer.concat([header, serverKey, body]) };
}

async function sendWebPush(sub, kind, vapid, fetchImpl) {
  const texts = { approval: ["PI Desktop", "需要你的确认，打开查看"], settled: ["PI Desktop", "任务已完成，打开查看"] };
  const [title, body] = texts[kind] || texts.settled;
  const { payload } = encryptPushBody(sub.keys.p256dh, sub.keys.auth, JSON.stringify({ title, body }));
  const jwt = vapidJwt(sub.endpoint, vapid, Date.now());
  const sender = fetchImpl || globalThis.fetch;
  const response = await sender(sub.endpoint, {
    method: "POST",
    headers: {
      TTL: String(PUSH_TTL_SECONDS),
      "Content-Length": String(payload.length),
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    },
    body: payload,
  });
  if (response.status === 404 || response.status === 410) {
    const error = new Error("push subscription gone");
    error.gone = true;
    throw error;
  }
  if (!response.ok) throw new Error(`push failed: ${response.status}`);
}

function pushToEndpoints(session, kind, options) {
  const vapidKeys = vapidKeysFromEnv(options);
  if (!vapidKeys || !session.pushSubs.size) return;
  const vapid = { ...vapidKeys, publicKey: options.vapidPublicKey, contact: options.vapidContact };
  for (const [endpoint, sub] of [...session.pushSubs]) {
    sendWebPush(sub, kind, vapid, options && options.fetchImpl).catch((error) => {
      if (!error || !error.gone) return;
      session.pushSubs.delete(endpoint);
      if (typeof options.saveState === "function") options.saveState();
    });
  }
}

if (require.main === module) {
  const { server } = createRelayServer();
  server.listen(Number(process.env.PORT || 8080), process.env.REMOTE_RELAY_HOST || "0.0.0.0");
}

module.exports = { createRelayServer, nextFrame, encryptPushBody, vapidJwt, loadPushState, savePushState };
