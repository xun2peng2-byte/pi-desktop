"use strict";

// ---------------------------------------------------------------------------
// SSH 端口转发：本地（-L）、远程（-R）、动态 SOCKS（-D）。
//
// 功能与形态参考 rssh（https://github.com/rssh-org/rssh，MIT）core/src/ssh/forward.rs：
// 命名规则持久化、运行态（流量 / 连接数 / 错误）只在内存里。每条运行中的规则独占一条
// SSH 连接，互不影响，也不占用 agent 命令所用的共享连接的通道配额。
// ---------------------------------------------------------------------------

const net = require("node:net");
const { errorText } = require("./error-text");

const FORWARD_TYPES = new Set(["local", "remote", "dynamic"]);
const SOCKS_HANDSHAKE_TIMEOUT_MS = 15000;
const MAX_SOCKS_BUFFER = 1024;

function count(stats, key, chunk) {
  stats[key] += chunk.length;
}

/** 双向转发并统计：bytesOut = 本地 → 远端，bytesIn = 远端 → 本地。 */
function bridge(local, remote, stats, initial) {
  stats.activeConnections += 1;
  stats.totalConnections += 1;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stats.activeConnections = Math.max(0, stats.activeConnections - 1);
    try { local.destroy(); } catch { /* 已关闭 */ }
    try { remote.destroy ? remote.destroy() : remote.close(); } catch { /* 已关闭 */ }
  };
  local.on("data", (chunk) => count(stats, "bytesOut", chunk));
  remote.on("data", (chunk) => count(stats, "bytesIn", chunk));
  local.on("error", close);
  remote.on("error", close);
  local.on("close", close);
  remote.on("close", close);
  if (initial && initial.length) {
    count(stats, "bytesOut", initial);
    remote.write(initial);
  }
  local.pipe(remote);
  remote.pipe(local);
  return close;
}

/**
 * 解析 SOCKS5（无认证，CONNECT）与 SOCKS4/4a 请求。
 * 返回 { done:false } 表示数据不够；{ done:true, host, port, version, reply(ok), rest } 或 { error, response }。
 */
function parseSocks(buffer, state) {
  if (!buffer.length) return { done: false };
  const version = buffer[0];
  if (version === 4) {
    if (buffer.length < 9) return { done: false };
    if (buffer[1] !== 1) return { error: "仅支持 CONNECT", response: Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0]) };
    const port = buffer.readUInt16BE(2);
    const userEnd = buffer.indexOf(0, 8);
    if (userEnd < 0) return { done: false };
    let host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
    let end = userEnd + 1;
    if (buffer[4] === 0 && buffer[5] === 0 && buffer[6] === 0 && buffer[7] !== 0) {
      const hostEnd = buffer.indexOf(0, end);
      if (hostEnd < 0) return { done: false };
      host = buffer.subarray(end, hostEnd).toString("utf8");
      end = hostEnd + 1;
    }
    return {
      done: true, version, host, port, rest: buffer.subarray(end),
      reply: (ok) => Buffer.from([0, ok ? 0x5a : 0x5b, 0, 0, 0, 0, 0, 0]),
    };
  }
  if (version !== 5) return { error: `不支持的 SOCKS 版本 ${version}`, response: null };
  if (!state.greeted) {
    if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return { done: false };
    const methods = buffer.subarray(2, 2 + buffer[1]);
    if (!methods.includes(0)) return { error: "客户端要求认证，SOCKS 代理只支持无认证", response: Buffer.from([5, 0xff]) };
    state.greeted = true;
    return { greeting: Buffer.from([5, 0]), consumed: 2 + buffer[1] };
  }
  if (buffer.length < 7) return { done: false };
  const failure = (code) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  if (buffer[1] !== 1) return { error: "仅支持 CONNECT", response: failure(7) };
  let host;
  let offset;
  if (buffer[3] === 1) {
    if (buffer.length < 10) return { done: false };
    host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
    offset = 8;
  } else if (buffer[3] === 3) {
    const length = buffer[4];
    if (buffer.length < 5 + length + 2) return { done: false };
    host = buffer.subarray(5, 5 + length).toString("utf8");
    offset = 5 + length;
  } else if (buffer[3] === 4) {
    if (buffer.length < 22) return { done: false };
    const parts = [];
    for (let index = 0; index < 16; index += 2) parts.push(buffer.readUInt16BE(4 + index).toString(16));
    host = parts.join(":");
    offset = 20;
  } else {
    return { error: "不支持的地址类型", response: failure(8) };
  }
  const port = buffer.readUInt16BE(offset);
  return {
    done: true, version, host, port, rest: buffer.subarray(offset + 2),
    reply: (ok) => (ok ? Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]) : failure(5)),
  };
}

