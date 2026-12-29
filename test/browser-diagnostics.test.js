"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { BrowserDiagnostics, redactUrl, redactValue } = require("../src/main/browser-diagnostics");
const { BrowserSession } = require("../src/main/browser-session");
const { BrowserManager } = require("../src/main/browser-manager");
const { diagnosticResult, resolveArtifactPath } = require("../src/main/browser-artifacts");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "browser-evidence-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(options = {}) {
  return {
    url: () => "https://example.test/api?token=private&page=2",
    method: () => "GET", resourceType: () => "fetch", redirectedFrom: () => null,
    timing: () => ({ startTime: Date.now(), responseEnd: 23 }), failure: () => ({ errorText: "net::ERR_FAILED" }),
    allHeaders: async () => ({ authorization: "Bearer private", accept: "application/json" }), ...options,
  };
}

function response(req, options = {}) {
  return {
    request: () => req, status: () => 200,
    headers: () => ({ "content-type": "application/json", "set-cookie": "session=private" }),
    allHeaders: async () => ({ "content-type": "application/json", "set-cookie": "session=private" }),
    text: async () => '{"items":[{"access_token":"private","name":"visible"}]}', ...options,
  };
}

test("diagnostics collect each console event once and preserve page-error stacks", () => {
  const page = new EventEmitter();
  page.url = () => "https://example.test/?token=private";
  const evidence = new BrowserDiagnostics();
  evidence.attach(page, "page-1");
  page.emit("console", {
    type: () => "log", text: () => "ready", location: () => ({ url: "https://example.test/app.js", lineNumber: 8, columnNumber: 2 }),
  });
  const error = new Error("broken");
  page.emit("pageerror", error);
  assert.equal(evidence.logs.length, 2);
  assert.equal(evidence.logs[0].location.lineNumber, 8);
  assert.equal(evidence.logs[1].stack, error.stack);
  assert.equal(evidence.logs[1].pageId, "page-1");
  assert.ok(Date.parse(evidence.logs[1].timestamp));
  assert.ok(evidence.hasErrors());
  assert.doesNotMatch(JSON.stringify(evidence.logs), /private/);
});

test("network joins lifecycle events, redirects, pages and explicit body reads", async () => {
  const evidence = new BrowserDiagnostics();
  const first = request();
  evidence.startRequest(first, "page-1");
  evidence.receiveResponse(response(first, { status: () => 302 }), "page-1");
  evidence.finishRequest(first, { state: "finished", pageId: "page-1" });
  const second = request({ redirectedFrom: () => first });
  evidence.startRequest(second, "page-2");
  let reads = 0;
  const secondResponse = response(second);
  evidence.receiveResponse({ ...secondResponse, text: async () => { reads++; return secondResponse.text(); } }, "page-2");
  evidence.finishRequest(second, { state: "finished", pageId: "page-2" });
  const rows = evidence.network();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].redirectedFrom, rows[0].id);
  assert.equal(rows[1].durationMs, 23);
  assert.equal(rows[1].status, 200);
  assert.equal(rows[1].pageId, "page-2");
  const details = await evidence.requestDetails(rows[1].id);
  assert.equal(reads, 0);
  assert.equal(details.requestHeaders.authorization, "[REDACTED]");
  assert.equal(details.responseHeaders["set-cookie"], "[REDACTED]");
  const withBody = await evidence.requestDetails(rows[1].id, true);
  assert.equal(reads, 1);
  assert.match(withBody.body, /visible/);
  assert.doesNotMatch(JSON.stringify(withBody), /private/);
  assert.equal(evidence.hasErrors(), false);
});

test("failed, unfinished, binary, malformed JSON and missing bodies are explicit", async () => {
  const evidence = new BrowserDiagnostics();
  const req = request();
  const { record } = evidence.startRequest(req, "page-1");
  await assert.rejects(evidence.requestDetails("missing"), /不存在/);
  await assert.rejects(evidence.requestDetails(record.id, true), /尚未完成/);
  evidence.finishRequest(req, { state: "failed", pageId: "page-1" });
  assert.ok(evidence.hasErrors());
  assert.equal(evidence.network()[0].error, "net::ERR_FAILED");
  evidence.receiveResponse(response(req, { headers: () => ({ "content-type": "image/png" }) }), "page-1");
  evidence.finishRequest(req, { state: "finished", pageId: "page-1" });
  await assert.rejects(evidence.requestDetails(record.id, true), /不是可读取的文本/);
  evidence.receiveResponse(response(req, { text: async () => '{"token":"private",broken' }), "page-1");
  evidence.finishRequest(req, { state: "finished", pageId: "page-1" });
  const malformed = await evidence.requestDetails(record.id, true);
  assert.ok(malformed.bodyParseError);
  assert.match(malformed.body, /broken/);
  assert.doesNotMatch(JSON.stringify(malformed), /private/);
  evidence.receiveResponse(response(req, { text: async () => { throw new Error("body unavailable"); } }), "page-1");
  evidence.finishRequest(req, { state: "finished", pageId: "page-1" });
  await assert.rejects(evidence.requestDetails(record.id, true), /body unavailable/);
});

