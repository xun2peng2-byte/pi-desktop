"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { createRelayServer, nextFrame } = require("../deploy/pi-desktop-site/remote-relay/server");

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
    const parsed = nextFrame(Buffer.concat([header, mask, masked]));
    assert.equal(parsed.fin, true);
    assert.equal(parsed.opcode, 1);
    assert.deepEqual(parsed.payload, plain);
    assert.equal(parsed.rest.length, 0);
  }
});