class PortForward {
  /**
   * @param {object} options
   * @param {object} options.rule       已校验的转发规则
   * @param {Function} options.connect  (signal) => Promise<{client, close}>
   * @param {Function} [options.onChange]
   */
  constructor(options) {
    this.rule = options.rule;
    this.connect = options.connect;
    this.onChange = options.onChange || (() => {});
    this.status = "stopped";
    this.error = null;
    this.server = null;
    this.connection = null;
    this.boundPort = null;
    this.abort = null;
    this.closers = new Set();
    this.stats = { bytesIn: 0, bytesOut: 0, activeConnections: 0, totalConnections: 0, startedAt: null };
  }

  snapshot() {
    return {
      id: this.rule.id,
      status: this.status,
      error: this.error,
      boundPort: this.boundPort,
      ...this.stats,
    };
  }

  setStatus(status, error = null) {
    this.status = status;
    this.error = error;
    this.onChange(this.snapshot());
  }

  async start() {
    if (this.status === "running" || this.status === "starting") return this.snapshot();
    this.stats = { bytesIn: 0, bytesOut: 0, activeConnections: 0, totalConnections: 0, startedAt: null };
    this.abort = new AbortController();
    this.setStatus("starting");
    try {
      this.connection = await this.connect(this.abort.signal);
      if (this.abort.signal.aborted) throw new Error("已停止");
      this.connection.client.once("close", () => {
        if (this.status === "stopped") return;
        this.teardown();
        this.setStatus("error", "SSH 连接已断开");
      });
      if (this.rule.type === "remote") await this.listenRemote();
      else await this.listenLocal();
      this.stats.startedAt = Date.now();
      this.setStatus("running");
    } catch (error) {
      this.teardown();
      this.setStatus(this.abort?.signal.aborted ? "stopped" : "error", this.abort?.signal.aborted ? null : errorText(error));
      throw error;
    }
    return this.snapshot();
  }

