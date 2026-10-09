"use strict";

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { MemoryStore } = require("./memory-store");

class MemoryService {
  constructor({ mapAgentPath = (value) => value, onChange = () => {}, ...options }) {
    this.store = new MemoryStore(options);
    this.mapAgentPath = mapAgentPath;
    this.onChange = onChange;
    this.token = randomBytes(24).toString("hex");
    this.server = null;
    this.url = "";
  }

  environment() {
    return this.url ? { PI_DESKTOP_MEMORY_BRIDGE: this.url, PI_DESKTOP_MEMORY_TOKEN: this.token } : {};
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

  async startBridge() {
    if (this.server) return this.url;
    this.server = http.createServer(async (request, response) => {
      const reply = (status, payload) => { response.writeHead(status, { "content-type": "application/json; charset=utf-8" }); response.end(JSON.stringify(payload)); };
      if (request.method !== "POST" || request.url !== "/memory" || request.headers.authorization !== `Bearer ${this.token}`) { reply(404, { ok: false }); return; }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 32 * 1024) throw new Error("记忆请求过大");
          chunks.push(chunk);
        }
        reply(200, this.handle(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch (error) { reply(400, { ok: false, error: error.message }); }
    });
    this.server.requestTimeout = 10000;
    await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve); });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this.url;
  }

  async shutdown() {
    if (!this.server) return;
    const server = this.server;
    this.server = null; this.url = "";
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { MemoryService };
