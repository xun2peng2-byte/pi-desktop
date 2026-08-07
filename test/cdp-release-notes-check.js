// Release notes end-to-end check. Run against an isolated instance:
//   node tools/start.js --remote-debugging-port=9766 --user-data-dir=C:/tmp/release-notes-e2e/udd
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = process.env.CDP_PORT || 9766;
const OUTPUT_DIR = process.env.RELEASE_NOTES_E2E_DIR || path.join(os.tmpdir(), "pi-release-notes-e2e");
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

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function connect() {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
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
  throw new Error("PI Desktop CDP target not found");
}

async function screenshot(name) {
  const result = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(OUTPUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  return file;
}

async function modalLayout() {
  return evaluate(`(() => {
    const modal = document.getElementById("about-modal");
    const list = modal.querySelector(".release-notes-list");
    const actions = modal.querySelector(".release-notes-actions");
    const mr = modal.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    const ar = actions.getBoundingClientRect();
    return {
      viewport: [innerWidth, innerHeight],
      modal: { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom, scrollWidth: modal.scrollWidth, clientWidth: modal.clientWidth },
      list: { bottom: lr.bottom, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight, scrollWidth: list.scrollWidth, clientWidth: list.clientWidth },
      actions: { top: ar.top, right: ar.right, scrollWidth: actions.scrollWidth, clientWidth: actions.clientWidth },
      count: modal.querySelectorAll(".release-note").length,
      versions: [...modal.querySelectorAll(".release-note-version")].map((node) => node.textContent),
      title: modal.querySelector("h3")?.textContent || "",
    };
  })()`);
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  await connect();
  await send("Page.enable");
  await waitFor(`document.getElementById("boot-screen")?.classList.contains("hidden")`, 60000, "application boot");
  await waitFor(`!document.getElementById("about-overlay")?.classList.contains("hidden")`, 10000, "first-open release notes");

  const first = await modalLayout();
  check("first open shows only the current update", first.title === "v1.5.9 更新内容" && first.count === 1 && first.versions[0] === "v1.5.9", first);
  check("desktop modal stays inside the viewport", first.modal.left >= 0 && first.modal.top >= 0 && first.modal.right <= first.viewport[0] && first.modal.bottom <= first.viewport[1], first);
  check("release content stays above the action row", first.list.bottom <= first.actions.top + 1, first);
  const firstShot = await screenshot("release-notes-first-open.png");

  await evaluate(`document.getElementById("release-notes-history").click()`);
  await waitFor(`document.querySelectorAll("#about-modal .release-note").length === 24`, 5000, "release history");
  const history = await modalLayout();
  check("history contains every formal version", history.versions[0] === "v1.5.9" && history.versions.at(-1) === "v1.0.0", history.versions);
  check("long history scrolls without covering actions", history.list.scrollHeight > history.list.clientHeight && history.list.bottom <= history.actions.top + 1, history);
  const historyShot = await screenshot("release-notes-history.png");

  await send("Emulation.setDeviceMetricsOverride", { width: 430, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  const narrow = await modalLayout();
  check("narrow modal has no horizontal overflow", narrow.modal.left >= 0 && narrow.modal.right <= 430 && narrow.modal.scrollWidth <= narrow.modal.clientWidth && narrow.list.scrollWidth <= narrow.list.clientWidth, narrow);
  check("narrow actions remain inside the modal", narrow.actions.right <= narrow.modal.right + 1 && narrow.actions.scrollWidth <= narrow.actions.clientWidth, narrow);
  const narrowShot = await screenshot("release-notes-narrow.png");

  await evaluate(`document.getElementById("release-notes-close").click()`);
  await waitFor(`document.getElementById("about-overlay").classList.contains("hidden")`, 3000, "release notes close");
  const persistence = await evaluate(`(async () => {
    const stored = localStorage.getItem("pi-desktop.release-notes.seen-version");
    await maybeOpenReleaseNotes();
    return { stored, hidden: document.getElementById("about-overlay").classList.contains("hidden") };
  })()`);
  check("closing marks the current version as read", persistence.stored === "1.5.9" && persistence.hidden, persistence);

  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`document.getElementById("btn-about").click()`);
  await waitFor(`!!document.getElementById("about-history")`, 3000, "about dialog");
  await evaluate(`document.getElementById("about-history").click()`);
  await waitFor(`document.querySelectorAll("#about-modal .release-note").length === 24`, 3000, "history from about");
  check("version information exposes release history", await evaluate(`document.querySelector("#about-modal h3").textContent === "历史版本更新说明"`));

  for (const file of [firstShot, historyShot, narrowShot]) {
    check(`${path.basename(file)} is nonblank`, fs.statSync(file).size > 15000, fs.statSync(file).size);
  }
  console.log(`Screenshots: ${OUTPUT_DIR}`);
  console.log(failures ? `RELEASE NOTES E2E FAIL (${failures})` : "RELEASE NOTES E2E PASS");
  ws.close();
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
