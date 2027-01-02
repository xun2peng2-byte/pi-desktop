"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createRelayServer, nextFrame, loadPushState } = require("../deploy/pi-desktop-site/remote-relay/server");

function waitForMessage(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("relay message timeout")), 2000);
    const onMessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (!predicate(message)) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      resolve(message);
    };
    socket.addEventListener("message", onMessage);
  });
}

test("remote relay forwards opaque data only between paired roles", async (t) => {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const mobile = new WebSocket(url);
  t.after(async () => {
    desktop.close();
    mobile.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await Promise.all([once(desktop, "open"), once(mobile, "open")]);
  const sessionId = "a".repeat(24);
  desktop.send(JSON.stringify({ type: "join", sessionId, role: "desktop" }));
  await waitForMessage(desktop, (message) => message.type === "peer" && message.role === "mobile");
  mobile.send(JSON.stringify({ type: "join", sessionId, role: "mobile" }));
  await waitForMessage(mobile, (message) => message.type === "peer" && message.role === "desktop" && message.connected);
  desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: "iv", data: "ciphertext" } }));
  const forwarded = await waitForMessage(mobile, (message) => message.type === "data");
  assert.deepEqual(forwarded.data, { v: 1, iv: "iv", data: "ciphertext" });
});

test("remote relay supports toDeviceId unicast, filters sender own frames on catchup, and enables TCP_NODELAY", async (t) => {
  const noDelaySockets = [];
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.prependListener("upgrade", (_req, socket) => {
    const orig = socket.setNoDelay.bind(socket);
    socket.setNoDelay = (enable) => {
      noDelaySockets.push(enable);
      return orig(enable);
    };
  });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const phoneA = new WebSocket(url);
  const phoneB = new WebSocket(url);
  let phoneAReconnect = null;
  let restarted = null;
  t.after(async () => {
    desktop.close();
    phoneA.close();
    phoneB.close();
    phoneAReconnect?.close();
    restarted?.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await Promise.all([once(desktop, "open"), once(phoneA, "open"), once(phoneB, "open")]);
  const sessionId = "b".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitForMessage(desktop, (m) => m.type === "presence");
  phoneA.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-a", lastRelaySeq: 0 }));
  await waitForMessage(phoneA, (m) => m.type === "peer" && m.role === "desktop" && m.connected);
  phoneB.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-b", lastRelaySeq: 0 }));
  await waitForMessage(phoneB, (m) => m.type === "peer" && m.role === "desktop" && m.connected);

  // TCP_NODELAY was enabled on upgraded sockets.
  assert.ok(noDelaySockets.length >= 3 && noDelaySockets.every((flag) => flag === true));

  const seenByB = [];
  phoneB.addEventListener("message", (event) => seenByB.push(JSON.parse(String(event.data))));

  // Unicast from desktop to phone-a does not reach phone-b.
  desktop.send(JSON.stringify({ type: "data", toDeviceId: "phone-a", data: { v: 2, z: 1, iv: "u", data: "only-a" } }));
  const unicast = await waitForMessage(phoneA, (m) => m.type === "data");
  assert.equal(unicast.data.data, "only-a");
  const lastSeq = unicast.relaySeq;

  // Phone-a sends its own message, then disconnects and reconnects with lastRelaySeq.
  phoneA.send(JSON.stringify({ type: "data", data: { v: 1, iv: "m", data: "from-phone-a" } }));
  await waitForMessage(desktop, (m) => m.type === "data" && m.data.data === "from-phone-a");
  phoneA.close();
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Desktop sends a broadcast message while phone-a is offline.
  desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: "d", data: "missed-for-a" } }));
  await waitForMessage(phoneB, (m) => m.type === "data" && m.data.data === "missed-for-a");
  assert.equal(seenByB.some((m) => m.type === "data" && m.data?.data === "only-a"), false);

  // Reconnect phone-a: catchup must include missed-for-a and EXCLUDE phone-a's own from-phone-a!
  phoneAReconnect = new WebSocket(url);
  await once(phoneAReconnect, "open");
  phoneAReconnect.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-a", lastRelaySeq: lastSeq }));
  const catchup = await waitForMessage(phoneAReconnect, (m) => m.type === "catchup");
  assert.deepEqual(catchup.items.map((item) => item.data.data), ["missed-for-a"]);

  // Client claiming lastRelaySeq > session.relaySeq (e.g. after relay restart) gets resync_required!
  restarted = new WebSocket(url);
  await once(restarted, "open");
  restarted.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-c", lastRelaySeq: 9999 }));
  const resync = await waitForMessage(restarted, (m) => m.type === "resync_required");
  assert.equal(resync.type, "resync_required");
});

