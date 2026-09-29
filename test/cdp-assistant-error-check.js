// Assistant error rendering regression check.
// Run against an isolated app instance on port 9555.
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9555);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let failures = 0;

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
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

  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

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
    count: document.querySelectorAll(".assistant-error").length,
    label: (document.querySelector(".assistant-error-label") || {}).textContent || "",
    text: message ? message.textContent : "",
    chatText: document.getElementById("chat") ? document.getElementById("chat").textContent : "",
    scripts: alert ? alert.querySelectorAll("script").length : -1,
    fits: !!alert && alert.scrollWidth <= alert.clientWidth + 1,
  };
})()`;

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), name);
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

  const deltaMarker = "DELTA_VISIBLE_BEFORE_END_42";
  const deltaState = await evaluate(`(() => {
    clearChat();
    const assistant = {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "fixture",
      model: "fixture-model",
      timestamp: Date.now(),
    };
    handleEvent({ type: "message_start", message: assistant });
    handleEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    handleEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ${JSON.stringify(deltaMarker)} },
    });
    return {
      current: messageText((state.currentAssistant || {}).message || {}),
      streaming: !!(state.currentAssistant && state.currentAssistant.streaming),
    };
  })()`);
  await waitFor(`document.getElementById("chat").textContent.includes(${JSON.stringify(deltaMarker)})`, 3000, "throttled delta render");
  const deltaDom = await evaluate(`document.getElementById("chat").textContent.includes(${JSON.stringify(deltaMarker)})`);
  check("delta-only stream updates assistant state before message_end", deltaState.current === deltaMarker && deltaState.streaming, deltaState);
  check("delta-only stream renders before message_end", deltaDom, { deltaDom });

  const historicalError = "429: rate limit reached\n<script>window.__injected = true</script> " + "request-id-".repeat(28);
  await evaluate(fixtureExpression("history", historicalError));
  const history = await evaluate(errorStateExpression);
  check("history shows error category and full raw detail", history.text.includes("请求过于频繁") && history.text.includes(historicalError), history);
  check("history escapes provider HTML", history.scripts === 0, history);
  check("long history error stays inside the alert", history.fits, history);

  const liveError = "Unexpected end of JSON input";
  await evaluate(fixtureExpression("live", liveError));
  const live = await evaluate(errorStateExpression);
  check("live message_end shows the final error", live.alert && live.label === "出错" && live.text === liveError, live);

  await evaluate(`handleEvent({ type: "agent_end", willRetry: true })`);
  const internalRetry = await evaluate(errorStateExpression);
  check("Pi internal retry removes the transient error", !internalRetry.alert, internalRetry);

  await evaluate(`(() => {
    clearChat();
    const failed = {
      role: "assistant",
      content: [],
      api: "openai-responses",
      stopReason: "error",
      errorMessage: "Unexpected end of JSON input",
      timestamp: Date.now() - 100,
    };
    const recovered = {
      role: "assistant",
      content: [{ type: "text", text: "恢复后的最终回答" }],
      api: "openai-responses",
      stopReason: "stop",
      timestamp: Date.now(),
    };
    buildBlocksFromMessages([
      { role: "user", content: [{ type: "text", text: "继续" }], timestamp: failed.timestamp - 100 },
      failed,
      recovered,
    ]);
    rebuildChat();
  })()`);
  const replayedRetry = await evaluate(errorStateExpression);
  check(
    "history hides only an error followed by an internal retry",
    !replayedRetry.alert && replayedRetry.chatText.includes("恢复后的最终回答"),
    replayedRetry
  );

  await evaluate(fixtureExpression("live", liveError));
  await evaluate(`handleEvent({ type: "agent_end", autoRetryPending: true })`);
  const desktopRetry = await evaluate(errorStateExpression);
  check("desktop recovery removes the transient error immediately", !desktopRetry.alert, desktopRetry);
  await evaluate(`handleEvent({ type: "auto_retry_failed" })`);
  const failedRecovery = await evaluate(errorStateExpression);
  check("failed recovery prompt restores the final error", failedRecovery.text === liveError, failedRecovery);

  await evaluate(fixtureExpression("live", liveError));
  await evaluate(`handleEvent({ type: "agent_end", autoRetryPending: true })`);
  await evaluate(`handleEvent({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "[[pi-desktop:auto-retry]] retry" }] }
  })`);
  const hiddenNotice = await evaluate(errorStateExpression);
  check("hidden recovery prompt does not remove another assistant block", !hiddenNotice.alert, hiddenNotice);

  await evaluate(fixtureExpression("history", ""));
  const fallback = await evaluate(errorStateExpression);
  check("missing details use the fallback", fallback.text === "未知错误", fallback);

  await evaluate(fixtureExpression("history", historicalError));
  await capture("pi-desktop-assistant-error.png");

  const realStreamCwd = process.env.CDP_REAL_STREAM_CWD;
  if (realStreamCwd) {
    fs.mkdirSync(realStreamCwd, { recursive: true });
    const marker = "REAL_STREAM_OK_42";
    const started = await evaluate(`(async () => {
      const connected = await connectTo(${JSON.stringify(realStreamCwd)});
      if (!connected) return { connected: false };
      await api.command({ type: "set_thinking_level", level: "off" });
      clearChat();
      window.__realStreamVisibleBeforeEnd = false;
      els.input.value = ${JSON.stringify("只回复 REAL_STREAM_OK_42，不要调用工具。")};
      await sendCurrentInput();
      return { connected: true };
    })()`);
    check("real stream test connects to the temporary project", started && started.connected, started);
    if (started && started.connected) {
      await waitFor(
        `(() => {
          const markerVisible = document.getElementById("chat").textContent.includes(${JSON.stringify(marker)});
          if (markerVisible && state.currentAssistant && state.currentAssistant.streaming) {
            window.__realStreamVisibleBeforeEnd = true;
          }
          return !state.isStreaming && !!(document.querySelector(".assistant-error") || markerVisible);
        })()`,
        240000,
        "real provider stream"
      );
      const realStream = await evaluate(`(() => ({
        error: (document.querySelector(".assistant-error-message") || {}).textContent || "",
        marker: document.getElementById("chat").textContent.includes(${JSON.stringify(marker)}),
        visibleBeforeEnd: !!window.__realStreamVisibleBeforeEnd,
        sessionFile: state.activeFile || "",
      }))()`);
      check("real provider stream reaches the renderer without an error", realStream.marker && !realStream.error, realStream);
      check("real provider stream is visible before message_end", realStream.visibleBeforeEnd, realStream);
      console.log(`  real session ${realStream.sessionFile || "(unknown)"}`);
    }
  }

  console.log(failures ? `${failures} check(s) failed` : "All assistant error checks passed");
  if (socket) socket.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  if (socket) socket.close();
  process.exit(1);
});
