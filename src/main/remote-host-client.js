"use strict";

// 以配对客户端身份连接另一台 PI Desktop。协议与手机端相同，密文经中继转发。
// 断线后只重新读取状态，绝不自动重发命令，避免任务重复执行。
const { randomUUID } = require("node:crypto");
const { encryptPayload, decryptPayload, importPairingKey } = require("./remote-crypto");

const CONNECT_MS = 10000;
const STAGGER_MS = 350;
const REQUEST_MS = 60000;
const IDLE_MS = 10 * 60 * 1000;
const WATCHDOG_MS = 30000;
const SILENT_MS = 90000;
const RETRY_MS = 3000;
// 事件可能因断线或对方的订阅上限而漏掉，等待期间定期核对真实状态。
const POLL_MS = 30000;
const MAX_SEEN = 1024;
const OFFLINE = "REMOTE_HOST_OFFLINE";
const QUESTION_METHODS = new Set(["confirm", "select", "input", "editor"]);
const PLAN_REVIEW_TITLE = require("./extensions/plan-mode-core").PLAN_REVIEW_TITLE;

function offline(message) {
  return Object.assign(new Error(message), { code: OFFLINE });
}

function textOf(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
}

/** 最近一轮的结果。之前轮次的回答不能当成本次任务的结果。 */
function latestReply(messages = []) {
  const round = messages.slice(messages.findLastIndex(message => message.role === "user") + 1);
  const last = round.at(-1);
  const reply = textOf(round.findLast(message => textOf(message.content).trim())?.content);
  const status = { error: "failed", aborted: "aborted" }[last?.stopReason] || (last ? "completed" : "no_reply");
  return { status, reply, ...(last?.errorMessage && { error: last.errorMessage }) };
}

class RemoteHostClient {
  constructor({ host, deviceName, WebSocket = globalThis.WebSocket, requestMs = REQUEST_MS }) {
    this.host = host;
    this.deviceName = deviceName;
    this.WebSocket = WebSocket;
    this.requestMs = requestMs;
    this.socket = null;
    this.ready = null;
    this.connecting = null;
    this.expected = new Set();
    this.sessions = new Map();
    this.seen = new Set();
    this.tail = Promise.resolve();
    this.preferredRelayIndex = 0;
    this.closed = false;
  }

  get connected() { return !!this.ready; }

  // ---- 连接 ----