test("relay nextFrame 32-bit unmask handles arbitrary payload lengths cleanly", () => {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  for (const size of [0, 1, 2, 3, 4, 5, 125, 126, 257, 70000]) {
    const plain = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) plain[i] = (i * 31) & 0xff;
    const masked = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) masked[i] = plain[i] ^ mask[i % 4];
    let header;
    if (size < 126) {
      header = Buffer.from([0x81, 0x80 | size]);
    } else if (size <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(size, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(size, 6);
    }
    const raw = Buffer.concat([header, mask, masked]);
    for (const pad of [0, 1, 2, 3]) {
      const padded = Buffer.alloc(pad + raw.length);
      raw.copy(padded, pad);
      const parsed = nextFrame(padded.subarray(pad));
      assert.equal(parsed.fin, true);
      assert.equal(parsed.opcode, 1);
      assert.deepEqual(parsed.payload, plain);
      assert.equal(parsed.rest.length, 0);
    }
  }
});

function maskClientFrame(text, opcode = 1) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(payload.length, 6);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function parseServerFrames(buf) {
  const out = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = buf.readUInt32BE(pos + 4);
      pos += 8;
    }
    if (pos + len > buf.length) break;
    out.push({ opcode, payload: buf.subarray(pos, pos + len) });
    offset = pos + len;
  }
  return out;
}

test("ephemeral and noHistory data frames omit relaySeq and never evict sequenced history", async (t) => {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const phone = new WebSocket(url);
  let phoneReconn = null;
  t.after(async () => {
    desktop.close();
    phone.close();
    phoneReconn?.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await Promise.all([once(desktop, "open"), once(phone, "open")]);
  const sessionId = "c".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitForMessage(desktop, (m) => m.type === "presence");
  phone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-eph", lastRelaySeq: 0 }));
  await waitForMessage(phone, (m) => m.type === "peer" && m.connected);

  // Send 1 sequenced frame so phone establishes lastRelaySeq.
  desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: "i1", data: "seq-1" } }));
  const first = await waitForMessage(phone, (m) => m.type === "data");
  assert.equal(first.relaySeq, 1);

  // Ephemeral & noHistory frames are forwarded immediately WITHOUT relaySeq.
  desktop.send(JSON.stringify({ type: "data", ephemeral: true, toDeviceId: "phone-eph", data: { v: 2, z: 1, iv: "e1", data: "bulk-1" } }));
  const eph = await waitForMessage(phone, (m) => m.type === "data" && m.data?.data === "bulk-1");
  assert.equal("relaySeq" in eph, false);

  desktop.send(JSON.stringify({ type: "data", noHistory: true, data: { v: 1, iv: "e2", data: "bulk-2" } }));
  const noHist = await waitForMessage(phone, (m) => m.type === "data" && m.data?.data === "bulk-2");
  assert.equal("relaySeq" in noHist, false);

  // Disconnect phone, flood >4MB of ephemeral bulk traffic + 1 sequenced frame -> sequenced history must survive!
  phone.close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: "i2", data: "seq-2" } }));
  const bigChunk = "X".repeat(600 * 1024);
  for (let i = 0; i < 8; i += 1) {
    desktop.send(JSON.stringify({ type: "data", ephemeral: true, data: { v: 1, iv: `b${i}`, data: bigChunk } }));
  }
  desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: "i3", data: "seq-3" } }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  phoneReconn = new WebSocket(url);
  await once(phoneReconn, "open");
  phoneReconn.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-eph", lastRelaySeq: 1 }));
  const catchup = await waitForMessage(phoneReconn, (m) => m.type === "catchup");
  assert.deepEqual(catchup.items.map((it) => [it.relaySeq, it.data.data]), [[2, "seq-2"], [3, "seq-3"]]);
});

