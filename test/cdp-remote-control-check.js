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
    // 三个字段：公网中继、局域网中继（可空）、手机页面。
    const defaults = await evaluate(`(() => [...document.querySelectorAll(".remote-control-field input")].map((input) => input.value))()`);
    if (defaults.length !== 3 || defaults[0] !== "wss://routercode.top/remote-ws" || defaults[2] !== "https://routercode.top/remote/") {
      throw new Error(`远程控制默认配置错误：${JSON.stringify(defaults)}`);
    }
    const controls = await evaluate(`(() => ({
      mute: !!document.querySelector(".remote-control-toggle input"),
      muteOn: document.querySelector(".remote-control-toggle input")?.checked,
      deviceSection: !!document.querySelector(".remote-device-list"),
      deviceHint: document.querySelector(".remote-device-empty")?.textContent || "",
    }))()`);
    if (!controls.mute || !controls.muteOn || !controls.deviceSection || !controls.deviceHint.includes("撤销")) {
      throw new Error(`远程控制新面板缺少静音开关或设备列表：${JSON.stringify(controls)}`);
    }
    await evaluate(`(() => {
      const fields = document.querySelectorAll(".remote-control-field input");
      fields[0].value = ${JSON.stringify(`ws://localhost:${RELAY_PORT}/remote-ws`)};
      fields[2].value = ${JSON.stringify(`http://localhost:${RELAY_PORT}/remote/`)};
      document.querySelector(".remote-control-modal .btn-save").click();
    })()`);
    await waitFor(evaluate, `document.querySelectorAll(".remote-control-field input")[0].value.includes("localhost")`, "保存远程控制配置");
    await evaluate(`document.querySelector(".remote-control-modal .modal-buttons button").click()`);
    await evaluate(`document.getElementById("btn-remote-control").click()`);
    await waitFor(evaluate, `document.querySelectorAll(".remote-control-field input")[0].value.includes("localhost")`, "恢复已保存配置");
    await evaluate(`document.querySelector(".remote-control-modal .btn-send").click()`);
    await waitFor(evaluate, `document.querySelector(".remote-pairing-qr img")?.complete`, "生成配对二维码");
    const state = await evaluate(`(() => ({
      active: !document.getElementById("remote-control-overlay").classList.contains("hidden"),
      qr: !!document.querySelector(".remote-pairing-qr img"),
      waiting: !!document.querySelector(".remote-control-dot.waiting"),
      fieldsDisabled: [...document.querySelectorAll(".remote-control-field input")].every((input) => input.disabled),
    }))()`);
    if (!state.active || !state.qr || !state.waiting || !state.fieldsDisabled) throw new Error(`远程控制 UI 状态错误：${JSON.stringify(state)}`);
    const pixels = await evaluate(`(() => {
      const image = document.querySelector(".remote-pairing-qr img");
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let minX = canvas.width, minY = canvas.height, maxX = -1, maxY = -1, black = 0;
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const offset = (y * canvas.width + x) * 4;
          if (data[offset] < 16 && data[offset + 1] < 16 && data[offset + 2] < 16 && data[offset + 3] > 240) {
            black += 1;
            minX = Math.min(minX, x); minY = Math.min(minY, y);
            maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
          }
        }
      }
      return { width: canvas.width, height: canvas.height, minX, minY, right: canvas.width - 1 - maxX, bottom: canvas.height - 1 - maxY, black };
    })()`);
    if (pixels.width !== 320 || pixels.height !== 320 || Math.min(pixels.minX, pixels.minY, pixels.right, pixels.bottom) < 12 || pixels.black < 1000) {
      throw new Error(`二维码黑白像素或静区无效：${JSON.stringify(pixels)}`);
    }
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(os.tmpdir(), "pi-desktop-remote-control.png"), Buffer.from(screenshot.data, "base64"));
    await evaluate(`document.querySelector(".remote-control-modal .modal-buttons .btn-stop").click()`);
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
