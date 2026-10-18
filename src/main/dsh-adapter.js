"use strict";

// DeepSeek Harness（dsh）以 ACP（Agent Client Protocol）profile 启动：stdio 换行分帧的
// JSON-RPC，一连接多会话。桌面端其余部分只说 Pi RPC 事件方言，协议翻译全部收在这里，
// 结构与 codex-adapter.js 对齐：命令进 sendCommand，事件出 "event"。
//
// 实测（dsh 0.1.5-rc.2，见 docs/dsh-harness/design.html 附录）：
//   - ACP profile 不读 ~/.dsh/settings.yaml 的默认模型，会话默认落在 deepseek-v4-flash，
//     因此建会话/恢复会话后必须显式下发模型与推理档位（本文件的 _applySelection）。
//   - 只发「已提交」消息块（agent_message_chunk 整块到达），没有逐 token 流式。
//   - 会话日志是 dsh 私有的压缩格式，历史只能在桌面端自己镜像（historyDir）。
//   - session/prompt 的响应要等整轮结束才回；桌面端的 prompt 必须像 pi RPC 一样「受理即返回」，
//     否则频道操作队列被整轮占住，切回会话、新建会话、侧边栏落条目都要等本轮跑完。

const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const EventEmitter = require("events");
const { prepareDshConfig } = require("./dsh-config");
const {
  bodyText,
  contentText,
  contentImages,
  findToolCall,
  messageTextValue,
  modelOptionToModels,
  normalizeModelSelection,
  parseModelValue,
  promptImages,
  rpcError,
  toolCallDescription,
} = require("./dsh-acp");
const {
  capabilityError,
  buildKernelLaunch,
  normalizePermissionMode,
  probeKernelVersion,
  DSH_ACP_PROTOCOL_VERSION,
  virtualSessionFile,
  virtualSessionId,
} = require("./agent-kernels");

const RPC_TIMEOUT_MS = 30000;
// 一轮 prompt 可能跑很久（工具链、长任务）；超时只作为进程卡死的兜底。
const PROMPT_TIMEOUT_MS = 60 * 60 * 1000;
const MODEL_CONFIG_ID = "model";
const EFFORT_CONFIG_ID = "reasoning_effort";

const STOP_REASON_MAP = Object.freeze({
  end_turn: "stop",
  max_tokens: "length",
  max_turn_requests: "length",
  refusal: "stop",
  cancelled: "aborted",
});

class DshAcpAdapter extends EventEmitter {
  constructor({
    executable,
    runtime,
    env,
    permissionMode = "workspace",
    spawnFn = spawn,
    fsImpl = fs,
    platform = process.platform,
    historyDir = null,
    execFileImpl = execFile,
    prepareConfig = prepareDshConfig,
    describePromptImages,
  } = {}) {
    super();
    this.executable = executable;
    this.runtime = runtime;
    this.extraEnv = env || {};
    this.spawnFn = spawnFn;
    this.fsImpl = fsImpl;
    this.platform = platform;
    this.execFileImpl = execFileImpl;
    this.prepareConfig = prepareConfig;
    this.describePromptImages = describePromptImages;
    this.promptCapabilities = { image: false };
    this.importedConfig = null;
    this.permissionMode = normalizePermissionMode(permissionMode);
    this.historyDir = typeof historyDir === "string" && historyDir ? historyDir : null;
    this.proc = null;
    this.pending = new Map();
    this.permissionRequests = new Map();
    this.nextId = 1;
    this.cwd = null;
    this.sessionId = null;
    this.sessionFile = null;
    this.sessionName = null;
    this.sessionNameExplicit = false;
    this.configOptions = null;
    this.models = [];
    this.thinkingLevels = ["off"];
    this.model = null;
    this.thinkingLevel = "off";
    this.usage = null;
    this.messages = [];
    this.activeAssistant = null;
    this.textIndex = null;
    this.thinkingIndex = null;
    this.turnActive = false;
    // 已追加进镜像文件的消息数：消息一结束就落盘，切走/崩溃都不丢本轮已完成的部分
    this.mirroredCount = 0;
    this.cancelPromptPreparation = null;
    this.generation = 0;
    this.intentionalStop = false;
    this.agentInfo = null;
    this.kernel = "dsh";
    this.capabilities = {
      rpc: true,
      tools: true,
      history: true,
      model: true,
      thinking: true,
      extensions: false,
      fork: false,
    };
  }

