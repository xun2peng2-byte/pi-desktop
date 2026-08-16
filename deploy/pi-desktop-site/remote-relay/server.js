"use strict";

const crypto = require("node:crypto");
const http = require("node:http");

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 1024;
const DISCONNECTED_SESSION_TTL_MS = 5 * 60 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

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

function nextFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  if (!(first & 0x80) || !(second & 0x80)) throw new Error("invalid websocket frame");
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
  if (length > MAX_FRAME_BYTES || buffer.length < offset + 4 + length) return length > MAX_FRAME_BYTES ? (() => { throw new Error("frame too large"); })() : null;
  const mask = buffer.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) payload[index] = buffer[offset + index] ^ mask[index % 4];
  return { opcode: first & 0x0f, payload, rest: buffer.subarray(offset + length) };
}

function send(client, message) {
  if (!client.closed && !client.socket.destroyed) client.socket.write(frame(JSON.stringify(message)));
}

function close(client) {
  if (!client || client.closed) return;
  client.closed = true;
  detach(client);
  if (!client.socket.destroyed) client.socket.end(frame("", 8));
}

function detach(client) {
  const session = client.session;
  if (!session || session[client.role] !== client) return;
  session[client.role] = null;
  session.updatedAt = Date.now();
  notifyPeers(session);
}

function notifyPeers(session) {
  if (session.desktop) send(session.desktop, { type: "peer", role: "mobile", connected: !!session.mobile });
  if (session.mobile) send(session.mobile, { type: "peer", role: "desktop", connected: !!session.desktop });
}

function join(client, message, sessions) {
  if (!message || !SESSION_ID_PATTERN.test(message.sessionId) || !["desktop", "mobile"].includes(message.role)) {
    send(client, { type: "relay_error", error: "invalid pairing session" });
    return close(client);
  }
  let session = sessions.get(message.sessionId);
  if (!session && message.role !== "desktop") {
    send(client, { type: "relay_error", error: "desktop is not connected" });
    return close(client);
  }
  if (!session && sessions.size >= MAX_SESSIONS) {
    send(client, { type: "relay_error", error: "relay is full" });
    return close(client);
  }
  if (!session) {
    session = { id: message.sessionId, desktop: null, mobile: null, updatedAt: Date.now() };
    sessions.set(session.id, session);
  }
  if (session[message.role] && !session[message.role].closed) {
    send(client, { type: "relay_error", error: "role already connected" });
    return close(client);
  }
  client.session = session;
  client.role = message.role;
  session[client.role] = client;
  session.updatedAt = Date.now();
  notifyPeers(session);
}

function forward(client, message) {
  if (!client.session || !message || !message.data || typeof message.data !== "object") return;
  client.session.updatedAt = Date.now();
  const peer = client.role === "desktop" ? client.session.mobile : client.session.desktop;
  if (peer) send(peer, { type: "data", data: message.data });
}

function handleFrame(client, message, sessions) {
  if (message.opcode === 8) return close(client);
  if (message.opcode === 9) return client.socket.write(frame(message.payload, 10));
  if (message.opcode !== 1) return close(client);
  let payload;
  try {
    payload = JSON.parse(message.payload.toString("utf8"));
  } catch {
    return close(client);
  }
  if (!client.role) return join(client, payload, sessions);
  if (payload.type === "data") forward(client, payload);
}

function consume(client, chunk, sessions) {
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (client.buffer.length) {
    let message;
    try {
      message = nextFrame(client.buffer);
    } catch {
      close(client);
      return;
    }
    if (!message) return;
    client.buffer = message.rest;
    handleFrame(client, message, sessions);
    if (client.closed) return;
  }
}

function acceptUpgrade(request, socket, head, sessions, relayPath) {
  if (new URL(request.url, "http://relay").pathname !== relayPath || !request.headers["sec-websocket-key"]) return socket.destroy();
  const accept = crypto.createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const client = { socket, buffer: Buffer.alloc(0), session: null, role: null, closed: false };
  socket.on("data", (chunk) => consume(client, chunk, sessions));
  socket.on("close", () => close(client));
  socket.on("error", () => close(client));
  if (head.length) consume(client, head, sessions);
}

function reap(sessions) {
  const threshold = Date.now() - DISCONNECTED_SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (!session.desktop && session.updatedAt < threshold) {
      if (session.mobile) close(session.mobile);
      sessions.delete(id);
    }
  }
}

function createRelayServer({ relayPath = process.env.REMOTE_RELAY_PATH || "/remote-ws" } = {}) {
  const sessions = new Map();
  const server = http.createServer((request, response) => {
    if (request.url === "/healthz") return response.end("ok\n");
    response.writeHead(404).end();
  });
  server.on("upgrade", (request, socket, head) => acceptUpgrade(request, socket, head, sessions, relayPath));
  const reaper = setInterval(() => reap(sessions), DISCONNECTED_SESSION_TTL_MS);
  reaper.unref();
  server.on("close", () => clearInterval(reaper));
  return { server, sessions };
}

if (require.main === module) {
  const { server } = createRelayServer();
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0");
}

module.exports = { createRelayServer, nextFrame };
