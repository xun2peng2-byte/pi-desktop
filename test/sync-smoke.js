// 用独立用户目录启动两台隐藏 Electron 客户端，验证系统密钥、真实重启和账号隔离。
/* global window, document */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");
const { benchmarkEnvironment, devRuntime } = require("../tools/perf-smoke");
const { startSyncServer } = require("./helpers/sync-server");

const TIMEOUT_MS = 20_000;
const AUTO_QUIT_MS = 55_000;
const POLL_MS = 100;
const CONFIRM = "#app-modal-overlay .modal-buttons button:last-child";
const SESSION = "跨设备测试记录";

/** 在隔离的原始工作区放入测试聊天、内置主题和一个仅本机的浏览器标记。 */
function seed(dir, profile) {
  const message = { role: "user", content: SESSION, timestamp: Date.now() };
  const timestamp = new Date().toISOString();
  const lines = [
    { type: "session", id: randomUUID(), timestamp, cwd: dir, version: 3 },
    { type: "message", id: randomUUID(), parentId: null, message, timestamp },
  ];
  const chat = path.join(dir, "agent", "sessions", "example.jsonl");
  fs.writeFileSync(chat, lines.map(row => JSON.stringify(row) + "\n").join(""));
  fs.writeFileSync(path.join(profile, "pi-desktop-config.json"), JSON.stringify({
    appearance: { version: 1, activeTheme: "forest" }, pinned: [chat], chatKernelMode: "pi",
  }));
}

/** 等待重启后的新调试端口出现，返回已完成首屏初始化的窗口。 */
async function attach(client) {
  const deadline = Date.now() + TIMEOUT_MS;
  // DevToolsActivePort 跟随 Chromium 的 sessionData，登录后已在账号子目录中。
  const { browser: partition } = require("../src/main/sync/profile").selectProfile(client.profile);
  const file = path.join(partition || client.profile, "DevToolsActivePort");
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error("没有启动新客户端 " + client.profile);
    await delay(POLL_MS);
  }
  const port = Number(fs.readFileSync(file, "utf8").split("\n")[0]);
  fs.unlinkSync(file);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const context = browser.contexts()[0];
  const page = context.pages()[0] || await context.waitForEvent("page", { timeout: TIMEOUT_MS });
  page.setDefaultTimeout(TIMEOUT_MS);
  page.on("pageerror", error => console.error("渲染错误", error.message));
  await page.waitForFunction(() => !!window.piDesktop && document.querySelector("#btn-general-settings") !== null);
  await page.locator("#btn-general-settings").click();
  await page.locator("#general-tab-sync").click();
  await page.locator("#sync-controls").waitFor();
  return { ...client, page, browser };
}

/** 启动带测试会话目录的独立客户端，验证本机回环同步。 */
async function launch(info, name) {
  const dir = path.join(info.dir, name);
  const profile = path.join(dir, "udd");
  fs.mkdirSync(profile, { recursive: true });
  const env = benchmarkEnvironment(dir, "", AUTO_QUIT_MS);
  // macOS 安全存储需要当前用户的登录钥匙串。Pi、Codex、会话和 Electron 仍各自使用临时路径。
  if (process.platform === "darwin") env.HOME = process.env.HOME;
  // 内核子进程退出时写编译缓存会和测试临时目录清理竞争。
  env.NODE_DISABLE_COMPILE_CACHE = "1";
  if (name === "first") seed(dir, profile);
  const runtime = process.argv[2] ? { command: process.argv[2], args: [] } : devRuntime();
  const child = spawn(runtime.command, [...runtime.args, "--remote-debugging-port=0", "--user-data-dir=" + profile], {
    cwd: path.resolve(__dirname, ".."), env, stdio: ["ignore", "ignore", "inherit"],
  });
  console.log("启动隔离客户端", child.pid, profile);
  return attach({ profile });
}

/** 提交登录表单，验证确认后经过实际的进程重启。 */
async function login(client, info, code) {
  const { page } = client;
  await page.evaluate(() => localStorage.setItem("sync-test-marker", "local"));
  if (code) {
    await page.locator("#sync-auth [data-mode=key]").click();
    await page.locator("#sync-key").fill(code);
  } else {
    await page.locator("#sync-server").fill(info.server);
    await page.locator("#sync-username").fill(info.username);
    await page.locator("#sync-password").fill(info.password);
    await page.locator("#sync-device").fill("Mac A");
  }
  await page.locator("#sync-submit").click();
  await page.locator(CONFIRM).click();
  await Promise.race([page.waitForEvent("close"), page.locator("#sync-error").waitFor().then(async () => {
    throw new Error(await page.locator("#sync-error").innerText());
  })]);
  const next = await attach(client);
  assert.equal(await next.page.locator("#sync-username-label").innerText(), info.username);
  assert.equal(await next.page.evaluate(() => localStorage.getItem("sync-test-marker")), null);
  await next.page.waitForFunction(async () => (await window.piDesktop.syncStatus()).lastSync);
  return next;
}

