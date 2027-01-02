"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 4096;
const HISTORY_LIMIT = 200;
const HISTORY_BYTES = 4 * 1024 * 1024;
const CATCHUP_CHUNK_BYTES = 256 * 1024;
const CATCHUP_CHUNK_ITEMS = 32;
const MAX_BUFFERED_BYTES = 2 * MAX_FRAME_BYTES;
const MAX_PEERS = 24;
const MAX_PUSH_SUBS = 20;
const EMPTY_SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_MS = 30 * 1000;
const DEAD_CLIENT_MS = 90 * 1000;
const KEEPALIVE_MS = 30 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const NOTIFY_KINDS = new Set(["approval", "settled"]);
const PUSH_TTL_SECONDS = 12 * 60 * 60;
const RECORD_SIZE = 4096;
const STATE_SAVE_MS = 2000;
const MAX_JSON_DEPTH = 64;

const DATA_PREFIX = Buffer.from('{"type":"data","data":', "ascii");
const CLOSE_BRACE = Buffer.from("}", "ascii");
const CATCHUP_PREFIX = Buffer.from('{"type":"catchup","items":[', "ascii");
const CATCHUP_SUFFIX = Buffer.from("]}", "ascii");

function frameHeader(length, opcode = 1) {
  if (length > MAX_FRAME_BYTES) throw new RangeError("frame too large");
  if (length < 126) return Buffer.from([0x80 | opcode, length]);
  if (length <= 0xffff) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeUInt32BE(0, 2);
  header.writeUInt32BE(length, 6);
  return header;
}

function frame(payload, opcode = 1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = frameHeader(body.length, opcode);
  return body.length ? Buffer.concat([header, body], header.length + body.length) : header;
}

const PING_FRAME = frame('{"type":"ping"}', 1);
const PONG_FRAME = frame('{"type":"pong"}', 1);
const CLOSE_FRAME = frame("", 8);

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function unmaskInPlace(source, offset, length, mask) {
  if (length <= 0) return source.subarray(offset, offset);
  if (IS_LE && length >= 16) {
    const absOffset = source.byteOffset + offset;
    const align = (4 - (absOffset & 3)) & 3;
    for (let i = 0; i < align; i += 1) {
      source[offset + i] ^= mask[i & 3];
    }
    const u32Len = (length - align) >> 2;
    if (u32Len > 0) {
      const m32 = ((mask[align & 3])
        | (mask[(align + 1) & 3] << 8)
        | (mask[(align + 2) & 3] << 16)
        | (mask[(align + 3) & 3] << 24)) >>> 0;
      const u32 = new Uint32Array(source.buffer, absOffset + align, u32Len);
      for (let i = 0; i < u32Len; i += 1) {
        u32[i] ^= m32;
      }
    }
    for (let i = align + (u32Len << 2); i < length; i += 1) {
      source[offset + i] ^= mask[i & 3];
    }
    return source.subarray(offset, offset + length);
  }
  const mask32 = mask.readUInt32LE(0);
  const limit = length - (length & 3);
  for (let i = 0; i < limit; i += 4) {
    const pos = offset + i;
    source.writeUInt32LE((source.readUInt32LE(pos) ^ mask32) >>> 0, pos);
  }
  for (let i = limit; i < length; i += 1) {
    source[offset + i] ^= mask[i & 3];
  }
  return source.subarray(offset, offset + length);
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
  const payload = unmaskInPlace(buffer, offset, length, mask);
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

function writeFrameParts(client, header, body) {
  if (client.closed || client.socket.destroyed) return;
  const total = header.length + body.length;
  if (client.socket.writableLength > MAX_BUFFERED_BYTES || total > MAX_FRAME_BYTES + 10) {
    client.socket.destroy();
    return;
  }
  const sock = client.socket;
  if (!body.length) {
    sock.write(header);
    return;
  }
  if (typeof sock.cork === "function") {
    sock.cork();
    sock.write(header);
    sock.write(body);
    sock.uncork();
  } else {
    sock.write(header);
    sock.write(body);
  }
}

function writeBuffers(client, parts, totalBytes) {
  if (client.closed || client.socket.destroyed) return;
  if (client.socket.writableLength > MAX_BUFFERED_BYTES || totalBytes > MAX_FRAME_BYTES + 10) {
    client.socket.destroy();
    return;
  }
  const sock = client.socket;
  if (typeof sock.cork === "function") {
    sock.cork();
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].length) sock.write(parts[i]);
    }
    sock.uncork();
  } else {
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].length) sock.write(parts[i]);
    }
  }
}

