"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const { StringDecoder } = require("string_decoder");
const EventEmitter = require("events");
const {
  capabilityError,
  approvalPolicyForMode,
  buildKernelLaunch,
  normalizePermissionMode,
  sandboxModeForMode,
  sandboxPolicyForMode,
} = require("./agent-kernels");
const { AGENT_GUIDANCE } = require("./agent-guidance");
const { normalizeUsage } = require("./codex-usage");
const { resolveServiceTier } = require("./usage-records");

const DESKTOP_DEVELOPER_INSTRUCTIONS = [
  ...AGENT_GUIDANCE,
  "You are operating inside PI Desktop.",
  "For coding tasks, inspect the workspace and perform the requested changes directly.",
  "Do not stop after announcing a plan or saying what you will inspect; continue through implementation and focused verification in the same turn.",
  "Only finish the turn after the requested work is complete, or after reporting a concrete blocker that requires a user decision.",
].join("\n");

// Windows PowerShell 5.1 defaults text-file reads to the system ANSI code page
// (often GBK on Chinese installations), while the workspace files are UTF-8.
// Keep this guidance Codex-specific because its app-server owns command execution.
const WINDOWS_TEXT_ENCODING_INSTRUCTIONS = [
  "On Windows, treat workspace text files as UTF-8 unless the file declares another encoding.",
  "When using Windows PowerShell 5.1, always read UTF-8 files with Get-Content -Encoding UTF8 (or set $PSDefaultParameterValues['*:Encoding']='UTF8' before a read); never rely on the default Get-Content encoding.",
  "When using Python or Node.js to read workspace text, pass encoding='utf-8' or 'utf8' explicitly.",
  "When a Windows PowerShell command emits text for the user, set $OutputEncoding and [Console]::OutputEncoding to UTF-8, and use chcp 65001 when needed, so Chinese output stays readable.",
].join("\n");

// Codex app-server speaks JSON-RPC over JSONL. The rest of PI Desktop speaks
// the Pi RPC event dialect, so this adapter owns all protocol translation.
class CodexAdapter extends EventEmitter {
  constructor({ executable, env, runtime, permissionMode = "workspace", fastMode = false, spawnFn = spawn, fsImpl = fs, platform = process.platform } = {}) {
    super();
    this.executable = executable;
    this.runtime = runtime;
    this.extraEnv = env || {};
    this.spawnFn = spawnFn;
    this.fsImpl = fsImpl;
    this.platform = platform;
    this.permissionMode = normalizePermissionMode(permissionMode);
    this.fastMode = fastMode === true;
    this.turnServiceTier = null;
    this.proc = null;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.nextId = 1;
    this.threadId = null;
    this.thread = null;
    this.threadStartPromise = null;
    this.sessionFile = null;
    this.sessionNameExplicit = false;
    this.cwd = null;
    this.intentionalStop = false;
    this.messages = [];
    this.activeAssistantMessage = null;
    this.turnActive = false;
    this.turnId = null;
    this.generation = 0;
    this.model = null;
    this.effort = "off";
    this.modelCatalog = null;
    this.modelListPromise = null;
    this.kernel = "codex";
    this.capabilities = {
      rpc: true,
      tools: true,
      history: true,
      model: true,
      thinking: true,
      extensions: false,
      fork: true,
    };
  }

  get running() { return !!this.proc; }

  setFastMode(enabled) {
    this.fastMode = enabled === true;
    return this.fastMode;
  }

  /**
   * 运行中切换权限档位：sandbox / approvalPolicy 随下一轮 turn/start 生效，
   * 已经在跑的回合不受影响，也不需要重建 thread。
   */
  setPermissionMode(mode) {
    this.permissionMode = normalizePermissionMode(mode);
    return this.permissionMode;
  }