  get running() { return !!this.proc; }

  /**
   * 运行中切换权限档位：只改变后续 session/request_permission 的应答方式
   * （workspace 转给用户、full-access 自动放行），不需要重启 dsh 进程。
   */
  setPermissionMode(mode) {
    this.permissionMode = normalizePermissionMode(mode);
    return this.permissionMode;
  }

  async start({ cwd }) {
    this.stop();
    this.intentionalStop = false;
    const generation = this.generation;
    this.cwd = cwd;
    this.promptCapabilities = { image: false };
    this.sessionId = null;
    this.sessionFile = null;
    this.sessionName = null;
    this.sessionNameExplicit = false;
    this.configOptions = null;
    this.models = [];
    this.thinkingLevels = ["off"];
    this.model = null;
    this.thinkingLevel = "off";
    this.usage = null;
    this.messages = [];
    this.mirroredCount = 0;
    this.resetAssistant();
    this.turnActive = false;
    if (!this.executable) throw new Error("DeepSeek Harness CLI 路径为空");
    await probeKernelVersion({ id: "dsh", path: this.executable }, {
      runtime: this.runtime,
      execFileImpl: this.execFileImpl,
      platform: this.platform,
      fsImpl: this.fsImpl,
    });
    if (generation !== this.generation) throw new Error("DSH 启动已取消");
    this.importedConfig = this.prepareConfig({
      fsImpl: this.fsImpl, runtime: this.runtime, env: { ...process.env, ...this.extraEnv },
    });
    const launch = buildKernelLaunch({ id: "dsh", path: this.executable }, {
      runtime: this.runtime, cwd, env: this.extraEnv,
      launchArgs: this.importedConfig.launchArgs,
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
      if (this.importedConfig) this.importedConfig.dispose();
      this.importedConfig = null;
      this._rejectAll(new Error(`dsh acp exited (code=${code}, signal=${signal})`));
      this.permissionRequests.clear();
      this.emit("exit", { code, signal, intentional: this.intentionalStop });
    });

    const response = await this.sendRpc("initialize", {
      protocolVersion: DSH_ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "PI Desktop", title: "PI Desktop", version: "1.5.16" },
    });
    const info = response.data || {};
    if (Number(info.protocolVersion) !== DSH_ACP_PROTOCOL_VERSION) {
      this.stop();
      throw new Error(`DeepSeek Harness 的 ACP 协议版本不匹配（需要 ${DSH_ACP_PROTOCOL_VERSION}，实际 ${info.protocolVersion}），请升级 dsh`);
    }
    this.agentInfo = info.agentInfo || null;
    this.promptCapabilities = { image: false, ...info.agentCapabilities?.promptCapabilities };
    return response;
  }

  stop() {
    this.intentionalStop = true;
    this.generation += 1;
    if (this.cancelPromptPreparation) this.cancelPromptPreparation();
    this.cancelPromptPreparation = null;
    if (this.importedConfig) this.importedConfig.dispose();
    this.importedConfig = null;
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    this._rejectAll(new Error("DeepSeek Harness channel stopped"));
    this.permissionRequests.clear();
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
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

  _sendServerResponse(id, result) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }

  _sendServerError(id, code, message) {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  }

  sendRpc(method, params = {}, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    if (this.runtime) params = this.runtime.mapMessage(params, "toAgentPath");
    if (!this.proc) return Promise.reject(new Error("dsh acp 进程未运行"));
    const id = String(this.nextId++);
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const item = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        item.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          const error = new Error(`等待 dsh ${method} 响应超时`);
          error.code = "DSH_RPC_TIMEOUT";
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

  // ---------------------------------------------------------------------------
  // 收发
  // ---------------------------------------------------------------------------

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
    if (message.method === "session/update") {
      this._handleUpdate(message.params || {});
      return;
    }
    this.emit("event", { type: "protocol_notice", method: String(message.method || ""), params: message.params || {} });
  }

  _handleServerRequest(message) {
    const method = String(message.method || "");
    const params = message.params || {};
    if (method === "session/request_permission") {
      const options = (Array.isArray(params.options) ? params.options : []).map((option, index) => ({
        optionId: String(option && option.optionId != null ? option.optionId : index),
        name: String((option && option.name) || (option && option.optionId) || `选项 ${index + 1}`),
        kind: String((option && option.kind) || ""),
      }));
      if (!options.length) {
        this._sendServerResponse(message.id, { outcome: { outcome: "cancelled" } });
        return;
      }
      // 完全访问模式：桌面端已有能力自动放行，避免每步都弹窗。
      if (this.permissionMode === "full-access") {
        const allowed = options.find((option) => option.kind === "allow_once" || option.kind === "allow_always");
        this._sendServerResponse(message.id, { outcome: allowed
          ? { outcome: "selected", optionId: allowed.optionId } : { outcome: "cancelled" } });
        return;
      }
      const id = `dsh-request-${String(message.id)}`;
      const call = findToolCall(this.messages, params.toolCall?.toolCallId);
      this.permissionRequests.set(id, { wireId: message.id, options });
      this.emit("event", {
        type: "extension_ui_request",
        id,
        method: "select",
        title: "DeepSeek Harness 请求权限",
        message: toolCallDescription({ title: call?.name, rawInput: call?.arguments, ...params.toolCall }),
        options: options.map((option) => option.name),
        dshMethod: method,
      });
      return;
    }
    this._sendServerError(message.id, -32601, `Unsupported dsh request: ${method}`);
  }

  _handleUpdate(params) {
    if (params.sessionId && params.sessionId !== this.sessionId) return;
    const update = params.update && typeof params.update === "object" ? params.update : {};
    const kind = String(update.sessionUpdate || "");
    if (kind === "agent_message_chunk") {
      this._appendText(bodyText(update.content));
      return;
    }
    if (kind === "agent_thought_chunk") {
      this._appendThinking(bodyText(update.content));
      return;
    }
    if (kind === "tool_call") {
      this._startToolCall(update);
      return;
    }
    if (kind === "tool_call_update") {
      this._finishToolCall(update);
      return;
    }
    if (kind === "usage_update") {
      if (Number.isFinite(update.used) && Number.isFinite(update.size) && update.size > 0) {
        this.usage = { used: update.used, size: update.size };
      }
      return;
    }
    if (kind === "config_option_update") {
      this._applyConfigOptions(update.configOptions);
      this.emit("session_updated");
      return;
    }
    if (kind === "current_mode_update" || kind === "available_commands_update" || kind === "plan") return;
    this.emit("event", { type: "protocol_notice", method: `session/update:${kind}`, params: update });
  }

  // ---------------------------------------------------------------------------
  // 助手消息 / 工具调用
  // ---------------------------------------------------------------------------

  resetAssistant() {
    this.activeAssistant = null;
    this.textIndex = null;
    this.thinkingIndex = null;
  }

  _assistant() {
    if (this.activeAssistant) return this.activeAssistant;
    const timestamp = Date.now();
    this.activeAssistant = { role: "assistant", content: [], timestamp };
    this.messages.push(this.activeAssistant);
    this.emit("event", { type: "message_start", message: { role: "assistant", content: "", timestamp } });
    return this.activeAssistant;
  }

  /**
   * 关闭当前助手消息段。工具结果之后模型的下一次输出属于新的一条助手消息
   * （与 pi 的消息结构一致：文本 → 工具调用 → 工具结果 → 新的文本）。
   */
  _endAssistantSegment(stopReason, error = null) {
    const assistant = this.activeAssistant;
    if (!assistant) return;
    assistant.stopReason = stopReason;
    this.emit("event", {
      type: "message_end",
      message: {
        role: "assistant",
        content: assistant.content,
        stopReason,
        timestamp: assistant.timestamp,
        ...(error ? { errorMessage: String(error && error.message ? error.message : error) } : {}),
      },
    });
    this.resetAssistant();
    this._flushMirror();
  }

  _appendText(delta) {
    if (!delta) return;
    const message = this._assistant();
    this.thinkingIndex = null;
    if (!Number.isInteger(this.textIndex) || !message.content[this.textIndex] || message.content[this.textIndex].type !== "text") {
      this.textIndex = message.content.length;
      message.content.push({ type: "text", text: "" });
    }
    message.content[this.textIndex].text += delta;
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: this.textIndex, delta },
    });
  }

  _appendThinking(delta) {
    if (!delta) return;
    const message = this._assistant();
    if (!Number.isInteger(this.thinkingIndex) || !message.content[this.thinkingIndex] || message.content[this.thinkingIndex].type !== "thinking") {
      this.thinkingIndex = message.content.length;
      message.content.push({ type: "thinking", thinking: "" });
    }
    message.content[this.thinkingIndex].thinking += delta;
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: this.thinkingIndex, delta },
    });
  }

  _startToolCall(update) {
    const toolCallId = String(update.toolCallId || `dsh-tool-${Date.now()}`);
    const toolName = String(update.title || update.kind || "tool");
    const args = update.rawInput && typeof update.rawInput === "object" ? update.rawInput : {};
    const message = this._assistant();
    this.textIndex = null;
    this.thinkingIndex = null;
    message.content.push({ type: "toolCall", id: toolCallId, name: toolName, arguments: args });
    this.emit("event", { type: "tool_execution_start", toolCallId, toolName, args });
  }

  _finishToolCall(update) {
    const toolCallId = String(update.toolCallId || "");
    if (!toolCallId) return;
    const status = String(update.status || "");
    const output = contentText(update.content);
    const images = contentImages(update.content);
    const content = [...(output ? [{ type: "text", text: output }] : []), ...images];
    const isError = status === "failed" || status === "error" || status === "declined";
    const call = findToolCall(this.messages, toolCallId);
    if (update.rawInput !== undefined && call) call.arguments = update.rawInput;
    if (!["completed", "failed", "error", "declined"].includes(status)) {
      this.emit("event", { type: "tool_execution_update", toolCallId,
        toolName: call?.name || "tool", partialResult: { output, content } });
      return;
    }
    this.messages.push({
      role: "toolResult",
      toolCallId,
      toolName: call ? call.name : "tool",
      args: call ? call.arguments : {},
      output,
      content,
      details: { status: status || "completed" },
      isError,
      timestamp: Date.now(),
    });
    this.emit("event", {
      type: "tool_execution_end",
      toolCallId,
      toolName: call ? call.name : "tool",
      result: { output, content, details: { status: status || "completed" } },
      isError,
    });
    this._endAssistantSegment("toolUse");
  }

  _finishTurn(stopReason, error = null) {
    const mapped = error ? "error" : STOP_REASON_MAP[stopReason] || "stop";
    this._endAssistantSegment(mapped, error);
    this.turnActive = false;
    this._flushMirror();
    this.emit("event", {
      type: "agent_end",
      messages: this.messages.slice(),
      ...(error ? { error: String(error && error.message ? error.message : error) } : {}),
    });
    this.emit("event", {
      type: "agent_settled",
      ...(error ? { error: String(error && error.message ? error.message : error) } : {}),
    });
  }

  // ---------------------------------------------------------------------------
  // 会话历史镜像
  // ---------------------------------------------------------------------------

  _mirrorPath() {
    return this.historyDir && this.sessionId ? path.join(this.historyDir, `${this.sessionId}.jsonl`) : null;
  }

  /** 追加所有已结束的消息；进行中的助手段（及排在它后面的工具结果）等段结束再写。 */
  _flushMirror() {
    const file = this._mirrorPath();
    if (!file) return;
    const active = this.activeAssistant ? this.messages.indexOf(this.activeAssistant) : -1;
    const end = active >= 0 ? active : this.messages.length;
    if (end <= this.mirroredCount) return;
    const appended = this.messages.slice(this.mirroredCount, end);
    this.mirroredCount = end;
    const lines = appended.map((message) => JSON.stringify({ type: "message", message })).join("\n");
    try {
      this.fsImpl.mkdirSync(path.dirname(file), { recursive: true });
      this.fsImpl.appendFileSync(file, `${lines}\n`);
    } catch (error) {
      this.emit("event", { type: "protocol_notice", method: "history_mirror_failed", params: { error: String(error && error.message ? error.message : error) } });
    }
  }

  _readMirror(sessionId) {
    const file = this.historyDir && sessionId ? path.join(this.historyDir, `${sessionId}.jsonl`) : null;
    if (!file) return [];
    let raw;
    try {
      raw = this.fsImpl.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const messages = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && entry.type === "message" && entry.message) messages.push(entry.message);
      } catch {
        // 半截行只可能是进程被杀时留下的尾部；跳过即可
      }
    }
    return messages;
  }

  // ---------------------------------------------------------------------------
  // 会话与配置项
  // ---------------------------------------------------------------------------

  _adoptSession(result, requestedId = null) {
    const id = String((result && result.sessionId) || requestedId || "").trim();
    if (!id) throw new Error("DeepSeek Harness 未返回会话 id");
    this.sessionId = id;
    this.sessionFile = virtualSessionFile("dsh", id);
    this.configOptions = result && Array.isArray(result.configOptions) ? result.configOptions : this.configOptions;
    this._applyConfigOptions(this.configOptions);
  }

  _applyConfigOptions(configOptions) {
    if (!configOptions) return;
    this.configOptions = configOptions;
    const modelOption = configOptions.find((option) => option && option.id === MODEL_CONFIG_ID);
    const effortOption = configOptions.find((option) => option && option.id === EFFORT_CONFIG_ID);
    if (modelOption) {
      this.models = modelOptionToModels(modelOption);
      this.model = parseModelValue(modelOption.currentValue) || this.model;
    }
    if (effortOption) {
      const levels = (Array.isArray(effortOption.options) ? effortOption.options : [])
        .map((option) => option.value === "" ? "default" : String(option.value));
      this.thinkingLevels = levels;
      this.thinkingLevel = effortOption.currentValue === "" ? "default" : String(effortOption.currentValue);
    } else {
      this.thinkingLevels = ["off"];
      this.thinkingLevel = "off";
    }
    if (this.model) this.model = { ...this.model, reasoning: !!effortOption };
  }

  getSessionMetadata() {
    if (!this.sessionFile || !this.sessionId) return null;
    const firstUser = this.messages.find((message) => message && message.role === "user");
    return {
      file: this.sessionFile,
      id: this.sessionId,
      cwd: this.cwd || "",
      timestamp: new Date(Date.now()).toISOString(),
      name: this.sessionName || null,
      title: this.sessionName || messageTextValue(firstUser) || "(empty session)",
      hasMessages: this.messages.length > 0,
      named: this.sessionNameExplicit,
      model: this.model ? { ...this.model } : null,
      thinkingLevel: this.thinkingLevel || "off",
      mtime: Date.now(),
      size: 0,
      kernel: "dsh",
    };
  }

  async _startSession({ selection = this.importedConfig?.selection } = {}) {
    if (this.sessionId) return;
    const response = await this.sendRpc("session/new", { cwd: this.cwd, mcpServers: [] });
    this._adoptSession(response.data);
    if (selection) await this._applySelection(selection);
    this.emit("session_updated");
  }

  async _resumeSession(sessionFile, selection = {}) {
    const id = virtualSessionId(sessionFile) || String(sessionFile || "");
    if (!id) throw new Error("dsh 会话 id 无效");
    const response = await this.sendRpc("session/resume", { sessionId: id, cwd: this.cwd, mcpServers: [] });
    this._adoptSession(response.data, id);
    this.messages = this._readMirror(this.sessionId);
    this.mirroredCount = this.messages.length;
    this.resetAssistant();
    this.sessionName = typeof selection.name === "string" && selection.name.trim() ? selection.name : null;
    this.sessionNameExplicit = selection.named === true;
    // ACP profile 不读 settings.yaml 的默认模型：恢复会话后必须显式下发，否则会落到
    // 默认的 deepseek-v4-flash。没有索引记录时保持 dsh 自己的 currentValue。
    await this._applySelection(selection);
    this.emit("session_updated");
  }

  /** 把当前模型/推理档位下发到 dsh；任一项不被接受时显式失败。 */
  async _setConfigOption(configId, value) {
    if (configId === EFFORT_CONFIG_ID && value === "default") value = "";
    const response = await this.sendRpc("session/set_config_option", { sessionId: this.sessionId, configId, value });
    if (!Array.isArray(response.data?.configOptions)) throw new Error("DSH 未返回配置项状态");
    this._applyConfigOptions(response.data.configOptions);
  }

  async _applySelection({ model = this.model, thinkingLevel } = {}) {
    if (!this.sessionId) return;
    const effort = thinkingLevel || this.thinkingLevel;
    if (model && model.id) {
      await this._setConfigOption(MODEL_CONFIG_ID, JSON.stringify([model.provider, model.id]));
    }
    if (this.configOptions.some((option) => option.id === EFFORT_CONFIG_ID)
      && (thinkingLevel !== undefined || this.thinkingLevels.includes(effort))) {
      await this._setConfigOption(EFFORT_CONFIG_ID, effort);
    }
  }

  _state() {
    return {
      sessionFile: this.sessionFile,
      sessionName: this.sessionName || "",
      model: this.model,
      thinkingLevel: this.thinkingLevel || "off",
      messageCount: this.messages.length,
      isStreaming: this.turnActive,
      kernel: "dsh",
      promptCapabilities: { ...this.promptCapabilities },
    };
  }

  _stats() {
    if (!this.usage) return null;
    const percent = Math.max(0, Math.min(100, (this.usage.used / this.usage.size) * 100));
    return {
      contextUsage: {
        percent: Math.round(percent * 10) / 10,
        tokens: this.usage.used,
        contextWindow: this.usage.size,
      },
      tokens: {},
      kernel: "dsh",
    };
  }

  async sendCommand(command, options = {}) {
    if (!command || typeof command.type !== "string") throw new TypeError("dsh 命令无效");
    switch (command.type) {
      case "get_state": {
        if (!this.sessionId) await this._startSession();
        return { type: "response", success: true, data: this._state() };
      }
      case "prompt":
        return this._prompt(command, options);
      case "abort": {
        if (!this.sessionId || !this.turnActive) return { type: "response", success: true, data: {} };
        if (this.cancelPromptPreparation) this.cancelPromptPreparation();
        // ACP 的取消是通知，本轮 session/prompt 会以 stopReason: cancelled 结算。
        this._sendNotification("session/cancel", { sessionId: this.sessionId });
        return { type: "response", success: true, data: {} };
      }
      case "get_messages": {
        if (!this.sessionId) await this._startSession();
        // 与 pi 一致：快照不含仍在流式输出的助手段，中途切回的界面靠后续增量与 message_end 补齐，
        // 否则这一段会在快照和增量里各渲染一次。
        const messages = this.messages.filter((message) => message !== this.activeAssistant);
        return { type: "response", success: true, data: { messages } };
      }
      case "get_session_stats":
        return { type: "response", success: true, data: this._stats() };
      case "get_available_models": {
        if (!this.sessionId) await this._startSession();
        return { type: "response", success: true, data: { models: this.models } };
      }
      case "get_available_thinking_levels": {
        if (!this.sessionId) await this._startSession();
        return { type: "response", success: true, data: { levels: this.thinkingLevels.length ? this.thinkingLevels : ["off"] } };
      }
      case "set_model": {
        if (typeof command.modelId !== "string" || !command.modelId.trim()) throw new TypeError("dsh 模型 id 无效");
        if (!this.sessionId) await this._startSession();
        const provider = String(command.provider || (this.model && this.model.provider) || "");
        const match = this.models.find((item) => item.id === command.modelId && (!provider || item.provider === provider))
          || this.models.find((item) => item.id === command.modelId);
        const model = match || normalizeModelSelection({ id: command.modelId, provider });
        await this._applySelection({ model });
        this.emit("session_updated");
        return { type: "response", success: true, data: this.model };
      }
      case "cycle_model": {
        if (!this.models.length) await this.sendCommand({ type: "get_available_models" }, options);
        const index = Math.max(0, this.models.findIndex((item) => item.id === (this.model && this.model.id)));
        const next = this.models.length ? this.models[(index + 1) % this.models.length] : this.model;
        return this.sendCommand({ type: "set_model", provider: next && next.provider, modelId: next && next.id }, options);
      }
      case "set_thinking_level": {
        if (typeof command.level !== "string" || !command.level.trim()) throw new TypeError("dsh 推理档位无效");
        if (!this.sessionId) await this._startSession();
        await this._setConfigOption(EFFORT_CONFIG_ID, command.level);
        this.emit("session_updated");
        return { type: "response", success: true, data: { thinkingLevel: this.thinkingLevel } };
      }
      case "cycle_thinking_level": {
        const levels = (await this.sendCommand({ type: "get_available_thinking_levels" }, options)).data.levels;
        const index = Math.max(0, levels.indexOf(this.thinkingLevel));
        return this.sendCommand({ type: "set_thinking_level", level: levels[(index + 1) % levels.length] || "off" }, options);
      }
      case "new_session": {
        if (this.turnActive) return Promise.reject(new Error("dsh 正在运行，无法新建会话"));
        const previousModel = this.model;
        const previousEffort = this.thinkingLevel;
        await this._closeSession();
        this.messages = [];
        this.mirroredCount = 0;
        this.resetAssistant();
        this.usage = null;
        this.sessionName = null;
        this.sessionNameExplicit = false;
        this.sessionId = null;
        this.sessionFile = null;
        await this._startSession({ selection: { model: previousModel, thinkingLevel: previousEffort } });
        this.emit("session_updated");
        return { type: "response", success: true, data: { sessionFile: this.sessionFile } };
      }
      case "switch_session": {
        if (this.turnActive) return Promise.reject(new Error("dsh 正在运行，无法切换会话"));
        await this._closeSession();
        await this._resumeSession(command.sessionPath, {
          model: command.model,
          thinkingLevel: command.thinkingLevel,
          name: command.name,
          named: command.named,
        });
        return { type: "response", success: true, data: { sessionFile: this.sessionFile } };
      }
      case "set_session_name": {
        if (!this.sessionId) await this._startSession();
        const name = String(command.name || "").trim();
        this.sessionName = name || null;
        this.sessionNameExplicit = !!name;
        this.emit("session_updated");
        return { type: "response", success: true, data: { sessionFile: this.sessionFile } };
      }
      case "delete_session":
        return { type: "response", success: true, data: {} };
      case "get_fork_messages":
        return { type: "response", success: true, data: { messages: [] } };
      case "get_commands":
        return { type: "response", success: true, data: { commands: [] } };
      case "set_auto_compaction":
      case "set_auto_retry":
      case "abort_compaction":
        return { type: "response", success: true, data: {} };
      case "extension_ui_response":
        return this._replyToPermission(command);
      default:
        return Promise.reject(capabilityError("dsh", command.type));
    }
  }

  async _closeSession() {
    if (!this.sessionId || !this.proc) return;
    try {
      await this.sendRpc("session/close", { sessionId: this.sessionId });
    } catch (error) {
      // 关闭只影响 dsh 自己的会话句柄；失败不阻断桌面端的会话切换。
      this.emit("event", { type: "protocol_notice", method: "session_close_failed", params: { error: String(error && error.message ? error.message : error) } });
    }
  }

  async _prompt(command, options) {
    if (!this.sessionId) await this._startSession();
    if (this.turnActive) return Promise.reject(new Error("dsh 正在运行，无法并发发送"));
    const text = String(command.message || "");
    const images = promptImages(command.images);
    const timestamp = Date.now();
    const userMessage = { role: "user", content: images.length
      ? [...(text ? [{ type: "text", text }] : []), ...images] : text, timestamp };
    this.messages.push(userMessage);
    this._flushMirror();
    this.emit("event", { type: "message_start", message: userMessage });
    this.emit("event", { type: "message_end", message: userMessage });
    this.turnActive = true;
    this.emit("event", { type: "agent_start" });
    // 受理即返回（同 pi RPC 的 prompt 应答）：本轮进展与结局全部走事件流。
    // _runPrompt 自己把失败结算成本轮错误；只有进程已被替换（generation 变化）时才会抛出，那时无人等待。
    this._runPrompt({ text, images, options, generation: this.generation }).catch(() => {});
    return { type: "response", success: true, data: {} };
  }

  async _runPrompt({ text, images, options, generation }) {
    try {
      const cancelled = new Promise((resolve) => { this.cancelPromptPreparation = () => resolve(null); });
      const prompt = await Promise.race([this._promptBlocks(text, images), cancelled]);
      if (generation !== this.generation) return { type: "response", success: true, data: { stopReason: "cancelled" } };
      this.cancelPromptPreparation = null;
      if (prompt === null) {
        this._finishTurn("cancelled");
        return { type: "response", success: true, data: { stopReason: "cancelled" } };
      }
      const response = await this.sendRpc("session/prompt", {
        sessionId: this.sessionId,
        prompt,
      }, { ...options, timeoutMs: options.timeoutMs || PROMPT_TIMEOUT_MS });
      this._finishTurn(response.data && response.data.stopReason);
      return response;
    } catch (error) {
      if (generation !== this.generation) throw error;
      this.cancelPromptPreparation = null;
      const message = String(error && error.message ? error.message : error);
      // 这一轮已经被桌面端接受并开了 agent_start：失败作为「本轮出错」回传，而不是命令级拒绝，
      // 否则渲染层会把队列里这条消息当成未送达而无限重试。
      if (!this.activeAssistant) this._assistant();
      this.activeAssistant.errorMessage = message;
      this._finishTurn(null, error);
      return { type: "response", success: true, data: { stopReason: "error" }, error: message };
    }
  }

  async _promptBlocks(text, images) {
    if (!images.length || this.promptCapabilities.image) return [{ type: "text", text }, ...images];
    if (!this.describePromptImages) throw new Error("DSH 当前路由不支持图片，请配置桌面端识图模型");
    this.emit("event", { type: "extension_ui_request", method: "notify", notifyType: "info",
      message: "DSH 当前路由不接收图片，正在使用桌面端识图模型解析；会话模型保持不变。" });
    const result = await this.describePromptImages(text, images, { sessionId: this.sessionId, sessionKey: this.sessionFile });
    if (!result?.ok || !result.description) throw new Error(`图片识别失败：${result?.error || "识图模型未返回描述"}`);
    return [{ type: "text", text: `${text}\n\n[图片内容（${result.providerId}/${result.modelId} 识别）]\n${result.description}` }];
  }

  _replyToPermission(command) {
    const request = this.permissionRequests.get(command.id);
    if (!request) return Promise.reject(new Error("dsh 权限请求已失效"));
    if (command.cancelled || command.confirmed === false) {
      this.permissionRequests.delete(command.id);
      this._sendServerResponse(request.wireId, { outcome: { outcome: "cancelled" } });
      return Promise.resolve({ type: "response", command: command.type, success: true });
    }
    const value = String(command.value || "");
    const matched = request.options.find((option) => option.name === value);
    if (!matched) return Promise.reject(new Error("dsh 权限选项无效"));
    this.permissionRequests.delete(command.id);
    this._sendServerResponse(request.wireId, { outcome: { outcome: "selected", optionId: matched.optionId } });
    return Promise.resolve({ type: "response", command: command.type, success: true });
  }
}

module.exports = { DshAcpAdapter };
