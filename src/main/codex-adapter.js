"use strict";

const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { CODEX } = require("./chat-kernels");
const { CodexSession } = require("./codex-session");
const { CodexTurn, promptInput, restoreTurn } = require("./codex-turn");
const { CodexRequests } = require("./codex-requests");
const { codexError } = require("./codex-server");
const { diagramTool, diagramGuidance } = require("./extensions/diagram-spec");
const { ANSWER_GUIDANCE } = require("./agent-guidance");

// Thread creation takes a sandbox name, while turns and live settings take
// the structured policy. Send both explicitly so a reused thread cannot keep
// an earlier turn's broader access.
function codexPermissions(mode) {
  switch (mode) {
    case "read-only":
      return { approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } };
    case "workspace-write":
      return { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: {
        type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      } };
    case "danger-full-access":
      return { approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } };
    default: throw new Error("无效的 Codex 权限模式。");
  }
}

function effortFor(model, requested) {
  const levels = model.levels;
  if (levels.includes(requested)) return requested;
  if (["off", "minimal"].includes(requested)) return levels[0];
  return levels.includes(model.defaultEffort) ? model.defaultEffort : levels[0];
}

// The channel participates in the same pool as Pi/ACP. Empty tabs and parked
// spares do not create remote threads, launch MCP servers or use model quota.
class CodexAdapter extends EventEmitter {
  constructor({ sessionsRoot, codexKernel, artifactBridge, desktop, isFullAccess = () => desktop?.fullAccess === true }) {
    super();
    this.root = sessionsRoot;
    this.desktop = desktop;
    this.isFullAccess = isFullAccess;
    this.kernel = codexKernel;
    this.artifactBridge = artifactBridge;
    this.running = false;
    this.event = msg => {
      // The pool reads busy synchronously while handling agent_settled.
      if (msg.type === "agent_settled") this.settling = false;
      this.emit("event", msg);
    };
    this.ui = new CodexRequests((id, result) => this.server.write({ id, result }), this.event);
  }

  get pending() { return this.server?.pending; }
  get busy() { return !!(this.turn || this.starting || this.compacting || this.settling || this.changingPermission); }

  // 全局开关只影响执行，不改写当前会话持久化的权限。
  get effectivePermission() {
    if (this.desktop?.planTurn || this.desktop?.isPlan?.()) return "read-only";
    return this.isFullAccess() ? "danger-full-access" : this.session.permissionMode;
  }

  start({ cwd, initialModelId, initialThinkingLevel, resumeSessionFile }) {
    this.running = true;
    this.cwd = cwd;
    this.ready = this.open(resumeSessionFile, initialModelId, initialThinkingLevel);
  }

  async open(file, modelId, level) {
    if (this.busy) throw new Error("请先结束当前任务。");
    const session = file ? await CodexSession.load(this.root, this.cwd, file) : new CodexSession(this.root, this.cwd);
    const status = await this.kernel.status();
    const id = session.modelId || modelId;
    const model = id ? status.models.find(m => m.id === id) : status.models[0];
    if (!model && !file) throw new Error(status.error || "Codex 没有此订阅模型，请刷新模型列表。");
    if (!this.running) throw new Error("Codex 频道已停止。");
    await this.session?.writes;
    this.disconnect();
    this.model = model || { provider: CODEX, api: CODEX, id, name: id, levels: ["off"], input: ["text"] };
    session.modelId = this.model.id;
    session.thinkingLevel = effortFor(this.model, session.thinkingLevel || level);
    if (!file) {
      session.accountKey = this.kernel.accountKey();
      session.linked = status.sameAccount;
    }
    const permission = file && this.kernel.readPermission?.(session);
    session.permissionMode = ["read-only", "danger-full-access"].includes(permission) ? permission : "workspace-write";
    this.session = session;
    if (file && status.connected && this.kernel.accountKey() === session.accountKey) {
      // A paired client may have continued the thread while this tab was
      // unloaded. Keep the existing mirror readable even if Codex is offline.
      try { await this.connect(); }
      catch (error) {
        this.disconnect();
        this.emit("stderr", codexError(error.message));
      }
    }
    this.emit("session_updated");
  }

  disconnect() {
    this.ui.clear();
    clearTimeout(this.compactTimer);
    const server = this.server;
    this.server = null;
    this.serverReady = null;
    this.attached = false;
    server?.stop();
  }

