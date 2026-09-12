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
      async launch() {
        state.launches += 1;
        return {
          async newContext() {
            const page = new FakePage();
            return {
              async newPage() { return page; },
              newCDPSession: async () => ({
                async send() {},
                on() {},
              }),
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

test("browser sessions reuse the browser and initialize CDP", async () => {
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
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-"));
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
  assert.match(JSON.stringify(definition.parameters), /snapshot|screenshot|console/);
  assert.match(
    fs.readFileSync(path.join(__dirname, "..", "src", "main", "extensions", "browser-use", "SKILL.md"), "utf8"),
    /snapshot.*screenshot.*verify/s,
  );
});

test("browser extension closes its session once the run settles", async () => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, text: "浏览器会话已关闭" }));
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
  } finally {
    delete process.env.PI_DESKTOP_BROWSER_BRIDGE;
    delete process.env.PI_DESKTOP_BROWSER_TOKEN;
    await new Promise((resolve) => server.close(resolve));
  }
});