  start({ cwd }) {
    this.stop();
    this.intentionalStop = false;
    this.cwd = cwd;
    this.threadId = null;
    this.thread = null;
    this.threadStartPromise = null;
    this.sessionFile = null;
    this.sessionNameExplicit = false;
    this.messages = [];
    this.activeAssistantMessage = null;
    this.turnActive = false;
    this.turnId = null;
    this.modelCatalog = null;
    this.modelListPromise = null;
    const generation = ++this.generation;
    if (!this.executable) throw new Error("Codex CLI path is empty");
    const launch = buildKernelLaunch({ id: "codex", path: this.executable }, {
      runtime: this.runtime, cwd, env: this.extraEnv,
      platform: this.platform,
      fsImpl: this.fsImpl,
    });
    const proc = this.spawnFn(launch.executable, launch.args, {
      cwd,
      env: { ...process.env, ...this.extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: launch.windowsVerbatimArguments === true,
    });
    this.proc = proc;
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    proc.stdout.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try { this._dispatch(JSON.parse(line), proc); } catch (error) { this.emit("protocol_error", error); }
      }
    });
    proc.stderr.on("data", (chunk) => {
      if (this.proc === proc && this.generation === generation) this.emit("stderr", chunk.toString());
    });
    proc.on("error", (error) => {
      if (this.proc !== proc || this.generation !== generation) return;
      this.emit("spawn_error", error);
      this._rejectAll(error);
    });
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc || this.generation !== generation) return;
      this.proc = null;
      this._rejectAll(new Error(`codex app-server exited (code=${code}, signal=${signal})`));
      this.serverRequests.clear();
      this.emit("exit", { code, signal, intentional: this.intentionalStop });
    });
    proc.on("close", () => { buffer += decoder.end(); });

    return this.sendRpc("initialize", {
      clientInfo: { name: "PI Desktop", title: "PI Desktop", version: "1.5.13" },
      capabilities: { experimentalApi: true },
    }, { timeoutMs: 30000 }).then((response) => {
      this._sendNotification("initialized", {});
      return response;
    });
  }

  _dispatch(message, sourceProc = this.proc) {
    if (this.runtime) message = this.runtime.mapMessage(message, "toHostPath");
    if (!this.proc || this.proc !== sourceProc || !message || typeof message !== "object") return;
    if (message.id != null && message.method) {
      this._handleServerRequest(message);
      return;
    }
    if (message.id != null && this.pending.has(String(message.id))) {
      const item = this.pending.get(String(message.id));
      this.pending.delete(String(message.id));
      if (item.timer) clearTimeout(item.timer);
      if (message.error) item.reject(rpcError(message.error));
      else item.resolve({ type: "response", success: true, data: message.result });
      return;
    }
    // Server-initiated requests also carry an id. Ignoring them leaves Codex
    // waiting forever at an approval/tool prompt.
    this._handleNotification(message);
  }

  _handleNotification(message) {
    const params = message.params || {};
    const method = String(message.method || "");
    const type = String(params.type || "");
    if (method === "thread/started" && params.thread) this._adoptThread(params.thread);
    if (method === "serverRequest/resolved") {
      const requestId = params.requestId;
      for (const [id, request] of this.serverRequests) {
        if (String(request.wireId) === String(requestId)) {
          this.serverRequests.delete(id);
          this.emit("event", { type: "codex_ui_resolved", id });
        }
      }
    }

    const item = params.item || null;
    const itemType = item && String(item.type || "");
    if (method === "item/started" && item) {
      if (itemType === "agentMessage") {
        const message = { role: "assistant", content: "", timestamp: Date.now() };
        this.messages.push(message);
        this.activeAssistantMessage = message;
        this.emit("event", { type: "message_start", message: { role: "assistant", content: "", timestamp: Date.now() } });
      } else if (isToolItem(itemType)) {
        this.emit("event", {
          type: "tool_execution_start",
          toolCallId: item.id || `codex-${Date.now()}`,
          toolName: toolNameForItem(item),
          args: toolArgsForItem(item),
        });
      }
    }
    if (isAssistantDelta(method)) {
      const delta = String(params.delta || params.text || (params.item && params.item.text) || "");
      if (delta) {
        const message = this.activeAssistantMessage || this.messages[this.messages.length - 1];
        if (message && message.role === "assistant") {
          message.content = `${message.content || ""}${delta}`;
          this.activeAssistantMessage = message;
        } else {
          this.activeAssistantMessage = { role: "assistant", content: delta };
          this.messages.push(this.activeAssistantMessage);
        }
        this.emit("event", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
      }
    }
    if (method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta") {
      this.emit("event", {
        type: "tool_execution_update",
        toolCallId: params.itemId || params.id,
        partialResult: { output: params.delta || params.output || "" },
      });
    }
    if (method === "item/completed" && item) {
      if (itemType === "agentMessage") {
        const text = String(item.text || "");
        const message = this.activeAssistantMessage || this.messages[this.messages.length - 1];
        if (message && message.role === "assistant") message.content = text;
        else if (text) this.messages.push({ role: "assistant", content: text });
        this.activeAssistantMessage = null;
        this.emit("event", {
          type: "message_end",
          message: {
            role: "assistant",
            content: text,
            timestamp: message && message.timestamp || Date.now(),
            provider: this.model && this.model.provider || "openai-codex",
            model: this.model && this.model.id || "unknown",
            stopReason: "stop",
            ...(item.phase ? { phase: item.phase } : {}),
            ...(item.usage ? { usage: { ...normalizeUsage(item.usage), serviceTier: resolveServiceTier(item.serviceTier ?? item.service_tier, this.turnServiceTier) } } : {}),
          },
        });
      } else if (isToolItem(itemType)) {
        const toolCallId = item.id || params.itemId || `codex-tool-${Date.now()}`;
        const toolMessage = toolMessageFromItem(item, toolCallId);
        this.messages.push(toolMessage);
        this.emit("event", {
          type: "tool_execution_end",
          toolCallId,
          toolName: toolNameForItem(item),
          result: toolResultForItem(item),
          isError: toolMessage.isError,
        });
      }
    }
    if (isTurnComplete(method, type)) {
      const turn = params.turn || {};
      this.turnActive = false;
      this.turnId = null;
      this.activeAssistantMessage = null;
      const error = turn.error || params.error;
      this.emit("event", {
        type: "agent_end",
        messages: this.messages.slice(),
        ...(error ? { error: error.message || String(error) } : {}),
      });
      this.emit("event", { type: "agent_settled", ...(error ? { error: error.message || String(error) } : {}) });
    }
    if (method === "error" && params.error && this.turnActive) {
      this.emit("event", { type: "agent_end", messages: this.messages.slice(), error: params.error.message || String(params.error) });
    }
  }

  _handleServerRequest(message) {
    const method = String(message.method || "");
    const params = message.params || {};
    if (isApprovalRequest(method)) {
      const id = `codex-request-${String(message.id)}`;
      this.serverRequests.set(id, { wireId: message.id, method, params });
      const isFile = method.includes("fileChange");
      const command = params.command ? `\n\n${params.command}` : "";
      const reason = params.reason ? `\n${params.reason}` : "";
      this.emit("event", {
        type: "extension_ui_request",
        id,
        method: "confirm",
        title: isFile ? "Codex 请求应用文件修改" : "Codex 请求执行操作",
        message: `${isFile ? "Codex 想要修改工作区文件。" : "Codex 想要执行一个工作区操作。"}${reason}${command}`,
        codexMethod: method,
        codexParams: params,
      });
      return;
    }
    if (method === "currentTime/read") {
      this._sendServerResponse(message.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const id = `codex-request-${String(message.id)}`;
      this.serverRequests.set(id, { wireId: message.id, method, params });
      const question = Array.isArray(params.questions) && params.questions[0] || {};
      this.emit("event", {
        type: "extension_ui_request",
        id,
        method: "input",
        title: question.header || "Codex 需要输入",
        message: question.question || "Codex 请求补充信息。",
        placeholder: question.placeholder || "",
        codexMethod: method,
        codexParams: params,
      });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      const id = `codex-request-${String(message.id)}`;
      this.serverRequests.set(id, { wireId: message.id, method, params });
      this.emit("event", {
        type: "extension_ui_request",
        id,
        method: "confirm",
        title: "Codex 需要输入确认",
        message: params.message || "Codex 请求继续执行。",
        codexMethod: method,
        codexParams: params,
      });
      return;
    }
    this._sendServerError(message.id, -32601, `Unsupported Codex request: ${method}`);
  }

  _adoptThread(thread) {
    if (!thread || !thread.id) return;
    this.thread = thread;
    this.threadId = String(thread.id);
    // Keep Codex sessions out of Pi's JSONL history index while retaining a
    // stable, resumable key for the channel pool.
    this.sessionFile = `codex-${this.threadId}`;
    if (thread.model) this.model = normalizeModel(thread.model, thread.modelProvider);
    if (thread.reasoningEffort) this.effort = thread.reasoningEffort;
  }

  getSessionMetadata() {
    if (!this.sessionFile || !this.threadId) return null;
    const firstUser = this.messages.find((message) => message && message.role === "user");
    const title = this.thread && this.thread.name || messageTextValue(firstUser) || "(empty session)";
    return {
      file: this.sessionFile,
      id: this.threadId,
      cwd: this.cwd || "",
      timestamp: this.thread && (this.thread.createdAt || this.thread.created_at || this.thread.timestamp) || null,
      name: this.thread && this.thread.name || null,
      title,
      hasMessages: this.messages.length > 0,
      named: this.sessionNameExplicit,
      model: this.model ? { ...this.model, supportedReasoningEfforts: [...(this.model.supportedReasoningEfforts || [])] } : null,
      thinkingLevel: this.effort || "off",
      mtime: Date.now(),
      size: 0,
      kernel: "codex",
    };
  }

  _sendServerResponse(id, result) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }

  _sendServerError(id, code, message) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  }

  _replyToUi(command) {
    const request = this.serverRequests.get(command.id);
    if (!request) return Promise.reject(new Error("Codex UI request is no longer pending"));
    this.serverRequests.delete(command.id);
    let result;
    if (request.method === "mcpServer/elicitation/request") {
      result = command.cancelled || command.confirmed === false
        ? { action: "decline", content: null }
        : { action: "accept", content: null };
    } else if (request.method === "item/permissions/requestApproval") {
      result = {
        scope: "turn",
        permissions: command.cancelled || command.confirmed === false ? {} : request.params && request.params.permissions || {},
      };
    } else if (request.method === "item/tool/requestUserInput") {
      const questions = Array.isArray(request.params && request.params.questions) ? request.params.questions : [];
      const value = command.cancelled ? "" : String(command.value || "");
      result = {
        answers: questions.map((question) => ({ id: question.id, answer: value })),
      };
    } else {
      result = { decision: command.cancelled || command.confirmed === false ? "decline" : "accept" };
    }
    this._sendServerResponse(request.wireId, result);
    return Promise.resolve({ type: "response", command: command.type, success: true });
  }

  _rejectAll(error) {
    for (const item of this.pending.values()) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  _sendNotification(method, params) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  sendRpc(method, params = {}, { timeoutMs = 30000 } = {}) {
    if (this.runtime) params = this.runtime.mapMessage(params, "toAgentPath");
    if (!this.proc) return Promise.reject(new Error("codex app-server is not running"));
    const id = String(this.nextId++);
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const item = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        item.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          const error = new Error(`timeout waiting for Codex ${method}`);
          error.code = "CODEX_RPC_TIMEOUT";
          reject(error);
        }, timeoutMs);
      }
      this.pending.set(id, item);
      this.proc.stdin.write(message, (error) => {
        if (!error) return;
        if (item.timer) clearTimeout(item.timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async _startThread() {
    if (this.threadId) return this.thread;
    if (this.threadStartPromise) return this.threadStartPromise;
    const developerInstructions = this.platform === "win32" && !(this.runtime && this.runtime.isWsl)
      ? `${DESKTOP_DEVELOPER_INSTRUCTIONS}\n${WINDOWS_TEXT_ENCODING_INSTRUCTIONS}`
      : DESKTOP_DEVELOPER_INSTRUCTIONS;
    this.threadStartPromise = this.sendRpc("thread/start", {
      cwd: this.cwd,
      sandbox: sandboxModeForMode(this.permissionMode),
      approvalPolicy: approvalPolicyForMode(this.permissionMode),
      developerInstructions,
      serviceTier: this.fastMode ? "priority" : null,
    }, { timeoutMs: 30000 })
      .then((response) => {
        const thread = response.data && response.data.thread;
        if (!thread || !thread.id) throw new Error("Codex did not return a thread id");
        this._adoptThread(thread);
        return thread;
      })
      .finally(() => { this.threadStartPromise = null; });
    return this.threadStartPromise;
  }

  async _resumeThread(sessionPath) {
    const value = String(sessionPath || "");
    const threadId = value.startsWith("codex-") ? value.slice("codex-".length) : value;
    const params = value.startsWith("codex-") ? { threadId } : { path: value };
    this.model = null;
    this.effort = "off";
    this.sessionNameExplicit = false;
    const response = await this.sendRpc("thread/resume", params, { timeoutMs: 30000 });
    const thread = response.data && response.data.thread;
    if (!thread || !thread.id) throw new Error("Codex did not return a resumed thread");
    this.messages = messagesFromThread(thread);
    this.activeAssistantMessage = null;
    this._adoptThread(thread);
    return thread;
  }

  async sendCommand(command, options = {}) {
    if (!command || typeof command.type !== "string") throw new TypeError("Codex command is invalid");
    if (command.type === "extension_ui_response") return this._replyToUi(command);
    if (command.type === "get_state") {
      if (!this.threadId) await this._startThread();
      if (!this.model) await this._getModels(options);
      return { type: "response", success: true, data: this._state() };
    }
    if (command.type === "prompt") {
      if (!this.threadId) await this._startThread();
      if (this.turnActive) return Promise.reject(new Error("Codex turn is already running"));
      const text = String(command.message || "");
      const userMessage = userMessageFromCommand(command, text);
      this.messages.push(userMessage);
      // Pi emits the submitted user turn before agent_start. Codex only
      // streams assistant items, so mirror that local event for the renderer.
      this.emit("event", { type: "message_start", message: userMessage });
      this.emit("event", { type: "message_end", message: userMessage });
      this.turnActive = true;
      this.emit("event", { type: "agent_start" });
      try {
        const input = turnInputFromCommand(command, text);
        this.turnServiceTier = this.fastMode ? "priority" : "default";
        const response = await this.sendRpc("turn/start", {
          threadId: this.threadId,
          input,
          cwd: this.cwd,
          sandboxPolicy: sandboxPolicyForMode(this.permissionMode),
          approvalPolicy: approvalPolicyForMode(this.permissionMode),
          ...(this.model && this.model.id ? { model: this.model.id } : {}),
          ...(this.effort && this.effort !== "off" ? { effort: this.effort } : {}),
          serviceTier: this.turnServiceTier === "priority" ? "priority" : null,
        }, options);
        const turn = response.data && response.data.turn;
        this.turnId = turn && turn.id ? String(turn.id) : null;
        return response;
      } catch (error) {
        this.turnActive = false;
        this.turnId = null;
        this.emit("event", { type: "agent_end", messages: this.messages.slice(), error: error.message });
        this.emit("event", { type: "agent_settled", error: error.message });
        throw error;
      }
    }
    if (command.type === "abort") {
      if (!this.threadId || !this.turnId) return { type: "response", success: true, data: {} };
      return this.sendRpc("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, options);
    }
    if (command.type === "get_messages") {
      if (!this.threadId) await this._startThread();
      let response;
      try {
        response = await this.sendRpc("thread/read", { threadId: this.threadId, includeTurns: true }, options);
      } catch (error) {
        // A freshly-created Codex thread is not materialized until its first
        // user turn. The app-server rejects includeTurns for that valid empty
        // state, which should look like an empty history to Pi Desktop.
        if (isUnmaterializedThreadError(error)) {
          this.messages = [];
          this.activeAssistantMessage = null;
          return { type: "response", success: true, data: { messages: [] } };
        }
        throw error;
      }
      const thread = response.data && response.data.thread;
      if (thread) {
        this._adoptThread(thread);
        this.messages = messagesFromThread(thread);
        this.activeAssistantMessage = null;
      }
      return { type: "response", success: true, data: { messages: this.messages.slice() } };
    }
    if (command.type === "get_session_stats") return { type: "response", success: true, data: null };
    if (command.type === "get_available_models") return this._getModels(options);
    if (command.type === "get_available_thinking_levels") {
      if (!this.model) await this._getModels(options);
      const current = this.model && Array.isArray(this.model.supportedReasoningEfforts) ? this.model.supportedReasoningEfforts : [];
      return { type: "response", success: true, data: { levels: current.length ? current : ["off"] } };
    }
    if (command.type === "set_model") {
      if (typeof command.modelId !== "string" || !command.modelId.trim()) throw new TypeError("Codex model id is invalid");
      const catalog = await this._getModels(options);
      const models = catalog.data && Array.isArray(catalog.data.models) ? catalog.data.models : [];
      this.model = models.find((item) => item.id === command.modelId && (!command.provider || item.provider === command.provider))
        || models.find((item) => item.id === command.modelId)
        || normalizeModel({ id: command.modelId, name: command.modelId, reasoning: true }, command.provider);
      this.emit("session_updated");
      return { type: "response", success: true, data: this.model };
    }
    if (command.type === "cycle_model") {
      const catalog = await this._getModels(options);
      const models = catalog.data.models || [];
      const index = Math.max(0, models.findIndex((item) => item.id === (this.model && this.model.id)));
      this.model = models.length ? models[(index + 1) % models.length] : this.model;
      this.emit("session_updated");
      return { type: "response", success: true, data: this.model };
    }
    if (command.type === "set_thinking_level") {
      if (typeof command.level !== "string" || !command.level.trim()) throw new TypeError("Codex thinking level is invalid");
      this.effort = String(command.level || "off");
      this.emit("session_updated");
      return { type: "response", success: true, data: { thinkingLevel: this.effort } };
    }
    if (command.type === "cycle_thinking_level") {
      const levels = (await this.sendCommand({ type: "get_available_thinking_levels" }, options)).data.levels;
      const index = Math.max(0, levels.indexOf(this.effort));
      this.effort = levels[(index + 1) % levels.length] || "off";
      this.emit("session_updated");
      return { type: "response", success: true, data: { thinkingLevel: this.effort } };
    }
    if (command.type === "new_session") {
      if (this.turnActive) return Promise.reject(new Error("Codex turn is still running"));
      if (this.threadStartPromise) await this.threadStartPromise;
      const previousModel = this.model;
      const previousEffort = this.effort;
      this.threadId = null;
      this.thread = null;
      this.threadStartPromise = null;
      this.sessionFile = null;
      this.sessionNameExplicit = false;
      this.messages = [];
      this.activeAssistantMessage = null;
      this.model = null;
      this.effort = "off";
      await this._startThread();
      // Codex resets thread-local defaults when starting a new thread. The
      // desktop selection is a user preference and must survive that reset.
      if (previousModel) this.model = previousModel;
      if (previousEffort) this.effort = previousEffort;
      this.emit("session_updated");
      return { type: "response", success: true, data: { sessionFile: this.sessionFile } };
    }
    if (command.type === "switch_session") {
      if (this.turnActive) return Promise.reject(new Error("Codex turn is still running"));
      await this._resumeThread(command.sessionPath);
      this.sessionNameExplicit = command.named === true;
      if (command.model && typeof command.model.id === "string") this.model = normalizeModel(command.model, command.model.provider);
      if (typeof command.thinkingLevel === "string" && command.thinkingLevel) this.effort = command.thinkingLevel;
      return { type: "response", success: true, data: { sessionFile: this.sessionFile } };
    }
    if (command.type === "set_session_name") {
      if (!this.threadId) await this._startThread();
      const name = String(command.name || "");
      const response = await this.sendRpc("thread/name/set", { threadId: this.threadId, name }, options);
      this.thread = { ...(this.thread || {}), name };
      this.sessionNameExplicit = true;
      this.emit("session_updated");
      return response;
    }
    if (command.type === "delete_session") {
      if (!this.threadId) return { type: "response", success: true, data: {} };
      const response = await this.sendRpc("thread/delete", { threadId: this.threadId }, options);
      return response;
    }
    if (command.type === "compact") {
      if (!this.threadId) await this._startThread();
      return this.sendRpc("thread/compact/start", { threadId: this.threadId }, options);
    }
    if (["set_auto_compaction", "set_auto_retry", "abort_compaction"].includes(command.type)) {
      return { type: "response", success: true, data: {} };
    }
    if (command.type === "get_commands") return { type: "response", success: true, data: { commands: [] } };
    if (command.type === "get_fork_messages") {
      return {
        type: "response",
        success: true,
        data: {
            messages: this.messages
            .filter((message) => message && message.role === "user")
            .map((message, index) => ({ entryId: `codex-user-${index}`, text: messageTextValue(message) })),
        },
      };
    }
    if (command.type === "fork") {
      if (!this.threadId) await this._startThread();
      const response = await this.sendRpc("thread/fork", { threadId: this.threadId }, options);
      const thread = response.data && response.data.thread;
      if (!thread || !thread.id) throw new Error("Codex did not return a forked thread");
      const forkMessages = messagesFromThread(thread);
      if (forkMessages.length) this.messages = forkMessages;
      this.activeAssistantMessage = null;
      this._adoptThread(thread);
      return { type: "response", success: true, data: { sessionFile: this.sessionFile, text: "" } };
    }
    return Promise.reject(capabilityError("codex", command.type));
  }

  async _getModels(options) {
    if (!this.modelCatalog) {
      if (!this.modelListPromise) {
        const catalogOptions = { ...options, timeoutMs: Math.min(Number(options.timeoutMs) || 5000, 5000) };
        this.modelListPromise = this.sendRpc("model/list", { includeHidden: false }, catalogOptions)
          .catch((error) => ({ type: "response", success: true, data: { data: [] }, error }))
          .then((catalog) => { this.modelCatalog = catalog; return catalog; })
          .finally(() => { this.modelListPromise = null; });
      }
      await this.modelListPromise;
    }
    const raw = this.modelCatalog.data && (this.modelCatalog.data.data || this.modelCatalog.data.models) || [];
    const models = raw.map((item) => normalizeModel(item, item.modelProvider || item.provider || "openai-codex")).filter(Boolean);
    if (this.model && !models.some((item) => item.id === this.model.id)) models.unshift(this.model);
    if (!this.model && models.length) this.model = models.find((item) => item.isDefault) || models[0];
    return { type: "response", success: true, data: { models } };
  }

  _state() {
    const model = this.model || (this.thread && this.thread.model ? normalizeModel(this.thread.model, this.thread.modelProvider) : null);
    return {
      sessionFile: this.sessionFile,
      sessionName: this.thread && this.thread.name || "",
      model,
      thinkingLevel: this.effort || "off",
      isStreaming: this.turnActive,
    };
  }

  stop() {
    this.intentionalStop = true;
    this.generation += 1;
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    this._rejectAll(new Error("Codex channel stopped"));
    this.serverRequests.clear();
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
  }
}

function rpcError(error) {
  const message = error && (error.message || error.data && error.data.message) || "Codex request failed";
  const result = new Error(String(message));
  if (error && error.code != null) result.code = error.code;
  return result;
}

function isAssistantDelta(method) {
  // `item/started` and `item/completed` carry a full item, not a delta. Treat
  // them as lifecycle events so a commentary item cannot be appended twice or
  // accidentally close the following final message.
  return /^(item\/agentMessage\/delta|item\/agent_message\/delta|agent_message_delta)$/.test(method);
}

function isTurnComplete(method, type) {
  return /^(turn\/completed|turn\.completed|task_complete|agent_completed)$/.test(method)
    || /^(turn_completed|task_complete|agent_completed)$/.test(type);
}

function isUnmaterializedThreadError(error) {
  const message = String(error && error.message || error || "").toLowerCase();
  return message.includes("thread") && message.includes("not materialized");
}

function userMessageFromCommand(command, text) {
  const images = normalizeImageInputs(command && command.images);
  if (!images.length) return { role: "user", content: text, timestamp: Date.now() };
  return {
    role: "user",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...images.map((item) => item.display),
    ],
    timestamp: Date.now(),
  };
}

function turnInputFromCommand(command, text) {
  const images = normalizeImageInputs(command && command.images);
  const input = [
    ...(text ? [{ type: "text", text }] : []),
    ...images.map((item) => item.wire),
  ];
  return input.length ? input : [{ type: "text", text: "" }];
}

function normalizeImageInputs(images) {
  if (!Array.isArray(images)) return [];
  return images.map((image) => {
    if (!image || typeof image !== "object") return null;
    const raw = String(image.data || "").trim();
    if (!raw) return null;
    const mimeType = normalizeImageMime(image.mimeType);
    const dataUrl = /^data:image\//i.test(raw) ? raw : `data:${mimeType};base64,${raw}`;
    const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
    return {
      wire: { type: "image", url: dataUrl },
      display: { type: "image", data, mimeType },
    };
  }).filter(Boolean);
}

function normalizeImageMime(value) {
  const mime = String(value || "image/png").trim().toLowerCase();
  return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : "image/png";
}

function messageTextValue(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
  return "";
}

function isApprovalRequest(method) {
  return /^(item\/(commandExecution|fileChange|permissions)\/requestApproval|execCommandApproval|commandExecutionApproval)$/.test(method);
}

function isToolItem(type) {
  return ["commandExecution", "fileChange", "mcpToolCall", "collabToolCall", "webSearch", "imageGeneration"].includes(type);
}

function toolNameForItem(item) {
  if (!item) return "tool";
  if (item.type === "commandExecution") return "bash";
  if (item.type === "fileChange") {
    const kind = String(item.kind || item.changeType || item.operation || "").toLowerCase();
    if (["create", "write", "add"].includes(kind)) return "write";
    if (["edit", "modify", "update"].includes(kind)) return "edit";
    return "apply_patch";
  }
  return item.tool || item.name || item.type;
}

function toolArgsForItem(item) {
  if (!item) return {};
  if (item.type === "commandExecution") return { command: item.command || "", cwd: item.cwd || "" };
  if (item.type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const firstChange = changes.find((change) => change && typeof change === "object") || {};
    const path = item.path || item.filePath || firstChange.path || firstChange.filePath || "";
    const diffs = changes.map((change) => change && (change.diff || change.patch)).filter((diff) => typeof diff === "string" && diff);
    return {
      ...(path ? { path } : {}),
      ...(item.diff || item.patch || diffs.length ? { patch: item.diff || item.patch || diffs.join("\n") } : {}),
      changes,
    };
  }
  return item.arguments || item.args || {};
}

function toolResultForItem(item) {
  if (!item) return {};
  if (item.type === "commandExecution") return {
    output: item.aggregatedOutput || item.aggregated_output || item.output || "",
    exitCode: item.exitCode ?? item.exit_code,
    status: item.status,
    cwd: item.cwd || "",
  };
  if (item.type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const patch = item.diff || item.patch || changes
      .map((change) => change && (change.diff || change.patch))
      .filter((diff) => typeof diff === "string" && diff)
      .join("\n");
    return {
      changes,
      status: item.status,
      path: item.path || item.filePath || "",
      ...(patch ? { patch } : {}),
    };
  }
  return item.result || item.error || item;
}

function normalizeModel(item, provider = "openai-codex") {
  const value = item && typeof item === "object" ? item : { id: item };
  const id = String(value.id || value.model || "").trim();
  if (!id) return null;
  const efforts = Array.isArray(value.supportedReasoningEfforts)
    ? value.supportedReasoningEfforts.map((effort) => typeof effort === "string" ? effort : effort && effort.reasoningEffort).filter(Boolean)
    : [];
  return {
    id,
    name: value.displayName || value.name || id,
    provider: provider || "openai-codex",
    reasoning: efforts.length > 0 || value.reasoning === true,
    supportedReasoningEfforts: efforts,
    contextWindow: value.contextWindow || value.context_window || 0,
    maxTokens: value.maxTokens || value.max_output_tokens || 0,
    isDefault: !!value.isDefault,
  };
}

function toolMessageFromItem(item, toolCallId) {
  const result = toolResultForItem(item);
  return {
    role: "toolResult",
    toolCallId: toolCallId || item.id || `codex-tool-${Date.now()}`,
    toolName: toolNameForItem(item),
    args: toolArgsForItem(item),
    output: typeof result.output === "string" ? result.output : "",
    details: result,
    isError: ["failed", "declined", "error"].includes(String(item.status || "").toLowerCase()),
    timestamp: item.completedAt || item.completed_at || item.timestamp || null,
  };
}

function messagesFromThread(thread) {
  const messages = [];
  for (const turn of Array.isArray(thread && thread.turns) ? thread.turns : []) {
    for (const item of Array.isArray(turn && turn.items) ? turn.items : []) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "userMessage") {
        const text = (item.content || []).filter((part) => part && part.type === "text").map((part) => part.text || "").join("");
        if (text) messages.push({ role: "user", content: text });
      } else if (item.type === "agentMessage" && item.text) {
        messages.push({ role: "assistant", content: String(item.text) });
      } else if (isToolItem(item.type)) {
        messages.push(toolMessageFromItem(item));
      }
    }
  }
  return messages;
}

module.exports = {
  CodexAdapter,
  normalizeModel,
  messagesFromThread,
  DESKTOP_DEVELOPER_INSTRUCTIONS,
  WINDOWS_TEXT_ENCODING_INSTRUCTIONS,
};