function send(client, message) {
  if (client.closed || client.socket.destroyed) return;
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME_BYTES) {
    client.socket.destroy();
    return;
  }
  writeFrameParts(client, frameHeader(body.length, 1), body);
}

function close(client) {
  if (!client || client.closed) return;
  client.closed = true;
  detach(client);
  if (!client.socket.destroyed) client.socket.end(CLOSE_FRAME);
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

// 老客户端只懂 peer，新客户端看 presence：每次成员变化两者都发，合并到同一 cork 写段减少 TCP 包数。
function broadcastPresence(session) {
  const mobiles = roleCount(session, "mobile") > 0;
  const desktops = roleCount(session, "desktop") > 0;
  const devices = devicesOf(session);
  const presenceBody = Buffer.from(JSON.stringify({ type: "presence", devices, relaySeq: session.relaySeq }), "utf8");
  const presenceHeader = frameHeader(presenceBody.length, 1);
  const desktopPeerBody = Buffer.from(JSON.stringify({ type: "peer", role: "mobile", connected: mobiles }), "utf8");
  const desktopPeerHeader = frameHeader(desktopPeerBody.length, 1);
  const mobilePeerBody = Buffer.from(JSON.stringify({ type: "peer", role: "desktop", connected: desktops }), "utf8");
  const mobilePeerHeader = frameHeader(mobilePeerBody.length, 1);
  for (const client of session.clients) {
    if (client.closed || client.socket.destroyed) continue;
    const peerHeader = client.role === "desktop" ? desktopPeerHeader : mobilePeerHeader;
    const peerBody = client.role === "desktop" ? desktopPeerBody : mobilePeerBody;
    const total = peerHeader.length + peerBody.length + presenceHeader.length + presenceBody.length;
    writeBuffers(client, [peerHeader, peerBody, presenceHeader, presenceBody], total);
  }
}

function pushConfigOf(options) {
  if (!options || !options.vapidPublicKey) return null;
  return { type: "push_config", vapidPublicKey: options.vapidPublicKey };
}

function join(client, message, sessions, options) {
  const hasExplicitDeviceId = typeof message?.deviceId === "string"
    && DEVICE_ID_PATTERN.test(message.deviceId)
    && message.deviceId !== "mobile"
    && message.deviceId !== "desktop";
  const deviceId = typeof message?.deviceId === "string" && DEVICE_ID_PATTERN.test(message.deviceId)
    ? message.deviceId
    : message?.role;
  if (!message || !SESSION_ID_PATTERN.test(message.sessionId) || !["desktop", "mobile"].includes(message.role)) {
    send(client, { type: "relay_error", error: "invalid pairing session" });
    return close(client);
  }
  let session = sessions.get(message.sessionId);
  if (!session && message.role !== "desktop") {
    send(client, { type: "relay_error", error: "desktop is not connected" });
    return close(client);
  }
  // 同一 (role, deviceId) 重连时立即驱逐旧的半开幽灵连接，避免重复扇出与占满 MAX_PEERS。
  if (session && hasExplicitDeviceId) {
    for (const existing of [...session.clients]) {
      if (existing === client || existing.role !== message.role || existing.deviceId !== deviceId) continue;
      existing.closed = true;
      existing.session = null;
      session.clients.delete(existing);
      if (!existing.socket.destroyed) existing.socket.end(CLOSE_FRAME);
    }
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
    session = {
      id: message.sessionId,
      clients: new Set(),
      relaySeq: 0,
      history: [],
      historyHead: 0,
      historyBytes: 0,
      pushSubs: new Map(),
      updatedAt: Date.now(),
    };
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
  const head = session.historyHead || 0;
  const activeCount = session.history.length - head;
  if (lastRelaySeq > session.relaySeq || activeCount <= 0 || session.history[head].relaySeq > lastRelaySeq + 1) {
    send(client, { type: "resync_required" });
    return;
  }
  const matching = [];
  for (let i = head; i < session.history.length; i += 1) {
    const entry = session.history[i];
    if (entry.relaySeq <= lastRelaySeq) continue;
    if (entry.fromRole === client.role && entry.fromDeviceId === client.deviceId) continue;
    if (entry.toDeviceId && entry.toDeviceId !== client.deviceId) continue;
    matching.push(entry);
  }
  if (!matching.length) return;
  let chunkParts = [];
  let chunkBytes = CATCHUP_PREFIX.length + CATCHUP_SUFFIX.length;
  let chunkCount = 0;
  const flushChunk = () => {
    if (!chunkCount) return;
    if (chunkBytes <= MAX_FRAME_BYTES) {
      const header = frameHeader(chunkBytes, 1);
      writeBuffers(client, [header, CATCHUP_PREFIX, ...chunkParts, CATCHUP_SUFFIX], header.length + chunkBytes);
    }
    chunkParts = [];
    chunkBytes = CATCHUP_PREFIX.length + CATCHUP_SUFFIX.length;
    chunkCount = 0;
  };
  for (let i = 0; i < matching.length; i += 1) {
    const entry = matching[i];
    const dataBuf = entry.dataBuf;
    const itemPrefix = Buffer.from(`${chunkCount > 0 ? "," : ""}{"relaySeq":${entry.relaySeq},"data":`, "ascii");
    const itemBytes = itemPrefix.length + dataBuf.length + 1;
    if (chunkCount > 0 && (chunkCount >= CATCHUP_CHUNK_ITEMS || chunkBytes + itemBytes > CATCHUP_CHUNK_BYTES)) {
      flushChunk();
      const firstPrefix = Buffer.from(`{"relaySeq":${entry.relaySeq},"data":`, "ascii");
      chunkParts.push(firstPrefix, dataBuf, CLOSE_BRACE);
      chunkBytes += firstPrefix.length + dataBuf.length + 1;
      chunkCount = 1;
    } else {
      chunkParts.push(itemPrefix, dataBuf, CLOSE_BRACE);
      chunkBytes += itemBytes;
      chunkCount += 1;
    }
  }
  flushChunk();
}

function detachBuffer(slice) {
  // 若 slice 寄生在明显更大的父 slab 上，拷出独立 Buffer 以免历史队列钉住大块内存。
  if (slice.buffer.byteLength > slice.byteLength * 2 + 256) return Buffer.from(slice);
  return slice;
}

function pushHistory(session, entry) {
  session.historyBytes = (session.historyBytes || 0) + entry.bytes;
  session.history.push(entry);
  let head = session.historyHead || 0;
  while ((session.history.length - head) > HISTORY_LIMIT || session.historyBytes > HISTORY_BYTES) {
    const removed = session.history[head];
    session.history[head] = null;
    head += 1;
    session.historyBytes -= removed.bytes;
  }
  if (head >= 64 && head * 2 >= session.history.length) {
    session.history = session.history.slice(head);
    head = 0;
  }
  session.historyHead = head;
}

function forwardRaw(client, dataSlice, rawToDeviceId, ephemeral) {
  const session = client.session;
  if (!session || !dataSlice || !dataSlice.length) return;
  const toDeviceId = typeof rawToDeviceId === "string" && DEVICE_ID_PATTERN.test(rawToDeviceId)
    ? rawToDeviceId
    : "";
  if (ephemeral) {
    const bodyBytes = DATA_PREFIX.length + dataSlice.length + CLOSE_BRACE.length;
    if (bodyBytes > MAX_FRAME_BYTES) return;
    session.updatedAt = Date.now();
    const header = frameHeader(bodyBytes, 1);
    const total = header.length + bodyBytes;
    const parts = [header, DATA_PREFIX, dataSlice, CLOSE_BRACE];
    for (const peer of session.clients) {
      if (peer === client || peer.closed) continue;
      if (toDeviceId && peer.deviceId !== toDeviceId) continue;
      writeBuffers(peer, parts, total);
    }
    return;
  }
  const nextSeq = session.relaySeq + 1;
  const suffix = Buffer.from(`,"relaySeq":${nextSeq}}`, "ascii");
  const bodyBytes = DATA_PREFIX.length + dataSlice.length + suffix.length;
  if (bodyBytes > MAX_FRAME_BYTES) return;
  session.relaySeq = nextSeq;
  session.updatedAt = Date.now();
  const header = frameHeader(bodyBytes, 1);
  const total = header.length + bodyBytes;
  const storedData = detachBuffer(dataSlice);
  pushHistory(session, {
    relaySeq: nextSeq,
    dataBuf: storedData,
    bytes: bodyBytes,
    fromRole: client.role,
    fromDeviceId: client.deviceId,
    toDeviceId,
  });
  const parts = [header, DATA_PREFIX, storedData, suffix];
  for (const peer of session.clients) {
    if (peer === client || peer.closed) continue;
    if (toDeviceId && peer.deviceId !== toDeviceId) continue;
    writeBuffers(peer, parts, total);
  }
}

function forward(client, message) {
  const session = client.session;
  if (!session || !message || !message.data || typeof message.data !== "object") return;
  const dataBuf = Buffer.from(JSON.stringify(message.data), "utf8");
  const ephemeral = message.ephemeral === true || message.noHistory === true;
  forwardRaw(client, dataBuf, message.toDeviceId, ephemeral);
}

// --- 严格 RFC 8259 字节级 fast-path：转发 data 帧时跳过大密文 JSON.parse/stringify ---

function skipWs(buf, pos) {
  const len = buf.length;
  while (pos < len) {
    const b = buf[pos];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) break;
    pos += 1;
  }
  return pos;
}

function hasControlByteFast(sub) {
  const len = sub.length;
  if (IS_LE && len >= 16) {
    const absOffset = sub.byteOffset;
    const align = (4 - (absOffset & 3)) & 3;
    for (let i = 0; i < align; i += 1) {
      if (sub[i] < 0x20) return true;
    }
    const u32Len = (len - align) >> 2;
    if (u32Len > 0) {
      const u32 = new Uint32Array(sub.buffer, absOffset + align, u32Len);
      for (let i = 0; i < u32Len; i += 1) {
        const v = u32[i] & 0xe0e0e0e0;
        if (((v - 0x01010101) & ~v & 0x80808080) !== 0) return true;
      }
    }
    for (let i = align + (u32Len << 2); i < len; i += 1) {
      if (sub[i] < 0x20) return true;
    }
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    if (sub[i] < 0x20) return true;
  }
  return false;
}

function skipJsonString(buf, pos) {
  const len = buf.length;
  if (pos >= len || buf[pos] !== 0x22) return -1;
  // 对大字符串（如 base64 密文）先走 SIMD memchr + SWAR 快路径，有转义或控制字符时回退逐字节解析。
  const quote = buf.indexOf(0x22, pos + 1);
  if (quote < 0) return -1;
  if (quote - (pos + 1) >= 64) {
    const sub = buf.subarray(pos + 1, quote);
    if (sub.indexOf(0x5c) === -1) {
      return hasControlByteFast(sub) ? -1 : quote + 1;
    }
  }
  let i = pos + 1;
  while (i < len) {
    const b = buf[i];
    if (b === 0x22) return i + 1;
    if (b === 0x5c) {
      i += 1;
      if (i >= len) return -1;
      const esc = buf[i];
      if (esc === 0x75) {
        if (i + 4 >= len) return -1;
        for (let k = 1; k <= 4; k += 1) {
          const h = buf[i + k];
          if (!((h >= 0x30 && h <= 0x39) || (h >= 0x41 && h <= 0x46) || (h >= 0x61 && h <= 0x66))) return -1;
        }
        i += 5;
      } else if (esc === 0x22 || esc === 0x5c || esc === 0x2f || esc === 0x62
          || esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74) {
        i += 1;
      } else {
        return -1;
      }
      continue;
    }
    if (b < 0x20) return -1;
    i += 1;
  }
  return -1;
}

function skipJsonNumber(buf, pos) {
  const len = buf.length;
  let i = pos;
  if (i < len && buf[i] === 0x2d) i += 1;
  if (i >= len) return -1;
  if (buf[i] === 0x30) {
    i += 1;
  } else if (buf[i] >= 0x31 && buf[i] <= 0x39) {
    i += 1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i += 1;
  } else {
    return -1;
  }
  if (i < len && buf[i] === 0x2e) {
    i += 1;
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) return -1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i += 1;
  }
  if (i < len && (buf[i] === 0x65 || buf[i] === 0x45)) {
    i += 1;
    if (i < len && (buf[i] === 0x2b || buf[i] === 0x2d)) i += 1;
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) return -1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i += 1;
  }
  return i;
}

