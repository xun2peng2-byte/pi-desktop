"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");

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

