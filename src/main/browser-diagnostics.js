"use strict";

const SENSITIVE_KEY = /password|passwd|secret|token|authorization|cookie|api[-_]?key|credential|signature/i;
const REDACTED = "[REDACTED]";

function redactUrl(value) {
  const url = new URL(value);
  if (url.username) url.username = REDACTED;
  if (url.password) url.password = REDACTED;
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_KEY.test(key)) url.searchParams.set(key, REDACTED);
  }
  if (url.hash) url.hash = REDACTED;
  return url.href;
}

function redactText(value) {
  return String(value)
    .replace(/https?:\/\/[^\s<>"']+/g, (url) => URL.canParse(url) ? redactUrl(url) : url)
    .replace(/\b(Bearer|Basic)\s+[a-z\d._~+\/-]+=*/gi, "$1 [REDACTED]")
    .replace(/((?:password|passwd|secret|token|api[-_]?key|authorization|cookie)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&<>"']+)/gi, "$1[REDACTED]");
}

function redactValue(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, SENSITIVE_KEY.test(key) ? REDACTED : redactValue(item),
  ]));
}

function redactBody(text, contentType) {
  if (!contentType.includes("json")) return { body: redactText(text) };
  try {
    return { body: JSON.stringify(redactValue(JSON.parse(text)), null, 2) };
  } catch (error) {
    return { body: redactText(text), bodyParseError: redactText(error.message) };
  }
}

class BrowserDiagnostics {
  constructor() {
    this.logs = [];
    this.requests = new Map();
    this.requestIds = new WeakMap();
    this.sequence = 0;
  }

  log(entry) {
    this.logs.push(redactValue({ timestamp: new Date().toISOString(), ...entry }));
  }

  attachContext(context) {
    // Context events also include a popup's first navigation and service-worker requests.
    context.on("request", (request) => this.startRequest(request, null));
    context.on("response", (response) => this.receiveResponse(response, null));
    context.on("requestfinished", (request) => this.finishRequest(request, { state: "finished", pageId: null }));
    context.on("requestfailed", (request) => this.finishRequest(request, { state: "failed", pageId: null }));
  }

  attach(page, pageId) {
    // Playwright is the sole event source: CDP + Playwright double-counted the same messages.
    page.on("console", (message) => this.log({
      pageId, type: message.type(), text: message.text(), url: redactUrl(page.url()), location: message.location(),
    }));
    page.on("pageerror", (error) => this.log({
      pageId, type: "pageerror", text: error.message, stack: error.stack, url: redactUrl(page.url()),
    }));
    page.on("request", (request) => this.startRequest(request, pageId));
    page.on("response", (response) => this.startRequest(response.request(), pageId));
    page.on("requestfinished", (request) => this.startRequest(request, pageId));
    page.on("requestfailed", (request) => this.startRequest(request, pageId));
  }

  startRequest(request, pageId) {
    const existing = this.requests.get(this.requestIds.get(request));
    if (existing) {
      if (pageId) existing.record = { ...existing.record, pageId };
      return existing;
    }
    const id = `request-${++this.sequence}`;
    this.requestIds.set(request, id);
    this.requests.set(id, {
      request,
      response: null,
      record: {
        id, pageId, timestamp: new Date().toISOString(), url: redactUrl(request.url()),
        method: request.method(), resourceType: request.resourceType(), state: "pending",
        redirectedFrom: this.requestIds.get(request.redirectedFrom()) || null,
      },
    });
    return this.requests.get(id);
  }

  receiveResponse(response, pageId) {
    const entry = this.startRequest(response.request(), pageId);
    entry.response = response;
    entry.record = { ...entry.record, status: response.status(), state: "response" };
  }

  finishRequest(request, { state, pageId }) {
    const entry = this.startRequest(request, pageId);
    const timing = request.timing();
    entry.record = {
      ...entry.record, state, timing,
      durationMs: timing.responseEnd >= 0 ? timing.responseEnd : null,
      ...(state === "failed" ? { error: redactText(request.failure()?.errorText || "unknown") } : {}),
    };
  }

  network() {
    return [...this.requests.values()].map((entry) => ({ ...entry.record }));
  }

  hasErrors() {
    return this.logs.some((entry) => ["error", "pageerror", "browser"].includes(entry.type)) ||
      [...this.requests.values()].some(({ record }) => record.state === "failed" || record.status >= 400);
  }

  async requestDetails(requestId, includeBody = false) {
    const entry = this.requests.get(requestId);
    if (!entry) throw new Error(`网络请求不存在：${requestId}`);
    const result = {
      ...entry.record,
      requestHeaders: redactValue(await entry.request.allHeaders()),
      responseHeaders: entry.response ? redactValue(await entry.response.allHeaders()) : null,
    };
    if (!includeBody) return result;
    if (!entry.response || entry.record.state !== "finished") throw new Error("响应尚未完成或请求已失败，无法读取响应体");
    const contentType = entry.response.headers()["content-type"] || "";
    if (!/json|text\/|javascript|xml|x-www-form-urlencoded/i.test(contentType)) {
      throw new Error(`响应体不是可读取的文本类型：${contentType || "未提供 Content-Type"}`);
    }
    return { ...result, ...redactBody(await entry.response.text(), contentType) };
  }
}

module.exports = { BrowserDiagnostics, redactText, redactUrl, redactValue };
