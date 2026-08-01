// One-click application restart E2E check.
// Start an isolated instance first:
//   node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/relaunch-e2e
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");

const PORT = Number(process.env.CDP_PORT || 9555);
const SCREENSHOT = process.env.RELAUNCH_SCREENSHOT || "C:/tmp/pi-desktop-relaunch-e2e.png";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`, { cache: "no-store" });
  if (!response.ok) return null;
  const targets = await response.json();
  return targets.find((target) => target.type === "page" && target.url.includes("index.html")) || null;
}

async function waitForTarget(predicate, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const target = await pageTarget();
      if (target && predicate(target)) return target;
    } catch {
      // The debugging endpoint is briefly unavailable while Electron relaunches.
    }
    await sleep(250);
  }
  throw new Error("等待 Electron 页面超时");
}

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let messageId = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result || {});
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++messageId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression) => {
    const response = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) throw new Error("页面表达式执行失败");
    return response.result ? response.result.value : undefined;
  };

  return { ws, send, evaluate };
}

async function waitForBoot(client, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await client.evaluate(`document.getElementById("boot-screen")?.classList.contains("hidden")`)) return;
    } catch {
      // The renderer may still be loading.
    }
    await sleep(250);
  }
  throw new Error("应用启动超时");
}

async function main() {
  const firstTarget = await waitForTarget(() => true);
  const first = await connect(firstTarget);
  await first.send("Page.enable");
  await waitForBoot(first);

  const before = await first.evaluate(`(() => {
    const button = document.getElementById("app-relaunch");
    const rect = button && button.getBoundingClientRect();
    return {
      timeOrigin: performance.timeOrigin,
      visible: !!rect && rect.width > 0 && rect.height > 0,
      title: button && button.title,
      inTitlebar: !!button?.closest(".titlebar-controls"),
    };
  })()`);
  assert.equal(before.visible, true, "重启按钮应可见");
  assert.equal(before.title, "一键重启应用");
  assert.equal(before.inTitlebar, true, "重启按钮应位于标题栏控制区");

  const shot = await first.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(SCREENSHOT, Buffer.from(shot.data, "base64"));

  await first.evaluate(`(() => {
    document.getElementById("app-relaunch").click();
    return !document.getElementById("relaunch-overlay").classList.contains("hidden");
  })()`);

  const secondTarget = await waitForTarget((target) => target.id !== firstTarget.id);
  const second = await connect(secondTarget);
  await waitForBoot(second);
  const after = await second.evaluate(`({
    timeOrigin: performance.timeOrigin,
    buttonVisible: document.getElementById("app-relaunch").getBoundingClientRect().width > 0
  })`);

  assert.notEqual(after.timeOrigin, before.timeOrigin, "重启后应创建新的 renderer 进程");
  assert.equal(after.buttonVisible, true, "重启后按钮仍应可见");
  console.log(`PASS: 一键重启成功，截图 ${SCREENSHOT}`);

  await second.evaluate(`window.piDesktop.closeWindow()`);
  second.ws.close();
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