test("redaction preserves useful fields without mutating source data", () => {
  const original = { token: "private", nested: [{ apiKey: "private", status: "ok" }] };
  assert.equal(redactValue(original).nested[0].status, "ok");
  assert.equal(original.token, "private");
  assert.doesNotMatch(JSON.stringify(redactValue(original)), /private/);
  assert.doesNotMatch(redactUrl("https://user:private@example.test/?access_token=private&page=2#private"), /user|private/);
  assert.match(redactUrl("https://example.test/?page=2"), /page=2/);
  assert.match(redactValue("https://example.test/?token=private&page=2"), /page=2/);
});

test("context network capture and page association join without duplicate records", () => {
  const context = new EventEmitter();
  const page = new EventEmitter();
  const evidence = new BrowserDiagnostics();
  evidence.attachContext(context);
  evidence.attach(page, "popup");
  const req = request();
  const res = response(req);
  context.emit("request", req);
  context.emit("response", res);
  context.emit("requestfinished", req);
  page.emit("requestfinished", req);
  assert.equal(evidence.network().length, 1);
  assert.equal(evidence.network()[0].pageId, "popup");
  assert.equal(evidence.network()[0].status, 200);
  assert.equal(evidence.network()[0].state, "finished");
});

test("artifacts are unique, bounded inline and reject escaping through junctions", (t) => {
  const cwd = tempDir(t);
  const outside = tempDir(t);
  fs.symlinkSync(outside, path.join(cwd, "escape"), "junction");
  assert.throws(() => resolveArtifactPath(cwd, "escape/evidence.json", ".json"), /符号链接/);
  assert.throws(() => resolveArtifactPath(cwd, "../outside.json", ".json"), /项目目录内/);
  assert.notEqual(resolveArtifactPath(cwd, null, ".json"), resolveArtifactPath(cwd, null, ".json"));
  const rows = [{ text: "中".repeat(20000) }];
  const result = diagnosticResult(cwd, rows);
  assert.match(result.text, /完整内容已保存/);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.path, "utf8")), rows);
  assert.deepEqual(JSON.parse(diagnosticResult(cwd, [{ text: "small" }]).text), [{ text: "small" }]);
});

test("manager saves original failures and reports snapshot write failures", async (t) => {
  const cwd = tempDir(t);
  const session = new BrowserSession({}, cwd);
  const manager = new BrowserManager();
  manager.sessions.set("unit", session);
  await assert.rejects(manager.execute({ action: "click", sessionId: "unit", cwd, ref: "bad" }), (error) => {
    assert.match(error.message, /ref 无效/);
    assert.match(error.message, /诊断快照已保存/);
    assert.match(error.cause.message, /ref 无效/);
    return true;
  });
  const directory = path.join(cwd, ".pi", "browser-artifacts");
  const report = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8"));
  assert.equal(report.failure.action, "click");
  await assert.rejects(manager.execute({ action: "toString", sessionId: "unit", cwd }), /不支持的浏览器操作/);
  await assert.rejects(manager.execute({ action: "network", sessionId: "unit", cwd, includeBody: true }), /需要 requestId/);
  session.saveDiagnostics = () => { throw new Error("disk denied"); };
  await assert.rejects(manager.execute({ action: "click", sessionId: "unit", cwd, ref: "bad" }), /ref 无效.*\n诊断快照保存失败：disk denied/);
});

test("trace and error evidence survive close; failed trace writes are not successful", async (t) => {
  const cwd = tempDir(t);
  let closed = false;
  const context = {
    tracing: { start: async () => {}, stop: async ({ path: target }) => fs.writeFileSync(target, "trace") },
    close: async () => { closed = true; },
  };
  const session = new BrowserSession(context, cwd);
  await assert.rejects(session.stopTrace(), /尚未开始/);
  session.evidence.log({ type: "pageerror", text: "broken" });
  await session.startTrace("capture.zip");
  await assert.rejects(session.startTrace(), /已在录制/);
  const result = await session.close();
  assert.equal(closed, true);
  assert.equal(result.artifacts.length, 2);
  assert.ok(result.artifacts.every((item) => fs.existsSync(item.path)));
  context.tracing.stop = async () => { throw new Error("write failed"); };
  await session.startTrace("failed.zip");
  await assert.rejects(session.close(), /write failed/);
  context.tracing.start = async () => { throw new Error("start failed"); };
  const another = new BrowserSession(context, cwd);
  await assert.rejects(another.startTrace(), /start failed/);
  assert.equal(another.tracePath, null);
});

test("closing still saves the trace when JSON evidence fails, and reports both errors", async (t) => {
  const cwd = tempDir(t);
  let traceSaved = false;
  const session = new BrowserSession({
    tracing: { start: async () => {}, stop: async () => { traceSaved = true; } },
    close: async () => { throw new Error("close failed"); },
  }, cwd);
  session.evidence.log({ type: "error", text: "broken" });
  session.saveDiagnostics = () => { throw new Error("json denied"); };
  await session.startTrace();
  await assert.rejects(session.close(), (error) => {
    assert.match(error.message, /json denied.*\nclose failed/);
    assert.equal(error.errors.length, 2);
    return true;
  });
  assert.equal(traceSaved, true);
});
