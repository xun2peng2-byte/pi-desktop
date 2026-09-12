"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { BrowserSession } = require("./browser-session");

const BODY_LIMIT = 2 * 1024 * 1024;
function findOnPath(command, env = process.env) {
  try {
    const resolver = process.platform === "win32" ? "where.exe" : "which";
    const output = execFileSync(resolver, [command], { encoding: "utf8", windowsHide: true });
    return output.split(/\r?\n/).map((item) => item.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function browserCandidates(env = process.env) {
  if (env.PI_DESKTOP_BROWSER_EXECUTABLE) return [env.PI_DESKTOP_BROWSER_EXECUTABLE];
  if (process.platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    return roots.flatMap((root) => [
      path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(root, "Chromium", "Application", "chrome.exe"),
    ]);
  }
  if (process.platform === "darwin") return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  return ["google-chrome", "chromium", "chromium-browser"].map((command) => findOnPath(command)).filter(Boolean);
}

function findBrowserExecutable(env = process.env, existsSync = fs.existsSync) {
  for (const candidate of browserCandidates(env)) {
    if (candidate && (candidate.includes(path.sep) ? existsSync(candidate) : candidate)) return candidate;
  }
  return null;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > BODY_LIMIT) reject(new Error("浏览器请求体过大"));
    });
    request.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error("浏览器请求不是有效 JSON")); }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

class BrowserManager {
  constructor({ playwright, env = process.env, fsImpl = fs } = {}) {
    // playwright-core 同步加载约 100ms，且只有真正用浏览器工具时才需要，推迟到首次启动浏览器。
    this.playwright = playwright || null;
    this.env = env;
    this.fs = fsImpl;
    this.browser = null;
    this.sessions = new Map();
    this.server = null;
    this.bridge = null;
    this.token = crypto.randomBytes(24).toString("hex");
  }

  environment() {
    return this.bridge ? {
      PI_DESKTOP_BROWSER_BRIDGE: this.bridge,
      PI_DESKTOP_BROWSER_TOKEN: this.token,
    } : {};
  }

  async ensureBrowser() {
    if (this.browser) return this.browser;
    const executablePath = findBrowserExecutable(this.env, this.fs.existsSync);
    if (!executablePath) throw new Error("未找到 Chrome、Edge 或 Chromium；请安装浏览器，或设置 PI_DESKTOP_BROWSER_EXECUTABLE");
    if (!this.playwright) this.playwright = require("playwright-core");
    this.browser = await this.playwright.chromium.launch({ headless: false, executablePath });
    return this.browser;
  }

  async ensureSession(sessionId, cwd) {
    if (!sessionId) throw new Error("浏览器请求缺少 sessionId");
    let session = this.sessions.get(sessionId);
    if (session) return session;
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({ acceptDownloads: true, viewport: null });
    session = new BrowserSession(context, cwd);
    this.sessions.set(sessionId, session);
    return session;
  }

  async execute(request, signal) {
    const action = String(request.action || "");
    if (action === "close") return this.closeSession(String(request.sessionId || ""));
    const session = await this.ensureSession(String(request.sessionId || ""), String(request.cwd || process.cwd()));
    if (action === "open") return session.open(request.url, signal);
    if (action === "goto") return session.goto(request.url, signal);
    if (action === "snapshot") return session.snapshot(signal);
    if (action === "click") return session.click(request.ref, signal);
    if (action === "fill") return session.fill(request.ref, request.text, signal);
    if (action === "press") return session.press(request.ref, request.key, signal);
    if (action === "hover") return session.hover(request.ref, signal);
    if (action === "screenshot") return session.screenshot(request.cwd, request.path, request.fullPage, signal);
    if (action === "mouse_move" || action === "mouse_click") return session.mouse(action, request, signal);
    if (action === "eval") return session.evaluate(request.expression, signal);
    if (action === "wait") return session.wait(request, signal);
    if (action === "tabs") return { text: JSON.stringify(await session.info(), null, 2) };
    if (action === "select_tab") return session.selectTab(request.tab, signal);
    if (action === "console" || action === "network") return session.diagnostics(action);
    throw new Error(`不支持的浏览器操作：${action}`);
  }

  async closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { text: "浏览器会话已关闭" };
    this.sessions.delete(sessionId);
    await session.close();
    await this.closeBrowserIfIdle();
    return { text: "浏览器会话已关闭" };
  }

  /** 没有会话再用浏览器时连进程一起退出，否则 Playwright 启动的 Chrome 窗口会一直留在桌面。 */
  async closeBrowserIfIdle() {
    if (this.sessions.size || !this.browser) return;
    const browser = this.browser;
    this.browser = null;
    await browser.close();
  }

  async startBridge() {
    if (this.server) return this.bridge;
    this.server = http.createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/tool" || request.headers.authorization !== `Bearer ${this.token}`) {
        sendJson(response, 404, { ok: false, error: "not found" });
        return;
      }
      try {
        const body = await readJson(request);
        const controller = new AbortController();
        request.on("aborted", () => controller.abort());
        response.on("close", () => {
          if (!response.writableEnded) controller.abort();
        });
        const result = await this.execute(body, controller.signal);
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(error && error.message ? error.message : error) });
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.bridge = `http://127.0.0.1:${this.server.address().port}`;
    return this.bridge;
  }

  async close() {
    for (const sessionId of [...this.sessions.keys()]) await this.closeSession(sessionId);
    await this.closeBrowserIfIdle();
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.bridge = null;
  }
}

module.exports = { BODY_LIMIT, BrowserManager, browserCandidates, findBrowserExecutable, readJson };