/** 导入后生成第二台设备的连接码，验证发码和列表更新。 */
async function prepareFirst(client, info) {
  const { page } = client;
  assert.equal((await page.evaluate(() => window.piDesktop.listSessions())).sessions.length, 0);
  await page.locator("#sync-import").click();
  await page.locator(CONFIRM).click();
  await page.locator("#sync-notice").filter({ hasText: "导入 1 个会话" }).waitFor();
  await page.locator("#sync-verify").fill(info.password);
  await page.locator("#sync-new-device").fill("Mac B");
  await page.locator("#sync-create-key").click();
  await page.locator("#sync-code").waitFor();
  const code = await page.locator("#sync-code").inputValue();
  await page.locator("#sync-dismiss").click();
  assert.ok(code.startsWith(info.server + "#pi_"));
  assert.equal(await page.locator("#sync-device-list li").count(), 2);
  return code;
}

/** 在第二端验证真实列表和主题，再从第一台电脑撤销其授权。 */
async function verifyDevices(info, first, second) {
  const result = await second.page.evaluate(() => window.piDesktop.listSessions());
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].title, SESSION);
  assert.equal(result.pinned[0], result.sessions[0].file);
  const history = await second.page.evaluate(file => window.piDesktop.loadInitialHistory(file), result.pinned[0]);
  assert.equal(history.ok, true, history.error);
  assert.ok(JSON.stringify(history.page).includes(SESSION));
  // 等待启动时的 connectTo 完成，直接调用切换 IPC 不会像侧栏那样自动排队。
  await second.page.locator("#conn-dot.connected").waitFor({ state: "attached" });
  const opened = await second.page.evaluate(file => window.piDesktop.switchSession(file), result.pinned[0]);
  assert.equal(opened.ok, true, opened.error);
  assert.equal(opened.data.state.sessionFile, result.pinned[0]);
  assert.equal((await second.page.evaluate(() => window.piDesktop.getAppearance())).appearance.activeTheme, "forest");
  await first.page.locator("#sync-verify").fill(info.password);
  await first.page.getByRole("button", { name: "撤销 Mac B" }).click();
  await first.page.locator(CONFIRM).click();
  await first.page.waitForFunction(() => document.querySelectorAll("#sync-device-list li").length === 1);
  await second.page.locator("#sync-run").click();
  await second.page.locator("#sync-error").filter({ hasText: "已撤销" }).waitFor();
}

/** 注销后必须重新回到登录前的标签空间和原始会话目录。 */
async function logout(first) {
  await first.page.locator("#sync-logout").click();
  await first.page.locator(CONFIRM).click();
  await first.page.waitForEvent("close");
  const local = await attach(first);
  assert.equal(await local.page.evaluate(() => localStorage.getItem("sync-test-marker")), "local");
  const result = await local.page.evaluate(() => window.piDesktop.listSessions());
  assert.equal(path.basename(result.sessions[0].file), "example.jsonl");
  return local;
}

/** 使用浏览器调试协议结束隔离的 Electron 实例，退出后清理临时服务器和数据库。 */
async function closeClient(client) {
  if (!client?.browser.isConnected()) return;
  const session = await client.browser.newBrowserCDPSession();
  // Electron 可能在返回 CDP 命令响应前退出，等待连接关闭事件确认退出。
  const closed = new Promise(resolve => client.browser.once("disconnected", resolve));
  await Promise.race([closed, session.send("Browser.close")]);
  await closed;
}

/** 独立执行完整桌面流程；任意断言失败都保留非零退出状态。 */
async function main() {
  const info = await startSyncServer();
  let first, second;
  try {
    first = await launch(info, "first");
    first = await login(first, info);
    const code = await prepareFirst(first, info);
    second = await launch(info, "second");
    second = await login(second, info, code);
    await verifyDevices(info, first, second);
    first = await logout(first);
    console.log("双端登录、重启、导入、密钥、撤销和退出验证通过");
  } finally {
    await Promise.all([closeClient(first), closeClient(second)]).finally(info.close);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
