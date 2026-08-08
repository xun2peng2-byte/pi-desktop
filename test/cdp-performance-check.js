// Performance regression check for the isolated Electron instance on port 9555.
// Verifies the bounded renderer cache and adaptive run-status refresh cadence.
"use strict";

const PORT = process.env.CDP_PORT || 9555;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let messageId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1000));
  return response.result ? response.result.value : undefined;
}

async function waitForBoot() {
  for (let i = 0; i < 120; i++) {
    const ready = await evaluate(
      `!!window.PiMemoryCache && document.getElementById("boot-screen").classList.contains("hidden")`
    );
    if (ready) return;
    await sleep(250);
  }
  throw new Error("application did not finish booting");
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const request = pending.get(message.id);
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  };
  await waitForBoot();

  const result = await evaluate(`(async () => {
    const bootMark = performance.getEntriesByName("pi-desktop-boot-ready").at(-1);
    const startup = { bootReadyMs: bootMark ? Math.round(bootMark.startTime) : null };
    filePathCache.clear();
    for (let i = 0; i < 700; i++) filePathCache.set("perf:" + i, { exists: true, t: Date.now() });
    const cache = {
      size: filePathCache.size,
      oldestEvicted: filePathCache.get("perf:0") === undefined,
      newestPresent: !!filePathCache.get("perf:699"),
    };
    filePathCache.clear();

    unresolvedFileRefs.clear();
    const refs = [];
    for (let i = 0; i < 700; i++) {
      const ref = document.createElement("code");
      refs.push(ref);
      unresolvedFileRefs.set(ref, true);
    }
    const unresolved = {
      size: unresolvedFileRefs.size,
      oldestEvicted: unresolvedFileRefs.get(refs[0]) === undefined,
      newestPresent: unresolvedFileRefs.get(refs[699]) === true,
    };
    unresolvedFileRefs.clear();

    if (state.isStreaming) return { startup, cache, unresolved, timer: { skipped: true } };
    setStreaming(true);
    state.runStartedAt = Date.now() - 11000;
    updateRunIndicator();
    syncRunUiTimer(true);
    const before = document.getElementById("streaming-indicator").textContent;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after250ms = document.getElementById("streaming-indicator").textContent;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after1250ms = document.getElementById("streaming-indicator").textContent;
    setStreaming(false);
    return {
      startup,
      cache,
      unresolved,
      timer: {
        skipped: false,
        stableWithin250ms: before === after250ms,
        advancedAfter1250ms: after250ms !== after1250ms,
        before,
        after250ms,
        after1250ms,
      },
    };
  })()`);

  console.log(JSON.stringify(result, null, 2));
  if (result.cache.size !== 512 || !result.cache.oldestEvicted || !result.cache.newestPresent) {
    throw new Error("bounded cache regression");
  }
  if (result.unresolved.size !== 512 || !result.unresolved.oldestEvicted || !result.unresolved.newestPresent) {
    throw new Error("unresolved reference bound regression");
  }
  if (!result.timer.skipped && (!result.timer.stableWithin250ms || !result.timer.advancedAfter1250ms)) {
    throw new Error("adaptive timer regression");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    if (socket) socket.close();
  });
