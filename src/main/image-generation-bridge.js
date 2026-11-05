"use strict";

const { generateImage } = require("./image-generation");
const { LocalBridge } = require("./local-bridge");

const BODY_LIMIT = 128 * 1024;

class ImageGenerationBridge {
  constructor({ readModelsConfig, fetch, loadModelRuntime, env = process.env } = {}) {
    this.readModelsConfig = readModelsConfig || (() => ({ providers: {}, imageModel: null }));
    this.fetch = fetch || global.fetch;
    this.env = env;
    this.loadModelRuntime = loadModelRuntime;
    this.localBridge = new LocalBridge({
      routes: ["/generate"],
      limit: BODY_LIMIT,
      messages: { tooLarge: "生图请求体过大", invalid: "生图请求不是有效 JSON" },
      envKeys: { url: "PI_DESKTOP_IMAGE_BRIDGE", token: "PI_DESKTOP_IMAGE_TOKEN" },
      handle: (body) => this.generate(body),
    });
  }

  environment() {
    return this.localBridge.environment();
  }

  async generate(body) {
    const config = this.readModelsConfig();
    const result = await generateImage(body.prompt, {
      ...body,
      providers: config.providers,
      imageModel: config.imageModel,
      fetch: this.fetch,
      env: this.env,
      loadModelRuntime: this.loadModelRuntime,
    });
    return { ok: true, ...result };
  }

  startBridge() {
    return this.localBridge.start();
  }

  shutdown() {
    return this.localBridge.close();
  }
}

module.exports = { BODY_LIMIT, ImageGenerationBridge };
