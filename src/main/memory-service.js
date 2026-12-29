"use strict";

const { MemoryStore } = require("./memory-store");
const { LocalBridge } = require("./local-bridge");

class MemoryService {
  constructor({ mapAgentPath = (value) => value, onChange = () => {}, ...options }) {
    this.store = new MemoryStore(options);
    this.recall = new (require("./memory-recall").MemoryRecall)(options.listSessions);
    this.mapAgentPath = mapAgentPath;
    this.onChange = onChange;
    this.mutations = Promise.resolve();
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
    const operation = this.mutations.then(() => this.execute(body, agent));
    if (!["list", "context", "search"].includes(body?.action)) this.mutations = operation.catch(() => {});
    return operation;
  }

  async execute(body, agent) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("记忆请求无效");
    const ctx = { cwd: this.mapAgentPath(body.cwd || ""), sessionFile: this.mapAgentPath(body.sessionFile || "") };
    if (body.action === "context" || body.action === "search") {
      return this.store.context({ ...ctx, requireMatch: body.action === "search", query: typeof body.query === "string" ? body.query.slice(0, 4096) : "" }, this.recall)
        .then(result => ({ ok: true, ...result }));
    }
    if (body.action === "list") {
      const view = await this.store.view(ctx);
      if (agent && !view.active) throw new Error("跨会话记忆已关闭或此会话已暂停记忆");
      if (agent) delete view.file;
      return { ok: true, ...view };
    }
    this.recall.stop();
    if (body.action === "configure" && !agent) await this.store.configure(body.patch, ctx);
    else {
      const result = await this.store.mutate(body.action, body, ctx, agent);
      this.onChange();
      return { ok: true, ...result };
    }
    this.onChange();
    return { ok: true, ...await this.store.view(ctx) };
  }

  registerIpc(ipcMain) {
    ipcMain.handle("memory:request", async (_event, body) => {
      try { return await this.handle(body, false); }
      catch (error) { return { ok: false, error: error.message }; }
    });
  }

  startBridge() {
    return this.localBridge.start();
  }

  shutdown() {
    return Promise.all([this.mutations, this.recall.stop(), this.localBridge.close()]);
  }
}

module.exports = { MemoryService };
