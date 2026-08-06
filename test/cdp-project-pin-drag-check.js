// 项目固定与拖拽排序回归：
//   node tools/start.js --remote-debugging-port=9765 --user-data-dir=C:/tmp/project-pin-drag-e2e
//   node test/cdp-project-pin-drag-check.js
// 必须使用独立实例，不能对用户正在使用的实例运行。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.CDP_PORT || 9765;
const FIXTURE_ROOT = "C:/tmp/pi-desktop-project-order-fixtures";
const FIXTURES = ["alpha", "bravo", "charlie"].map((name) => path.join(FIXTURE_ROOT, name));
const SCREENSHOT = "C:/tmp/pi-desktop-project-pin-drag.png";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 500)}` : ""}`);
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
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 700)}\nExpression: ${expression.slice(0, 400)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const startedAt = Date.now();
  for (;;) {
    if (await evaluate(expression)) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await sleep(200);
  }
}

function itemExpression(cwd) {
  return `[...document.querySelectorAll("#project-list .project-item")].find((item) => item.dataset.cwd === ${JSON.stringify(cwd)})`;
}

async function main() {
  for (const fixture of FIXTURES) fs.mkdirSync(fixture, { recursive: true });

  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("No PI Desktop renderer target found");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    pending.get(message.id).resolve(message.result || {});
    pending.delete(message.id);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await waitFor(
    `state.bootReady && typeof window.piDesktop.reorderProjects === "function"`,
    60000,
    "application boot"
  );

  console.log("== Prepare project fixtures ==");
  await evaluate(`(async () => {
    for (const project of ${JSON.stringify(FIXTURES)}) await window.piDesktop.addProject(project);
    for (const project of ${JSON.stringify(FIXTURES)}) await window.piDesktop.setProjectPinned(project, false);
    const next = await window.piDesktop.getProjectState();
    state.projects = next.projects;
    state.pinnedProjects = new Set(next.pinnedProjects);
    renderProjects();
  })()`);
  for (const fixture of FIXTURES) {
    await waitFor(`!!(${itemExpression(fixture)})`, 10000, `project row ${fixture}`);
  }

  const pinnedProject = FIXTURES[0];
  console.log("== Pin from the row action ==");
  await evaluate(`(${itemExpression(pinnedProject)}).querySelector(".project-pin").click()`);
  await waitFor(`state.pinnedProjects.has(${JSON.stringify(pinnedProject)})`, 10000, "project pinned");
  let snapshot = await evaluate(`(() => {
    const project = ${JSON.stringify(pinnedProject)};
    const row = ${itemExpression(pinnedProject)};
    return {
      projects: state.projects.slice(),
      pinned: [...state.pinnedProjects],
      rowPinned: row.classList.contains("pinned"),
      pinTitle: row.querySelector(".project-pin").title,
    };
  })()`);
  check("pin state is visible immediately", snapshot.rowPinned && snapshot.pinTitle === "取消固定", snapshot);
  check(
    "pinned project stays before unpinned fixture projects",
    FIXTURES.slice(1).every((project) => snapshot.projects.indexOf(pinnedProject) < snapshot.projects.indexOf(project)),
    snapshot
  );

  console.log("== Unpin from the context menu, then pin again ==");
  await evaluate(`(() => {
    const row = ${itemExpression(pinnedProject)};
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 150,
      clientY: 150,
    }));
  })()`);
  await waitFor(`!!document.querySelector('.project-ctx-menu [data-act="pin"]')`, 10000, "pin menu item");
  check(
    "context menu offers unpin",
    await evaluate(`document.querySelector('.project-ctx-menu [data-act="pin"]').textContent.trim() === "取消固定"`)
  );
  await evaluate(`document.querySelector('.project-ctx-menu [data-act="pin"]').click()`);
  await waitFor(`!state.pinnedProjects.has(${JSON.stringify(pinnedProject)})`, 10000, "project unpinned");
  await evaluate(`(${itemExpression(pinnedProject)}).querySelector(".project-pin").click()`);
  await waitFor(`state.pinnedProjects.has(${JSON.stringify(pinnedProject)})`, 10000, "project repinned");

  console.log("== Drag to reorder unpinned projects ==");
  const dragSource = FIXTURES[2];
  const dragTarget = FIXTURES[1];
  await evaluate(`(() => {
    const source = ${itemExpression(dragSource)};
    const target = ${itemExpression(dragTarget)};
    const transfer = new DataTransfer();
    const rect = target.getBoundingClientRect();
    source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientY: rect.top + 1,
    }));
    target.dispatchEvent(new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientY: rect.top + 1,
    }));
  })()`);
  await waitFor(
    `state.projects.indexOf(${JSON.stringify(dragSource)}) < state.projects.indexOf(${JSON.stringify(dragTarget)})`,
    10000,
    "dragged order"
  );
  snapshot = await evaluate(`window.piDesktop.getProjectState()`);
  check(
    "dragged order is persisted by the main process",
    snapshot.projects.indexOf(dragSource) < snapshot.projects.indexOf(dragTarget),
    snapshot
  );
  check(
    "dragging unpinned projects does not move them above a pinned project",
    snapshot.projects.indexOf(pinnedProject) < snapshot.projects.indexOf(dragSource),
    snapshot
  );

  const orderBeforeSelfDrop = snapshot.projects.slice();
  await evaluate(`(() => {
    const source = ${itemExpression(dragSource)};
    const transfer = new DataTransfer();
    const rect = source.getBoundingClientRect();
    source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }));
    source.dispatchEvent(new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientY: rect.top + rect.height / 2,
    }));
  })()`);
  await sleep(300);
  snapshot = await evaluate(`window.piDesktop.getProjectState()`);
  check("dropping a project on itself is a no-op", JSON.stringify(snapshot.projects) === JSON.stringify(orderBeforeSelfDrop), snapshot);

  console.log("== Reload persistence ==");
  await evaluate("location.reload()");
  await sleep(1000);
  await waitFor(
    `state.bootReady && state.pinnedProjects.has(${JSON.stringify(pinnedProject)}) && ` +
      `state.projects.indexOf(${JSON.stringify(dragSource)}) < state.projects.indexOf(${JSON.stringify(dragTarget)})`,
    60000,
    "persisted project state after reload"
  );
  snapshot = await evaluate(`(() => ({
    projects: state.projects.slice(),
    pinned: [...state.pinnedProjects],
    pinnedRows: document.querySelectorAll("#project-list .project-item.pinned").length,
    draggingRows: document.querySelectorAll("#project-list .project-item.dragging").length,
  }))()`);
  check("pin and order survive reload", snapshot.pinned.includes(pinnedProject), snapshot);
  check("dragging style is cleared", snapshot.draggingRows === 0, snapshot);

  const screenshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  console.log(`screenshot: ${SCREENSHOT}`);
  console.log(failures ? `\nFAIL ${failures} checks` : "\nOK all checks");
  ws.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(2);
});
