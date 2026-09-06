// 前置：独立实例启动。node tools/start.js --remote-debugging-port=9794 --user-data-dir=/tmp/remote-perf
// 用途：在模拟中端手机（CPU 4x 降速 + 4G）下量首屏、清单、流式与缓存重开的真实耗时。
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const zlib = require("node:zlib");
const path = require("node:path");
const { once } = require("node:events");
const { createCdpClient } = require("./cdp-client");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");
const { createPairingSecret, decryptPayload, encodeBase64Url, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");

const CDP_PORT = Number(process.env.CDP_PORT || 9794);
const SITE_PORT = Number(process.env.SITE_PORT || 18090);
const RELAY_PORT = Number(process.env.RELAY_PORT || 18091);
const CPU_RATE = Number(process.env.CPU_RATE || 4);
const SESSION_ID = "perfabcdefghijklmnop";
const REMOTE_ROOT = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TYPES = new Map([
  [".css", "text/css"], [".js", "application/javascript"], [".png", "image/png"],
  [".webmanifest", "application/manifest+json"], [".html", "text/html"],
]);

function createSiteServer() {
  return http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://site").pathname;
    const name = pathname === "/remote/" || pathname === "/remote" ? "index.html" : pathname.replace("/remote/", "");
    const file = path.join(REMOTE_ROOT, name);
    if (!file.startsWith(REMOTE_ROOT) || !fs.existsSync(file)) return response.writeHead(404).end();
    const type = TYPES.get(path.extname(file)) || "text/plain";
    const body = fs.readFileSync(file);
    // 与生产 Nginx 一致地压缩文本资源，否则量出来的首屏比线上悲观得多。
    const compressible = /text\/|javascript|json|manifest/.test(type) && body.length >= 1024;
    const accepts = String(request.headers["accept-encoding"] || "").includes("gzip");
    if (!compressible || !accepts) {
      return response.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-cache" }).end(body);
    }
    const packed = zlib.gzipSync(body, { level: 6 });
    return response.writeHead(200, {
      "Content-Type": `${type}; charset=utf-8`,
      "Content-Encoding": "gzip",
      "Cache-Control": "no-cache",
      Vary: "Accept-Encoding",
    }).end(packed);
  });
}

async function pageClient() {
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && !item.url.startsWith("devtools://"));
  if (!target) throw new Error("找不到页面");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  await client.send("Network.enable");
  return { ...client, socket };
}

function pairingUrl(secret) {
  const url = new URL(`http://localhost:${SITE_PORT}/remote/`);
  const pairing = { sessionId: SESSION_ID, secret, relayUrl: `ws://localhost:${RELAY_PORT}/remote-ws`, relayUrls: [`ws://localhost:${RELAY_PORT}/remote-ws`] };
  url.hash = `pair=${encodeURIComponent(encodeBase64Url(Buffer.from(JSON.stringify(pairing))))}`;
  return url.toString();
}

function bigIndex(count) {
  const sessions = [];
  for (let index = 0; index < count; index += 1) {
    sessions.push({
      file: `C:/repo/s${index}.jsonl`, cwd: "C:/repo", project: "repo", title: `会话 ${index}`,
      state: index === 0 ? "attention" : index < 4 ? "running" : "idle",
      running: index < 4, attention: index === 0,
      preview: "这是一段用于压测的会话摘要文本，用来模拟真实的最后一句话预览。",
      loaded: index < 6, active: index === 1, updatedAt: Date.now() - index * 60000,
    });
  }
  return { type: "session_index", seq: 1, index: { revision: 1, projects: ["C:/repo"], activeFile: "C:/repo/s1.jsonl", sessions } };
}

function bigBundle(messages) {
  const list = [];
  for (let index = 0; index < messages; index += 1) {
    list.push({ role: "user", __historyEntryId: `e${index}`, content: [{ type: "text", text: `第 ${index} 个问题，帮我看看这段代码为什么慢。` }] });
    list.push({ role: "assistant", content: [{ type: "text", text: `## 分析 ${index}\n\n这里是一段较长的回答，包含 \`代码\` 与列表：\n\n- 第一点原因\n- 第二点原因\n\n\`\`\`js\nconst x = ${index};\n\`\`\`\n` }] });
  }
  return { cwd: "C:/repo", state: { sessionName: "压测会话", sessionFile: "C:/repo/s1.jsonl" }, messages: list };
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
  socket.send(JSON.stringify({ type: "hello", sessionId: SESSION_ID, role: "desktop", deviceId: "desktop", lastRelaySeq: 0 }));
  return { socket, payloads };
}

async function waitPayload(desktop, predicate, after = 0, timeoutMs = 30000) {
  const started = Date.now();
  while (!desktop.payloads.slice(after).some(predicate)) {
    if (Date.now() - started > timeoutMs) throw new Error("等待手机载荷超时");
    await sleep(20);
  }
  return desktop.payloads.slice(after).find(predicate);
}

async function waitUntil(evaluate, expression, label, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(20);
  }
  return Date.now() - started;
}

