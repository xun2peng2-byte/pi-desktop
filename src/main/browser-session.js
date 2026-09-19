"use strict";

const { BrowserDiagnostics, redactValue, redactUrl } = require("./browser-diagnostics");
const { resolveArtifactPath, saveJson, diagnosticResult } = require("./browser-artifacts");

const DEFAULT_TIMEOUT_MS = 15000;
const REF_ATTRIBUTE = "data-pi-desktop-ref";
const REF_PATTERN = /^e\d+$/;

function checkAbort(signal) {
  if (signal && signal.aborted) throw new Error("浏览器操作已取消");
}

function snapshotScript() {
  return ({ attribute, refPattern }) => {
    const selectors = [
      "a", "button", "input", "textarea", "select", "option", "summary",
      "[role]", "h1", "h2", "h3", "h4",
    ];
    const nodes = [];
    const used = new Set();
    let next = 1;
    for (const element of globalThis.document.querySelectorAll(selectors.join(","))) {
      const style = globalThis.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || rect.width <= 0 || rect.height <= 0) continue;
      let ref = element.getAttribute(attribute);
      if (!ref || !new RegExp(refPattern).test(ref)) {
        do ref = `e${next++}`; while (used.has(ref));
        element.setAttribute(attribute, ref);
      }
      if (used.has(ref)) {
        do ref = `e${next++}`; while (used.has(ref));
        element.setAttribute(attribute, ref);
      }
      used.add(ref);
      const tag = element.tagName.toLowerCase();
      const role = element.getAttribute("role") || ({
        a: "link", button: "button", input: "textbox", textarea: "textbox",
        select: "combobox", option: "option", summary: "button",
        h1: "heading", h2: "heading", h3: "heading", h4: "heading",
      }[tag] || tag);
      const name = element.getAttribute("aria-label") || element.getAttribute("title") ||
        element.getAttribute("placeholder") || element.innerText || element.value || "";
      const value = ["input", "textarea", "select"].includes(tag) ? String(element.value || "") : "";
      nodes.push({ ref, role, name: String(name).replace(/\s+/g, " ").trim(), value });
    }
    return nodes;
  };
}

function formatSnapshot(pageInfo, nodes) {
  const lines = [
    `URL: ${pageInfo.url}`,
    `Title: ${pageInfo.title || ""}`,
    `Viewport: ${pageInfo.viewport.width}x${pageInfo.viewport.height}`,
  ];
  for (const node of nodes) {
    const name = node.name ? ` "${node.name.slice(0, 240)}"` : "";
    const value = node.value ? ` value="${node.value.slice(0, 120)}"` : "";
    lines.push(`- ${node.role}${name}${value} [ref=${node.ref}]`);
  }
  return lines.join("\n");
}

class BrowserSession {
  constructor(context, cwd) {
    this.context = context;
    this.cwd = cwd;
    this.pages = new Map();
    this.pageEntries = new WeakMap();
    this.evidence = new BrowserDiagnostics();
    this.tracePath = null;
    this.pageSeq = 0;
    this.currentId = null;
    if (typeof context.on === "function") {
      this.evidence.attachContext(context);
      context.on("page", (page) => {
        this.attachPage(page).then((entry) => { this.currentId = entry.id; }).catch((error) => {
          this.evidence.log({ type: "browser", text: String(error), stack: error.stack });
        });
      });
    }
  }

  async attachPage(page) {
    const existing = this.pageEntries.get(page);
    if (existing) return existing;
    const id = `page-${++this.pageSeq}`;
    const entry = { id, page };
    this.pageEntries.set(page, entry);
    this.pages.set(id, page);
    if (!this.currentId) this.currentId = id;
    page.on("close", () => {
      this.pages.delete(id);
      this.pageEntries.delete(page);
      if (this.currentId === id) this.currentId = [...this.pages.keys()].at(-1) || null;
    });
    this.evidence.attach(page, id);
    page.on("framenavigated", () => page.evaluate((attribute) => {
      for (const element of globalThis.document.querySelectorAll(`[${attribute}]`)) element.removeAttribute(attribute);
    }, REF_ATTRIBUTE).catch(() => {}));
    return { id, page };
  }

