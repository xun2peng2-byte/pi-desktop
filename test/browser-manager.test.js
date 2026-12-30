"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { BrowserManager, findBrowserExecutable } = require("../src/main/browser-manager");
const { resolveArtifactPath } = require("../src/main/browser-session");

class FakePage {
  constructor() {
    this.handlers = new Map();
    this.currentUrl = "about:blank";
  }

  on(event, handler) { this.handlers.set(event, handler); }
  url() { return this.currentUrl; }
  async title() { return "Fake page"; }
  viewportSize() { return { width: 1280, height: 720 }; }
  async goto(url) { this.currentUrl = url; }
  async evaluate(fn) {
    if (typeof fn === "function") return [{ ref: "e1", role: "button", name: "Start", value: "" }];
    return undefined;
  }
  locator() {
    return {
      first() { return this; },
      async count() { return 1; },
      async click() {},
      async fill() {},
      async press() {},
      async hover() {},
      async waitFor() {},
    };
  }
  async screenshot({ path: target }) {
    fs.writeFileSync(target, Buffer.from("png"));
    return Buffer.from("png");
  }
  get mouse() { return { move: async () => {}, click: async () => {} }; }
  get keyboard() { return { press: async () => {} }; }
}

function fakePlaywright(state = { launches: 0, closes: 0 }) {
  return {
    chromium: {
      async launch(options) {
        state.modes?.push(options.headless);
        state.launches += 1;
        return {
          async newContext() {
            const page = new FakePage();
            return {
              async newPage() { return page; },
              async close() {},
            };
          },
          async close() { state.closes += 1; },
        };
      },
    },
  };
}

test("findBrowserExecutable accepts an explicit executable", () => {
  assert.equal(findBrowserExecutable({ PI_DESKTOP_BROWSER_EXECUTABLE: "/tmp/chrome" }, () => true), "/tmp/chrome");
});

