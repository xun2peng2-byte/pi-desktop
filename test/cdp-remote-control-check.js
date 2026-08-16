// 前置：独立实例启动，避免清理用户的本地数据。
// node tools/start.js --remote-debugging-port=9788 --user-data-dir=C:/tmp/remote-control-e2e
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createCdpClient } = require("./cdp-client");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");

const CDP_PORT = Number(process.env.CDP_PORT || 9788);
const RELAY_PORT = Number(process.env.RELAY_PORT || 17988);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(evaluate, expression, label, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(200);
  }
}

async function pageClient() {
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("找不到 PI Desktop 页面");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  return { ...client, socket };
}

async function closeRelay(relay) {
  await new Promise((resolve) => relay.server.close(resolve));
}

async function main() {
  const relay = createRelayServer({ relayPath: "/remote-ws" });
  relay.server.listen(RELAY_PORT, "127.0.0.1");
  await once(relay.server, "listening");
  let socket = null;
  try {
    const client = await pageClient();
    const { send, evaluate } = client;
    socket = client.socket;
    await send("Page.reload", { ignoreCache: true });
    await waitFor(evaluate, `!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, "应用启动", 60000);
    await evaluate(`document.getElementById("release-notes-close")?.click()`);
    await evaluate(`document.getElementById("btn-remote-control").click()`);
    await waitFor(evaluate, `!document.getElementById("remote-control-overlay").classList.contains("hidden")`, "打开远程控制面板");
    await evaluate(`(() => {
      const [relay, web] = document.querySelectorAll(".remote-control-field input");
      relay.value = ${JSON.stringify(`ws://localhost:${RELAY_PORT}/remote-ws`)};
      web.value = ${JSON.stringify(`http://localhost:${RELAY_PORT}/remote/`)};
      document.querySelector(".remote-control-modal .btn-send").click();
    })()`);
    await waitFor(evaluate, `!!document.querySelector(".remote-pairing-qr svg")`, "生成配对二维码");
    const state = await evaluate(`(() => ({
      active: !document.getElementById("remote-control-overlay").classList.contains("hidden"),
      qr: !!document.querySelector(".remote-pairing-qr svg"),
      waiting: !!document.querySelector(".remote-control-dot.waiting"),
      fieldsDisabled: [...document.querySelectorAll(".remote-control-field input")].every((input) => input.disabled),
    }))()`);
    if (!state.active || !state.qr || !state.waiting || !state.fieldsDisabled) throw new Error(`远程控制 UI 状态错误：${JSON.stringify(state)}`);
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(os.tmpdir(), "pi-desktop-remote-control.png"), Buffer.from(screenshot.data, "base64"));
    await evaluate(`document.querySelector(".remote-control-modal .btn-stop").click()`);
    await waitFor(evaluate, `!document.querySelector(".remote-pairing-qr")`, "停止远程控制");
    console.log("远程控制 CDP 检查通过");
  } finally {
    if (socket) socket.close();
    await closeRelay(relay);
  }
}

main().catch((error) => {
  console.error("远程控制 CDP 检查失败：", error);
  process.exitCode = 1;
});
