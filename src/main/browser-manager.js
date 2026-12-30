"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { BrowserSession } = require("./browser-session");
const { redactText } = require("./browser-diagnostics");
const { LocalBridge } = require("./local-bridge");

const BODY_LIMIT = 2 * 1024 * 1024;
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
  const dirs = String(env.PATH || "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
  return ["google-chrome", "chromium", "chromium-browser"].flatMap(name => dirs.map(dir => path.join(dir, name)));
}

function findBrowserExecutable(env = process.env, existsSync = fs.existsSync) {
  for (const candidate of browserCandidates(env)) {
    if (candidate && (candidate.includes(path.sep) ? existsSync(candidate) : candidate)) return candidate;
  }
  return null;
}

class BrowserManager {
  constructor({ playwright, env = process.env, fsImpl = fs, headless = () => false } = {}) {
    // playwright-core 同步加载约 100ms，且只有真正用浏览器工具时才需要，推迟到首次启动浏览器。
    this.playwright = playwright || null;
    this.env = env;
    this.fs = fsImpl;
    this.headless = headless;
    // An existing debugging session must survive mode changes. New sessions
    // use a separate process so they can run without a physical display.
    this.browsers = new Map();
    this.launches = new Map();
    this.sessions = new Map();
    this.localBridge = new LocalBridge({
      routes: ["/tool"],
      limit: BODY_LIMIT,
      messages: { tooLarge: "浏览器请求体过大", invalid: "浏览器请求不是有效 JSON" },
      envKeys: { url: "PI_DESKTOP_BROWSER_BRIDGE", token: "PI_DESKTOP_BROWSER_TOKEN" },
      handle: async (body, { signal }) => ({ ok: true, ...(await this.execute(body, signal)) }),
    });
  }

  environment() {
    return this.localBridge.environment();
  }

  async ensureBrowser(headless) {
    const current = this.browsers.get(headless);
    if (current && current.isConnected?.() !== false) return current;
    if (this.launches.has(headless)) return this.launches.get(headless);
    const launch = this.launchBrowser(headless).finally(() => { this.launches.delete(headless); });
    this.launches.set(headless, launch);
    return launch;
  }

  async launchBrowser(headless) {
    let executablePath;
    for (const candidate of browserCandidates(this.env)) {
      if (this.fs.promises ? await this.fs.promises.access(candidate, fs.constants.X_OK).then(() => true, () => false) : this.fs.existsSync(candidate)) {
        executablePath = candidate;
        break;
      }
    }
    if (!executablePath) throw new Error("未找到 Chrome、Edge 或 Chromium；请安装浏览器，或设置 PI_DESKTOP_BROWSER_EXECUTABLE");
    if (!this.playwright) this.playwright = require("playwright-core");
    return this.playwright.chromium.launch({ headless, executablePath }).then((browser) => {
      this.browsers.set(headless, browser);
      const disconnected = () => {
        if (this.browsers.get(headless) === browser) this.browsers.delete(headless);
        for (const [id, session] of this.sessions) {
          if (session.owner === browser) this.sessions.delete(id);
        }
      };
      if (browser.once) browser.once("disconnected", disconnected);
      else browser.on?.("disconnected", disconnected);
      return browser;
    });
  }

  async ensureSession(sessionId, cwd, background = false, sessionFile = "") {
    if (!sessionId) throw new Error("浏览器请求缺少 sessionId");
    let session = this.sessions.get(sessionId);
    if (session) return session;
    const headless = background || !!this.headless(sessionFile);
    const browser = await this.ensureBrowser(headless);
    const context = await browser.newContext({ acceptDownloads: true, viewport: headless ? { width: 1440, height: 900 } : null });
    session = new BrowserSession(context, cwd);
    session.owner = browser;
    this.sessions.set(sessionId, session);
    return session;
  }

  async execute(request, signal) {
    const action = String(request.action || "");
    if (action === "close") return this.closeSession(String(request.sessionId || ""));
    const session = await this.ensureSession(String(request.sessionId || ""), String(request.cwd || process.cwd()), request.background === true, request.sessionFile);
    try {
      return await this.executeSession(session, request, signal);
    } catch (error) {
      let evidence;
      try {
        evidence = session.saveDiagnostics(undefined, { action, message: error.message, stack: error.stack });
      } catch (saveError) {
        throw new AggregateError([error, saveError], redactText(`${error.message}\n诊断快照保存失败：${saveError.message}`));
      }
      throw new Error(`${redactText(error.message)}\n${evidence.text}`, { cause: error });
    }
  }

  async executeSession(session, request, signal) {
    const action = String(request.action || "");
    if (signal?.aborted) throw new Error("浏览器操作已取消");
    const actions = {
      open: () => session.open(request.url, signal),
      goto: () => session.goto(request.url, signal),
      snapshot: () => session.snapshot(signal),
      click: () => session.click(request.ref, signal),
      fill: () => session.fill(request.ref, request.text, signal),
      press: () => session.press(request.ref, request.key, signal),
      hover: () => session.hover(request.ref, signal),
      screenshot: () => session.screenshot(session.cwd, request.path, request.fullPage, signal),
      mouse_move: () => session.mouse(action, request, signal),
      mouse_click: () => session.mouse(action, request, signal),
      eval: () => session.evaluate(request.expression, signal),
      wait: () => session.wait(request, signal),
      tabs: async () => ({ text: JSON.stringify(await session.info(), null, 2) }),
      select_tab: () => session.selectTab(request.tab, signal),
      console: () => session.diagnostics(request),
      network: () => session.diagnostics(request),
      diagnostics: () => session.saveDiagnostics(request.path),
      trace_start: () => session.startTrace(request.path),
      trace_stop: () => session.stopTrace(),
    };
    if (!Object.hasOwn(actions, action)) throw new Error(`不支持的浏览器操作：${action}`);
    return actions[action]();
  }

  async closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { text: "浏览器会话已关闭" };
    this.sessions.delete(sessionId);
    try {
      return await session.close();
    } finally {
      await this.closeBrowserIfIdle();
    }
  }

  /** 没有会话再用浏览器时连进程一起退出，否则 Playwright 启动的 Chrome 窗口会一直留在桌面。 */
  async closeBrowserIfIdle() {
    for (const [mode, browser] of this.browsers) {
      if ([...this.sessions.values()].some(session => session.owner === browser)) continue;
      this.browsers.delete(mode);
      await browser.close();
    }
  }

  startBridge() {
    return this.localBridge.start();
  }

  async close() {
    await Promise.allSettled(this.launches.values());
    for (const sessionId of [...this.sessions.keys()]) await this.closeSession(sessionId);
    await this.closeBrowserIfIdle();
    await this.localBridge.close();
  }
}

module.exports = { BODY_LIMIT, BrowserManager, browserCandidates, findBrowserExecutable };
