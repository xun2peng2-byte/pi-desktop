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
const PUBLIC_SITE_URL = process.env.REMOTE_SITE_URL || "";
const PUBLIC_RELAY_URL = process.env.REMOTE_RELAY_URL || "";
const PUBLIC_MODE = !!(PUBLIC_SITE_URL && PUBLIC_RELAY_URL);
const SESSION_ID = "abcdefghijklmnopqrst";
const REMOTE_ROOT = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const FILES = new Map([
  ["/remote/", "index.html"],
  ["/remote", "index.html"],
  ["/remote/app.js", "app.js"],
  ["/remote/thinking-filter.js", "thinking-filter.js"],
  ["/remote/markdown.js", "markdown.js"],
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
  const relayUrl = PUBLIC_MODE ? PUBLIC_RELAY_URL : `ws://localhost:${RELAY_PORT}/remote-ws`;
  const url = new URL(PUBLIC_MODE ? PUBLIC_SITE_URL : `http://localhost:${SITE_PORT}/remote/`);
  const pairing = { sessionId: SESSION_ID, secret, relayUrl };
  url.hash = `pair=${encodeURIComponent(encodeBase64Url(Buffer.from(JSON.stringify(pairing))))}`;
  return url.toString();
}

async function sendPayload(socket, key, payload) {
  socket.send(JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }));
}

async function sendSnapshot(socket, key, bundle) {
  await sendPayload(socket, key, { type: "snapshot", bundle, navigation: bundle && bundle.navigation, interactions: [] });
}