function skipJsonValue(buf, pos, depth) {
  if (depth > MAX_JSON_DEPTH) return -1;
  const len = buf.length;
  pos = skipWs(buf, pos);
  if (pos >= len) return -1;
  const b = buf[pos];
  if (b === 0x22) return skipJsonString(buf, pos);
  if (b === 0x7b) {
    let i = skipWs(buf, pos + 1);
    if (i >= len) return -1;
    if (buf[i] === 0x7d) return i + 1;
    for (;;) {
      i = skipJsonString(buf, i);
      if (i < 0) return -1;
      i = skipWs(buf, i);
      if (i >= len || buf[i] !== 0x3a) return -1;
      i = skipJsonValue(buf, i + 1, depth + 1);
      if (i < 0) return -1;
      i = skipWs(buf, i);
      if (i >= len) return -1;
      if (buf[i] === 0x7d) return i + 1;
      if (buf[i] !== 0x2c) return -1;
      i = skipWs(buf, i + 1);
    }
  }
  if (b === 0x5b) {
    let i = skipWs(buf, pos + 1);
    if (i >= len) return -1;
    if (buf[i] === 0x5d) return i + 1;
    for (;;) {
      i = skipJsonValue(buf, i, depth + 1);
      if (i < 0) return -1;
      i = skipWs(buf, i);
      if (i >= len) return -1;
      if (buf[i] === 0x5d) return i + 1;
      if (buf[i] !== 0x2c) return -1;
      i = skipWs(buf, i + 1);
    }
  }
  if (b === 0x74) {
    if (pos + 4 <= len && buf[pos + 1] === 0x72 && buf[pos + 2] === 0x75 && buf[pos + 3] === 0x65) return pos + 4;
    return -1;
  }
  if (b === 0x66) {
    if (pos + 5 <= len && buf[pos + 1] === 0x61 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x73 && buf[pos + 4] === 0x65) return pos + 5;
    return -1;
  }
  if (b === 0x6e) {
    if (pos + 4 <= len && buf[pos + 1] === 0x75 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x6c) return pos + 4;
    return -1;
  }
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return skipJsonNumber(buf, pos);
  return -1;
}

