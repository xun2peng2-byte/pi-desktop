"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { generateImage } = require("./image-generation");

const BODY_LIMIT = 128 * 1024;

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > BODY_LIMIT) reject(new Error("生图请求体过大"));
    });
    request.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error("生图请求不是有效 JSON")); }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

class ImageGenerationBridge {
  constructor({ readModelsConfig, fetch, loadModelRuntime, env = process.env } = {}) {
    this.readModelsConfig = readModelsConfig || (() => ({ providers: {}, imageModel: null }));
    this.fetch = fetch || global.fetch;
    this.env = env;
    this.loadModelRuntime = loadModelRuntime;
    this.server = null;
    this.bridge = null;
    this.token = crypto.randomBytes(24).toString("hex");
  }

  environment() {
    return this.bridge ? {
      PI_DESKTOP_IMAGE_BRIDGE: this.bridge,
      PI_DESKTOP_IMAGE_TOKEN: this.token,
    } : {};
  }

  async startBridge() {
    if (this.server) return this.bridge;
    this.server = http.createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/generate" || request.headers.authorization !== `Bearer ${this.token}`) {
        sendJson(response, 404, { ok: false, error: "not found" });
        return;
      }
      try {
        const body = await readJson(request);
        const config = this.readModelsConfig();
        const result = await generateImage(body.prompt, {
          ...body,
          providers: config.providers,
          imageModel: config.imageModel,
          fetch: this.fetch,
          env: this.env,
          loadModelRuntime: this.loadModelRuntime,
        });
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

  async shutdown() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.bridge = null;
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { BODY_LIMIT, ImageGenerationBridge, readJson };
