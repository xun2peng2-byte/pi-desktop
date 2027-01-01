"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { once } = require("node:events");
const { chromium } = require("playwright-core");
const { findBrowserExecutable } = require("../src/main/browser-manager");
const { RemoteControlManager } = require("../src/main/remote-control");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function smoke(acp) {
  const root = path.resolve(__dirname, "../deploy/pi-desktop-site/site/remote");
  const site = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    try {
      if (!/^[\w.-]+\.(html|js|css|png|webmanifest)$/.test(file)) throw Error();
      const data = await fs.readFile(path.join(root, file));
      res.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
        ".png": "image/png", ".webmanifest": "application/manifest+json" })[path.extname(file)] });
      res.end(data);
    } catch { res.writeHead(404); res.end(); }
  });
  const relay = createRelayServer({ relayPath: "/ws" });
  const host = "127.0.0.1";
  const port = await listen(site);
  const relayPort = await listen(relay.server);
  const config = {};
  const file = "test.jsonl";
  const cwd = "/project";
  const metadata = { file, cwd, title: "演示会话", backend: "codex", mtime: Date.now() };
  const state = { sessionFile: file, sessionName: metadata.title, backend: "codex", model: { provider: "codex-app-server", id: "test", fastTier: "fast" },
    permissionMode: "workspace-write", planMode: false, isStreaming: false };
  if (acp) {
    metadata.backend = state.backend = "antigravity-acp";
    state.model = { provider: "antigravity-acp", id: "test-acp" };
    state.acpMode = "default";
    state.acpModes = [{ id: "default", name: "默认" }, { id: "plan", name: "只读规划" }];
    delete state.permissionMode;
  }
  const bundle = { cwd, state, messages: [], models: [state.model], thinkingLevels: ["low", "high"] };
  const calls = [];
  const manager = new RemoteControlManager({
    configStore: { read: () => structuredClone(config), update: fn => fn(config) },
    getNavigation: async () => ({ projects: [cwd], sessions: [metadata] }),
    getSnapshot: async () => bundle, mountSession: async () => bundle, getSessionBundle: async () => bundle,
    channelStates: () => [{ file, cwd, active: true }], getPendingUi: () => [], getSessionPendingUi: () => [],
    isActiveSession: target => target === file, sendToRenderer: () => {}, sendCommand: async () => ({ success: true }),
    changeRemoteSetting: async (target, cmd, allowed) => {
      assert.ok(allowed());
      assert.equal(target, file);
      calls.push(cmd);
      if (cmd.type === "set_plan_mode") state.planMode = cmd.enabled;
      if (cmd.type === "set_codex_permission") state.permissionMode = cmd.mode;
      if (cmd.type === "set_acp_mode") state.acpMode = cmd.mode;
      if (cmd.type === "set_fast_mode") state.fastMode = cmd.enabled;
      return { success: true, data: { file } };
    },
  });
  manager.coordinator = {
    shutdown() {},
    async handle(target, project, command, allowed) {
      assert.ok(allowed());
      assert.equal(project, cwd);
      calls.push(command);
      return { tasks: [{ id: "a", name: "reviewer", alert: "配额不足", status: "waiting", kernel: "pi", model: "fixture" }],
        budget: { used: 1, limit: 4 }, models: ["fixture"] };
    },
  };
  let browser;
  try {
    manager.configure({ relayUrl: "ws://" + host + ":" + relayPort + "/ws", webUrl: "http://" + host + ":" + port + "/" });
    const { pairUrl } = await manager.startPairing();
    browser = await chromium.launch({ headless: true, executablePath: findBrowserExecutable() });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.setDefaultTimeout(8000);
    await page.goto(pairUrl);
    await page.locator(".session-row").filter({ hasText: metadata.title }).click();
    await page.locator("#session-menu").waitFor();
    const pick = async text => page.locator(".picker-row").filter({ hasText: text }).first().click();
    const check = async type => {
      for (let n = 0; n < 100 && !calls.find(c => c.type === type); n++) await page.waitForTimeout(50);
      assert.ok(calls.some(c => c.type === type), type);
    };
    const items = acp ? ["开启计划模式", "会话权限", "协作任务与蜂群"] : ["开启计划模式", "会话权限", "开启快速模式", "协作任务与蜂群"];
    for (const item of items) {
      await page.locator("#session-menu").click();
      if (item !== "协作任务与蜂群") await pick("模型、权限与计划");
      if (acp && item === "开启计划模式") {
        assert.equal(await page.locator(".picker-row").filter({ hasText: "快速模式" }).count(), 0);
      }
      await pick(item);
      if (item === "开启计划模式") { await check("set_plan_mode"); assert.ok(state.planMode); }
      if (item === "会话权限") {
        await pick(acp ? "只读规划" : "read-only");
        await check(acp ? "set_acp_mode" : "set_codex_permission");
        assert.equal(acp ? state.acpMode : state.permissionMode, acp ? "plan" : "read-only");
      }
      if (item === "开启快速模式") {
        await check("set_fast_mode");
        assert.ok(state.fastMode);
        assert.equal(calls.at(-1).modelId, state.model.id);
      }
      if (item === "协作任务与蜂群") {
        await pick("reviewer");
        await pick("催办");
        await check("agent_control");
        assert.equal(calls.at(-1).action, "nudge");
        await page.locator("#session-menu").click();
        await pick("协作任务与蜂群");
        await pick("reviewer");
        await pick("换模型并继续");
        await pick("fixture");
        for (let n = 0; n < 100 && !calls.find(c => c.action === "switch-model"); n++) await page.waitForTimeout(50);
        assert.equal(calls.at(-1).action, "switch-model");
        assert.equal(calls.at(-1).model, "fixture");
      }
    }
    assert.deepEqual(errors, []);
    console.log("Mobile relay UI", state.backend, calls.map(cmd => cmd.action || cmd.type));
  } finally {
    await browser?.close();
    manager.stopPairing();
    manager.shutdown();
    site.closeAllConnections();
    site.close();
    relay.server.closeAllConnections();
    relay.server.close();
  }
}
smoke(false).then(() => smoke(true)).catch(error => { console.error(error.message.split("#pair=")[0].slice(0, 500)); process.exitCode = 1; });
