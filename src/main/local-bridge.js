"use strict";

// 本机 HTTP 桥（pi 扩展 → 主进程）共用的底座：只听 127.0.0.1、Bearer 令牌校验、
// 按字节限长读取 JSON 请求体、统一 JSON 应答。各桥只保留自己的路由与业务处理。

const crypto = require("node:crypto");
const http = require("node:http");
const { errorText } = require("./error-text");

class BridgeRequestError extends Error {}

/**
 * 读取 JSON 请求体：按 Buffer 收集后一次解码（逐块拼字符串会把跨块的多字节字符解成 U+FFFD），
 * 超限立即断开连接，不再继续缓冲。
 */
function readJsonBody(request, { limit, tooLarge = "请求体过大", invalid = "请求不是有效 JSON" } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (limit && size > limit) {
        fail(new BridgeRequestError(tooLarge));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      if (!size) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks, size).toString("utf8"))); }
      catch { reject(new BridgeRequestError(invalid)); }
    });
    request.on("error", fail);
  });
}

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
  response.end(body);
}

function tokenMatches(header, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(typeof header === "string" ? header : "");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * 一个令牌保护的本机 JSON 服务。
 * handle(body, { route, request, response, signal }) 的返回值作为 200 应答；
 * 抛错时用 errorPayload(error) 组 400 应答（默认 { ok:false, error }）。
 */
class LocalBridge {
  constructor({ routes, handle, limit, messages = {}, errorPayload, envKeys, tokenBytes = 24, requestTimeout } = {}) {
    this.routes = new Set(routes);
    this.handle = handle;
    this.limit = limit;
    this.messages = messages;
    this.errorPayload = errorPayload || ((error) => ({ ok: false, error: errorText(error) }));
    this.envKeys = envKeys;
    this.requestTimeout = requestTimeout;
    this.token = crypto.randomBytes(tokenBytes).toString("hex");
    this.server = null;
    this.url = null;
  }

  environment() {
    if (!this.url || !this.envKeys) return {};
    return { [this.envKeys.url]: this.url, [this.envKeys.token]: this.token };
  }

  async onRequest(request, response) {
    const route = request.method === "POST" && this.routes.has(request.url) && tokenMatches(request.headers.authorization, this.token)
      ? request.url : null;
    if (!route) {
      sendJson(response, 404, { ok: false, error: "not found" });
      return;
    }
    const controller = new AbortController();
    response.on("close", () => { if (!response.writableEnded) controller.abort(); });
    try {
      const body = await readJsonBody(request, { limit: this.limit, ...this.messages });
      const result = await this.handle(body, { route, request, response, signal: controller.signal });
      if (!response.headersSent) sendJson(response, 200, result);
    } catch (error) {
      if (!response.headersSent) sendJson(response, 400, this.errorPayload(error));
    }
  }

  async start() {
    if (this.server) return this.url;
    const server = http.createServer((request, response) => { this.onRequest(request, response); });
    if (this.requestTimeout) server.requestTimeout = this.requestTimeout;
    this.server = server;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = null;
      server.close();
      throw error;
    }
    this.url = `http://127.0.0.1:${server.address().port}`;
    return this.url;
  }

  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.url = null;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { BridgeRequestError, LocalBridge, readJsonBody, sendJson, tokenMatches };
