"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const test = require("node:test");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");

function base64Url(value) {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function listen(relayOptions) {
  const relay = createRelayServer({ relayPath: "/ws", ...relayOptions });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  return { relay, url: `ws://127.0.0.1:${relay.server.address().port}/ws` };
}

function track(socket) {
  socket.queue = [];
  socket.addEventListener("message", (event) => socket.queue.push(JSON.parse(String(event.data))));
}

async function open(url) {
  const socket = new WebSocket(url);
  track(socket);
  await once(socket, "open");
  return socket;
}

async function waitFor(socket, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = socket.queue.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("relay message timeout");
}

async function pair(t, url, sessionId, closers, mobiles = 1) {
  const desktop = await open(url);
  closers.push(desktop);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitFor(desktop, (message) => message.type === "peer");
  const phones = [];
  for (let index = 0; index < mobiles; index += 1) {
    const phone = await open(url);
    closers.push(phone);
    phone.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: `phone-${index}`, lastRelaySeq: 0 }));
    await waitFor(phone, (message) => message.type === "peer" && message.role === "desktop" && message.connected);
    phones.push(phone);
  }
  return { desktop, phones };
}

function cleanup(t, relay, closers) {
  t.after(async () => {
    for (const socket of closers) {
      try {
        socket.close();
      } catch {
        // 忽略关闭时的二次异常
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => relay.server.close(resolve));
  });
}

test("多手机同时在线，事件广播给除发送方外的所有端", async (t) => {
  const { relay, url } = await listen();
  const closers = [];
  cleanup(t, relay, closers);
  const sessionId = "b".repeat(24);
  const { desktop, phones } = await pair(t, url, sessionId, closers, 2);
  desktop.send(JSON.stringify({ type: "data", data: { v: 1 } }));
  for (const phone of phones) {
    const received = await waitFor(phone, (message) => message.type === "data");
    assert.equal(received.relaySeq, 1);
  }
  phones[0].send(JSON.stringify({ type: "data", data: { v: 1 } }));
  const echoed = await waitFor(phones[1], (message) => message.type === "data" && message.relaySeq === 2);
  assert.equal(echoed.relaySeq, 2);
  assert.ok(await waitFor(desktop, (message) => message.type === "data" && message.relaySeq === 2));
});

test("短断线按 lastRelaySeq 补齐，超窗要求全量重同步", async (t) => {
  const { relay, url } = await listen();
  const closers = [];
  cleanup(t, relay, closers);
  const sessionId = "c".repeat(24);
  const { desktop } = await pair(t, url, sessionId, closers, 0);
  for (let index = 0; index < 205; index += 1) desktop.send(JSON.stringify({ type: "data", data: { v: 1, n: index } }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const late = await open(url);
  closers.push(late);
  late.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "late", lastRelaySeq: 200 }));
  const catchup = await waitFor(late, (message) => message.type === "catchup");
  assert.equal(catchup.items.length, 5);
  assert.deepEqual(catchup.items.map((item) => item.relaySeq), [201, 202, 203, 204, 205]);
  const stale = await open(url);
  closers.push(stale);
  stale.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "stale", lastRelaySeq: 1 }));
  assert.ok(await waitFor(stale, (message) => message.type === "resync_required"));
});

