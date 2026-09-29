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
let SITE_PORT = Number(process.env.SITE_PORT || 0);
let RELAY_PORT = Number(process.env.RELAY_PORT || 0);
const PUBLIC_SITE_URL = process.env.REMOTE_SITE_URL || "";
const PUBLIC_RELAY_URL = process.env.REMOTE_RELAY_URL || "";
const PUBLIC_MODE = !!(PUBLIC_SITE_URL && PUBLIC_RELAY_URL);
const SESSION_ID = "abcdefghijklmnopqrst";
const REMOTE_ROOT = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const FILES = new Map([
  ["/remote/", "index.html"],
  ["/remote", "index.html"],
  ["/remote/app.js", "app.js"],
  ["/remote/remote-store.js", "remote-store.js"],
  ["/remote/thinking-filter.js", "thinking-filter.js"],
  ["/remote/markdown.js", "markdown.js"],
  ["/remote/tool-icons.js", "tool-icons.js"],
  ["/remote/styles.css", "styles.css"],
  ["/remote/manifest.webmanifest", "manifest.webmanifest"],
  ["/remote/sw.js", "sw.js"],
  ["/remote/icon-192.png", "icon-192.png"],
  ["/remote/icon-512.png", "icon-512.png"],
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createSiteServer() {
  return http.createServer((request, response) => {
    const filename = FILES.get(new URL(request.url, "http://site").pathname);
    if (!filename) return response.writeHead(404).end();
    const type = filename.endsWith(".css") ? "text/css"
      : filename.endsWith(".js") ? "application/javascript"
      : filename.endsWith(".png") ? "image/png"
      : filename.endsWith(".webmanifest") ? "application/manifest+json"
      : "text/html";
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
  const pairing = { sessionId: SESSION_ID, secret, relayUrl, relayUrls: [relayUrl] };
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
  socket.send(JSON.stringify({ type: "hello", sessionId: SESSION_ID, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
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

let publishSeq = 0;

function nextSeq() {
  publishSeq += 1;
  return publishSeq;
}

function sessionIndex() {
  return {
    type: "session_index",
    seq: nextSeq(),
    index: {
      revision: 1,
      projects: ["C:/repo", "C:/other"],
      activeFile: "C:/repo/one.jsonl",
      sessions: [
        {
          file: "C:/repo/three.jsonl", cwd: "C:/repo", project: "repo", title: "等待确认的任务",
          state: "attention", running: false, attention: true, preview: "要不要继续？",
          loaded: true, active: false, updatedAt: Date.now(),
        },
        {
          file: "C:/repo/one.jsonl", cwd: "C:/repo", project: "repo", title: "移动端会话",
          state: "running", running: true, attention: false, preview: "正在写代码",
          loaded: true, active: true, updatedAt: Date.now() - 1000,
        },
        {
          file: "C:/other/two.jsonl", cwd: "C:/other", project: "other", title: "另一个项目的对话",
          state: "idle", running: false, attention: false, preview: "",
          loaded: false, active: false, updatedAt: Date.now() - 90000,
        },
      ],
    },
  };
}

function sessionBundle() {
  return {
    cwd: "C:/repo",
    state: { sessionName: "移动端会话", sessionFile: "C:/repo/one.jsonl" },
    messages: [
      { role: "user", remoteSelector: { entryId: "entry-1", rawText: "old question" }, __historyEntryId: "entry-1", content: [{ type: "text", text: "old question" }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "private" },
        { type: "toolCall", name: "apply_patch", arguments: { path: "C:/repo/app.js", patch: "secret diff" } },
      ] },
      { role: "toolResult", toolName: "apply_patch", content: [{ type: "text", text: "secret tool output" }] },
      { role: "assistant", content: [{ type: "text", text: "<think>hidden</think>visible reply" }] },
    ],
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
    RELAY_PORT = relay.server.address().port;
    SITE_PORT = site.address().port;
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

    // 1) 手机自报身份并索要整台机器的会话清单。
    const hello = await waitForPayload(desktop, (payload) => payload.type === "hello_device");
    assert.match(hello.deviceId, /^ph-/);
    await waitForPayload(desktop, (payload) => payload.type === "request_index");
    await sendPayload(desktop.socket, key, sessionIndex());

    // 2) 首屏是会话清单：待确认排在最前，桌面当前会话有标记。
    await waitFor(cdp.evaluate, `document.querySelectorAll("#list-body .session-row").length === 3`, "渲染会话清单");
    const list = await cdp.evaluate(`(() => ({
      files: [...document.querySelectorAll("#list-body .session-row")].map((row) => row.dataset.file),
      groups: [...document.querySelectorAll("#list-body .list-group")].map((node) => node.textContent),
      badges: [...document.querySelectorAll("#list-body .session-badge")].map((node) => node.textContent),
      workspaceHidden: document.getElementById("remote-workspace").hidden,
    }))()`);
    assert.deepEqual(list.files, ["C:/repo/three.jsonl", "C:/repo/one.jsonl", "C:/other/two.jsonl"]);
    assert.deepEqual(list.groups, ["待你确认 · 1", "运行中 · 1", "全部会话 · 1"]);
    assert.ok(list.badges.includes("桌面正在看"));
    assert.equal(list.workspaceHidden, true);
    console.log("手机首屏会话清单通过");

    // 3) 打开非桌面当前会话：只发订阅，不发切换桌面视图的命令。
    const beforeOpen = desktop.payloads.length;
    await cdp.evaluate(`document.querySelector('#list-body .session-row[data-file="C:/repo/one.jsonl"]').click()`);
    const subscribe = await waitForPayload(desktop, (payload) => payload.type === "subscribe", beforeOpen);
    assert.equal(subscribe.file, "C:/repo/one.jsonl");
    assert.equal(desktop.payloads.slice(beforeOpen).some((payload) => payload.type === "command" && payload.command && payload.command.type === "switch_session"), false);
    await sendPayload(desktop.socket, key, { type: "session_snapshot", seq: nextSeq(), file: "C:/repo/one.jsonl", bundle: sessionBundle(), interactions: [] });
    await waitFor(cdp.evaluate, `document.getElementById("conversation").textContent.includes("visible reply")`, "渲染会话消息");

    // 4) 思考内容与工具正文不外泄。
    // 过程区折叠时 textContent 仍包含思考；只检查正文节点，不依赖虚拟列表的 innerText。
    const visible = await cdp.evaluate(`[...document.querySelectorAll("#conversation .turn > article.message .message-content")].map((node) => node.textContent).join(" ")`);
    assert.match(visible, /visible reply/);
    assert.doesNotMatch(visible, /hidden|private|secret diff|secret tool output/);
    const details = await cdp.evaluate(`(() => ({
      closed: [...document.querySelectorAll("#conversation .turn-process")].every((node) => !node.classList.contains("expanded")),
      text: document.getElementById("conversation").textContent,
      title: document.getElementById("session-title").textContent,
    }))()`);
    assert.equal(details.closed, true);
    assert.match(details.text, /分析与执行过程/);
    assert.equal(details.title, "移动端会话");
    console.log("会话快照与思考过滤通过");

    // 5) 发送走会话定向命令，并且先乐观上屏。
    const beforePrompt = desktop.payloads.length;
    await cdp.evaluate(`(() => { document.getElementById("prompt").value = "phone prompt"; document.getElementById("prompt-form").requestSubmit(); })()`);
    const prompt = await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "prompt", beforePrompt);
    assert.equal(prompt.file, "C:/repo/one.jsonl");
    assert.equal(prompt.command.message, "phone prompt");
    assert.ok(prompt.localId);
    await waitFor(cdp.evaluate, `!!document.querySelector("#conversation .message.pending")`, "乐观回显");

    // 6) 流式增量按会话路由，别的会话不会串台。
    await sendPayload(desktop.socket, key, { type: "events", seq: nextSeq(), file: "C:/repo/three.jsonl", events: [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "别处的回答" }] } }] });
    await sendPayload(desktop.socket, key, { type: "events", seq: nextSeq(), file: "C:/repo/one.jsonl", events: [{ type: "message_start", message: { role: "assistant", content: [] } }] });
    await sendPayload(desktop.socket, key, { type: "events", seq: nextSeq(), file: "C:/repo/one.jsonl", events: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "<think>stream hidden" } }] });
    await sendPayload(desktop.socket, key, { type: "events", seq: nextSeq(), file: "C:/repo/one.jsonl", events: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "</think>stream visible" } }] });
    await waitFor(cdp.evaluate, `document.getElementById("conversation").textContent.includes("stream visible")`, "渲染流式回复");
    const streamed = await cdp.evaluate(`document.getElementById("conversation").textContent`);
    assert.doesNotMatch(streamed, /stream hidden/);
    assert.doesNotMatch(streamed, /别处的回答/);
    console.log("会话定向流式更新通过");

    // 7) 待确认请求可以在手机上直接批准。
    await sendPayload(desktop.socket, key, { type: "events", seq: nextSeq(), file: "C:/repo/one.jsonl", events: [{ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "确认", message: "继续执行？" }] });
    await waitFor(cdp.evaluate, `!document.getElementById("interaction").hidden`, "显示远程确认");
    const beforeConfirm = desktop.payloads.length;
    await cdp.evaluate(`document.querySelector("#interaction .button.primary").click()`);
    const confirmed = await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "extension_ui_response", beforeConfirm);
    assert.deepEqual(confirmed.command, { type: "extension_ui_response", id: "confirm-1", confirmed: true });
    console.log("手机批准待确认请求通过");

    // 8) 编辑并重发历史消息仍然可用。
    const beforeEdit = desktop.payloads.length;
    await cdp.evaluate(`document.querySelector(".message-edit").click(); document.querySelector(".message-editor textarea").value = "edited question"; document.querySelector(".message-editor").requestSubmit()`);
    const edit = await waitForPayload(desktop, (payload) => payload.type === "command" && payload.command.type === "edit_message", beforeEdit);
    assert.equal(edit.command.entryId, "entry-1");
    assert.equal(edit.command.message, "edited question");

    // 9) 返回清单会取消订阅；缓存写入 IndexedDB，离线也能开屏。
    const beforeBack = desktop.payloads.length;
    await cdp.evaluate(`document.getElementById("back-to-list").click()`);
    const unsubscribe = await waitForPayload(desktop, (payload) => payload.type === "unsubscribe", beforeBack);
    assert.equal(unsubscribe.file, "C:/repo/one.jsonl");
    await waitFor(cdp.evaluate, `!document.getElementById("session-list").hidden`, "返回会话清单");
    // 缓存写入是防抖的（避免流式期间频繁写盘），这里等它落盘。
    await waitFor(
      cdp.evaluate,
      `(async () => (await window.RemoteStore.listSessions()).some((row) => row.file === "C:/repo/one.jsonl"))()`,
      "会话写入本机缓存",
      6000
    );
    console.log("返回清单与本机缓存通过");

    // 10) 桌面撤销这台设备后，手机立刻失去操作能力。
    await sendPayload(desktop.socket, key, { type: "revoked", seq: nextSeq(), deviceId: hello.deviceId });
    await waitFor(cdp.evaluate, `document.getElementById("connection-state").textContent.includes("撤销")`, "显示设备已撤销");
    console.log("设备撤销通过");
    console.log("手机远程控制 CDP 检查通过");
  } finally {
    desktop.socket.close();
    if (cdp) {
      cdp.socket.close();
    }
    if (relay) {
      for (const session of relay.sessions.values()) {
        for (const client of session.clients) {
          try {
            client.socket.destroy();
          } catch {
            // 忽略关闭时的二次异常
          }
        }
      }
      await Promise.all([closeServer(relay.server, relaySockets), closeServer(site, siteSockets)]);
    }
  }
}

main().catch((error) => {
  console.error("手机远程控制 CDP 检查失败：", error);
  process.exitCode = 1;
});