test("chunked catchup splits >32 items and >256KB replays across multiple ordered catchup frames", async (t) => {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  let phone = null;
  let phoneBig = null;
  t.after(async () => {
    desktop.close();
    phone?.close();
    phoneBig?.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await once(desktop, "open");
  const sessionId = "d".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitForMessage(desktop, (m) => m.type === "presence");

  // Push 45 small frames (exceeds 32-item chunk cap) + 5 × 90KB frames (exceeds 256KB byte cap).
  for (let i = 1; i <= 45; i += 1) {
    desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: `s${i}`, data: `msg-${i}` } }));
  }
  const bigStr = "A".repeat(90 * 1024);
  for (let i = 46; i <= 50; i += 1) {
    desktop.send(JSON.stringify({ type: "data", data: { v: 1, iv: `b${i}`, data: `${i}:${bigStr}` } }));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));

  phone = new WebSocket(url);
  const chunks = [];
  phone.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.type === "catchup") chunks.push(msg.items);
  });
  await once(phone, "open");
  phone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-chunk", lastRelaySeq: 1 }));

  const deadline = Date.now() + 3000;
  while (chunks.reduce((sum, items) => sum + items.length, 0) < 49 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(chunks.length >= 3, `expected >=3 catchup chunks, got ${chunks.length}`);
  for (const items of chunks) {
    assert.ok(items.length <= 32, `chunk exceeded 32 items: ${items.length}`);
  }
  const all = chunks.flat();
  assert.equal(all.length, 49);
  assert.deepEqual(all.map((it) => it.relaySeq), Array.from({ length: 49 }, (_, idx) => idx + 2));
  assert.equal(all[0].data.data, "msg-2");
  assert.ok(all[48].data.data.startsWith("50:AAA"));
});