  async connect() {
    if (this.closed) throw new Error("这台电脑的配对已移除");
    this.keepOpen();
    if (this.ready) return this.ready;
    this.connecting ||= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async open() {
    this.key ||= await importPairingKey(this.host.secret);
    const urls = Array.isArray(this.host.relayUrls) ? this.host.relayUrls : [];
    if (urls.length <= 1) return this.handshake(urls[0]);
    const ordered = [];
    const startIdx = this.preferredRelayIndex >= 0 && this.preferredRelayIndex < urls.length ? this.preferredRelayIndex : 0;
    for (let i = 0; i < urls.length; i += 1) {
      const idx = (startIdx + i) % urls.length;
      ordered.push({ idx, url: urls[idx] });
    }
    return this.raceRelays(ordered);
  }

  raceRelays(ordered) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let launched = 0;
      let finished = 0;
      let lastFailure = null;
      const staggerTimers = [];
      const activeAttempts = new Set();

      const clearTimers = () => {
        for (const timer of staggerTimers) clearTimeout(timer);
        staggerTimers.length = 0;
      };

      const finishWin = (winner, reply) => {
        if (settled) {
          winner.abort();
          return;
        }
        settled = true;
        clearTimers();
        for (const attempt of activeAttempts) {
          if (attempt !== winner) attempt.abort();
        }
        activeAttempts.clear();
        this.preferredRelayIndex = winner.idx;
        this.attachLiveSocket(winner.socket, reply);
        resolve(reply);
      };

      const finishFail = (attempt, error) => {
        activeAttempts.delete(attempt);
        if (settled) return;
        lastFailure = error;
        finished += 1;
        // Fatal auth/revocation errors fail immediately without waiting on other relays.
        if (error && error.code !== OFFLINE) {
          settled = true;
          clearTimers();
          for (const other of activeAttempts) other.abort();
          activeAttempts.clear();
          reject(error);
          return;
        }
        if (launched < ordered.length) {
          launchNext();
          return;
        }
        if (finished >= ordered.length) {
          settled = true;
          clearTimers();
          reject(lastFailure || offline("无法连接中继服务"));
        }
      };

      const launchNext = () => {
        if (settled || launched >= ordered.length) return;
        const entry = ordered[launched++];
        const attempt = this.probeHandshake(entry.url, entry.idx);
        activeAttempts.add(attempt);
        attempt.promise.then(
          (reply) => finishWin(attempt, reply),
          (error) => finishFail(attempt, error),
        );
        if (launched < ordered.length) {
          const timer = setTimeout(() => launchNext(), STAGGER_MS);
          staggerTimers.push(timer);
        }
      };

      launchNext();
    });
  }

  probeHandshake(url, idx) {
    if (this.closed) return { idx, socket: null, abort() {}, promise: Promise.reject(new Error("连接已关闭")) };
    const socket = new this.WebSocket(url);
    let done = false;
    let timer = null;
    let incoming = Promise.resolve();
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((res, rej) => {
      resolvePromise = res;
      rejectPromise = rej;
    });
    const cleanup = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      rejectPromise(error);
    };
    const abort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
    };
    timer = setTimeout(() => cleanup(offline("那台电脑没有响应，请确认它已联网并运行 PI Desktop")), CONNECT_MS);
    socket.addEventListener("open", () => {
      if (done) return;
      this.greetSocket(socket).catch((error) => cleanup(error));
    });
    socket.addEventListener("message", (event) => {
      if (done) {
        // Once promoted to live socket, forward to normal handler.
        if (this.socket === socket) {
          this.lastMessage = Date.now();
          incoming = incoming.then(() => this.receive(socket, event.data)).catch((error) => this.drop(socket, error));
        }
        return;
      }
      incoming = incoming.then(async () => {
        if (done) return;
        const message = JSON.parse(String(event.data));
        if (message.type === "ping") return socket.send(JSON.stringify({ type: "pong" }));
        if (message.type === "relay_error") throw offline(message.error === "desktop is not connected" ? "那台电脑不在线" : `中继拒绝连接：${message.error}`);
        if (message.type === "peer" && message.role === "desktop" && !message.connected) throw offline("那台电脑不在线");
        if (message.type !== "data") return;
        const { id, payload } = await decryptPayload(this.key, message.data);
        if (done || this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
        if (payload.deviceId && payload.deviceId !== this.host.deviceId) return;
        if (payload.type === "revoked") throw new Error("那台电脑已撤销此设备的访问权限");
        if (payload.type === "device_rejected") throw new Error(payload.error || "那台电脑拒绝了连接");
        if (payload.type !== "device_ready") return;
        if (!payload.composer) throw new Error("那台电脑的 PI Desktop 版本过旧，请先更新");
        done = true;
        clearTimeout(timer);
        resolvePromise(payload);
      }).catch((error) => cleanup(error));
    });
    socket.addEventListener("close", () => {
      if (done && this.socket === socket) this.drop(socket, offline("与那台电脑的连接已断开"));
      else cleanup(offline("与那台电脑的连接已断开"));
    });
    socket.addEventListener("error", () => {
      if (done && this.socket === socket) this.drop(socket, offline("无法连接中继服务"));
      else cleanup(offline("无法连接中继服务"));
    });
    return { idx, socket, abort, promise };
  }

  attachLiveSocket(socket, reply) {
    this.socket = socket;
    this.ready = reply;
    this.lastMessage = Date.now();
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastMessage > SILENT_MS) this.drop(socket, offline("与那台电脑的连接已超时"));
    }, WATCHDOG_MS);
    this.watchdog.unref?.();
  }

  async greetSocket(socket) {
    const deviceId = this.host.deviceId;
    socket.send(JSON.stringify({ type: "hello", sessionId: this.host.sessionId, role: "mobile", deviceId, lastRelaySeq: 0 }));
    const data = await encryptPayload(this.key, {
      type: "hello_device",
      name: this.deviceName,
      platform: process.platform,
      composer: true,
      capabilities: { compress: "deflate" },
      deviceId,
    });
    if (socket.readyState !== 1) throw offline("与那台电脑的连接已断开");
    socket.send(JSON.stringify({ type: "data", data }));
  }

  async handshake(url) {
    if (this.closed) throw new Error("连接已关闭");
    const socket = this.socket = new this.WebSocket(url);
    let incoming = Promise.resolve();
    socket.addEventListener("open", () => this.greet(socket).catch(error => this.drop(socket, error)));
    socket.addEventListener("message", event => {
      this.lastMessage = Date.now();
      incoming = incoming.then(() => this.receive(socket, event.data)).catch(error => this.drop(socket, error));
    });
    socket.addEventListener("close", () => this.drop(socket, offline("与那台电脑的连接已断开")));
    socket.addEventListener("error", () => this.drop(socket, offline("无法连接中继服务")));
    try {
      const reply = await this.expect(p => ["device_ready", "revoked", "device_rejected"].includes(p.type),
        CONNECT_MS, offline("那台电脑没有响应，请确认它已联网并运行 PI Desktop"));
      if (reply.type === "revoked") throw new Error("那台电脑已撤销此设备的访问权限");
      if (reply.type === "device_rejected") throw new Error(reply.error || "那台电脑拒绝了连接");
      if (!reply.composer) throw new Error("那台电脑的 PI Desktop 版本过旧，请先更新");
      this.attachLiveSocket(socket, reply);
      return reply;
    } catch (error) {
      this.drop(socket, error);
      throw error;
    }
  }

  async greet(socket) {
    const deviceId = this.host.deviceId;
    socket.send(JSON.stringify({ type: "hello", sessionId: this.host.sessionId, role: "mobile", deviceId, lastRelaySeq: 0 }));
    await this.transmit({
      type: "hello_device",
      name: this.deviceName,
      platform: process.platform,
      composer: true,
      capabilities: { compress: "deflate" },
    });
  }

  drop(socket, error) {
    if (this.socket !== socket) return;
    this.socket = this.ready = null;
    clearInterval(this.watchdog);
    for (const waiter of [...this.expected]) waiter.reject(error);
    for (const session of this.sessions.values()) this.wake(session);
    socket.close();
  }

  /** 空闲后断开；有等待中的任务时 connect 会持续续期。 */
  keepOpen() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.disconnect(), IDLE_MS);
    this.idle.unref?.();
  }

  disconnect() {
    clearTimeout(this.idle);
    if (this.socket) this.drop(this.socket, offline("连接已关闭"));
  }

  close() {
    this.closed = true;
    this.disconnect();
  }

  // ---- 收发 ----

  async transmit(payload) {
    const socket = this.socket;
    const compress = payload.type !== "hello_device" && this.ready?.capabilities?.compress === "deflate";
    const data = await encryptPayload(this.key, { ...payload, deviceId: this.host.deviceId }, undefined, { compress });
    if (!socket || this.socket !== socket || socket.readyState !== 1) throw offline("与那台电脑的连接已断开");
    socket.send(JSON.stringify({ type: "data", data }));
  }

  expect(match, ms, timeout) {
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        this.expected.delete(waiter);
        settle(value);
      };
      const waiter = { match, resolve: value => finish(resolve, value), reject: error => finish(reject, error) };
      const timer = setTimeout(() => waiter.reject(timeout), ms);
      this.expected.add(waiter);
    });
  }

  async exchange(payload, match) {
    const reply = this.expect(match, this.requestMs, new Error("那台电脑未及时响应"));
    // 发送失败时 reply 不再有人等待，不能变成未处理的拒绝。
    reply.catch(() => {});
    await this.transmit(payload);
    return reply;
  }

  async request(command, file) {
    const localId = randomUUID();
    const { response } = await this.exchange({ type: "command", localId, command, ...(file && { file }) },
      p => p.type === "command_result" && p.localId === localId);
    if (!response?.success) throw new Error(response?.error || "那台电脑未能执行操作");
    return response.data;
  }

  async receive(socket, data) {
    if (this.socket !== socket) return;
    const message = JSON.parse(String(data));
    if (message.type === "ping") return socket.send(JSON.stringify({ type: "pong" }));
    if (message.type === "relay_error") throw offline(message.error === "desktop is not connected" ? "那台电脑不在线" : `中继拒绝连接：${message.error}`);
    if (message.type === "peer" && message.role === "desktop" && !message.connected) throw offline("那台电脑不在线");
    if (message.type !== "data") return;
    const { id, payload } = await decryptPayload(this.key, message.data);
    if (this.socket !== socket || this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
    // 中继会把消息发给所有配对设备，带设备标识的回复只属于那台设备。
    if (payload.deviceId && payload.deviceId !== this.host.deviceId) return;
    if (payload.type === "revoked" && this.ready) throw new Error("那台电脑已撤销此设备的访问权限");
    if (payload.type === "events") this.observe(payload);
    for (const waiter of [...this.expected]) if (waiter.match(payload)) waiter.resolve(payload);
  }

  observe({ file, events }) {
    const session = this.sessions.get(file);
    if (!session) return;
    for (const event of events) {
      if (["extension_ui_resolved", "codex_ui_resolved"].includes(event.type)) session.questions.get(event.id)?.abort();
      else if (["agent_settled", "__rpc_exit__"].includes(event.type)) for (const question of session.questions.values()) question.abort();
      else if (event.type !== "extension_ui_request") continue;
      this.wake(session);
    }
  }

  // ---- 会话 ----

  session(file) {
    if (!this.sessions.has(file)) this.sessions.set(file, { file, version: 0, questions: new Map(), waiting: false });
    return this.sessions.get(file);
  }

  wake(session) {
    session.version++;
    session.notify?.();
  }

  changed(session, version, ms, signal) {
    if (session.version !== version || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        session.notify = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      session.notify = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** 对方会因新的订阅放弃正在准备的会话，这两类操作必须依次进行。 */
  exclusive(action) {
    const result = this.tail.then(action);
    this.tail = result.catch(() => {});
    return result;
  }

  async snapshot(file) {
    const reply = await this.exchange({ type: "subscribe", file }, p => p.type === "session_snapshot" && p.file === file);
    if (!reply.bundle) throw new Error(reply.error || "无法读取那台电脑上的会话");
    this.session(file).socket = this.socket;
    return reply;
  }

  async index() {
    await this.connect();
    return (await this.exchange({ type: "request_index" }, p => p.type === "session_index")).index;
  }

  /** 运行状态以会话清单为准，它包含已接收但还没开始输出的任务。 */
  async status(file) {
    await this.connect();
    const subscribed = this.session(file).socket === this.socket;
    const entry = (await this.index()).sessions.find(item => item.file === file);
    if (entry?.running && !entry.attention) {
      if (!subscribed) await this.exclusive(() => this.snapshot(file));
      return { running: true, questions: [] };
    }
    const { bundle, interactions } = await this.exclusive(() => this.snapshot(file));
    return { running: !!entry?.running, messages: bundle.messages,
      questions: (interactions || []).filter(item => QUESTION_METHODS.has(item.method)) };
  }

  async send({ project, session, message }) {
    await this.connect();
    return this.exclusive(async () => {
      let file = session;
      if (session) {
        const { bundle, interactions } = await this.snapshot(session);
        if (bundle.state?.isStreaming || interactions?.length) throw new Error("那个会话仍在运行，请先等待或中止");
      } else file = (await this.request({ type: "prepare_session", cwd: project, interactive: true })).file;
      try { await this.request({ type: "prompt", message }, file); }
      catch (error) {
        throw new Error(`${error.message}。会话标识 ${file}，请先用 inspect 核对任务是否已开始，不要直接重发`, { cause: error });
      }
      return { session: file, status: "running" };
    });
  }

  async abort(file) {
    await this.connect();
    await this.request({ type: "abort" }, file);
  }

  async wait(file, options) {
    const session = this.session(file);
    if (session.waiting) throw new Error("已经在等待这个会话");
    session.waiting = true;
    try { return await this.follow(session, options); }
    finally { session.waiting = false; }
  }

  async follow(session, { timeoutMs, ask, signal }) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const { version } = session;
      const left = deadline - Date.now();
      let state;
      try { state = await this.status(session.file); }
      catch (error) {
        if (error.code !== OFFLINE || left <= 0) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(RETRY_MS, left)));
        continue;
      }
      if (state.questions.length) {
        await this.forward(session, state.questions[0], { ask, signal });
        continue;
      }
      if (!state.running) return latestReply(state.messages);
      if (left <= 0) return { status: "running" };
      await this.changed(session, version, Math.min(POLL_MS, left), signal);
    }
  }

  /** 对方的确认只交给用户回答。别处已处理时收回提问。 */
  async forward(session, question, { ask, signal }) {
    const elsewhere = new AbortController();
    session.questions.set(question.id, elsewhere);
    let reply;
    try {
      const plan = question.title === PLAN_REVIEW_TITLE;
      reply = await ask({
        method: question.method,
        title: `「${this.host.name}」${plan ? "请你审阅方案" : question.title || "需要你的回答"}`,
        message: question.message || (plan ? "方案全文请在那台电脑上查看。" : ""),
        options: question.options, placeholder: question.placeholder, prefill: question.prefill,
      }, AbortSignal.any([elsewhere.signal, ...(signal ? [signal] : [])]));
    } finally { session.questions.delete(question.id); }
    signal?.throwIfAborted();
    if (elsewhere.signal.aborted) return;
    if (reply.internal) throw new Error("确认已撤回，那台电脑仍在等待回答");
    const answer = reply.cancelled ? { cancelled: true } : typeof reply.confirmed === "boolean" ? { confirmed: reply.confirmed } : { value: reply.value };
    await this.connect();
    await this.request({ type: "extension_ui_response", id: question.id, ...answer }, session.file);
  }
}

module.exports = { RemoteHostClient, latestReply };
