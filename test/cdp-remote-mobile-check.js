// 前置：独立实例启动，避免清理用户的本地数据。
// node tools/start.js --remote-debugging-port=9790 --user-data-dir=C:/tmp/remote-mobile-e2e
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { once } = require("node:events");
const { createCdpClient } = require("./cdp-client");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");
const { createPairingSecret, decryptPayload, encodeBase64Url, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");

const CDP_PORT = Number(process.env.CDP_PORT || 9790);
const SITE_PORT = Number(process.env.SITE_PORT || 18080);
const RELAY_PORT = Number(process.env.RELAY_PORT || 18081);
const SESSION_ID = "abcdefghijklmnopqrst";
const REMOTE_ROOT = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const FILES = new Map([
  ["/remote/", "index.html"],
  ["/remote", "index.html"],
  ["/remote/app.js", "app.js"],
  ["/remote/thinking-filter.js", "thinking-filter.js"],
  ["/remote/styles.css", "styles.css"],
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createSiteServer() {
  return http.createServer((request, response) => {
    const filename = FILES.get(new URL(request.url, "http://site").pathname);
    if (!filename) return response.writeHead(404).end();
    const type = filename.endsWith(".css") ? "text/css" : filename.endsWith(".js") ? "application/javascript" : "text/html";
    response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(fs.readFileSync(path.join(REMOTE_ROOT, filename)));
  });
}

async function waitFor(evaluate, expression, label, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(100);
  }
}

async function pageClient() {
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && !item.url.startsWith("devtools://"));
  if (!target) throw new Error("找不到 PI Desktop 页面");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  return { ...client, socket };
}

function pairingUrl(secret) {
  const pairing = { sessionId: SESSION_ID, secret, relayUrl: `ws://localhost:${RELAY_PORT}/remote-ws` };
  return `http://localhost:${SITE_PORT}/remote/#pair=${encodeURIComponent(encodeBase64Url(Buffer.from(JSON.stringify(pairing))))}`;
}

async function sendPayload(socket, key, payload) {
  socket.send(JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }));
}

async function createDesktop(key) {
  const socket = new WebSocket(`ws://localhost:${RELAY_PORT}/remote-ws`);
  const payloads = [];
  socket.addEventListener("message", async (event) => {
    const message = JSON.parse(String(event.data));
    if (message.type !== "data") return;
    payloads.push((await decryptPayload(key, message.data)).payload);
  });
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.send(JSON.stringify({ type: "join", sessionId: SESSION_ID, role: "desktop" }));
  return { socket, payloads };
}

async function waitForPayload(desktop, predicate) {
  const started = Date.now();
  while (!desktop.payloads.some(predicate)) {
    if (Date.now() - started > 30000) throw new Error("桌面端未收到手机命令");
    await sleep(100);
  }
  return desktop.payloads.find(predicate);
}

function snapshot() {
  return {
    cwd: "C:/repo",
    state: { sessionName: "移动端会话" },
    messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "<think>hidden</think>visible reply" }] }],
  };
}

function trackConnections(server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return sockets;
}

async function closeServer(server, sockets) {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => {
    server.close(resolve);
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
}

async function main() {
  const relay = createRelayServer({ relayPath: "/remote-ws" });
  const site = createSiteServer();
  const relaySockets = trackConnections(relay.server);
  const siteSockets = trackConnections(site);
  relay.server.listen(RELAY_PORT, "127.0.0.1");
  site.listen(SITE_PORT, "127.0.0.1");
  await Promise.all([once(relay.server, "listening"), once(site, "listening")]);
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const desktop = await createDesktop(key);
  let cdp = null;
  try {
    cdp = await pageClient();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.send("Page.navigate", { url: pairingUrl(secret) });
    await waitForPayload(desktop, (payload) => payload.type === "request_snapshot");
    await sendPayload(desktop.socket, key, { type: "snapshot", bundle: snapshot(), interactions: [] });
    await waitFor(cdp.evaluate, `document.getElementById("remote-workspace") && !document.getElementById("remote-workspace").hidden`, "手机页面接收会话快照");
    await waitFor(cdp.evaluate, `document.getElementById("conversation").textContent.includes("visible reply")`, "渲染会话消息");
    const visible = await cdp.evaluate(`document.getElementById("conversation").textContent`);
    assert.match(visible, /visible reply/);
    assert.doesNotMatch(visible, /hidden|private/);
    console.log("手机页快照与思考过滤通过");
    await cdp.evaluate(`(() => { document.getElementById("prompt").value = "phone prompt"; document.getElementById("prompt-form").requestSubmit(); })()`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "prompt"), { type: "command", command: { type: "prompt", message: "phone prompt" } });
    await sendPayload(desktop.socket, key, { type: "event", event: { type: "message_start", message: { role: "assistant", content: [] } } });
    await sendPayload(desktop.socket, key, { type: "event", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "<think>stream hidden" } } });
    await sendPayload(desktop.socket, key, { type: "event", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "</think>stream visible" } } });
    await waitFor(cdp.evaluate, `document.getElementById("conversation").textContent.includes("stream visible")`, "渲染流式回复");
    const streamed = await cdp.evaluate(`document.getElementById("conversation").textContent`);
    assert.doesNotMatch(streamed, /stream hidden/);
    console.log("手机页 prompt 与流式更新通过");
    await sendPayload(desktop.socket, key, { type: "event", event: { type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "确认", message: "继续执行？" } });
    await waitFor(cdp.evaluate, `!document.getElementById("interaction").hidden`, "显示远程确认");
    await cdp.evaluate(`document.querySelector("#interaction .button.primary").click()`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "extension_ui_response"), { type: "command", command: { type: "extension_ui_response", id: "confirm-1", confirmed: true } });
    console.log("手机页确认响应通过");
    console.log("手机远程控制 CDP 检查通过");
  } finally {
    desktop.socket.close();
    if (cdp) {
      cdp.socket.close();
    }
    for (const session of relay.sessions.values()) {
      if (session.desktop) session.desktop.socket.destroy();
      if (session.mobile) session.mobile.socket.destroy();
    }
    await Promise.all([closeServer(relay.server, relaySockets), closeServer(site, siteSockets)]);
  }
}

main().catch((error) => {
  console.error("手机远程控制 CDP 检查失败：", error);
  process.exitCode = 1;
});
