"use strict";

// Run with test_run: node --test test/browser-diagnostics-e2e.js (real, headless Chromium).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { BrowserManager } = require("../src/main/browser-manager");

const TEST_TIMEOUT_MS = 45000;
const EVENT_TIMEOUT_MS = 5000;

function serve(request, response) {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/redirect") {
    response.writeHead(302, { location: "/api?access_token=fixture-private" });
    response.end();
    return;
  }
  if (url.pathname === "/abort") { request.socket.destroy(); return; }
  if (url.pathname === "/api") {
    response.writeHead(200, { "content-type": "application/json", "set-cookie": "private_cookie=fixture-private" });
    response.end(JSON.stringify({ ok: true, access_token: "fixture-private", nested: { password: "fixture-private" } }));
    return;
  }
  if (url.pathname === "/error") {
    response.writeHead(503, { "content-type": "text/plain" });
    response.end("fixture service unavailable");
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end('<!doctype html><title>Diagnostic fixture</title><button onclick="throw new Error(\'fixture-crash\')">Crash</button>');
}

async function setup(t) {
  assert.ok(process.env.PI_TEST_ROOT, "必须通过 test_run 执行，避免共享测试目录");
  assert.ok(process.env.PI_TEST_ARTIFACT_DIR);
  const cwd = fs.mkdtempSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "browser-e2e-"));
  const server = http.createServer(serve);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const manager = new BrowserManager({
    playwright: { chromium: { launch: (options) => chromium.launch({ ...options, headless: true }) } },
  });
  t.after(() => manager.close());
  const bridge = await manager.startBridge();
  const call = async (args) => {
    const response = await fetch(`${bridge}/tool`, {
      method: "POST", headers: { authorization: `Bearer ${manager.token}`, "content-type": "application/json" },
      body: JSON.stringify({ cwd, sessionId: "e2e", ...args }),
    });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error);
    return result;
  };
  const origin = `http://127.0.0.1:${server.address().port}`;
  await call({ action: "open", url: origin });
  return { manager, cwd, call, origin, page: manager.sessions.get("e2e").currentPage().page };
}

async function verifyConsole({ call, page }) {
  const message = page.waitForEvent("console", { predicate: (item) => item.text() === "fixture-once", timeout: EVENT_TIMEOUT_MS });
  await call({ action: "eval", expression: 'console.log("fixture-once")' });
  await message;
  const snapshot = await call({ action: "snapshot" });
  const ref = snapshot.text.match(/button "Crash" \[ref=(e\d+)\]/)[1];
  const error = page.waitForEvent("pageerror", { timeout: EVENT_TIMEOUT_MS });
  await call({ action: "click", ref });
  await error;
  const logs = JSON.parse((await call({ action: "console" })).text);
  assert.equal(logs.filter((item) => item.text === "fixture-once").length, 1);
  assert.match(logs.find((item) => item.type === "pageerror").stack, /fixture-crash.*\n.*onclick/s);
  assert.equal(logs.find((item) => item.text === "fixture-once").pageId, "page-1");
}

async function fetchInPage(fixture, route, event = "requestfinished") {
  const complete = fixture.page.waitForEvent(event, {
    predicate: (request) => new URL(request.url()).pathname === route.split("?")[0], timeout: EVENT_TIMEOUT_MS,
  });
  const value = await fixture.call({ action: "eval", expression: `fetch(${JSON.stringify(route)}).then(r => r.text()).catch(e => e.message)` });
  await complete;
  return value;
}

async function verifyNetwork(fixture) {
  await fetchInPage(fixture, "/api?access_token=fixture-private");
  await fetchInPage(fixture, "/error");
  await fetchInPage(fixture, "/abort", "requestfailed");
  await fetchInPage(fixture, "/redirect");
  const { call } = fixture;
  const rows = JSON.parse((await call({ action: "network" })).text);
  const success = rows.find((item) => item.url.includes("/api"));
  assert.equal(success.status, 200);
  assert.equal(success.state, "finished");
  assert.equal(success.method, "GET");
  assert.ok(success.durationMs >= 0);
  assert.ok(rows.some((item) => item.status === 503));
  assert.ok(rows.some((item) => item.state === "failed" && item.error));
  assert.ok(rows.some((item) => item.status === 200 && item.redirectedFrom));
  assert.doesNotMatch(JSON.stringify(rows), /fixture-private/);
  const details = JSON.parse((await call({ action: "network", requestId: success.id, includeBody: true })).text);
  assert.equal(details.responseHeaders["set-cookie"], "[REDACTED]");
  assert.equal(JSON.parse(details.body).ok, true);
  assert.doesNotMatch(JSON.stringify(details), /fixture-private/);
}

async function verifyArtifacts({ call, cwd, page }) {
  const screenshot = await call({ action: "screenshot", path: "fixture.png" });
  assert.equal(fs.readFileSync(screenshot.path).subarray(1, 4).toString(), "PNG");
  const report = await call({ action: "diagnostics", path: "evidence.json" });
  const json = fs.readFileSync(report.path, "utf8");
  assert.doesNotMatch(json, /fixture-private/);
  assert.ok(JSON.parse(json).console.some((item) => item.type === "pageerror"));
  await assert.rejects(call({ action: "click", ref: "invalid" }), /诊断快照已保存/);
  const stopped = await call({ action: "trace_stop" });
  assert.equal(fs.readFileSync(stopped.path).subarray(0, 2).toString(), "PK");
  assert.ok(fs.statSync(stopped.path).size > 0);
  await call({ action: "trace_start", path: "close-trace.zip" });
  await page.screenshot({ path: path.join(cwd, "before-close.png") });
  const closed = await call({ action: "close" });
  assert.equal(closed.artifacts.length, 2);
  assert.ok(closed.artifacts.every((item) => fs.existsSync(item.path)));
  assert.equal(fs.readFileSync(path.join(cwd, "close-trace.zip")).subarray(0, 2).toString(), "PK");
  console.log(`真实浏览器诊断产物：${cwd}`);
}

async function verifyPopup({ call, page }) {
  const finished = page.context().waitForEvent("requestfinished", {
    predicate: (request) => request.url().includes("popup=true"), timeout: EVENT_TIMEOUT_MS,
  });
  await call({ action: "eval", expression: 'window.open("/api?popup=true"); undefined' });
  await finished;
  const rows = JSON.parse((await call({ action: "network" })).text);
  const popup = rows.find((row) => row.url.includes("popup=true"));
  assert.equal(popup.status, 200);
  assert.equal(popup.state, "finished");
  assert.ok(popup.pageId && popup.pageId !== "page-1");
}

test("real Chromium: console, stack, HTTP, redirects, failures, body and trace", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const fixture = await setup(t);
  await fixture.call({ action: "trace_start", path: "reproduction.zip" });
  await verifyConsole(fixture);
  await verifyNetwork(fixture);
  await verifyPopup(fixture);
  await verifyArtifacts(fixture);
});
