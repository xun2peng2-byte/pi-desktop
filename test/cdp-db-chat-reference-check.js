// Saved-database chat reference E2E. Always use an isolated instance:
//   node tools/start.js --remote-debugging-port=9777 --user-data-dir=C:/tmp/db-chat-ref-e2e/udd
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9777);
const ROOT = process.env.DB_CHAT_REF_E2E_DIR || "C:/tmp/db-chat-ref-e2e";
const DB_FILE = path.join(ROOT, "reference.sqlite");
const SCREENSHOT = process.env.DB_CHAT_REF_SCREENSHOT || path.join(ROOT, "database-reference.png");
const SOURCE_NAME = "e2e-chat-reference";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let requestId = 0;
let sourceId = null;
let failures = 0;
const pending = new Map();
const exceptions = [];

function check(name, condition, detail) {
  if (condition) console.log(`  ok - ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL - ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) {
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 1000)}\nExpression: ${expression.slice(0, 500)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(150);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(DB_FILE, "");
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const item = pending.get(message.id);
      pending.delete(message.id);
      message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result || {});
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
    `!!window.ChatComposer && !!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "application boot"
  );

  const created = await evaluate(`(async () => {
    const listed = await window.piDesktop.dbListSources();
    for (const source of listed.sources || []) {
      if (source.name === ${JSON.stringify(SOURCE_NAME)}) await window.piDesktop.dbDeleteSource(source.id);
    }
    const saved = await window.piDesktop.dbSaveSource({
      name: ${JSON.stringify(SOURCE_NAME)},
      type: "sqlite",
      filePath: ${JSON.stringify(DB_FILE)},
      password: "must-never-enter-chat"
    });
    if (!saved.ok) return saved;
    const id = saved.source.id;
    const create = await window.piDesktop.dbQuery(
      id,
      "CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL DEFAULT 'default-secret')",
      "main",
      null,
      100
    );
    const insert = create.ok
      ? await window.piDesktop.dbQuery(id, "INSERT INTO accounts(email) VALUES ('row-secret')", "main", null, 100)
      : null;
    return { id, create, insert };
  })()`);
  check("SQLite fixture and saved source created through IPC", created && created.create.ok && created.insert.ok, created);
  sourceId = created && created.id;
  if (!sourceId) throw new Error("fixture source was not created");

  console.log("== composer picker ==");
  await evaluate(`document.getElementById("btn-db-ref").click()`);
  await sleep(500);
  await waitFor(`!!document.querySelector('.db-ref-row[data-source-id=${JSON.stringify(sourceId)}]')`, 10000, "saved source in picker");
  const picker = await evaluate(`(() => {
    const pop = document.getElementById("db-ref-popover");
    const row = pop.querySelector('.db-ref-row[data-source-id=${JSON.stringify(sourceId)}]');
    const box = pop.getBoundingClientRect();
    return {
      title: pop.querySelector(".db-ref-pop-head span")?.textContent,
      rowText: row?.textContent,
      withinViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
      passwordVisible: /must-never-enter-chat|default-secret|row-secret/.test(pop.textContent)
    };
  })()`);
  check("picker shows the saved database", picker.title === "引用数据库" && picker.rowText.includes(SOURCE_NAME), picker);
  check("picker stays inside the viewport", picker.withinViewport, picker);
  check("picker exposes no credentials or database values", !picker.passwordVisible, picker);
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 640, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  const compactBounds = await evaluate(`(() => {
    const box = document.getElementById("db-ref-popover").getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: innerWidth, height: innerHeight };
  })()`);
  check(
    "picker fits the minimum desktop viewport",
    compactBounds.left >= 0 && compactBounds.right <= compactBounds.width && compactBounds.top >= 0 && compactBounds.bottom <= compactBounds.height,
    compactBounds
  );
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`document.querySelector('.db-ref-row[data-source-id=${JSON.stringify(sourceId)}]').click()`);
  await waitFor(`!!document.querySelector('.attach-chip.database')`, 5000, "database attachment chip");
  check("picker selection creates a compact attachment", await evaluate(`document.querySelector('.attach-chip.database').textContent.includes(${JSON.stringify(SOURCE_NAME)})`));

  console.log("== send packaging and chat rendering ==");
  const sent = await evaluate(`(async () => {
    document.getElementById("input").value = "列出账户表字段";
    state.isStreaming = true;
    document.getElementById("btn-send").click();
    const started = Date.now();
    while (Date.now() - started < 15000 && !queueState().items.length) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const item = queueState().items.pop();
    renderQueueChips();
    state.isStreaming = false;
    if (!item) return null;
    const parsed = DatabaseReference.parse(item.message);
    appendBlock({ kind: "user", text: parsed.text, databaseRefs: parsed.references, images: [] });
    const blocks = [...document.querySelectorAll("#chat .msg-user-line")];
    const block = blocks[blocks.length - 1];
    return {
      message: item.message,
      visibleText: parsed.text,
      refs: parsed.references,
      renderedText: block?.querySelector(".user-copy")?.textContent,
      renderedRef: block?.querySelector(".user-db-ref")?.textContent,
      renderedContext: block?.textContent.includes("accounts [表]") || false
    };
  })()`);
  check("send path appends a database context envelope", sent && sent.message.includes("<pi-desktop-database-context>"), sent);
  check("schema names and types reach the model prompt", sent && sent.message.includes("accounts [表]") && sent.message.includes("email: TEXT"), sent);
  check("passwords, defaults, and data rows never reach the prompt", sent && !/must-never-enter-chat|default-secret|row-secret/.test(sent.message), sent);
  check("visible user message keeps only text and reference chip", sent && sent.renderedText === "列出账户表字段" && sent.renderedRef.includes(SOURCE_NAME) && !sent.renderedContext, sent);

  console.log("== database tree context action ==");
  await evaluate(`WorkspaceTabs.newDbTab()`);
  await waitFor(`WorkspaceTabs.isActive("db") && !!document.querySelector('.dbt-node[data-kind="source"]')`, 10000, "database workspace");
  await evaluate(`document.querySelector('#db-panel [data-action="refresh-sources"]').click()`);
  await waitFor(
    `[...document.querySelectorAll('.dbt-node[data-kind="source"]')].some((node) => node.dataset.source === ${JSON.stringify(sourceId)})`,
    10000,
    "fixture source row"
  );
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.dbt-node[data-kind="source"]')].find((node) => node.dataset.source === ${JSON.stringify(sourceId)});
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 260, clientY: 220 }));
  })()`);
  await waitFor(`!!document.querySelector('.db-ctx-wrap [data-ctx="reference-chat"]')`, 5000, "reference context action");
  await evaluate(`document.querySelector('.db-ctx-wrap [data-ctx="reference-chat"]').click()`);
  await waitFor(`!WorkspaceTabs.isActive("db") && !!document.querySelector('.attach-chip.database')`, 10000, "return to conversation with reference");
  check("tree context action returns to chat with a reference", await evaluate(`document.querySelector('.attach-chip.database').textContent.includes(${JSON.stringify(SOURCE_NAME)})`));

  const screenshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);
  console.log(failures ? `\n${failures} checks failed` : `\nDATABASE CHAT REFERENCE PASS\nScreenshot: ${SCREENSHOT}`);
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error("TEST ERROR:", error.stack || error);
    process.exitCode = 2;
  })
  .finally(async () => {
    if (sourceId && socket && socket.readyState === WebSocket.OPEN) {
      try { await evaluate(`window.piDesktop.dbDeleteSource(${JSON.stringify(sourceId)})`); } catch { /* cleanup only */ }
    }
    if (socket) socket.close();
    try { fs.rmSync(DB_FILE, { force: true }); } catch { /* cleanup only */ }
  });
