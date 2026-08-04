// Automatic saved-database tool E2E. Always use an isolated instance:
//   node tools/start.js --remote-debugging-port=9797 --user-data-dir=C:/tmp/db-agent-tools-e2e/udd
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9797);
const ROOT = process.env.DB_AGENT_E2E_DIR || "C:/tmp/db-agent-tools-e2e";
const PROJECT = path.resolve(__dirname, "..").replace(/\\/g, "/");
const DB_FILE = path.join(ROOT, "automatic.sqlite");
const SCREENSHOT = path.join(ROOT, "database-agent-tool.png");
const SOURCE_NAME = "e2e-auto-database";
const PASSWORD = "database-password-must-never-appear";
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
    console.log(`  FAIL - ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 800)}` : ""}`);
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
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 1200)}\nExpression: ${expression.slice(0, 500)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // Reload and session switches can briefly invalidate the execution context.
    }
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.rmSync(DB_FILE, { force: true });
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
  await waitFor(`document.getElementById("boot-screen")?.classList.contains("hidden")`, 60000, "application boot");

  const projects = await evaluate("window.piDesktop.listProjects()");
  if (!(projects || []).includes(PROJECT)) await evaluate(`window.piDesktop.addProject(${JSON.stringify(PROJECT)})`);
  const switched = await evaluate(`switchProject(${JSON.stringify(PROJECT)})`);
  if (!switched) throw new Error("project connection failed");
  await waitFor(`state.connected && !state.projectConnecting && state.cwd.replace(/\\\\/g, "/") === ${JSON.stringify(PROJECT)}`, 60000, "project channel");
  const previousFile = await evaluate("state.activeFile");
  await evaluate(`document.getElementById("btn-new-session").click()`);
  await waitFor(
    `!sessionSwitching && !state.isStreaming && state.activeMsgCount === 0 && state.activeFile !== ${JSON.stringify(previousFile)}`,
    30000,
    "new session",
  );

  const fixture = await evaluate(`(async () => {
    const listed = await window.piDesktop.dbListSources();
    for (const source of listed.sources || []) {
      if (source.name === ${JSON.stringify(SOURCE_NAME)}) await window.piDesktop.dbDeleteSource(source.id);
    }
    const saved = await window.piDesktop.dbSaveSource({
      name: ${JSON.stringify(SOURCE_NAME)},
      type: "sqlite",
      filePath: ${JSON.stringify(DB_FILE)},
      password: ${JSON.stringify(PASSWORD)}
    });
    if (!saved.ok) return saved;
    const id = saved.source.id;
    const create = await window.piDesktop.dbQuery(id,
      "CREATE TABLE inventory (sku TEXT PRIMARY KEY, stock INTEGER NOT NULL, note TEXT)", "main", null, 100);
    const insert = create.ok
      ? await window.piDesktop.dbQuery(id,
          "INSERT INTO inventory(sku, stock, note) VALUES ('ALPHA', 37, 'warehouse fact'), ('BETA', 11, 'other')",
          "main", null, 100)
      : null;
    return { id, create, insert };
  })()`);
  check("SQLite fixture and saved source created", fixture && fixture.create.ok && fixture.insert.ok, fixture);
  sourceId = fixture && fixture.id;
  if (!sourceId) throw new Error("database fixture was not created");

  console.log("== automatic model tool use ==");
  await evaluate(`(() => {
    state.pendingAttachments = [];
    renderAttachTray();
    const input = document.getElementById("input");
    input.value = "请检查我在 pi-desktop 已保存的数据库，告诉我商品 SKU ALPHA 的当前库存。不要让我手动引用数据库，只回复库存数字。";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("btn-send").click();
  })()`);
  await waitFor(`state.isStreaming && document.querySelectorAll(".msg-user-line").length > 0`, 15000, "prompt accepted");
  await waitFor(`[...state.toolBlocks.values()].some((block) => block.name === "database")`, 90000, "database tool call");
  await waitFor(`!state.isStreaming && [...state.toolBlocks.values()].some((block) => block.name === "database" && block.status === "done")`, 180000, "database answer settled");

  const result = await evaluate(`(() => {
    const tools = [...state.toolBlocks.values()].filter((block) => block.name === "database");
    const assistants = state.blocks.filter((block) => block.kind === "assistant");
    return {
      actions: tools.map((block) => block.args?.action || ""),
      statuses: tools.map((block) => block.status),
      outputs: tools.map((block) => block.output || ""),
      assistant: assistants.flatMap((block) => block.message?.content || [])
        .filter((part) => part?.type === "text")
        .map((part) => part.text || "")
        .join("\\n"),
      hasManualReference: !!document.querySelector(".attach-chip.database, .user-db-ref"),
      pageLeaksPassword: document.body.textContent.includes(${JSON.stringify(PASSWORD)})
    };
  })()`);
  check("model invokes the database tool without a manual reference", result.actions.length > 0 && !result.hasManualReference, result);
  check("model inspects schema before querying", result.actions.includes("schema"), result);
  check("model executes the restricted query action", result.actions.includes("query") && result.statuses.every((status) => status === "done"), result);
  check("query result and final answer contain the database fact", result.outputs.some((output) => /\b37\b/.test(output)) && /\b37\b/.test(result.assistant), result);
  check("credential is absent from tool output and the conversation", !result.pageLeaksPassword && !result.outputs.some((output) => output.includes(PASSWORD)), result);

  const screenshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);
  console.log(failures ? `\n${failures} checks failed` : `\nDATABASE AGENT TOOL PASS\nScreenshot: ${SCREENSHOT}`);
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