  currentPage() {
    if (this.currentId && this.pages.has(this.currentId)) {
      return { id: this.currentId, page: this.pages.get(this.currentId) };
    }
    const last = [...this.pages.entries()].at(-1);
    if (!last) throw new Error("尚未打开浏览器页面");
    this.currentId = last[0];
    return { id: last[0], page: last[1] };
  }

  async open(url, signal) {
    checkAbort(signal);
    const page = await this.context.newPage();
    const entry = await this.attachPage(page);
    this.currentId = entry.id;
    if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
    return this.pageInfo(entry);
  }

  async goto(url, signal) {
    if (!url) throw new Error("browser_goto 缺少 url");
    checkAbort(signal);
    const entry = this.currentPage();
    await entry.page.goto(url, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
    return this.pageInfo(entry);
  }

  async pageInfo(entry) {
    const { page } = entry;
    return {
      id: entry.id,
      url: page.url(),
      title: await page.title(),
      viewport: page.viewportSize() || { width: 0, height: 0 },
    };
  }

  async snapshot(signal) {
    checkAbort(signal);
    const entry = this.currentPage();
    const nodes = await entry.page.evaluate(snapshotScript(), { attribute: REF_ATTRIBUTE, refPattern: REF_PATTERN.source });
    return { text: formatSnapshot(await this.pageInfo(entry), nodes), page: entry.id, elements: nodes.length };
  }

  async locator(ref, signal) {
    if (!REF_PATTERN.test(String(ref || ""))) throw new Error("浏览器元素 ref 无效，请先调用 browser snapshot");
    checkAbort(signal);
    const entry = this.currentPage();
    const locator = entry.page.locator(`[${REF_ATTRIBUTE}="${ref}"]`).first();
    if (await locator.count() === 0) throw new Error(`浏览器元素已失效：${ref}，请重新调用 browser snapshot`);
    return { entry, locator };
  }

  async click(ref, signal) {
    const { locator } = await this.locator(ref, signal);
    await locator.click({ timeout: DEFAULT_TIMEOUT_MS });
    return { text: `已点击 ${ref}` };
  }

  async fill(ref, text, signal) {
    if (text == null) throw new Error("browser_fill 缺少 text");
    const { locator } = await this.locator(ref, signal);
    await locator.fill(String(text), { timeout: DEFAULT_TIMEOUT_MS });
    return { text: `已填写 ${ref}` };
  }

  async press(ref, key, signal) {
    if (!key) throw new Error("browser_press 缺少 key");
    const target = ref ? (await this.locator(ref, signal)).locator : this.currentPage().page;
    if (typeof target.press === "function") await target.press(key, { timeout: DEFAULT_TIMEOUT_MS });
    else await target.keyboard.press(key);
    return { text: `已按键 ${key}` };
  }

  async hover(ref, signal) {
    const { locator } = await this.locator(ref, signal);
    await locator.hover({ timeout: DEFAULT_TIMEOUT_MS });
    return { text: `已悬停 ${ref}` };
  }

  async screenshot(cwd, requestedPath, fullPage, signal) {
    checkAbort(signal);
    const entry = this.currentPage();
    const filePath = resolveArtifactPath(cwd, requestedPath, ".png");
    const buffer = await entry.page.screenshot({ path: filePath, fullPage: fullPage === true, type: "png" });
    return { text: `截图已保存：${filePath}`, path: filePath, data: buffer.toString("base64"), mimeType: "image/png" };
  }

  async mouse(action, params, signal) {
    checkAbort(signal);
    const page = this.currentPage().page;
    const x = Number(params.x);
    const y = Number(params.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${action} 需要有效的 x/y`);
    if (action === "mouse_move") await page.mouse.move(x, y);
    else await page.mouse.click(x, y, { button: params.button || "left", clickCount: params.clickCount || 1 });
    return { text: `${action}(${x}, ${y}) 完成` };
  }

  async evaluate(expression, signal) {
    if (!expression) throw new Error("browser_eval 缺少 expression");
    checkAbort(signal);
    const value = await this.currentPage().page.evaluate(expression);
    return { text: typeof value === "string" ? value : JSON.stringify(value, null, 2) };
  }

  async wait(params, signal) {
    checkAbort(signal);
    const page = this.currentPage().page;
    if (params.ms != null) await page.waitForTimeout(Number(params.ms));
    else if (params.ref) await (await this.locator(params.ref, signal)).locator.waitFor({ state: "visible", timeout: DEFAULT_TIMEOUT_MS });
    else throw new Error("browser_wait 需要 ms 或 ref");
    return { text: "等待完成" };
  }

  async selectTab(tab, signal) {
    checkAbort(signal);
    const index = Number(tab);
    const entry = Number.isInteger(index) ? [...this.pages.entries()][index] : null;
    if (!entry) throw new Error(`浏览器标签不存在：${tab}`);
    this.currentId = entry[0];
    return this.pageInfo({ id: entry[0], page: entry[1] });
  }

  info() {
    return Promise.all([...this.pages.entries()].map(async ([id, page]) => ({ id, url: page.url(), title: await page.title() })));
  }

  async diagnostics(params) {
    if (params.includeBody && !params.requestId) throw new Error("includeBody 需要 requestId");
    const value = params.action === "console" ? this.evidence.logs : params.requestId
      ? await this.evidence.requestDetails(params.requestId, params.includeBody) : this.evidence.network();
    return diagnosticResult(this.cwd, value);
  }

  saveDiagnostics(requestedPath, failure) {
    const value = {
      timestamp: new Date().toISOString(),
      pages: [...this.pages.entries()].map(([id, page]) => ({ id, url: redactUrl(page.url()) })),
      console: this.evidence.logs, network: this.evidence.network(),
      ...(failure ? { failure: redactValue(failure) } : {}),
    };
    const target = saveJson(this.cwd, value, requestedPath);
    return { text: `诊断快照已保存：${target}`, path: target };
  }

  async startTrace(requestedPath) {
    if (this.tracePath) throw new Error("Trace 已在录制中，请先 trace_stop");
    const target = resolveArtifactPath(this.cwd, requestedPath, ".zip");
    this.tracePath = target;
    try {
      await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    } catch (error) {
      this.tracePath = null;
      throw error;
    }
    return { text: `Trace 已开始，停止或关闭会话时保存至：${target}。包含未脱敏页面及网络数据，请勿公开上传。` };
  }

  async stopTrace() {
    if (!this.tracePath) throw new Error("尚未开始 Trace 录制");
    const target = resolveArtifactPath(this.cwd, this.tracePath, ".zip");
    await this.context.tracing.stop({ path: target });
    this.tracePath = null;
    return { text: `Trace 已保存：${target}`, path: target };
  }

  async close() {
    const artifacts = [];
    const errors = [];
    const steps = [
      () => { if (this.evidence.hasErrors()) artifacts.push(this.saveDiagnostics()); },
      async () => { if (this.tracePath) artifacts.push(await this.stopTrace()); },
      () => this.context.close(),
    ];
    for (const step of steps) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, [
      ...errors.map((error) => error.message), ...artifacts.map((item) => item.text),
    ].join("\n"));
    return { text: ["浏览器会话已关闭", ...artifacts.map((item) => item.text)].join("\n"), artifacts };
  }
}

module.exports = { BrowserSession, DEFAULT_TIMEOUT_MS, REF_ATTRIBUTE, formatSnapshot, resolveArtifactPath };