function asciiStringEquals(buf, start, end, expected) {
  const len = expected.length;
  if (end - start !== len) return false;
  for (let i = 0; i < len; i += 1) {
    if (buf[start + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function parseDataFrameFast(buf) {
  const len = buf.length;
  let i = skipWs(buf, 0);
  if (i >= len || buf[i] !== 0x7b) return null;
  i = skipWs(buf, i + 1);
  if (i >= len || buf[i] === 0x7d) return null;
  let isDataType = false;
  let dataStart = -1;
  let dataEnd = -1;
  let toDeviceId = "";
  let ephemeral = false;
  let noHistory = false;
  for (;;) {
    if (i >= len || buf[i] !== 0x22) return null;
    const keyEnd = skipJsonString(buf, i);
    if (keyEnd < 0) return null;
    // 若外层键含转义字符，回退标准 JSON.parse 确保语义一致。
    if (buf.subarray(i + 1, keyEnd - 1).includes(0x5c)) return null;
    const ks = i + 1;
    const ke = keyEnd - 1;
    i = skipWs(buf, keyEnd);
    if (i >= len || buf[i] !== 0x3a) return null;
    const valStart = skipWs(buf, i + 1);
    if (valStart >= len) return null;
    if (asciiStringEquals(buf, ks, ke, "type")) {
      if (buf[valStart] !== 0x22) return null;
      const valEnd = skipJsonString(buf, valStart);
      if (valEnd < 0) return null;
      if (!asciiStringEquals(buf, valStart + 1, valEnd - 1, "data")) return null;
      isDataType = true;
      i = valEnd;
    } else if (asciiStringEquals(buf, ks, ke, "data")) {
      if (buf[valStart] !== 0x7b) return null;
      const valEnd = skipJsonValue(buf, valStart, 1);
      if (valEnd < 0) return null;
      dataStart = valStart;
      dataEnd = valEnd;
      i = valEnd;
    } else if (asciiStringEquals(buf, ks, ke, "toDeviceId")) {
      const valEnd = skipJsonValue(buf, valStart, 1);
      if (valEnd < 0) return null;
      if (buf[valStart] === 0x22 && !buf.subarray(valStart + 1, valEnd - 1).includes(0x5c)) {
        toDeviceId = buf.toString("utf8", valStart + 1, valEnd - 1);
      } else if (buf[valStart] === 0x22) {
        return null;
      } else {
        toDeviceId = "";
      }
      i = valEnd;
    } else if (asciiStringEquals(buf, ks, ke, "ephemeral")) {
      const valEnd = skipJsonValue(buf, valStart, 1);
      if (valEnd < 0) return null;
      ephemeral = valEnd - valStart === 4 && buf[valStart] === 0x74;
      i = valEnd;
    } else if (asciiStringEquals(buf, ks, ke, "noHistory")) {
      const valEnd = skipJsonValue(buf, valStart, 1);
      if (valEnd < 0) return null;
      noHistory = valEnd - valStart === 4 && buf[valStart] === 0x74;
      i = valEnd;
    } else {
      const valEnd = skipJsonValue(buf, valStart, 1);
      if (valEnd < 0) return null;
      i = valEnd;
    }
    i = skipWs(buf, i);
    if (i >= len) return null;
    if (buf[i] === 0x7d) {
      i = skipWs(buf, i + 1);
      if (i !== len) return null;
      if (!isDataType || dataStart < 0) return null;
      return { dataSlice: buf.subarray(dataStart, dataEnd), toDeviceId, ephemeral: ephemeral || noHistory };
    }
    if (buf[i] !== 0x2c) return null;
    i = skipWs(buf, i + 1);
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
  if (message.opcode === 9) {
    if (!client.closed && !client.socket.destroyed) {
      writeFrameParts(client, frameHeader(message.payload.length, 10), message.payload);
    }
    return undefined;
  }
  if (message.opcode === 10) return undefined;
  let body = message.payload;
  if (!message.fin || message.opcode === 0) {
    if (message.opcode === 1) {
      if (client.fragChunks) return close(client);
      client.fragChunks = [Buffer.from(message.payload)];
      client.fragBytes = message.payload.length;
      return undefined;
    }
    if (message.opcode !== 0 || !client.fragChunks) return close(client);
    client.fragBytes += message.payload.length;
    if (client.fragBytes > MAX_FRAME_BYTES) return close(client);
    client.fragChunks.push(Buffer.from(message.payload));
    if (!message.fin) return undefined;
    body = Buffer.concat(client.fragChunks, client.fragBytes);
    client.fragChunks = null;
    client.fragBytes = 0;
  } else if (message.opcode !== 1 || client.fragChunks) {
    return close(client);
  }
  // 已加入房间的客户端走 data 零解析快路径，避免对大密文做 JSON.parse + JSON.stringify。
  if (client.role) {
    const fast = parseDataFrameFast(body);
    if (fast) return forwardRaw(client, fast.dataSlice, fast.toDeviceId, fast.ephemeral);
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
  if (payload.type === "ping") return writeWireFrame(client, PONG_FRAME);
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
  if (typeof socket.setKeepAlive === "function") socket.setKeepAlive(true, KEEPALIVE_MS);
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
          writeWireFrame(client, PING_FRAME);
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

function snapshotPushStateJson(sessions) {
  const entries = [];
  for (const session of sessions.values()) {
    if (!session.pushSubs.size) continue;
    entries.push({ id: session.id, pushSubs: [...session.pushSubs.values()] });
  }
  return JSON.stringify({ version: 1, sessions: entries });
}

function savePushState(sessions, statePath) {
  if (!statePath) return false;
  const serialized = snapshotPushStateJson(sessions);
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const temporary = `${statePath}.tmp`;
    fs.writeFileSync(temporary, serialized);
    fs.renameSync(temporary, statePath);
    return true;
  } catch {
    return false;
  }
}

async function savePushStateAsync(sessions, statePath) {
  if (!statePath) return false;
  const serialized = snapshotPushStateJson(sessions);
  try {
    await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
    const temporary = `${statePath}.tmp`;
    await fs.promises.writeFile(temporary, serialized);
    await fs.promises.rename(temporary, statePath);
    return true;
  } catch {
    return false;
  }
}

function createPushStateSaver(sessions, statePath, delayMs = STATE_SAVE_MS) {
  let timer = null;
  let writing = false;
  let dirty = false;
  let stopped = false;

  const runWrite = async () => {
    if (stopped || !statePath) return;
    writing = true;
    dirty = false;
    try {
      await savePushStateAsync(sessions, statePath);
    } finally {
      writing = false;
      if (dirty && !stopped) schedule();
    }
  };

  const schedule = () => {
    if (stopped || !statePath) return;
    dirty = true;
    if (writing || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void runWrite();
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
  };

  const cancel = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return { schedule, cancel };
}

function createRelayServer({ relayPath = process.env.REMOTE_RELAY_PATH || "/remote-ws", emptyTtlMs, stateSaveMs = STATE_SAVE_MS, vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "", vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "", vapidContact = process.env.VAPID_CONTACT || "mailto:admin@example.com", fetchImpl, statePath = process.env.REMOTE_RELAY_STATE || "" } = {}) {
  const sessions = new Map();
  const stateSaver = createPushStateSaver(sessions, statePath, stateSaveMs);
  const options = { relayPath, emptyTtlMs, vapidPublicKey, vapidPrivateKey, vapidContact, fetchImpl, statePath, saveState: stateSaver.schedule };
  for (const [id, pushSubs] of loadPushState(statePath)) {
    sessions.set(id, { id, clients: new Set(), relaySeq: 0, history: [], historyHead: 0, historyBytes: 0, pushSubs, updatedAt: Date.now() });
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
  server.on("close", () => {
    clearInterval(sweeper);
    stateSaver.cancel();
  });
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
