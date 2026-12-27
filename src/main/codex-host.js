"use strict";

const { EventEmitter } = require("node:events");

// One local app-server owns native chats and the optional Remote Control
// transport. Per-channel handles only see their own thread's notifications.
// Releasing a tab must neither stop remote work nor disconnect other tabs.
class CodexHost {
  constructor(createServer) {
    this.createServer = createServer;
    this.clients = new Set();
    this.owners = new Map();
    this.server = null;
    this.ready = null;
  }

  async acquire(client) {
    this.clients.add(client);
    if (!this.server) {
      const server = this.createServer();
      this.server = server;
      server.on("exit", info => {
        if (this.server !== server) return;
        this.server = this.ready = null;
        this.owners.clear();
        const clients = [...this.clients];
        this.clients.clear();
        for (const connection of clients) connection.emit("exit", info);
      });
      server.on("notification", (method, params) => {
        if (this.server !== server) return;
        const id = params.threadId || params.thread?.id;
        if (id) {
          this.owners.get(id)?.emit("notification", method, params);
        } else {
          for (const connection of this.clients) {
            if (connection.control) connection.emit("notification", method, params);
          }
        }
      });
      server.on("request", request => {
        if (this.server !== server) return;
        const id = request.params?.threadId;
        const owner = id && this.owners.get(id);
        if (owner) owner.emit("request", request);
        else if (!id) server.unsupported(request.id);
        // Unowned thread approvals belong to the client attached remotely.
      });
      this.ready = server.start().catch(error => {
        if (this.server === server) {
          this.server = this.ready = null;
          server.stop();
        }
        throw error;
      });
    }
    const result = await this.ready;
    if (!this.clients.has(client) || result !== this.server) throw new Error("Codex 连接已关闭。");
    return result;
  }

  bind(client, threadId) {
    if (!threadId || !this.clients.has(client)) return;
    const owner = this.owners.get(threadId);
    if (owner && owner !== client) throw new Error("此 Codex 会话已在另一个频道打开。");
    this.owners.set(threadId, client);
    client.threadId = threadId;
  }

  release(client) {
    if (!this.clients.delete(client)) return;
    if (client.threadId && this.owners.get(client.threadId) === client) {
      this.owners.delete(client.threadId);
      if (this.clients.size) this.server?.request("thread/unsubscribe", { threadId: client.threadId }, 5000).catch(() => {});
    }
    if (!this.clients.size) this.dispose();
  }

  client(control = false) {
    return new CodexConnection(this, control);
  }

  dispose() {
    const server = this.server;
    this.server = this.ready = null;
    this.clients.clear();
    this.owners.clear();
    server?.stop();
  }
}

class CodexConnection extends EventEmitter {
  constructor(host, control) {
    super();
    this.host = host;
    this.control = control;
    this.pending = new Set();
  }
  async start() {
    this.server = await this.host.acquire(this);
    this.agentVersion = this.server.agentVersion;
    return this;
  }
  async request(method, params = {}, timeoutMs) {
    if (!this.server || this.server !== this.host.server) throw new Error("Codex 服务未连接。");
    if (method === "thread/resume") this.host.bind(this, params.threadId);
    const response = this.server.request(method, params, timeoutMs);
    this.pending.add(response);
    try {
      const result = await response;
      if (method === "thread/start") this.host.bind(this, result?.thread?.id);
      return result;
    } finally { this.pending.delete(response); }
  }
  write(message) { this.server.write(message); }
  unsupported(id) { this.server.unsupported(id); }
  stop() { this.host.release(this); }
}

module.exports = { CodexHost };