async function createDesktop(key) {
  const socket = new WebSocket(PUBLIC_MODE ? PUBLIC_RELAY_URL : `ws://localhost:${RELAY_PORT}/remote-ws`);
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

async function waitForPayload(desktop, predicate, after = 0) {
  const started = Date.now();
  while (!desktop.payloads.slice(after).some(predicate)) {
    if (Date.now() - started > 30000) throw new Error("桌面端未收到手机命令");
    await sleep(100);
  }
  return desktop.payloads.slice(after).find(predicate);
}

async function waitForPayloadCount(desktop, predicate, count) {
  const started = Date.now();
  while (desktop.payloads.filter(predicate).length < count) {
    if (Date.now() - started > 30000) throw new Error("桌面端未收到重试请求");
    await sleep(100);
  }
}

function snapshot() {
  return {
    cwd: "C:/repo",
    state: { sessionName: "移动端会话", sessionFile: "C:/repo/one.jsonl" },
    messages: [
      { role: "user", remoteSelector: { entryId: "entry-1", rawText: "old question" }, __historyEntryId: "entry-1", content: [{ type: "text", text: "old question" }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "private" },
        { type: "toolCall", name: "apply_patch", arguments: { path: "C:/repo/app.js", patch: "secret diff" } },
        { type: "text", text: "<think>hidden</think>visible reply" },
      ] },
      { role: "toolResult", toolName: "apply_patch", content: [{ type: "text", text: "secret tool output" }] },
    ],
    navigation: { projects: ["C:/repo", "C:/other"], sessions: [
      { file: "C:/repo/one.jsonl", cwd: "C:/repo", title: "移动端会话" },
      { file: "C:/repo/three.jsonl", cwd: "C:/repo", title: "历史对话" },
      { file: "C:/other/two.jsonl", cwd: "C:/other", title: "另一个对话" },
    ] },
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
  const relay = PUBLIC_MODE ? null : createRelayServer({ relayPath: "/remote-ws" });
  const site = PUBLIC_MODE ? null : createSiteServer();
  const relaySockets = relay ? trackConnections(relay.server) : null;
  const siteSockets = site ? trackConnections(site) : null;
  if (relay && site) {
    relay.server.listen(RELAY_PORT, "127.0.0.1");
    site.listen(SITE_PORT, "127.0.0.1");
    await Promise.all([once(relay.server, "listening"), once(site, "listening")]);
  }
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const desktop = await createDesktop(key);
  let cdp = null;
  try {
    cdp = await pageClient();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.send("Page.navigate", { url: "about:blank" });
    await waitFor(cdp.evaluate, `document.readyState === "complete"`, "清理旧页面");
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 MicroMessenger/8.0.50" });
    await cdp.send("Page.navigate", { url: pairingUrl(secret) });
    await waitFor(cdp.evaluate, `!!document.body && document.body.classList.contains("wechat-browser")`, "识别微信内置网页");
    await waitForPayload(desktop, (payload) => payload.type === "request_snapshot");
    const snapshotRequests = desktop.payloads.filter((payload) => payload.type === "request_snapshot").length;
    await sendPayload(desktop.socket, key, { type: "snapshot", bundle: null, interactions: [] });
    await waitFor(cdp.evaluate, `document.getElementById("remote-notice")?.textContent.includes("没有活动会话")`, "显示空会话状态");
    const empty = await cdp.evaluate(`(() => ({ visible: !document.getElementById("remote-workspace").hidden, notice: document.getElementById("remote-notice").textContent, disabled: document.getElementById("prompt").disabled }))()`);
    assert.equal(empty.visible, true);
    assert.match(empty.notice, /没有活动会话/);
    assert.equal(empty.disabled, true);
    await waitForPayloadCount(desktop, (payload) => payload.type === "request_snapshot", snapshotRequests + 1);
    const currentSnapshot = snapshot();
    await sendSnapshot(desktop.socket, key, currentSnapshot);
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
    const details = await cdp.evaluate(`(() => ({ closed: [...document.querySelectorAll("#conversation details")].every((node) => !node.open), text: document.getElementById("conversation").textContent, projects: [...document.getElementById("project-select").options].map((option) => option.textContent) }))()`);
    assert.equal(details.closed, true);
    assert.match(details.text, /分析与执行过程/);
    assert.doesNotMatch(details.text, /secret diff|secret tool output/);
    assert.deepEqual(details.projects, ["repo", "other"]);
    await cdp.evaluate(`document.getElementById("project-select").value = "C:/other"; document.getElementById("project-select").dispatchEvent(new Event("change"))`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "switch_project"), { type: "command", command: { type: "switch_project", cwd: "C:/other" } });
    const switched = snapshot();
    switched.cwd = "C:/other";
    switched.state = { sessionName: "另一个对话", sessionFile: "C:/other/two.jsonl" };
    switched.navigation = { projects: ["C:/repo", "C:/other"], sessions: [{ file: "C:/other/two.jsonl", cwd: "C:/other", title: "另一个对话" }] };
    await sendSnapshot(desktop.socket, key, switched);
    await waitFor(cdp.evaluate, `document.getElementById("project-select").value === "C:/other"`, "切换项目后同步选择");
    const beforeProjectRestore = desktop.payloads.length;
    await cdp.evaluate(`document.getElementById("project-select").value = "C:/repo"; document.getElementById("project-select").dispatchEvent(new Event("change"))`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "switch_project", beforeProjectRestore), { type: "command", command: { type: "switch_project", cwd: "C:/repo" } });
    await sendSnapshot(desktop.socket, key, currentSnapshot);
    await waitFor(cdp.evaluate, `document.getElementById("project-select").value === "C:/repo"`, "恢复项目选择");
    const beforeSessionSwitch = desktop.payloads.length;
    await cdp.evaluate(`document.getElementById("session-select").value = "C:/repo/three.jsonl"; document.getElementById("session-select").dispatchEvent(new Event("change"))`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "switch_session", beforeSessionSwitch), { type: "command", command: { type: "switch_session", file: "C:/repo/three.jsonl" } });
    const selected = snapshot();
    selected.state = { sessionName: "历史对话", sessionFile: "C:/repo/three.jsonl" };
    await sendSnapshot(desktop.socket, key, selected);
    await waitFor(cdp.evaluate, `document.getElementById("session-select").value === "C:/repo/three.jsonl"`, "切换对话后同步选择");
    await sendSnapshot(desktop.socket, key, currentSnapshot);
    await waitFor(cdp.evaluate, `document.getElementById("session-select").value === "C:/repo/one.jsonl"`, "恢复当前对话");
    await cdp.evaluate(`document.querySelector(".message-edit").click(); document.querySelector(".message-editor textarea").value = "edited question"; document.querySelector(".message-editor").requestSubmit()`);
    assert.deepEqual(await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "edit_message"), {
      type: "command", command: { type: "edit_message", entryId: "entry-1", rawText: "old question", message: "edited question" },
    });
    const edited = snapshot();
    edited.messages[0].content[0].text = "edited question";
    edited.messages[0].remoteSelector.rawText = "edited question";
    await sendSnapshot(desktop.socket, key, edited);
    await waitFor(cdp.evaluate, `document.getElementById("conversation").textContent.includes("edited question")`, "编辑消息后恢复正文");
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
    if (relay) {
      for (const session of relay.sessions.values()) {
        if (session.desktop) session.desktop.socket.destroy();
        if (session.mobile) session.mobile.socket.destroy();
      }
      await Promise.all([closeServer(relay.server, relaySockets), closeServer(site, siteSockets)]);
    }
  }
}

main().catch((error) => {
  console.error("手机远程控制 CDP 检查失败：", error);
  process.exitCode = 1;
});
