"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const {
  MAX_EVENT_QUEUE,
  MAX_EVENT_QUEUE_BYTES,
  MAX_NAVIGATION_QUEUE,
  PROTOCOL_VERSION,
  errorMessage,
  eventPath,
  json,
  navigationPayload,
  projectPath,
  readBody,
  sameToken,
  validProjectRoot,
} = require("./ide-bridge-protocol");
const {
  cancelReview,
  failReview,
  forwardReviewEvent,
  startReview,
} = require("./ide-bridge-reviews");
class IdeBridge {
  constructor(options) {
    this.fs = options.fs || fs;
    this.path = options.path || path;
    this.stateFile = options.stateFile;
    this.onReview = options.onReview;
    this.onCancel = options.onCancel;
    this.getSessions = options.getSessions;
    this.getHistory = options.getHistory;
    this.onNewSession = options.onNewSession;
    this.onSwitchSession = options.onSwitchSession;
    this.getSessionOptions = options.getSessionOptions;
    this.onSetModel = options.onSetModel;
    this.onSetThinkingLevel = options.onSetThinkingLevel;
    this.onOpenProject = options.onOpenProject;
    this.server = null;
    this.port = null;
    this.token = null;
    this.clients = new Set();
    this.reviews = new Map();
    this.projectReviews = new Map();
    this.sessionReviews = new Map();
    this.navigation = [];
    this.openingProjects = new Set();
  }
  async start() {
    if (this.server) return this.status();
    this.token = crypto.randomBytes(32).toString("hex");
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        if (res.headersSent) return res.end();
        json(res, 400, { ok: false, error: errorMessage(error) });
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        resolve();
      });
    });
    this.port = this.server.address().port;
    try {
      this.writeState();
    } catch (error) {
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
      this.port = null;
      this.token = null;
      throw error;
    }
    return this.status();
  }
  async stop() {
    for (const client of this.clients) client.res.end();
    this.clients.clear();
    for (const review of this.reviews.values()) review.cancelled = true;
    this.reviews.clear();
    this.sessionReviews.clear();
    this.projectReviews.clear();
    this.openingProjects.clear();
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.port = null;
    this.removeState();
  }
  status() {
    return {
      ok: true,
      running: !!this.server,
      port: this.port,
      pid: process.pid,
      protocolVersion: PROTOCOL_VERSION,
      eventPath: this.port ? eventPath("") : null,
    };
  }
  writeState() {
    if (!this.stateFile) return;
    const state = JSON.stringify({ ...this.status(), token: this.token });
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    this.fs.mkdirSync(this.path.dirname(this.stateFile), { recursive: true });
    this.fs.writeFileSync(temp, state, { encoding: "utf8", mode: 0o600 });
    this.fs.renameSync(temp, this.stateFile);
  }
  removeState() {
    if (!this.stateFile) return;
    try { this.fs.unlinkSync(this.stateFile); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  authorized(req) {
    const header = String(req.headers.authorization || "");
    return header.startsWith("Bearer ") && sameToken(this.token, header.slice(7));
  }
  async handle(req, res) {
    if (!this.authorized(req)) return json(res, 401, { ok: false, error: "未授权" });
    const url = new URL(req.url, "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/v1/status") return json(res, 200, this.status());
      if (req.method === "GET" && url.pathname === "/v1/events") return this.openEvents(req, res, url);
      if (req.method === "GET" && url.pathname === "/v1/navigation/pending") return this.pendingNavigation(res, url);
      if (req.method === "GET" && url.pathname === "/v1/sessions") return this.listSessions(res, url);
      if (req.method === "GET" && url.pathname === "/v1/sessions/history") return this.sessionHistory(res, url);
      if (req.method === "GET" && url.pathname === "/v1/sessions/options") return this.sessionOptions(req, res, url);
      if (req.method === "POST" && url.pathname === "/v1/sessions/new") return this.newSession(req, res);
      if (req.method === "POST" && url.pathname === "/v1/sessions/switch") return this.switchSession(req, res);
      if (req.method === "POST" && url.pathname === "/v1/sessions/model") return this.setModel(req, res);
      if (req.method === "POST" && url.pathname === "/v1/sessions/thinking") return this.setThinkingLevel(req, res);
      if (req.method === "POST" && url.pathname === "/v1/reviews") return this.startReview(req, res);
      if (req.method === "POST" && url.pathname === "/v1/navigation/ack") return this.ackNavigation(req, res);
      if (req.method === "POST" && /^\/v1\/reviews\/[^/]+\/cancel$/.test(url.pathname)) {
        return this.cancelReview(req, res, url.pathname.split("/")[3]);
      }
      return json(res, 404, { ok: false, error: "接口不存在" });
    } catch (error) {
      return json(res, 400, { ok: false, error: errorMessage(error) });
    }
  }

  openEvents(req, res, url) {
    const requestedRoot = url.searchParams.get("projectRoot") || "";
    const projectRoot = requestedRoot ? validProjectRoot(requestedRoot) : "";
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const client = {
      req,
      res,
      projectRoot: projectRoot ? path.resolve(projectRoot) : "",
      queue: [],
      queueBytes: 0,
      blocked: false,
    };
    this.clients.add(client);
    req.on("close", () => this.clients.delete(client));
    res.on("drain", () => {
      client.blocked = false;
      this.flushEvents(client);
    });
    client.blocked = !res.write(": connected\n\n");
    this.queueEvent(client, { type: "bridge.ready", protocolVersion: PROTOCOL_VERSION });
  }

  queueEvent(client, event) {
    this.queueFrame(client, eventFrame(event));
  }

  queueFrame(client, frame) {
    const frameBytes = Buffer.byteLength(frame, "utf8");
    if (client.queue.length >= MAX_EVENT_QUEUE || client.queueBytes + frameBytes > MAX_EVENT_QUEUE_BYTES) {
      client.res.end();
      this.clients.delete(client);
      return;
    }
    client.queue.push(frame);
    client.queueBytes += frameBytes;
    if (!client.blocked) this.flushEvents(client);
  }

  flushEvents(client) {
    while (client.queue.length) {
      const chunk = client.queue.shift();
      client.queueBytes -= Buffer.byteLength(chunk, "utf8");
      if (!client.res.write(chunk)) {
        client.blocked = true;
        return;
      }
    }
    client.blocked = false;
  }

  publish(event) {
    const root = event && event.projectRoot ? path.resolve(event.projectRoot) : "";
    const frame = eventFrame(event);
    for (const client of this.clients) {
      if (client.projectRoot && root && client.projectRoot !== root) continue;
      if (client.projectRoot && !root) continue;
      this.queueFrame(client, frame);
    }
  }

  startReview(req, res) { return startReview(this, req, res); }
  cancelReview(req, res, requestId) { return cancelReview(this, req, res, requestId); }
  failReview(requestId, error) { return failReview(this, requestId, error); }
  forwardReviewEvent(requestId, event) { return forwardReviewEvent(this, requestId, event); }

  async listSessions(res, url) {
    const projectRoot = this.projectRootFromUrl(url);
    if (typeof this.getSessions !== "function") return json(res, 200, { ok: true, sessions: [] });
    const sessions = await this.getSessions(projectRoot);
    json(res, 200, { ok: true, sessions: this.filterSessions(sessions, projectRoot) });
  }

  async sessionHistory(res, url) {
    const projectRoot = this.projectRootFromUrl(url);
    const file = url.searchParams.get("file") || "";
    if (!(await this.hasKnownSession(file, projectRoot))) {
      return json(res, 404, { ok: false, error: "会话不存在或不属于当前项目" });
    }
    if (typeof this.getHistory !== "function") return json(res, 200, { ok: true, messages: [], cursor: 0, hasMore: false, total: 0 });
    json(res, 200, { ok: true, ...(await this.getHistory(file, projectRoot)) });
  }

  async sessionOptions(req, res, url) {
    const projectRoot = this.projectRootFromUrl(url);
    const sessionFile = url.searchParams.get("sessionFile") || null;
    if (sessionFile && !(await this.hasKnownSession(sessionFile, projectRoot))) {
      return json(res, 404, { ok: false, error: "会话不存在或不属于当前项目" });
    }
    if (typeof this.getSessionOptions !== "function") throw new Error("IDE 模型功能不可用");
    json(res, 200, { ok: true, ...(await this.getSessionOptions(projectRoot, sessionFile)) });
  }

  async newSession(req, res) {
    const payload = await readBody(req);
    const projectRoot = validProjectRoot(payload.projectRoot);
    this.assertSessionIdle(projectRoot);
    if (typeof this.onNewSession !== "function") throw new Error("IDE 会话功能不可用");
    json(res, 200, { ok: true, session: await this.onNewSession(projectRoot) });
  }

  async switchSession(req, res) {
    const payload = await readBody(req);
    const projectRoot = validProjectRoot(payload.projectRoot);
    const file = typeof payload.file === "string" ? payload.file : "";
    if (!(await this.hasKnownSession(file, projectRoot))) {
      return json(res, 404, { ok: false, error: "会话不存在或不属于当前项目" });
    }
    this.assertSessionIdle(projectRoot);
    if (typeof this.onSwitchSession !== "function") throw new Error("IDE 会话功能不可用");
    json(res, 200, { ok: true, session: await this.onSwitchSession(projectRoot, file) });
  }

  async setModel(req, res) {
    const payload = await readBody(req);
    const projectRoot = validProjectRoot(payload.projectRoot);
    const sessionFile = typeof payload.sessionFile === "string" ? payload.sessionFile : "";
    if (sessionFile && !(await this.hasKnownSession(sessionFile, projectRoot))) {
      return json(res, 404, { ok: false, error: "会话不存在或不属于当前项目" });
    }
    if (typeof payload.provider !== "string" || !payload.provider.trim()) throw new Error("供应商参数无效");
    if (typeof payload.modelId !== "string" || !payload.modelId.trim()) throw new Error("模型参数无效");
    if (typeof this.onSetModel !== "function") throw new Error("IDE 模型功能不可用");
    json(res, 200, {
      ok: true,
      ...(await this.onSetModel({
        projectRoot,
        sessionFile: sessionFile || null,
        provider: payload.provider,
        modelId: payload.modelId,
      })),
    });
  }

  async setThinkingLevel(req, res) {
    const payload = await readBody(req);
    const projectRoot = validProjectRoot(payload.projectRoot);
    const sessionFile = typeof payload.sessionFile === "string" ? payload.sessionFile : "";
    if (sessionFile && !(await this.hasKnownSession(sessionFile, projectRoot))) {
      return json(res, 404, { ok: false, error: "会话不存在或不属于当前项目" });
    }
    if (typeof payload.level !== "string" || !payload.level.trim()) throw new Error("思考强度参数无效");
    if (typeof this.onSetThinkingLevel !== "function") throw new Error("IDE 思考强度功能不可用");
    json(res, 200, {
      ok: true,
      ...(await this.onSetThinkingLevel({
        projectRoot,
        sessionFile: sessionFile || null,
        level: payload.level,
      })),
    });
  }

  projectRootFromUrl(url) {
    return validProjectRoot(url.searchParams.get("projectRoot") || "");
  }

  assertSessionIdle(projectRoot) {
    const requestId = this.projectReviews.get(projectRoot);
    if (requestId && this.reviews.has(requestId)) throw new Error("当前审查正在运行，请先停止后切换会话");
  }

  filterSessions(sessions, projectRoot) {
    return (Array.isArray(sessions) ? sessions : []).filter((session) => {
      if (!session || typeof session.file !== "string" || !session.file.endsWith(".jsonl")) return false;
      if (!session.cwd) return false;
      return samePath(session.cwd, projectRoot, this.fs);
    }).map((session) => ({
      file: session.file,
      id: session.id || null,
      cwd: session.cwd,
      timestamp: session.timestamp || null,
      name: session.name || null,
      title: session.title || session.name || "未命名会话",
      mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
    }));
  }

  async hasKnownSession(file, projectRoot) {
    if (!file || !file.endsWith(".jsonl") || typeof this.getSessions !== "function") return false;
    // Session files live outside the project directory, so membership is
    // checked against the same metadata source used by the list endpoint.
    const sessions = this.filterSessions(await this.getSessions(projectRoot), projectRoot);
    return sessions.some((session) => samePath(session.file, file, this.fs));
  }

  forwardChannelEvent({ sessionFile, event }) {
    const requests = this.sessionReviews.get(sessionFile);
    if (!requests) return;
    for (const requestId of [...requests]) this.forwardReviewEvent(requestId, event);
  }

  enqueueNavigation(input) {
    const item = navigationPayload(input);
    if (this.navigation.length >= MAX_NAVIGATION_QUEUE) throw new Error("待处理导航过多");
    this.navigation.push(item);
    if (!this.hasProjectClient(item.projectRoot) && typeof this.onOpenProject === "function" && !this.openingProjects.has(item.projectRoot)) {
      this.openingProjects.add(item.projectRoot);
      Promise.resolve(this.onOpenProject(item.projectRoot))
        .catch((error) => this.publish({ type: "navigation.error", ...item, error: errorMessage(error) }))
        .finally(() => this.openingProjects.delete(item.projectRoot));
    }
    this.publish({ type: "navigation.open", ...item });
    return item;
  }

  hasProjectClient(projectRoot) {
    const root = path.resolve(projectRoot);
    return [...this.clients].some((client) => client.projectRoot === root);
  }

  pendingNavigation(res, url) {
    const root = url.searchParams.get("projectRoot");
    const projectRoot = root ? validProjectRoot(root) : "";
    const items = this.navigation.filter((item) => !projectRoot || item.projectRoot === projectRoot);
    json(res, 200, { ok: true, items });
  }

  async ackNavigation(req, res) {
    const payload = await readBody(req);
    const id = String(payload.id || "");
    const index = this.navigation.findIndex((item) => item.id === id);
    if (index < 0) return json(res, 404, { ok: false, error: "导航请求不存在" });
    this.navigation.splice(index, 1);
    json(res, 200, { ok: true });
  }
}

function eventFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function samePath(left, right, fsImpl = fs) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value)).replace(/[\\/]+$/, "");
    let canonical = resolved;
    try { canonical = fsImpl.realpathSync(resolved); } catch { /* 目标可能是尚未落盘的新会话。 */ }
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  return normalize(left) === normalize(right);
}

module.exports = {
  IdeBridge,
  eventPath,
  navigationPayload,
  projectPath,
};
