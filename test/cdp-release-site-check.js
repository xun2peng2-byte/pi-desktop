// Download-site release history visual check. Start a static preview and headless Chrome with CDP first.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = process.env.CDP_PORT || 9777;
const OUTPUT_DIR = process.env.RELEASE_SITE_E2E_DIR || path.join(os.tmpdir(), "pi-release-notes-site");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}: ${JSON.stringify(detail).slice(0, 500)}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 900));
  return response.result ? response.result.value : undefined;
}

async function connect() {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const target = targets.find((item) => item.type === "page" && item.url.includes("127.0.0.1:8787"));
      if (target) {
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        ws.onmessage = (event) => {
          const message = JSON.parse(event.data);
          if (!message.id || !pending.has(message.id)) return;
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) waiter.reject(new Error(message.error.message));
          else waiter.resolve(message.result || {});
        };
        return;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error("release site CDP target not found");
}

async function waitFor(expression, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${expression}`);
}

async function screenshot(name) {
  const result = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(OUTPUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  return file;
}

async function layout() {
  return evaluate(`(() => {
    const section = document.getElementById("changelog");
    const list = section.querySelector(".changelog-list");
    const entries = [...section.querySelectorAll(".changelog-entry")];
    const sr = section.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    return {
      viewport: [innerWidth, innerHeight],
      documentWidth: document.documentElement.scrollWidth,
      section: { left: sr.left, right: sr.right, top: sr.top },
      list: { left: lr.left, right: lr.right },
      count: entries.length,
      versions: entries.map((entry) => entry.querySelector(".changelog-version")?.textContent),
      open: entries.filter((entry) => entry.open).length,
      latestItems: entries[0]?.querySelectorAll("li").length || 0,
    };
  })()`);
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  await connect();
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await waitFor(`document.querySelectorAll(".changelog-entry").length === 24`);
  await evaluate(`document.documentElement.style.scrollBehavior = "auto"; true`);
  await evaluate(`Promise.all([...document.images].map((image) => {
    image.loading = "eager";
    if (image.complete) return Promise.resolve();
    return new Promise((resolve) => {
      image.addEventListener("load", resolve, { once: true });
      image.addEventListener("error", resolve, { once: true });
    });
  })).then(() => true)`);
  await evaluate(`document.getElementById("changelog").scrollIntoView({ block: "start" }); true`);
  await sleep(500);
  await evaluate(`document.getElementById("changelog").scrollIntoView({ block: "start" }); true`);
  await sleep(150);

  const desktop = await layout();
  check("site renders every version newest first", desktop.count === 24 && desktop.versions[0] === "v1.5.9" && desktop.versions.at(-1) === "v1.0.0", desktop);
  check("latest release is expanded with full content", desktop.open === 1 && desktop.latestItems === 5, desktop);
  check("desktop timeline stays inside the viewport", Math.abs(desktop.section.top) <= 2 && desktop.documentWidth <= desktop.viewport[0] && desktop.list.left >= 0 && desktop.list.right <= desktop.viewport[0], desktop);
  const desktopShot = await screenshot("changelog-desktop.png");

  await send("Emulation.setDeviceMetricsOverride", { width: 430, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`document.getElementById("changelog").scrollIntoView({ block: "start" }); true`);
  await sleep(350);
  await evaluate(`document.getElementById("changelog").scrollIntoView({ block: "start" }); true`);
  await sleep(150);
  const mobile = await layout();
  check("mobile timeline has no horizontal overflow", Math.abs(mobile.section.top) <= 2 && mobile.documentWidth <= 430 && mobile.list.left >= 0 && mobile.list.right <= 430, mobile);
  const mobileShot = await screenshot("changelog-mobile.png");

  for (const file of [desktopShot, mobileShot]) {
    check(`${path.basename(file)} is nonblank`, fs.statSync(file).size > 15000, fs.statSync(file).size);
  }
  console.log(`Screenshots: ${OUTPUT_DIR}`);
  console.log(failures ? `RELEASE SITE E2E FAIL (${failures})` : "RELEASE SITE E2E PASS");
  ws.close();
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
