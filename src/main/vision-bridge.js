"use strict";

// ---------------------------------------------------------------------------
// 识图代理（agent bridge）：给 pi 进程的 describe_image 工具提供 HTTP 服务。
// 工具收到图片路径后转发到这里，主进程读文件 → 调用户配置的识图模型
// （vision-describe.js）→ 返回文字描述。模式同 ssh/db agent bridge。
// ---------------------------------------------------------------------------

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const { describeImages } = require("./vision-describe");

const IMAGE_MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif",
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 过大图片拒绝（约 7.5MB base64 上限的 2 倍）

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        reject(new Error("请求体过大"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    request.on("error", reject);
  });
}

class VisionBridge {
  constructor({ readModelsConfig, fetch } = {}) {
    this.readModelsConfig = readModelsConfig || (() => ({ providers: {}, visionModel: null }));
    this.fetch = fetch || global.fetch;
    this.server = null;
    this.bridge = null;
    this.token = crypto.randomBytes(24).toString("hex");
  }

  environment() {
    return this.bridge
      ? { PI_DESKTOP_VISION_BRIDGE: this.bridge, PI_DESKTOP_VISION_TOKEN: this.token }
      : {};
  }

  /** 读图片文件（限大小与图片扩展名）→ 返回 { data, mimeType } */
  loadImage(filePath) {
    const ext = path.extname(String(filePath || "")).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) throw new Error(`不支持的文件类型：${ext || "未知"}（仅支持 png/jpg/gif/webp/bmp/avif）`);
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("目标不是文件");
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`);
    }
    if (stat.size === 0) throw new Error("图片文件为空");
    return { data: fs.readFileSync(filePath).toString("base64"), mimeType };
  }

  async startBridge() {
    if (this.server) return this.bridge;
    this.server = http.createServer(async (request, response) => {
      const expected = `Bearer ${this.token}`;
      if (request.method !== "POST" || request.url !== "/describe" || request.headers.authorization !== expected) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error: "not found" }));
        return;
      }
      try {
        const body = await readJson(request);
        if (!body.path || typeof body.path !== "string") {
          throw new Error("缺少图片路径参数 path");
        }
        const image = this.loadImage(body.path);
        const config = this.readModelsConfig();
        const described = await describeImages(String(body.question || ""), [image], {
          providers: config.providers,
          visionModel: config.visionModel,
          fetch: this.fetch,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        });
        if (!described.ok) throw new Error(described.error);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          ok: true,
          description: described.description,
          modelId: described.modelId,
          providerId: described.providerId,
          bytes: image.data.length,
        }));
      } catch (error) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({
          ok: false,
          error: String(error && error.message ? error.message : error),
        }));
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    this.bridge = `http://127.0.0.1:${address.port}`;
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

module.exports = { VisionBridge, IMAGE_MIME_BY_EXT, MAX_IMAGE_BYTES, readJson };