test("join evicts stale ghost socket with same (role, deviceId) and avoids MAX_PEERS exhaustion", async (t) => {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const oldPhone = new WebSocket(url);
  let newPhone = null;
  t.after(async () => {
    desktop.close();
    oldPhone.close();
    newPhone?.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await Promise.all([once(desktop, "open"), once(oldPhone, "open")]);
  const sessionId = "e".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitForMessage(desktop, (m) => m.type === "presence");
  oldPhone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-ghost", lastRelaySeq: 0 }));
  await waitForMessage(oldPhone, (m) => m.type === "presence");

  const oldClosed = once(oldPhone, "close");
  newPhone = new WebSocket(url);
  await once(newPhone, "open");
  newPhone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-ghost", lastRelaySeq: 0 }));
  const presence = await waitForMessage(newPhone, (m) => m.type === "presence");
  await oldClosed;

  const mobileDevices = presence.devices.filter((d) => d.role === "mobile");
  assert.deepEqual(mobileDevices, [{ role: "mobile", deviceId: "phone-ghost" }]);
  assert.equal(relay.sessions.get(sessionId).clients.size, 2);
});

test("back-to-back hello + data pipelined in one TCP write forwards cleanly and discards when desktop is offline", async (t) => {
  const keepAliveCalls = [];
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.prependListener("upgrade", (_req, socket) => {
    const orig = socket.setKeepAlive.bind(socket);
    socket.setKeepAlive = (enable, delay) => {
      keepAliveCalls.push([enable, delay]);
      return orig(enable, delay);
    };
  });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const desktop = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const rawSockets = [];
  t.after(async () => {
    desktop.close();
    for (const s of rawSockets) s.destroy();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await once(desktop, "open");
  const sessionId = "f".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitForMessage(desktop, (m) => m.type === "presence");

  // Helper to open raw TCP WS upgrade and blast hello + data in a single TCP write.
  const openRaw = async () => {
    const sock = net.connect(port, "127.0.0.1");
    rawSockets.push(sock);
    await once(sock, "connect");
    const key = crypto.randomBytes(16).toString("base64");
    sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await new Promise((resolve, reject) => {
      let acc = "";
      const onData = (chunk) => {
        acc += chunk.toString("latin1");
        if (acc.includes("\r\n\r\n")) {
          sock.off("data", onData);
          resolve();
        }
      };
      sock.on("data", onData);
      sock.once("error", reject);
    });
    return sock;
  };

  // Case 1: Desktop online -> pipelined hello + data arrives immediately at desktop!
  const onlineSock = await openRaw();
  const desktopGot = waitForMessage(desktop, (m) => m.type === "data" && m.data?.data === "pipelined-hello-device");
  const f1 = maskClientFrame(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-pipe", lastRelaySeq: 0 }));
  const f2 = maskClientFrame(JSON.stringify({ data: { v: 1, iv: "p1", data: "pipelined-hello-device" }, type: "data" }));
  onlineSock.write(Buffer.concat([f1, f2]));
  const forwarded = await desktopGot;
  assert.equal(forwarded.relaySeq, 1);

  // Verify WS opcode 9 ping -> opcode 10 pong on same raw socket.
  const pongPromise = new Promise((resolve) => {
    const onData = (chunk) => {
      const frames = parseServerFrames(chunk);
      const pong = frames.find((fr) => fr.opcode === 10);
      if (pong) {
        onlineSock.off("data", onData);
        resolve(pong.payload.toString("utf8"));
      }
    };
    onlineSock.on("data", onData);
  });
  onlineSock.write(maskClientFrame("hb", 9));
  assert.equal(await pongPromise, "hb");

  // Case 2: Desktop offline -> pipelined hello + data returns relay_error and closes socket cleanly!
  const offlineSock = await openRaw();
  const chunks = [];
  const closed = once(offlineSock, "close");
  offlineSock.on("data", (c) => chunks.push(c));
  const of1 = maskClientFrame(JSON.stringify({ type: "hello", sessionId: "z".repeat(24), role: "mobile", deviceId: "phone-off", lastRelaySeq: 0 }));
  const of2 = maskClientFrame(JSON.stringify({ type: "data", data: { v: 1, iv: "p2", data: "must-discard" } }));
  offlineSock.write(Buffer.concat([of1, of2]));
  await closed;
  const frames = parseServerFrames(Buffer.concat(chunks));
  const textMsg = frames.find((fr) => fr.opcode === 1);
  assert.ok(textMsg);
  assert.equal(JSON.parse(textMsg.payload.toString("utf8")).type, "relay_error");
  assert.ok(keepAliveCalls.length >= 2 && keepAliveCalls.every(([en, ms]) => en === true && ms === 30000));
});

test("push state persistence is async and debounced via stateSaveMs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-relay-push-"));
  const statePath = path.join(dir, "state.json");
  const relay = createRelayServer({
    relayPath: "/ws",
    statePath,
    stateSaveMs: 50,
    vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const phone = new WebSocket(url);
  t.after(async () => {
    desktop.close();
    phone.close();
    await new Promise((resolve) => relay.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await Promise.all([once(desktop, "open"), once(phone, "open")]);
  const sessionId = "p".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop" }));
  await waitForMessage(desktop, (m) => m.type === "presence");
  phone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-push" }));
  await waitForMessage(phone, (m) => m.type === "push_config");

  phone.send(JSON.stringify({
    type: "push_subscribe",
    subscription: { endpoint: "https://push.example/1", keys: { p256dh: "k1", auth: "a1" } },
  }));
  await waitForMessage(phone, (m) => m.type === "push_subscribed");
  // Debounced: file must NOT exist synchronously right after push_subscribed!
  assert.equal(fs.existsSync(statePath), false);

  // Rapid second subscription coalesces into the same debounced async write.
  phone.send(JSON.stringify({
    type: "push_subscribe",
    subscription: { endpoint: "https://push.example/2", keys: { p256dh: "k2", auth: "a2" } },
  }));
  await waitForMessage(phone, (m) => m.type === "push_subscribed");

  const deadline = Date.now() + 2000;
  while (!fs.existsSync(statePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(statePath), true);
  const restored = loadPushState(statePath);
  assert.equal(restored.get(sessionId)?.size, 2);
});

test("malformed JSON on data frame still closes the offending client cleanly", async (t) => {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const desktop = new WebSocket(url);
  const badPhone = new WebSocket(url);
  t.after(async () => {
    desktop.close();
    badPhone.close();
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await Promise.all([once(desktop, "open"), once(badPhone, "open")]);
  const sessionId = "m".repeat(24);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop" }));
  await waitForMessage(desktop, (m) => m.type === "presence");
  badPhone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "phone-bad" }));
  await waitForMessage(badPhone, (m) => m.type === "presence");

  const closed = once(badPhone, "close");
  badPhone.send('{"type":"data","data":{"v":1,"bad":tru}}');
  await closed;
});
