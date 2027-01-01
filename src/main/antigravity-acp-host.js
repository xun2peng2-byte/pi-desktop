// AntigravityAcpHost: maintains one persistent `agy acp` child process shared
// across ACP chat channels, workers, and status probes, multiplexing JSON-RPC
// session/update notifications and server-initiated requests by sessionId.
"use strict";

const { spawn } = require("child_process");
const EventEmitter = require("events");
const os = require("os");
const { StringDecoder } = require("string_decoder");
const { errorText } = require("./error-text");

const ACP_PROTOCOL_VERSION = 1;
const ACP_STOPPED_CODE = "ACP_STOPPED";
const DEFAULT_INIT_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_GRACE_MS = 5 * 60 * 1000;
const REPLAY_SKIP_UPDATE_RE = /"sessionUpdate"\s*:\s*"(?:agent_message_chunk|agent_thought_chunk|user_message_chunk|tool_call|tool_call_update)"/;

function extractLineSessionId(line) {
  const keyIdx = line.indexOf('"sessionId"');
  if (keyIdx === -1) return null;
  const colonIdx = line.indexOf(":", keyIdx + 11);
  if (colonIdx === -1) return null;
  const openQuote = line.indexOf('"', colonIdx + 1);
  if (openQuote === -1) return null;
  const closeQuote = line.indexOf('"', openQuote + 1);
  if (closeQuote === -1) return null;
  return line.slice(openQuote + 1, closeQuote);
}

function isDiscardableReplayLine(line, replayingSessions) {
  if (!replayingSessions || replayingSessions.size === 0) return false;
  if (!line.includes('"session/update"')) return false;
  if (!REPLAY_SKIP_UPDATE_RE.test(line)) return false;
  const sid = extractLineSessionId(line);
  return !!(sid && replayingSessions.has(sid));
}

function createStoppedError(message = "Antigravity ACP 进程已停止") {
  const error = new Error(message);
  error.code = ACP_STOPPED_CODE;
  error.cancelled = true;
  return error;
}

function quoteWinCmdArg(value) {
  const text = String(value);
  return /^[\w\-.:/\\@=]+$/.test(text) ? text : `"${text.replace(/"/g, '""')}"`;
}