  desktopRequest({ id, method, params }) {
    if (this.desktop && method === "item/tool/call" && params && !params.namespace &&
        this.turn && params.threadId === this.session.threadId && params.turnId === this.turn.id) {
      const server = this.server;
      this.desktop.callTool(params.tool, params.arguments || {}, { toolCallId: params.callId }).then(reply => {
        if (server !== this.server) return;
        if (reply.review && this.turn?.id === params.turnId) this.turn.toolReviews.set(params.callId, reply.review);
        const contentItems = reply.content.map(part => part.type === "image"
          ? { type: "inputImage", imageUrl: "data:" + part.mimeType + ";base64," + part.data }
          : { type: "inputText", text: part.text });
        server.write({ id, result: { success: !reply.isError, contentItems } });
      }).catch(error => { if (server === this.server) server.unsupported(id); this.emit("stderr", error.message); });
      return true;
    }
    if (!this.artifactBridge || method !== "item/tool/call" || params?.tool !== diagramTool.name ||
        params.namespace || params.threadId !== this.session.threadId || params.turnId !== this.turn?.id || !this.turn) return false;
    let result;
    try {
      const data = this.artifactBridge.handle({ action: diagramTool.name, args: params.arguments,
        toolCallId: params.callId, cwd: this.cwd, sessionFile: this.session.file });
      result = { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(data) }] };
    } catch (error) {
      result = { success: false, contentItems: [{ type: "inputText", text: error.message }] };
    }
    this.server.write({ id, result });
    return true;
  }

  /** Open only the shared transport for a mobile composer. This creates no thread and uses no turn. */
  async prepareServer() {
    const session = this.session;
    if (session.writeError) throw new Error("本地会话保存失败，请检查存储路径。");
    if (!this.server) {
      const server = this.kernel.serverFor(this.cwd);
      this.server = server;
      server.on("notification", (method, params) => {
        if (this.server === server) this.notify(method, params);
      });
      server.on("request", request => {
        if (this.server === server && !this.desktopRequest(request) &&
            !this.ui.receive(request, session.threadId, this.effectivePermission,
              this.desktop && !session.desktopTools ? this.turn?.id : null,
              this.turn?.fullAccess && this.isFullAccess() ? this.turn.id : null)) server.unsupported(request.id);
      });
      server.on("exit", info => {
        if (this.server !== server) return;
        this.disconnect();
        if (this.turn) void this.settle({ status: "failed", error: { message: "Codex 进程意外退出。" } });
        if (this.compacting) this.endCompact("Codex 进程意外退出。");
        this.emit("stderr", "Codex app-server exited: " + info.code);
      });
      this.serverReady = server.start();
    }
    const current = this.server;
    try { await this.serverReady; }
    catch (error) {
      if (this.server === current) this.disconnect();
      throw error;
    }
    if (this.server !== current) throw new Error("Codex 连接已关闭。");
  }

  /** Verify live identity on every use. Only a real action may start or resume a thread. */
  async connect() {
    const session = this.session;
    await this.prepareServer();
    const identity = await this.kernel.verify(this.server, session.accountKey);
    if (session.linked && !identity.linked) throw new Error("ChatGPT 订阅账号已切换或退出，请新建会话。");
    if (!this.kernel.snapshot().models.some(m => m.id === session.modelId)) {
      throw new Error("当前 Codex 账号无法使用此模型，请重新选择。");
    }
    if (!this.attached) {
      const previous = session.threadId;
      const sandbox = this.effectivePermission;
      const { approvalPolicy, approvalsReviewer } = codexPermissions(sandbox);
      // The app-server only accepts dynamicTools when starting a new thread.
      // Legacy threads can mount the session's loopback tools via a per-thread
      // configuration override without writing a global Codex configuration.
      const endpoint = previous && !session.desktopTools && this.desktop ? await this.desktop.attach() : null;
      const info = await this.server.request(previous ? "thread/resume" : "thread/start", {
        ...(previous ? { threadId: previous, excludeTurns: true } : {}),
        ...(endpoint ? { config: { mcp_servers: { pi_desktop_session: { url: endpoint.url, http_headers: { Authorization: endpoint.headers[0].value } } } } } : {}),
        ...(!previous && this.artifactBridge ? { dynamicTools: (this.desktop?.definitions() || [diagramTool]).map(({ name, description, inputSchema }) =>
          ({ type: "function", name, description, inputSchema, deferLoading: false })) } : {}),
        cwd: this.cwd, model: session.modelId, modelProvider: "openai",
        approvalPolicy, approvalsReviewer, sandbox,
        developerInstructions: "你在 PI Desktop 中工作。请使用用户的语言回复，使用 Markdown 展示结果。\n" + ANSWER_GUIDANCE + "\n" +
          (endpoint ? "恢复旧会话时，桌面工具可通过 tool_search 检索 pi_desktop_session 下的工具名。" : "") +
          (this.desktop ? this.desktop.guidance() : this.artifactBridge ? "若工具列表包含 draw_diagram，" + diagramGuidance : "") +
          (process.platform === "win32" ? "网页调试优先用无头 Playwright。用户要求调试项目内 Windows 程序时，可在项目目录运行 node \"" +
            require("node:path").join(__dirname, "window-debug.js") +
            "\" inspect|screenshot|invoke|select|toggle|fill PID [ref] [value]。只操作获授权的测试窗口，先 inspect 获取控件 ref，截图按项目文件路径返回，勿输入隐私数据。" : ""),
      });
      if (!info?.thread?.id || (previous && previous !== info.thread.id) || info.modelProvider !== "openai") {
        this.disconnect();
        throw new Error("Codex 会话或供应商校验失败，已停止发送。");
      }
      session.threadId = info.thread.id;
      if (!previous && this.desktop) session.desktopTools = true;
      if (previous && session.lastTurnId) await this.restoreRemoteTurns();
      this.attached = true;
    }
    return identity;
  }

  async restoreRemoteTurns() {
    const session = this.session;
    const missing = [];
    let cursor, found = false;
    const seen = new Set();
    do {
      const page = await this.server.request("thread/turns/list", {
        threadId: session.threadId, sortDirection: "desc", limit: 16, itemsView: "full", cursor,
      });
      for (const turn of page.data) {
        if (turn.id === session.lastTurnId) { found = true; break; }
        missing.push(turn);
      }
      cursor = page.nextCursor;
      if (found || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (seen.size < 64);
    // A native rollback/branch may have removed the local anchor. Never
    // append a different branch over the user's existing local transcript.
    if (!found) throw new Error("Codex 会话分支已变化，请在官方客户端确认历史后新建会话。");
    for (const turn of missing.reverse()) {
      const restored = await restoreTurn(session, turn);
      if (restored) {
        this.turn = restored;
        this.turn.emit = this.event;
        this.event({ type: "agent_start" });
      }
    }
  }

  notify(method, params) {
    if (params.threadId && params.threadId !== this.session.threadId) return;
    if (method === "serverRequest/resolved") return this.ui.clear(params.requestId);
    if (method === "thread/tokenUsage/updated" && !this.turn && !this.starting?.events) {
      // A resume carries totals for turns performed by other clients, too.
      // Establish the new baseline instead of charging them to our next turn.
      return this.session.syncTokens(params.tokenUsage);
    }
    if (this.compacting && (method === "turn/completed" || method === "thread/compacted")) {
      return this.endCompact(params.turn?.error?.message);
    }
    // Notifications can precede the turn/start acknowledgement on stdio.
    if (this.starting?.events) {
      this.starting.events.push([method, params]);
      return;
    }
    const id = params.turnId || params.turn?.id;
    if (this.attached && !this.turn && method === "turn/started" && id && id !== this.session.lastTurnId) {
      // A turn started by a paired client is part of the same native thread.
      this.turn = new CodexTurn({ id, session: this.session, emit: this.event });
    }
    if (!this.turn || (id && id !== this.turn.id)) return;
    if (method === "turn/completed") void this.settle(params.turn);
    else this.turn.notify(method, params);
  }

  async settle(result) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.settling = true;
    clearTimeout(this.stopTimer);
    this.ui.clear();
    await turn.settle(result);
  }

  async prompt(cmd) {
    if (this.busy) throw new Error("Codex 正在执行，请先停止或排队。");
    const user = promptInput(cmd);
    if (cmd.composerInput) user.input.push(cmd.composerInput);
    const start = { cancelled: false };
    this.starting = start;
    try {
      const identity = await this.connect();
      if (this.turn) throw new Error("远程设备正在处理此会话，请等待本轮结束。");
      if (start.cancelled) throw Object.assign(new Error("已取消发送。"), { cancelled: true });
      // An explicit speed belongs to the native thread. CLI-only logins do not
      // need a second Pi subscription. Inherit the linked default until set.
      const speed = this.session.fastMode ?? (identity.linked ? !!identity.fast : this.kernel.snapshot().fastMode || undefined);
      const tier = speed && this.model.fastTier ? this.model.fastTier : null;
      const level = this.session.thinkingLevel;
      const clientId = randomUUID();
      const context = await this.desktop?.context(cmd.message);
      const additionalContext = context ? { pi_desktop: { kind: "untrusted", value: context } } : undefined;
      if (start.cancelled) throw Object.assign(new Error("已取消发送。"), { cancelled: true });
      start.events = [];
      const mode = this.effectivePermission;
      const fullAccess = mode === "danger-full-access" && this.isFullAccess();
      const { turn } = await this.server.request("turn/start", {
        threadId: this.session.threadId, input: user.input, additionalContext, model: this.model.id, clientUserMessageId: clientId,
        ...codexPermissions(mode),
        ...(this.model.reasoning ? { effort: level === "off" ? "none" : level } : {}),
        ...(speed !== undefined ? { serviceTier: tier || "default" } : {}),
      });
      if (!turn?.id) throw new Error("Codex 未能启动本轮任务。");
      this.turn = new CodexTurn({ id: turn.id, user: user.message, clientId, tier, session: this.session, emit: this.event });
      this.turn.fullAccess = fullAccess && !start.cancelled;
      this.starting = null;
      for (const [method, params] of start.events) this.notify(method, params);
      if (start.cancelled && this.turn) await this.abort();
      return { disposition: "started" };
    } finally {
      this.starting = null;
    }
  }

  async steer(cmd) {
    const turn = this.turn;
    if (!turn) throw new Error("本轮已结束。");
    const { input, message } = promptInput(cmd);
    const clientUserMessageId = randomUUID();
    turn.steers.set(clientUserMessageId, message);
    try {
      await this.server.request("turn/steer", {
        threadId: this.session.threadId, expectedTurnId: turn.id, input, clientUserMessageId,
      });
    } catch (error) {
      turn.steers.delete(clientUserMessageId);
      throw error;
    }
  }

  async abort() {
    if (this.starting) this.starting.cancelled = true;
    const turn = this.turn;
    if (!turn) return;
    turn.fullAccess = false;
    clearTimeout(this.stopTimer);
    const stop = () => {
      if (turn !== this.turn) return;
      this.disconnect();
      void this.settle({ status: "interrupted" });
    };
    this.stopTimer = setTimeout(stop, 5000);
    try { await this.server.request("turn/interrupt", { threadId: this.session.threadId, turnId: turn.id }, 4500); }
    catch { stop(); }
  }

  endCompact(error) {
    this.compacting = false;
    clearTimeout(this.compactTimer);
    this.event({ type: "compaction_end", ...(error ? { error: codexError(error) } : {}) });
  }

  async setPermission({ mode, sessionId, confirmed }) {
    const session = this.session;
    const policy = codexPermissions(mode);
    if (sessionId !== session.id || session.accountKey !== this.kernel.accountKey()) throw new Error("Codex 会话或账号已切换。");
    if (this.ui.pending.size) throw new Error("请先处理当前审批。");
    if (mode === session.permissionMode) return { permissionMode: mode };
    if (mode === "danger-full-access" && confirmed !== true) throw new Error("请先确认开启完全访问。");
    this.changingPermission = true;
    const update = settings => this.server.request("thread/settings/update", { threadId: session.threadId, ...settings });
    try {
      if (this.attached) await update(policy);
      try {
        this.kernel.savePermission(session, mode);
      } catch (error) {
        if (this.attached) await update(codexPermissions(session.permissionMode)).catch(() => this.disconnect());
        throw error;
      }
      session.permissionMode = mode;
      return { permissionMode: mode };
    } finally {
      this.changingPermission = false;
    }
  }

  async command(cmd) {
    const s = this.session;
    if (this.busy && ["set_model", "set_thinking_level", "set_fast_mode", "set_codex_permission", "compact"].includes(cmd.type)) throw new Error("请等本轮完成后再操作。");
    switch (cmd.type) {
      case "get_state":
        return { backend: "codex", sessionFile: s.file, sessionId: s.id, sessionName: s.name, model: this.model,
          permissionMode: s.permissionMode, fastMode: s.fastMode ?? (this.kernel.snapshot().fastMode === true),
          thinkingLevel: s.thinkingLevel, isStreaming: !!this.turn, isCompacting: !!this.compacting,
          autoCompactionEnabled: true, messageCount: s.messageCount, agentVersion: this.kernel.snapshot().version };
      case "get_available_models": return { models: this.kernel.snapshot().models };
      case "get_available_thinking_levels": return { levels: this.model.levels, currentLevel: s.thinkingLevel };
      case "get_commands": return { commands: await this.desktop?.commands([], cmd.refresh === true) || [] };
      case "get_messages": return { messages: this.turn?.messages || [] };
      case "get_session_stats": return s.stats();
      case "get_queue": case "clear_queue": return { steering: [], followUp: [] };
      case "set_model": {
        const model = this.kernel.snapshot().models.find(m => m.id === cmd.modelId);
        if (!model || (cmd.provider && cmd.provider !== CODEX)) throw new Error("此模型不在 Codex 官方目录中。");
        if (s.accountKey !== this.kernel.accountKey()) throw new Error("Codex 账号已更换，请新建会话。");
        s.modelId = model.id;
        this.model = model;
        s.thinkingLevel = effortFor(model, s.thinkingLevel);
        if (s.written) {
          s.append({ type: "model_change", provider: CODEX, modelId: s.modelId });
          s.append({ type: "thinking_level_change", thinkingLevel: s.thinkingLevel });
        }
        return model;
      }
      case "set_thinking_level":
        s.thinkingLevel = effortFor(this.model, cmd.level);
        if (s.written) s.append({ type: "thinking_level_change", thinkingLevel: s.thinkingLevel });
        return { level: s.thinkingLevel };
      case "set_codex_permission": return this.setPermission(cmd);
      case "set_fast_mode": {
        if (typeof cmd.enabled !== "boolean" || !this.model.fastTier || this.model.id !== cmd.modelId)
          throw new Error("当前模型不支持 Fast 或模型已切换，请刷新会话。");
        if (s.accountKey !== this.kernel.accountKey()) throw new Error("Codex 账号已更换，请新建会话。");
        s.fastMode = cmd.enabled;
        if (s.written) {
          s.append({ type: "custom", customType: "pi-desktop:codex-fast", data: { enabled: s.fastMode } });
          await s.writes;
          if (s.writeError) throw new Error("未能保存速度设置，请检查会话存储。");
        }
        this.event({ type: "fast_mode", enabled: s.fastMode });
        return { fastMode: s.fastMode };
      }
      case "new_session": await this.open(null, s.modelId, s.thinkingLevel); return { cancelled: false };
      case "switch_session": await this.open(cmd.sessionPath); return { cancelled: false };
      case "set_session_name":
        s.name = String(cmd.name || "").trim();
        if (s.written) s.append({ type: "session_info", name: s.name });
        return { name: s.name };
      case "prompt": return this.prompt(cmd);
      case "steer": return this.steer(cmd);
      case "abort": return this.abort();
      case "extension_ui_response": return this.ui.respond(cmd);
      case "compact":
        if (!s.written) throw new Error("会话还没有内容。");
        await this.connect();
        this.compacting = true;
        this.event({ type: "compaction_start" });
        this.compactTimer = setTimeout(() => this.endCompact("Codex 压缩超时，请刷新会话。"), 300000);
        this.compactTimer.unref();
        try { await this.server.request("thread/compact/start", { threadId: s.threadId }); }
        catch (error) { this.endCompact(error.message); throw error; }
        return {};
      default: throw new Error("Codex 内核不支持此操作。");
    }
  }

  async sendCommand(cmd) {
    const response = { type: "response", command: cmd.type };
    try {
      await this.ready;
      if (!this.running) throw new Error("Codex 频道已停止。");
      return { ...response, success: true, data: await this.command(cmd) };
    } catch (error) {
      return { ...response, success: false, error: codexError(error.message), ...(error.cancelled ? { cancelled: true } : {}) };
    }
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.stopTimer);
    if (this.starting) this.starting.cancelled = true;
    this.disconnect();
    if (this.turn) void this.settle({ status: "interrupted" });
    this.emit("exit", { intentional: true });
  }
}

module.exports = { CodexAdapter };
