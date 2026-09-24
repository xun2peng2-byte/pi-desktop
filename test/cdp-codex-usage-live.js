// Opt-in live diagnostic: test_run(ui=true), passing the source auth.json path.
// Only the unexpired access token is copied; the source credentials are never changed.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { createCdpClient } = require("./cdp-client");

const POLL_MS = 100;
const DEADLINE_MS = 25000;
const MIN_VALIDITY_MS = 5 * 60 * 1000;
const SAMPLE_COUNT = 3;
const artifacts = process.env.PI_TEST_ARTIFACT_DIR;

async function waitFor(evaluate, expression) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > DEADLINE_MS) throw new Error(`Timed out: ${expression}`);
    await sleep(POLL_MS);
  }
}

async function sample(client, index) {
  await client.evaluate(`window.quotaProbe = { started: performance.now() };
    piDesktop.getCodexUsage().then(result => {
      quotaProbe.result = { ok: result.ok, error: result.error, detail: result.detail, timings: result.timings, windows: result.limits?.length };
      quotaProbe.elapsedMs = Math.round(performance.now() - quotaProbe.started);
    }).catch(error => { quotaProbe.error = error.message; });`);
  await waitFor(client.evaluate, "quotaProbe.result !== undefined || quotaProbe.error !== undefined");
  const result = await client.evaluate("quotaProbe");
  console.log(JSON.stringify({ sample: index, ...result }));
  return result;
}

async function run(client) {
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  await client.evaluate(`localStorage.setItem("pi-desktop.release-notes.seen-version", ${JSON.stringify(require("../package.json").version)})`);
  await client.send("Page.reload", { ignoreCache: true });
  const ready = "typeof openProviderManager === 'function' && document.getElementById('boot-screen')?.classList.contains('hidden')";
  await waitFor(client.evaluate, ready);
  await client.evaluate("document.querySelector('#release-notes-close')?.click()");
  const proxy = await client.evaluate("piDesktop.setSystemProxy(true)");
  assert.equal(proxy.ok, true, JSON.stringify(proxy));
  console.log("proxy", JSON.stringify(proxy));
  await client.evaluate("openProviderManager()");
  await waitFor(client.evaluate, "!!document.querySelector('#pv-codex-refresh')");
  const started = Date.now();
  await waitFor(client.evaluate, "!document.querySelector('#pv-codex-refresh').disabled");
  console.log("card", JSON.stringify(await client.evaluate(`({
    text: document.querySelector('#pv-codex-usage').textContent,
    busy: document.querySelector('#pv-codex-usage').getAttribute('aria-busy')
  })`)), "waitMs", Date.now() - started);
  // Screenshot/layout assertions belong to cdp-codex-auth-check.js; keep live timing independent of the compositor.
  const results = [];
  for (let i = 1; i <= SAMPLE_COUNT; i++) results.push(await sample(client, i));
  await fs.writeFile(path.join(artifacts, "codex-live.json"), JSON.stringify(results, null, 2));
  assert.ok(results.every(item => item.result?.ok), "Live quota request failed");
}

async function main() {
  const { CDP_PORT, PI_TEST_ROOT, PI_CODING_AGENT_DIR } = process.env;
  assert.ok(CDP_PORT && PI_TEST_ROOT && artifacts && process.argv[2], "Use test_run(ui=true) with an explicit auth.json path");
  assert.ok(path.resolve(PI_CODING_AGENT_DIR).startsWith(path.resolve(PI_TEST_ROOT) + path.sep));
  const stored = JSON.parse(await fs.readFile(process.argv[2], "utf8"))["openai-codex"];
  assert.ok(stored?.expires > Date.now() + MIN_VALIDITY_MS, "Fresh login required; this diagnostic never refreshes credentials");
  const authFile = path.join(PI_CODING_AGENT_DIR, "auth.json");
  await fs.mkdir(PI_CODING_AGENT_DIR, { recursive: true });
  await fs.writeFile(authFile, JSON.stringify({ "openai-codex": { ...stored, refresh: "" } }), { mode: 0o600 });
  let socket;
  try {
    const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then(response => response.json());
    const target = targets.find(item => item.type === "page" && item.url.includes("index.html"));
    assert.ok(target, "Application page not found");
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    await run(createCdpClient(socket));
  } finally {
    socket?.close();
    await fs.unlink(authFile);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
