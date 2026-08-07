// Completed-answer copy action regression check.
// Run against an isolated app instance on port 9666.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9666);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let requestId = 0;
let failures = 0;
const pending = new Map();

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result && response.result.value;
}

async function waitFor(expression, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // The renderer may still be navigating during startup.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("Electron renderer target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result || {});
  };
  await send("Page.enable");
}

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`  screenshot ${file}`);
}

async function main() {
  await connect();
  await send("Page.reload");
  await waitFor(
    `document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "app startup"
  );
  await send("Page.bringToFront");
  await evaluate(`(() => {
    window.focus();
    const releaseNotesClose = document.getElementById("release-notes-close");
    if (releaseNotesClose) releaseNotesClose.click();
  })()`);
  await send("Emulation.setDeviceMetricsOverride", {
    width: 920,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const expected = "**已完成**\n\n- 保留 Markdown\n\n```js\nconst copied = true;\n```";
  const fixture = await evaluate(`(() => {
    clearChat();
    handleEvent({ type: "agent_start" });
    handleEvent({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "实现复制回答" }], timestamp: Date.now() - 4000 }
    });
    const interim = {
      role: "assistant",
      content: [{ type: "text", text: "先完成文件修改。" }],
      stopReason: "toolUse",
      timestamp: Date.now() - 3000,
    };
    handleEvent({ type: "message_start", message: interim });
    handleEvent({ type: "message_end", message: interim });
    handleEvent({
      type: "tool_execution_start",
      toolCallId: "copy_edit",
      toolName: "edit",
      args: { path: "src/copied.js", edits: [{ oldText: "false", newText: "true" }] },
    });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: "copy_edit",
      toolName: "edit",
      isError: false,
      result: { content: [{ type: "text", text: "updated" }] },
    });
    const final = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "native-secret" },
        { type: "text", text: "<analysis>inline-secret</analysis>**已完成**\\n\\n- 保留 Markdown" },
        { type: "text", text: "\\n\\n<thinking>cross-part-secret" },
        { type: "text", text: "</thinking>\`\`\`js\\nconst copied = true;\\n\`\`\`" },
      ],
      stopReason: "stop",
      timestamp: Date.now() - 1000,
    };
    handleEvent({ type: "message_start", message: final });
    handleEvent({ type: "message_end", message: final });
    return {
      actionsBeforeSettle: document.querySelectorAll(".assistant-actions").length,
      visibleThinkingBeforeSettle: /native-secret|inline-secret|cross-part-secret/.test(els.chat.textContent),
    };
  })()`);
  check("copy action stays hidden while the turn is still running", fixture.actionsBeforeSettle === 0, fixture);
  check("thinking content is never rendered", !fixture.visibleThinkingBeforeSettle, fixture);

  const completed = await evaluate(`(() => {
    handleEvent({ type: "agent_settled" });
    const blocks = state.blocks.map((block) => block.kind);
    const button = document.querySelector('[data-assistant-action="copy"]');
    const actions = button && button.closest(".assistant-actions");
    return {
      blocks,
      actionCount: document.querySelectorAll(".assistant-actions").length,
      buttonTitle: button && button.title,
      buttonWidth: button && button.getBoundingClientRect().width,
      actionsOverflow: actions && actions.scrollWidth - actions.clientWidth,
      visibleThinking: /native-secret|inline-secret|cross-part-secret/.test(els.chat.textContent),
    };
  })()`);
  const finalIndex = completed.blocks.lastIndexOf("assistant");
  const filesIndex = completed.blocks.lastIndexOf("turnFiles");
  const actionsIndex = completed.blocks.lastIndexOf("turnActions");
  check("one copy action appears after completion", completed.actionCount === 1 && completed.buttonTitle === "复制回答", completed);
  check("copy action follows the final answer and file summary", finalIndex < filesIndex && filesIndex < actionsIndex, completed.blocks);
  check("copy control has stable dimensions without overflow", completed.buttonWidth === 28 && completed.actionsOverflow <= 1, completed);
  check("completed answer still hides all thinking content", !completed.visibleThinking, completed);
  await capture("pi-desktop-assistant-copy.png");

  await send("Page.bringToFront");
  await evaluate(`window.focus()`);
  await evaluate(`document.querySelector('[data-assistant-action="copy"]').click()`);
  await waitFor(
    `document.querySelector('[data-assistant-action="copy"]').getAttribute("aria-label") === "回答已复制"`,
    3000,
    "copy success feedback"
  );
  const copied = await evaluate(`navigator.clipboard.readText().catch((error) => "READ_FAILED:" + error.message)`);
  check("clipboard preserves answer Markdown and excludes thinking", copied === expected, { copied, expected });

  await evaluate(`(() => {
    buildBlocksFromMessages([
      { role: "user", content: [{ type: "text", text: "历史回答" }], timestamp: Date.now() - 1000 },
      { role: "assistant", content: "历史最终回答", stopReason: "stop", timestamp: Date.now() },
    ]);
    rebuildChat();
  })()`);
  const historyCount = await evaluate(`document.querySelectorAll('[data-assistant-action="copy"]').length`);
  check("completed history also shows the copy action", historyCount === 1, { historyCount });

  console.log(failures ? `${failures} check(s) failed` : "All assistant copy checks passed");
  if (socket) socket.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  if (socket) socket.close();
  process.exit(1);
});
