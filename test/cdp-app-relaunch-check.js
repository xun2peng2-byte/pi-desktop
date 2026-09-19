// One-click application restart E2E check.
// Run with test_run(ui=true); all state and artifacts stay in its isolated profile.
"use strict";

const { createCdpClient } = require("./cdp-client");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR);
const PORT_FILE = path.join(process.env.PI_TEST_ROOT, "user-data", "DevToolsActivePort");
const SCREENSHOT = path.join(process.env.PI_TEST_ARTIFACT_DIR, "relaunch.png");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pageTarget() {
  const port = Number(fs.readFileSync(PORT_FILE, "utf8").split(/\r?\n/)[0]);
  const response = await fetch(`http://127.0.0.1:${port}/json`, { cache: "no-store" });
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
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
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
      title: button && button.dataset.tip,
      inTitlebar: !!button?.closest(".titlebar-controls"),
    };
  })()`);
  assert.equal(before.visible, true, "重启按钮应可见");
  assert.equal(before.title, "一键重启应用");
  assert.equal(before.inTitlebar, true, "重启按钮应位于标题栏控制区");
  assert.equal(await first.evaluate(`!!document.querySelector('#general-settings-overlay #settings-relaunch')`), true);

  const shot = await first.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(SCREENSHOT, Buffer.from(shot.data, "base64"));

  assert.equal(await first.evaluate(`(() => {
    document.getElementById("app-relaunch").click();
    return !document.getElementById("relaunch-overlay").classList.contains("hidden");
  })()`), true, "点击后应显示重启遮罩");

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
