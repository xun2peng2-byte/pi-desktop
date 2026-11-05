"use strict";

const { MemoryStore } = require("./memory-store");
const { LocalBridge } = require("./local-bridge");

class MemoryService {
  constructor({ mapAgentPath = (value) => value, onChange = () => {}, ...options }) {
    this.store = new MemoryStore(options);
    this.mapAgentPath = mapAgentPath;
    this.onChange = onChange;
    this.localBridge = new LocalBridge({
      routes: ["/memory"],
      limit: 32 * 1024,
      requestTimeout: 10000,
      messages: { tooLarge: "记忆请求过大", invalid: "记忆请求不是有效 JSON" },
      envKeys: { url: "PI_DESKTOP_MEMORY_BRIDGE", token: "PI_DESKTOP_MEMORY_TOKEN" },
      errorPayload: (error) => ({ ok: false, error: error.message }),
      handle: (body) => this.handle(body),
    });
  }

  environment() {
    return this.localBridge.environment();
  }

  handle(body, agent = true) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("记忆请求无效");
    const ctx = { cwd: this.mapAgentPath(body.cwd || ""), sessionFile: this.mapAgentPath(body.sessionFile || "") };
    if (body.action === "context") return { ok: true, ...this.store.context(ctx) };
    if (body.action === "list") {
      const view = this.store.view(ctx);
      if (agent && !view.active) throw new Error("跨会话记忆已关闭或此会话已暂停记忆");
      if (agent) delete view.file;
      return { ok: true, ...view };
    }
    if (body.action === "configure" && !agent) this.store.configure(body.patch, ctx);
    else {
      const result = this.store.mutate(body.action, body, ctx, agent);
      this.onChange();
      return { ok: true, ...result };
    }
    this.onChange();
    return { ok: true, ...this.store.view(ctx) };
  }

  registerIpc(ipcMain) {
    ipcMain.handle("memory:request", (_event, body) => {
      try { return this.handle(body, false); }
      catch (error) { return { ok: false, error: error.message }; }
    });
  }

  startBridge() {
    return this.localBridge.start();
  }

  shutdown() {
    return this.localBridge.close();
  }
}

module.exports = { MemoryService };