test("心跳与推送订阅校验", async (t) => {
  const { relay, url } = await listen();
  const closers = [];
  cleanup(t, relay, closers);
  const sessionId = "d".repeat(24);
  const { desktop, phones } = await pair(t, url, sessionId, closers, 1);
  const [phone] = phones;
  desktop.send(JSON.stringify({ type: "ping" }));
  assert.ok(await waitFor(desktop, (message) => message.type === "pong"));
  phone.send(JSON.stringify({ type: "push_subscribe", subscription: { endpoint: "http://x", keys: {} } }));
  assert.ok(await waitFor(phone, (message) => message.type === "relay_error"));
  phone.send(JSON.stringify({
    type: "push_subscribe",
    subscription: { endpoint: "https://push.example/sub/1", keys: { p256dh: "a", auth: "b" } },
  }));
  assert.ok(await waitFor(phone, (message) => message.type === "push_subscribed"));
  phone.queue.length = 0;
  phone.send(JSON.stringify({ type: "notify", kind: "approval" }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!phone.queue.some((message) => message.type === "push"));
  desktop.send(JSON.stringify({ type: "notify", kind: "approval" }));
  const push = await waitFor(phone, (message) => message.type === "push");
  assert.equal(push.kind, "approval");
});

test("配置 VAPID 后唤醒推送到达推送服务", async (t) => {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const calls = [];
  const { relay, url } = await listen({
    vapidPublicKey: base64Url(ecdh.getPublicKey()),
    vapidPrivateKey: base64Url(ecdh.getPrivateKey()),
    vapidContact: "mailto:test@example.com",
    fetchImpl: async (endpoint, init) => {
      calls.push({ endpoint, init });
      return { ok: true, status: 201 };
    },
  });
  const closers = [];
  cleanup(t, relay, closers);
  const sessionId = "e".repeat(24);
  const { desktop } = await pair(t, url, sessionId, closers, 0);
  const viewer = await open(url);
  closers.push(viewer);
  viewer.send(JSON.stringify({ type: "hello", sessionId, role: "mobile", deviceId: "viewer", lastRelaySeq: 0 }));
  assert.ok(await waitFor(viewer, (message) => message.type === "push_config" && !!message.vapidPublicKey));
  const client = crypto.createECDH("prime256v1");
  client.generateKeys();
  viewer.send(JSON.stringify({
    type: "push_subscribe",
    subscription: {
      endpoint: "https://push.example/sub/9",
      keys: { p256dh: base64Url(client.getPublicKey()), auth: base64Url(crypto.randomBytes(16)) },
    },
  }));
  assert.ok(await waitFor(viewer, (message) => message.type === "push_subscribed"));
  desktop.send(JSON.stringify({ type: "notify", kind: "settled" }));
  const deadline = Date.now() + 3000;
  while (!calls.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, "https://push.example/sub/9");
  assert.match(calls[0].init.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.equal(calls[0].init.headers["Content-Encoding"], "aes128gcm");
  assert.ok(calls[0].init.body.length > 16 + 4 + 1 + 65);
});

test("推送订阅跨中继重启存活，重启后仍能唤醒手机", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-relay-")), "state.json");
  const sessionId = "p".repeat(24);
  const subscription = {
    endpoint: "https://push.example.com/endpoint-abc",
    keys: { p256dh: base64Url(crypto.createECDH("prime256v1").generateKeys()), auth: base64Url(crypto.randomBytes(16)) },
  };

  const first = await listen({ statePath });
  const closers = [];
  const { phones } = await pair(t, first.url, sessionId, closers);
  phones[0].send(JSON.stringify({ type: "push_subscribe", subscription }));
  await waitFor(phones[0], (message) => message.type === "push_subscribed");
  for (const socket of closers) socket.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => first.relay.server.close(resolve));

  // 落盘的订阅要能被新进程读回来。
  const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(saved.sessions[0].id, sessionId);
  assert.equal(saved.sessions[0].pushSubs[0].endpoint, subscription.endpoint);

  const sent = [];
  const second = await listen({
    statePath,
    vapidPublicKey: base64Url(crypto.createECDH("prime256v1").generateKeys()),
    vapidPrivateKey: base64Url(crypto.randomBytes(32)),
    fetchImpl: async (url) => {
      sent.push(url);
      return { ok: true, status: 201 };
    },
  });
  const restartClosers = [];
  cleanup(t, second.relay, restartClosers);
  assert.equal(second.relay.sessions.get(sessionId).pushSubs.size, 1);

  const desktop = await open(second.url);
  restartClosers.push(desktop);
  desktop.send(JSON.stringify({ type: "hello", sessionId, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  await waitFor(desktop, (message) => message.type === "peer");
  desktop.send(JSON.stringify({ type: "notify", kind: "approval" }));
  for (let attempt = 0; attempt < 60 && !sent.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(sent, [subscription.endpoint]);
});

test("空会话被回收，但仍有推送订阅的会话保留", async (t) => {
  const sessionId = "q".repeat(24);
  const { relay, url } = await listen({ emptyTtlMs: 0 });
  const closers = [];
  cleanup(t, relay, closers);
  const { phones } = await pair(t, url, sessionId, closers);
  phones[0].send(JSON.stringify({
    type: "push_subscribe",
    subscription: {
      endpoint: "https://push.example.com/keep",
      keys: { p256dh: base64Url(crypto.createECDH("prime256v1").generateKeys()), auth: base64Url(crypto.randomBytes(16)) },
    },
  }));
  await waitFor(phones[0], (message) => message.type === "push_subscribed");
  for (const socket of closers) socket.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(relay.sessions.has(sessionId), true);
  assert.equal(relay.sessions.get(sessionId).pushSubs.size, 1);
});
