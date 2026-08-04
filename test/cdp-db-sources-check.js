// Database source-management regression check after renderer modularization:
// create through the real dialog, open the real context menu, edit, and delete.
// No database driver is required. Always run against an isolated instance:
//   node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/db-sources-e2e
"use strict";

const PORT = process.env.CDP_PORT || 9555;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
const pending = new Map();
const exceptions = [];
let failures = 0;

function check(name, condition, extra) {
  if (condition) console.log(`  ok - ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL - ${name}${extra ? `: ${JSON.stringify(extra).slice(0, 500)}` : ""}`);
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
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 800)}\nExpression: ${expression.slice(0, 400)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id).resolve(message.result || {});
      pending.delete(message.id);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      const detail = message.params && message.params.exceptionDetails;
      exceptions.push(detail && (detail.exception && detail.exception.description || detail.text));
    }
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await waitFor(
    `!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "application boot"
  );

  await evaluate(`(() => {
    if (document.getElementById("db-panel").classList.contains("hidden")) {
      WorkspaceTabs.togglePanel("db");
    }
  })()`);
  await waitFor(`!!document.querySelector('#db-panel [data-action="new-source"]')`, 30000, "database panel");

  const staleIds = await evaluate(`(async () => {
    const response = await window.__dbPanelCtx.api.dbListSources();
    return response.ok
      ? response.sources.filter((source) => source.name === "e2e-refactor-source").map((source) => source.id)
      : [];
  })()`);
  for (const id of staleIds || []) {
    await evaluate(`window.__dbPanelCtx.api.dbDeleteSource(${JSON.stringify(id)})`);
  }
  await evaluate(`document.querySelector('#db-panel [data-action="refresh-sources"]').click()`);
  await sleep(250);

  console.log("== create source through dialog ==");
  await evaluate(`document.querySelector('#db-panel [data-action="new-source"]').click()`);
  await waitFor(`!!document.querySelector('.db-newsrc-item[data-type="mysql"]')`, 5000, "source type menu");
  await evaluate(`document.querySelector('.db-newsrc-item[data-type="mysql"]').click()`);
  await waitFor(`!!document.querySelector('.db-dialog [data-field="name"]')`, 5000, "source dialog");
  await evaluate(`(() => {
    const name = document.querySelector('.db-dialog [data-field="name"]');
    name.value = "e2e-refactor-source";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('.db-dialog [data-action="save-source"]').click();
  })()`);
  await waitFor(
    `[...document.querySelectorAll('.dbt-node[data-kind="source"]')].some((node) => node.textContent.includes("e2e-refactor-source"))`,
    10000,
    "saved source row"
  );
  const saved = await evaluate(`(async () => {
    const response = await window.__dbPanelCtx.api.dbListSources();
    const source = response.sources.find((item) => item.name === "e2e-refactor-source");
    return source ? { id: source.id, type: source.type } : null;
  })()`);
  check("dialog save reached main IPC", saved && saved.type === "mysql", saved);

  const rowExpression = `[...document.querySelectorAll('.dbt-node[data-kind="source"]')].find((node) => node.textContent.includes("e2e-refactor-source"))`;

  console.log("== edit source through context menu ==");
  await evaluate(`(() => {
    const row = ${rowExpression};
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 220, clientY: 180 }));
  })()`);
  await waitFor(`!!document.querySelector('.db-ctx-wrap [data-ctx="edit"]')`, 5000, "context menu");
  check("context menu uses db-ctx-wrap", await evaluate(`!!document.querySelector('.db-ctx-wrap .db-ctx')`));
  await evaluate(`(() => {
    const row = ${rowExpression};
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 240, clientY: 200 }));
  })()`);
  check(
    "repeated right-click keeps one context menu",
    (await evaluate(`document.querySelectorAll('.db-ctx-wrap').length`)) === 1
  );
  await evaluate(`document.querySelector('.db-ctx-wrap [data-ctx="edit"]').click()`);
  await waitFor(`!!document.querySelector('.db-dialog [data-field="name"]')`, 5000, "edit dialog");
  check(
    "data-ctx edit action dispatched",
    (await evaluate(`document.querySelector('.db-dialog [data-field="name"]').value`)) === "e2e-refactor-source"
  );
  await evaluate(`document.querySelector('.db-dialog [data-action="dialog-cancel"]').click()`);
  await waitFor(`!document.querySelector('.db-dialog')`, 5000, "edit dialog close");

  console.log("== dismiss context menu when leaving database tab ==");
  await evaluate(`(() => {
    const row = ${rowExpression};
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 220, clientY: 180 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab", ctrlKey: true }));
  })()`);
  await waitFor(`!WorkspaceTabs.isActive("db")`, 5000, "leave database tab");
  check("tab switch removes database context menu", await evaluate(`!document.querySelector('.db-ctx-wrap')`));
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab", ctrlKey: true, shiftKey: true }))`);
  await waitFor(`WorkspaceTabs.isActive("db") && !!(${rowExpression})`, 5000, "return to database tab");

  console.log("== delete source through context menu ==");
  await evaluate(`(() => {
    const row = ${rowExpression};
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 220, clientY: 180 }));
  })()`);
  await waitFor(`!!document.querySelector('.db-ctx-wrap [data-ctx="delete"]')`, 5000, "delete menu item");
  await evaluate(`document.querySelector('.db-ctx-wrap [data-ctx="delete"]').click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "delete confirmation");
  await evaluate(`document.querySelector('#app-modal .btn-stop').click()`);
  await waitFor(
    `![...document.querySelectorAll('.dbt-node[data-kind="source"]')].some((node) => node.textContent.includes("e2e-refactor-source"))`,
    10000,
    "source deletion"
  );
  const remains = await evaluate(`(async () => {
    const response = await window.__dbPanelCtx.api.dbListSources();
    return response.sources.some((source) => source.name === "e2e-refactor-source");
  })()`);
  check("delete action reached main IPC", remains === false, remains);
  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);

  console.log(failures ? `\n${failures} checks failed` : "\nDB SOURCE REGRESSION PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("TEST ERROR:", error.message || error);
  process.exit(2);
});
