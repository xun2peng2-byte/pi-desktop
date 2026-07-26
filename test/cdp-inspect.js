// 检查队列测试后的最终 DOM 状态 + 截图
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let msgId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 500));
  return res.result ? res.result.value : undefined;
}

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };

  const info = await evaluate(`(() => {
    const userBlocks = state.blocks.filter(b => b.kind === "user").map(b => b.text);
    const assistantMeta = state.blocks
      .filter(b => b.kind === "assistant")
      .map(b => ({ stop: b.stopReason || null, dur: b.runDuration != null ? fmtDuration(b.runDuration) : null }));
    const toolMeta = state.blocks
      .filter(b => b.kind === "tool")
      .map(b => ({ status: b.status, dur: b.duration != null ? fmtDuration(b.duration) : null }));
    return {
      streaming: state.isStreaming,
      queueLen: queueState().items.length,
      chips: document.querySelectorAll("#queue-chips .queue-chip").length,
      userBlocks,
      assistantMeta,
      toolMeta,
      abortedShown: document.body.innerText.includes("已中断"),
    };
  })()`);
  console.log(JSON.stringify(info, null, 2));

  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("queue-final.png", Buffer.from(shot.data, "base64"));
  console.log("screenshot -> queue-final.png");
  process.exit(0);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