async function main() {
  const relay = createRelayServer({ relayPath: "/remote-ws" });
  const site = createSiteServer();
  relay.server.listen(RELAY_PORT, "127.0.0.1");
  site.listen(SITE_PORT, "127.0.0.1");
  await Promise.all([once(relay.server, "listening"), once(site, "listening")]);
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const desktop = await createDesktop(key);
  const results = {};
  let cdp = null;
  try {
    cdp = await pageClient();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_RATE });
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 70, downloadThroughput: 1.6 * 1024 * 1024 / 8, uploadThroughput: 750 * 1024 / 8 });
    await cdp.send("Page.navigate", { url: "about:blank" });
    await waitUntil(cdp.evaluate, `document.readyState === "complete"`, "清页");
    // 真冷启动：清掉该源的 Service Worker、缓存与 IndexedDB，才能和首次安装对齐。
    await cdp.send("Storage.clearDataForOrigin", {
      origin: `http://localhost:${SITE_PORT}`,
      storageTypes: "appcache,cache_storage,cookies,indexeddb,local_storage,service_workers,websql",
    }).catch(() => {});
    await cdp.send("Network.clearBrowserCache").catch(() => {});

    // 首次打开（冷缓存）
    const coldStart = Date.now();
    await cdp.send("Page.navigate", { url: pairingUrl(secret) });
    await waitUntil(cdp.evaluate, `!!document.getElementById("connection-state")`, "首帧");
    results.首帧可见 = Date.now() - coldStart;

    await waitPayload(desktop, (payload) => payload.type === "request_index");
    results.请求清单 = Date.now() - coldStart;
    await encryptPayload(key, bigIndex(40)).then((data) => desktop.socket.send(JSON.stringify({ type: "data", data })));
    await waitUntil(cdp.evaluate, `document.querySelectorAll("#list-body .session-row").length >= 40`, "清单渲染");
    results.清单可用_40条 = Date.now() - coldStart;
    // 冷启动的绘制指标必须当场取，重载之后再读就是热启动的数了。
    const cold = await cdp.evaluate(`(() => {
      const nav = performance.getEntriesByType("navigation")[0] || {};
      const paints = Object.fromEntries(performance.getEntriesByType("paint").map((entry) => [entry.name, Math.round(entry.startTime)]));
      return { dom: Math.round(nav.domContentLoadedEventEnd || 0), fcp: paints["first-contentful-paint"] || 0 };
    })()`);
    results.冷启动首次内容绘制 = cold.fcp;
    results.冷启动DOM就绪 = cold.dom;

    // 打开一个 80 条消息的会话
    const openStart = Date.now();
    await cdp.evaluate(`document.querySelector('#list-body .session-row[data-file="C:/repo/s1.jsonl"]').click()`);
    const before = desktop.payloads.length;
    await waitPayload(desktop, (payload) => payload.type === "subscribe", before);
    const snapshot = await encryptPayload(key, { type: "session_snapshot", seq: 2, file: "C:/repo/s1.jsonl", bundle: bigBundle(40), interactions: [] });
    desktop.socket.send(JSON.stringify({ type: "data", data: snapshot }));
    await waitUntil(cdp.evaluate, `document.querySelectorAll("#conversation article").length >= 40`, "会话渲染");
    results.打开会话_80条消息 = Date.now() - openStart;

    // 流式：把 60 个增量一次性灌进去，量手机追平所需时间（不含发送间隔）。
    const chunks = [];
    for (let index = 0; index < 60; index += 1) {
      chunks.push(await encryptPayload(key, {
        type: "events", seq: 3 + index, file: "C:/repo/s1.jsonl",
        events: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `增量${index} ` } }],
      }));
    }
    const streamStart = Date.now();
    for (const chunk of chunks) desktop.socket.send(JSON.stringify({ type: "data", data: chunk }));
    await waitUntil(cdp.evaluate, `document.getElementById("conversation").textContent.includes("增量59")`, "流式收尾");
    results.流式60增量追平 = Date.now() - streamStart;

    // 二次打开（真实重载，走 Service Worker 缓存 + 本机会话缓存）
    await sleep(1200);
    const warmStart = Date.now();
    await cdp.send("Page.reload", { ignoreCache: false });
    await waitUntil(cdp.evaluate, `!!document.getElementById("connection-state")`, "热启动首帧");
    results.热启动首帧 = Date.now() - warmStart;
    await waitUntil(cdp.evaluate, `document.querySelectorAll("#list-body .session-row").length >= 1`, "热启动清单");
    results.热启动到有内容 = Date.now() - warmStart;

    const warm = await cdp.evaluate(`(() => {
      const nav = performance.getEntriesByType("navigation")[0] || {};
      const paints = Object.fromEntries(performance.getEntriesByType("paint").map((entry) => [entry.name, Math.round(entry.startTime)]));
      return { dom: Math.round(nav.domContentLoadedEventEnd || 0), fcp: paints["first-contentful-paint"] || 0 };
    })()`);
    results.热启动首次内容绘制 = warm.fcp;
    results.热启动DOM就绪 = warm.dom;
    console.log(JSON.stringify(results, null, 2));
  } finally {
    desktop.socket.close();
    if (cdp) cdp.socket.close();
    for (const session of relay.sessions.values()) {
      for (const client of session.clients) {
        try {
          client.socket.destroy();
        } catch {
          // 忽略
        }
      }
    }
    await new Promise((resolve) => relay.server.close(resolve));
    await new Promise((resolve) => site.close(resolve));
  }
}

main().catch((error) => {
  console.error("性能检查失败：", error);
  process.exitCode = 1;
});