function spawnAgyProcess(spawnFn, binaryPath, args, options, platform = process.platform) {
  if (platform === "win32" && typeof binaryPath === "string" && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    const commandLine = `"${[binaryPath, ...(args || [])].map(quoteWinCmdArg).join(" ")}"`;
    return spawnFn("cmd.exe", ["/d", "/s", "/c", commandLine], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawnFn(binaryPath, args, options);
}

class AntigravityAcpServer extends EventEmitter {
  constructor({
    binaryPath,
    cwd = os.tmpdir(),
    env = process.env,
    spawnFn = spawn,
    clientVersion = "1.0.0",
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    useBudget = true,
  } = {}) {
    super();
    this.binaryPath = binaryPath;
    this.cwd = cwd;
    this.env = env;
    this.spawnFn = spawnFn;
    this.clientVersion = clientVersion;
    this.initTimeoutMs = initTimeoutMs;
    this.useBudget = useBudget;

    this.proc = null;
    this.stopped = false;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.stderrTail = [];
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.authMethods = [];
    this.startPromise = null;
    this.replayingSessions = new Set();
  }

  get running() {
    return !!this.proc && !this.stopped;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._launch().catch((error) => {
      this.stop();
      throw error;
    });
    return this.startPromise;
  }

  async _launch() {
    if (!this.binaryPath) {
      throw new Error("未找到 Google Antigravity CLI（agy），请先安装官方 Antigravity CLI 后重试。");
    }
    const mergedEnv = { ...process.env, ...(this.env || {}) };
    const doSpawn = () => spawnAgyProcess(this.spawnFn, this.binaryPath, ["acp"], {
      cwd: this.cwd || os.tmpdir(),
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const proc = this.useBudget
      ? require("./agent-budget").agentBudget.spawn("antigravity", doSpawn)
      : doSpawn();
    this.proc = proc;
    proc.stdin?.on?.("error", () => {});

    const decoder = new StringDecoder("utf8");
    const pendingParts = [];

    proc.stdout?.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = decoder.write(chunk);
      let start = 0;
      let idx;
      while ((idx = text.indexOf("\n", start)) !== -1) {
        const segment = text.slice(start, idx);
        let line;
        if (pendingParts.length) {
          pendingParts.push(segment);
          line = pendingParts.join("");
          pendingParts.length = 0;
        } else {
          line = segment;
        }
        start = idx + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        if (isDiscardableReplayLine(line, this.replayingSessions)) continue;
        let msg;
        try { msg = JSON.parse(line); }
        catch { continue; }
        this._dispatch(msg);
      }
      if (start < text.length) pendingParts.push(text.slice(start));
    });

    proc.stderr?.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = chunk.toString();
      this.stderrTail.push(text);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      this.emit("stderr", text);
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      this.emit("spawn_error", err);
      this._rejectAll(err);
    });

    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      const stderr = this.stderrTail.join("");
      const intentional = this.stopped;
      this.proc = null;
      this._rejectAll(intentional
        ? createStoppedError()
        : new Error(`agy acp exited (code=${code}, signal=${signal})${stderr ? `\n${stderr}` : ""}`));
      this.emit("exit", { code, signal, stderr, intentional });
    });

    proc.on("close", () => {
      const tail = decoder.end();
      if (tail) pendingParts.push(tail);
      pendingParts.length = 0;
    });

    const initRes = await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "pi-desktop", version: this.clientVersion },
    }, this.initTimeoutMs);

    this.agentInfo = initRes?.agentInfo || null;
    this.agentCapabilities = initRes?.agentCapabilities || {};
    this.authMethods = Array.isArray(initRes?.authMethods) ? initRes.authMethods : [];
    return this;
  }

  _writeLine(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(new Error("Antigravity ACP 进程未运行"));
    }
    let line;
    try { line = `${JSON.stringify(obj)}\n`; }
    catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      this.proc.stdin.write(line, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  request(method, params, timeoutMs = 0) {
    if (!this.proc) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
    const id = this.nextRpcId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`timeout waiting for ACP ${method}`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }
      this.pending.set(id, {
        resolve: (result) => {
          if (timer) clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      this._writeLine(payload).catch((err) => {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  notify(method, params) {
    return this._writeLine({ jsonrpc: "2.0", method, params });
  }

  respond(id, result) {
    return this._writeLine({ jsonrpc: "2.0", id, result });
  }

  respondError(id, code, message) {
    return this._writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && !msg.method) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error (${msg.error.code})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }
    if (msg.method && msg.id != null) {
      this.emit("request", msg);
      return;
    }
    if (msg.method) {
      this.emit("notification", msg.method, msg.params || {});
    }
  }

  _rejectAll(err) {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  stop() {
    if (this.stopped && !this.proc) return;
    this.stopped = true;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try { proc.kill?.(); } catch { /* ignore */ }
    }
    this._rejectAll(createStoppedError());
  }
}

class AntigravityAcpHost {
  constructor(createServer, { idleGraceMs = DEFAULT_IDLE_GRACE_MS } = {}) {
    this.createServer = createServer;
    this.idleGraceMs = Number.isFinite(Number(idleGraceMs)) && Number(idleGraceMs) >= 0
      ? Number(idleGraceMs)
      : DEFAULT_IDLE_GRACE_MS;
    this.clients = new Set();
    this.owners = new Map();
    this.server = null;
    this.ready = null;
    this.keepAliveCount = 0;
    this.idleTimer = null;
    this.consecutiveCloseTimeouts = 0;
  }

  _clearIdleTimer() {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  _scheduleIdleDispose() {
    this._clearIdleTimer();
    if (!(this.idleGraceMs > 0)) {
      this.dispose({ reason: "idle" });
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.clients.size && this.keepAliveCount <= 0) {
        this.dispose({ reason: "idle" });
      }
    }, this.idleGraceMs);
    if (typeof this.idleTimer.unref === "function") this.idleTimer.unref();
  }

  disposeIfIdle() {
    if (this.clients.size > 0 || this.keepAliveCount > 0 || !this.server) return false;
    this.dispose({ reason: "idle" });
    return true;
  }

  setReplaying(client, sessionId, active) {
    if (!sessionId) return;
    if (active) {
      if (client) client._replayingSessionId = sessionId;
      this.server?.replayingSessions?.add(sessionId);
    } else {
      if (client && client._replayingSessionId === sessionId) client._replayingSessionId = null;
      this.server?.replayingSessions?.delete(sessionId);
    }
  }

  closeSessionAsync(client, sessionId = client?.sessionId) {
    if (!sessionId) return;
    this.setReplaying(client, sessionId, false);
    this.unbind(client, sessionId);
    const server = this.server;
    if (!server?.running) return;
    server.request("session/close", { sessionId }, 3000)
      .then(() => {
        if (this.server === server) this.consecutiveCloseTimeouts = 0;
      })
      .catch((err) => {
        if (this.server !== server) return;
        if (/timeout/i.test(String(err?.message || ""))) {
          this.consecutiveCloseTimeouts += 1;
          if (this.consecutiveCloseTimeouts >= 2 && this.owners.size === 0 && !this.clients.size) {
            this.dispose({ reason: "wedged" });
          }
        }
      });
  }

  isRunning() {
    return !!(this.server && this.server.running);
  }

  hasClients() {
    return this.clients.size > 0;
  }

  async acquire(client) {
    this._clearIdleTimer();
    this.clients.add(client);
    if (!this.server) {
      const server = this.createServer();
      this.server = server;
      this.consecutiveCloseTimeouts = 0;
      server.on("stderr", (text) => {
        if (this.server !== server) return;
        for (const conn of this.clients) conn.emit("stderr", text);
      });
      server.on("spawn_error", (err) => {
        if (this.server !== server) return;
        for (const conn of this.clients) conn.emit("spawn_error", err);
      });
      server.on("exit", (info) => {
        if (this.server !== server) return;
        this._clearIdleTimer();
        this.server = null;
        this.ready = null;
        this.owners.clear();
        const active = [...this.clients];
        this.clients.clear();
        for (const conn of active) {
          conn._onServerExit(info);
        }
      });
      server.on("notification", (method, params) => {
        if (this.server !== server) return;
        const sid = params?.sessionId;
        if (sid) {
          const owner = this.owners.get(sid);
          if (owner) owner.emit("notification", method, params);
        } else {
          for (const conn of this.clients) conn.emit("notification", method, params);
        }
      });
      server.on("request", (msg) => {
        if (this.server !== server) return;
        const sid = msg.params?.sessionId;
        const owner = sid ? this.owners.get(sid) : null;
        if (owner) {
          owner.emit("request", msg);
          return;
        }
        if (msg.method === "session/request_permission") {
          server.respond(msg.id, { outcome: { outcome: "cancelled" } }).catch(() => { /* ignore */ });
        } else {
          server.respondError(msg.id, -32601, `Method not supported or session inactive: ${msg.method}`).catch(() => { /* ignore */ });
        }
      });
      this.ready = server.start().catch((error) => {
        if (this.server === server) {
          this.server = null;
          this.ready = null;
          server.stop();
        }
        throw error;
      });
    }
    const server = await this.ready;
    if (!this.clients.has(client) || server !== this.server) {
      throw createStoppedError("Antigravity ACP 共享连接已关闭");
    }
    return server;
  }

  bind(client, sessionId) {
    if (!sessionId || !this.clients.has(client)) return;
    const prev = this.owners.get(sessionId);
    if (prev && prev !== client) {
      throw new Error("此 Antigravity 会话已在另一个频道打开");
    }
    if (client.sessionId && client.sessionId !== sessionId && this.owners.get(client.sessionId) === client) {
      this.owners.delete(client.sessionId);
    }
    this.owners.set(sessionId, client);
    client.sessionId = sessionId;
  }

  unbind(client, sessionId = client?.sessionId) {
    if (sessionId && this.owners.get(sessionId) === client) {
      this.owners.delete(sessionId);
    }
    if (client && client.sessionId === sessionId) {
      client.sessionId = null;
    }
  }

  release(client, { closeSession = true, allowIdleGrace = true } = {}) {
    if (!this.clients.delete(client)) return;
    if (client._replayingSessionId) {
      this.server?.replayingSessions?.delete(client._replayingSessionId);
      client._replayingSessionId = null;
    }
    const sid = client.sessionId;
    const keepProcess = this.clients.size > 0 || this.keepAliveCount > 0 || (allowIdleGrace && this.idleGraceMs > 0);
    if (sid && this.owners.get(sid) === client) {
      this.owners.delete(sid);
      client.sessionId = null;
      if (closeSession && keepProcess && this.server?.running) {
        this.server.request("session/close", { sessionId: sid }, 5000).catch(() => { /* ignore */ });
      }
    }
    if (!this.clients.size && this.keepAliveCount <= 0) {
      if (allowIdleGrace && this.idleGraceMs > 0 && this.server?.running) {
        this._scheduleIdleDispose();
      } else {
        this.dispose({ reason: "release" });
      }
    }
  }

  connection() {
    return new AntigravityAcpConnection(this);
  }

  /** Warm and retain the shared process even when no channel is currently attached. */
  async warm() {
    this._clearIdleTimer();
    this.keepAliveCount += 1;
    const probe = this.connection();
    try {
      await probe.start();
      return {
        agentInfo: probe.agentInfo,
        agentCapabilities: probe.agentCapabilities,
        authMethods: probe.authMethods,
      };
    } catch (error) {
      this.keepAliveCount = Math.max(0, this.keepAliveCount - 1);
      throw error;
    } finally {
      probe.stop({ closeSession: false });
    }
  }

  releaseKeepAlive() {
    this.keepAliveCount = Math.max(0, this.keepAliveCount - 1);
    if (!this.clients.size && this.keepAliveCount <= 0) {
      if (this.idleGraceMs > 0 && this.server?.running) {
        this._scheduleIdleDispose();
      } else {
        this.dispose({ reason: "release" });
      }
    }
  }

  dispose({ reason = "dispose" } = {}) {
    this._clearIdleTimer();
    this.keepAliveCount = 0;
    const server = this.server;
    this.server = null;
    this.ready = null;
    this.owners.clear();
    const clients = [...this.clients];
    this.clients.clear();
    for (const conn of clients) {
      conn._onServerExit({ code: 0, signal: null, stderr: "", intentional: false, reason });
    }
    server?.stop();
  }
}

class AntigravityAcpConnection extends EventEmitter {
  constructor(host) {
    super();
    this.host = host;
    this.server = null;
    this.sessionId = null;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.authMethods = [];
    this.pending = new Set();
    this.stopped = false;
  }

  get running() {
    return !this.stopped && !!this.server && this.server === this.host.server && this.server.running;
  }

  async start() {
    this.stopped = false;
    const server = await this.host.acquire(this);
    if (this.stopped) {
      this.host.release(this, { closeSession: false });
      throw createStoppedError();
    }
    this.server = server;
    this.agentInfo = server.agentInfo;
    this.agentCapabilities = server.agentCapabilities;
    this.authMethods = server.authMethods;
    return this;
  }

  async request(method, params = {}, timeoutMs = 0) {
    if (!this.server || this.server !== this.host.server) {
      throw new Error("Antigravity ACP 服务未连接");
    }
    if (method === "session/load" && params?.sessionId) {
      this.host.bind(this, params.sessionId);
    }
    const rpc = this.server.request(method, params, timeoutMs);
    this.pending.add(rpc);
    try {
      const result = await rpc;
      if ((method === "session/new" || method === "session/load") && result?.sessionId) {
        this.host.bind(this, result.sessionId);
      } else if (method === "session/close" && params?.sessionId) {
        this.host.unbind(this, params.sessionId);
      }
      return result;
    } catch (error) {
      if (method === "session/load" && params?.sessionId && this.sessionId === params.sessionId) {
        this.host.unbind(this, params.sessionId);
      }
      throw error;
    } finally {
      this.pending.delete(rpc);
    }
  }

  notify(method, params) {
    if (!this.server || this.server !== this.host.server) {
      return Promise.reject(new Error("Antigravity ACP 服务未连接"));
    }
    return this.server.notify(method, params);
  }

  respond(id, result) {
    if (!this.server || this.server !== this.host.server) {
      return Promise.reject(new Error("Antigravity ACP 服务未连接"));
    }
    return this.server.respond(id, result);
  }

  respondError(id, code, message) {
    if (!this.server || this.server !== this.host.server) {
      return Promise.reject(new Error("Antigravity ACP 服务未连接"));
    }
    return this.server.respondError(id, code, message);
  }

  bind(sessionId) {
    this.host.bind(this, sessionId);
  }

  unbind(sessionId = this.sessionId) {
    this.host.unbind(this, sessionId);
  }

  setReplaying(sessionId, active) {
    this.host.setReplaying(this, sessionId, active);
  }

  closeSessionAsync(sessionId = this.sessionId) {
    this.host.closeSessionAsync(this, sessionId);
  }

  _onServerExit(info) {
    this.server = null;
    this.sessionId = null;
    this.pending.clear();
    if (!this.stopped) {
      this.emit("exit", info);
    }
  }

  stop({ closeSession = true, allowIdleGrace = true } = {}) {
    if (this.stopped) return;
    this.stopped = true;
    this.server = null;
    this.pending.clear();
    this.host.release(this, { closeSession, allowIdleGrace });
  }
}

module.exports = {
  ACP_PROTOCOL_VERSION,
  ACP_STOPPED_CODE,
  DEFAULT_IDLE_GRACE_MS,
  AntigravityAcpServer,
  AntigravityAcpHost,
  AntigravityAcpConnection,
  createStoppedError,
  errorText,
};
