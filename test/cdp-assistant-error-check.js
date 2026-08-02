// Assistant error rendering regression check.
// Run against an isolated app instance on port 9555.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9555);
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
    await sleep(250);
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

function fixtureExpression(mode, errorMessage) {
  const message = {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
  const serialized = JSON.stringify(message);
  if (mode === "history") {
    return `(() => {
      const assistant = ${serialized};
      buildBlocksFromMessages([
        { role: "user", content: [{ type: "text", text: "触发失败" }], timestamp: assistant.timestamp - 1000 },
        assistant,
      ]);
      rebuildChat();
    })()`;
  }
  return `(() => {
    clearChat();
    const assistant = ${serialized};
    handleEvent({ type: "message_start", message: { ...assistant, stopReason: undefined, errorMessage: undefined } });
    handleEvent({ type: "message_end", message: assistant });
  })()`;
}

const errorStateExpression = `(() => {
  const alert = document.querySelector(".assistant-error");
  const message = document.querySelector(".assistant-error-message");
  return {
    alert: !!alert,
    label: (document.querySelector(".assistant-error-label") || {}).textContent || "",
    text: message ? message.textContent : "",
    scripts: alert ? alert.querySelectorAll("script").length : -1,
    fits: !!alert && alert.scrollWidth <= alert.clientWidth + 1,
  };
})()`;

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
  await send("Emulation.setDeviceMetricsOverride", {
    width: 620,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const historicalError = "429: rate limit reached\n<script>window.__injected = true</script> " + "request-id-".repeat(28);
  await evaluate(fixtureExpression("history", historicalError));
  const history = await evaluate(errorStateExpression);
  check("history shows the full error", history.text === historicalError, history);
  check("history escapes provider HTML", history.scripts === 0, history);
  check("long history error stays inside the alert", history.fits, history);

  const liveError = "Unexpected end of JSON input";
  await evaluate(fixtureExpression("live", liveError));
  const live = await evaluate(errorStateExpression);
  check("live message_end shows the error", live.alert && live.label === "出错" && live.text === liveError, live);

  await evaluate(fixtureExpression("history", ""));
  const fallback = await evaluate(errorStateExpression);
  check("missing details use the fallback", fallback.text === "未知错误", fallback);

  await evaluate(fixtureExpression("history", historicalError));
  await capture("pi-desktop-assistant-error.png");
  console.log(failures ? `${failures} check(s) failed` : "All assistant error checks passed");
  if (socket) socket.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  if (socket) socket.close();
  process.exit(1);
});