  listenLocal() {
    const rule = this.rule;
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        if (rule.type === "dynamic") this.handleSocks(socket);
        else this.openChannel(socket, rule.targetHost, rule.targetPort);
      });
      server.once("error", (error) => {
        if (error.code === "EADDRINUSE") reject(new Error(`本地端口 ${rule.bindHost}:${rule.bindPort} 已被占用`));
        else if (error.code === "EACCES") reject(new Error(`没有权限监听 ${rule.bindHost}:${rule.bindPort}`));
        else reject(error);
      });
      server.listen(rule.bindPort, rule.bindHost, () => {
        server.removeAllListeners("error");
        server.on("error", (error) => this.setStatus("error", errorText(error)));
        this.server = server;
        this.boundPort = server.address().port;
        resolve();
      });
    });
  }

  openChannel(socket, host, port, onResult, initial) {
    const client = this.connection && this.connection.client;
    if (!client) {
      socket.destroy();
      return;
    }
    socket.pause();
    client.forwardOut(socket.remoteAddress || "127.0.0.1", socket.remotePort || 0, host, port, (error, stream) => {
      if (error) {
        onResult?.(false);
        this.error = `转发到 ${host}:${port} 失败：${error.message}`;
        this.onChange(this.snapshot());
        if (!onResult) socket.destroy();
        return;
      }
      onResult?.(true);
      const closer = bridge(socket, stream, this.stats, initial);
      this.closers.add(closer);
      socket.once("close", () => this.closers.delete(closer));
      socket.resume();
    });
  }

  handleSocks(socket) {
    let buffer = Buffer.alloc(0);
    const state = { greeted: false };
    const timer = setTimeout(() => socket.destroy(), SOCKS_HANDSHAKE_TIMEOUT_MS);
    socket.on("error", () => {});
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_SOCKS_BUFFER) {
        socket.destroy();
        return;
      }
      for (;;) {
        const result = parseSocks(buffer, state);
        if (result.error) {
          clearTimeout(timer);
          if (result.response) socket.end(result.response);
          else socket.destroy();
          return;
        }
        if (result.greeting) {
          socket.write(result.greeting);
          buffer = buffer.subarray(result.consumed);
          continue;
        }
        if (!result.done) return;
        clearTimeout(timer);
        socket.removeListener("data", onData);
        this.openChannel(socket, result.host, result.port, (ok) => {
          if (ok) socket.write(result.reply(true));
          else socket.end(result.reply(false));
        }, result.rest);
        return;
      }
    };
    socket.on("data", onData);
  }

  listenRemote() {
    const rule = this.rule;
    const client = this.connection.client;
    return new Promise((resolve, reject) => {
      client.on("tcp connection", (info, accept, rejectConnection) => {
        if (this.boundPort && Number(info.destPort) !== Number(this.boundPort)) return;
        const socket = net.connect(rule.targetPort, rule.targetHost);
        let connected = false;
        socket.once("connect", () => {
          connected = true;
          const stream = accept();
          if (!stream) {
            socket.destroy();
            return;
          }
          const closer = bridge(socket, stream, this.stats);
          this.closers.add(closer);
          socket.once("close", () => this.closers.delete(closer));
        });
        socket.once("error", (error) => {
          if (!connected) {
            rejectConnection();
            this.error = `连接本机 ${rule.targetHost}:${rule.targetPort} 失败：${error.message}`;
            this.onChange(this.snapshot());
          }
        });
      });
      client.forwardIn(rule.bindHost, rule.bindPort, (error, port) => {
        if (error) {
          reject(new Error(`远端无法监听 ${rule.bindHost}:${rule.bindPort}：${error.message}（检查 sshd 的 AllowTcpForwarding / GatewayPorts）`));
          return;
        }
        this.boundPort = Number(port) || rule.bindPort;
        resolve();
      });
    });
  }

  teardown() {
    for (const close of [...this.closers]) close();
    this.closers.clear();
    if (this.server) {
      try { this.server.close(); } catch { /* 已关闭 */ }
      this.server = null;
    }
    if (this.connection) {
      const connection = this.connection;
      this.connection = null;
      try { connection.close(); } catch { /* 已断开 */ }
    }
    this.stats.activeConnections = 0;
  }

  stop() {
    if (this.status === "stopped") return this.snapshot();
    this.status = "stopped";
    try { this.abort?.abort(); } catch { /* 已中止 */ }
    this.teardown();
    this.boundPort = null;
    this.setStatus("stopped");
    return this.snapshot();
  }
}

class ForwardManager {
  /**
   * @param {object} options
   * @param {Function} options.findRule        (id) => rule | null
   * @param {Function} options.openConnection  (connectionId, signal) => Promise<{client, close}>
   * @param {Function} [options.onChange]
   */
  constructor(options) {
    this.findRule = options.findRule;
    this.openConnection = options.openConnection;
    this.onChange = options.onChange || (() => {});
    this.active = new Map();
  }

  async start(id) {
    const rule = this.findRule(id);
    if (!rule) throw new Error("端口转发规则不存在");
    let forward = this.active.get(id);
    if (forward && (forward.status === "running" || forward.status === "starting")) return forward.snapshot();
    forward = new PortForward({
      rule,
      connect: (signal) => this.openConnection(rule.connectionId, signal),
      onChange: (snapshot) => this.onChange(snapshot),
    });
    this.active.set(id, forward);
    return forward.start();
  }

  stop(id) {
    const forward = this.active.get(id);
    if (!forward) return { id, status: "stopped" };
    this.active.delete(id);
    return forward.stop();
  }

  stopForConnection(connectionId) {
    for (const [id, forward] of [...this.active]) {
      if (forward.rule.connectionId === connectionId) this.stop(id);
    }
  }

  stopAll() {
    for (const id of [...this.active.keys()]) this.stop(id);
  }

  states() {
    const states = {};
    for (const [id, forward] of this.active) states[id] = forward.snapshot();
    return states;
  }
}

module.exports = { FORWARD_TYPES, ForwardManager, PortForward, parseSocks };