test("browser sessions reuse the browser and attach Playwright diagnostics", async () => {
  const manager = new BrowserManager({
    playwright: fakePlaywright(),
    env: { PI_DESKTOP_BROWSER_EXECUTABLE: "/tmp/chrome" },
    fsImpl: { existsSync: () => true },
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-"));
  const opened = await manager.execute({ sessionId: "session-1", cwd, action: "open", url: "http://127.0.0.1:3000" });
  assert.equal(opened.url, "http://127.0.0.1:3000");
  const snapshot = await manager.execute({ sessionId: "session-1", cwd, action: "snapshot" });
  assert.match(snapshot.text, /button "Start" \[ref=e1\]/);
  const clicked = await manager.execute({ sessionId: "session-1", cwd, action: "click", ref: "e1" });
  assert.equal(clicked.text, "已点击 e1");
  await manager.close();
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("closing the last browser session also exits the browser", async () => {
  const state = { launches: 0, closes: 0 };
  const manager = new BrowserManager({
    playwright: fakePlaywright(state),
    env: { PI_DESKTOP_BROWSER_EXECUTABLE: "/tmp/chrome" },
    fsImpl: { existsSync: () => true },
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-"));
  await manager.execute({ sessionId: "a", cwd, action: "open", url: "http://127.0.0.1:3000" });
  await manager.execute({ sessionId: "b", cwd, action: "open", url: "http://127.0.0.1:3000" });
  assert.equal(state.launches, 1);
  await manager.execute({ sessionId: "a", cwd, action: "close" });
  assert.equal(state.closes, 0);
  await manager.execute({ sessionId: "b", cwd, action: "close" });
  assert.equal(state.closes, 1);
  await manager.execute({ sessionId: "b", cwd, action: "open", url: "http://127.0.0.1:3000" });
  assert.equal(state.launches, 2);
  await manager.close();
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("screenshots stay inside the project artifact directory", async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-")));
  const target = resolveArtifactPath(cwd, ".pi/browser-artifacts/page.png", ".png");
  assert.equal(target, path.join(cwd, ".pi", "browser-artifacts", "page.png"));
  assert.throws(() => resolveArtifactPath(cwd, "../page.png", ".png"), /当前项目目录内/);
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("browser extension registers its tool and skill guidance", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([
    path.join(__dirname, "..", "src", "main", "extensions", "browser-tools.ts"),
  ], path.join(__dirname, ".."));
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("browser").definition;
  assert.ok(loaded.extensions[0].handlers.has("agent_settled"));
  assert.match(definition.description, /Playwright/);
  assert.ok(definition.promptGuidelines.some((line) => /test_run with headless Playwright/.test(line)));
  assert.match(JSON.stringify(definition.parameters), /snapshot|screenshot|console/);
  for (const action of ["diagnostics", "trace_start", "trace_stop"]) {
    assert.ok(JSON.stringify(definition.parameters).includes(action));
  }
  const skill = fs.readFileSync(path.join(__dirname, "..", "src", "main", "extensions", "browser-use", "SKILL.md"), "utf8");
  assert.match(skill, /snapshot.*screenshot.*verify/s);
  assert.match(skill, /`test_run`.*headless Playwright/);
});

test("browser capture requires consent before sending a bridge request", async (t) => {
  const previous = { bridge: process.env.PI_DESKTOP_BROWSER_BRIDGE, token: process.env.PI_DESKTOP_BROWSER_TOKEN };
  process.env.PI_DESKTOP_BROWSER_BRIDGE = "http://127.0.0.1:1";
  process.env.PI_DESKTOP_BROWSER_TOKEN = "test-token";
  t.after(() => {
    if (previous.bridge === undefined) delete process.env.PI_DESKTOP_BROWSER_BRIDGE;
    else process.env.PI_DESKTOP_BROWSER_BRIDGE = previous.bridge;
    if (previous.token === undefined) delete process.env.PI_DESKTOP_BROWSER_TOKEN;
    else process.env.PI_DESKTOP_BROWSER_TOKEN = previous.token;
  });
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([path.join(__dirname, "../src/main/extensions/browser-tools.ts")], path.join(__dirname, ".."));
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("browser").definition;
  const ctx = { hasUI: true, ui: { confirm: async () => false } };
  await assert.rejects(definition.execute("1", { action: "trace_start" }, undefined, undefined, ctx), /未授权/);
  await assert.rejects(definition.execute("2", { action: "network", requestId: "request-1", includeBody: true }, undefined, undefined, ctx), /未授权/);
  await assert.rejects(definition.execute("3", { action: "trace_start" }, undefined, undefined, { hasUI: false }), /需要用户确认/);
});

test("browser extension closes its session once the run settles", async () => {
  const requests = [];
  let payload = { ok: true, text: "浏览器会话已关闭" };
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.PI_DESKTOP_BROWSER_BRIDGE = `http://127.0.0.1:${server.address().port}`;
  process.env.PI_DESKTOP_BROWSER_TOKEN = "test-token";
  try {
    const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
    const loaded = await loadExtensions([
      path.join(__dirname, "..", "src", "main", "extensions", "browser-tools.ts"),
    ], path.join(__dirname, ".."));
    const handler = loaded.extensions[0].handlers.get("agent_settled")[0];
    const ctx = { sessionManager: { getSessionId: () => "session-7" }, cwd: "/project", isIdle: () => true };
    await handler({}, ctx);
    assert.deepEqual(requests, [{ action: "close", sessionId: "session-7", cwd: "/project" }]);
    await handler({}, { ...ctx, isIdle: () => false });
    assert.equal(requests.length, 1);
    const notices = [];
    payload = { ok: true, text: "证据已保存", artifacts: [{ path: "capture.zip" }] };
    await handler({}, { ...ctx, ui: { notify: (text) => notices.push(text) } });
    assert.deepEqual(notices, ["证据已保存"]);
    payload = { ok: false, error: "trace write failed" };
    await assert.rejects(handler({}, ctx), /trace write failed/);
    payload = { ok: true, text: "Trace started" };
    const definition = loaded.extensions[0].tools.get("browser").definition;
    let approvals = 0;
    const approved = { ...ctx, hasUI: true, ui: { confirm: async () => { approvals++; return true; } } };
    const result = await definition.execute("capture", { action: "trace_start", path: "capture.zip" }, undefined, undefined, approved);
    assert.equal(approvals, 1);
    assert.equal(result.content[0].text, "Trace started");
    assert.deepEqual(requests.at(-1), { action: "trace_start", path: "capture.zip", sessionId: "session-7", cwd: "/project" });
  } finally {
    delete process.env.PI_DESKTOP_BROWSER_BRIDGE;
    delete process.env.PI_DESKTOP_BROWSER_TOKEN;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("后台浏览器与前台调试窗口各用一个进程，不切换已有会话", async () => {
  const state = { launches: 0, closes: 0, modes: [] };
  const manager = new BrowserManager({
    playwright: fakePlaywright(state), env: { PI_DESKTOP_BROWSER_EXECUTABLE: "/tmp/chrome" },
    fsImpl: { existsSync: () => true }, headless: file => file === "inactive",
  });
  try {
    const open = (sessionId, sessionFile, background) => manager.execute({ action: "open", sessionId, sessionFile, background, url: "about:blank" });
    await open("main", "active");
    await open("back", "inactive");
    await open("explicit", "active", true);
    assert.deepEqual(state.modes, [false, true]);
    assert.notEqual(manager.sessions.get("main").owner, manager.sessions.get("back").owner);
    assert.equal(manager.sessions.get("explicit").owner, manager.sessions.get("back").owner);
  } finally { await manager.close(); }
});
