// PiWorkerBridge: lightweight loopback Streamable HTTP MCP server hosted inside
// Electron's main process. Automatically injected into `agy acp` sessions via
// ACP `session/new` `mcpServers` when ACP collaboration mode is enabled, giving
// Antigravity models (e.g. Gemini 4 Neon) zero-config delegation tools backed
// by Pi models (e.g. GPT-6.2-Sol).
"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { BridgeRequestError, readJsonBody, tokenMatches } = require("./local-bridge");
const { errorText } = require("./error-text");

const BRIDGE_SERVER_NAME = "pi-worker";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FALLBACK_PROTOCOL = "2025-03-26";
const VALID_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 64;

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message: String(message || "Internal error") };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error };
}

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(body);
}

function sendEmpty(response, status, extraHeaders = {}) {
  response.writeHead(status, { "cache-control": "no-store", ...extraHeaders });
  response.end();
}

function formatWorkerReport(worker, { timedOut = false } = {}) {
  const header = [
    `workerId: ${worker.id}`,
    `status: ${worker.status}${timedOut ? " (still running; call pi_worker_wait or pi_worker_status to continue)" : ""}`,
    `model: ${worker.provider}/${worker.modelId}${worker.thinkingLevel && worker.thinkingLevel !== "default" ? ` (thinking=${worker.thinkingLevel})` : ""}`,
    `cwd: ${worker.cwd}`,
    ...(worker.worktree ? [`worktreeBranch: ${worker.worktree.branch}`] : []),
    `turns: ${worker.turnCount}, duration: ${worker.durationSec}s, tokens: in=${worker.usage.input} out=${worker.usage.output} cache=${worker.usage.cacheRead}, cost: $${Number(worker.usage.cost || 0).toFixed(4)}`,
  ];

  const sections = [header.join("\n")];
  if (worker.error) sections.push(`error:\n${worker.error}`);

  if (worker.status === "running" || worker.status === "starting") {
    const recent = (worker.recentActivity || [])
      .slice(-8)
      .map((item) => item.type === "toolCall" ? `- [tool] ${item.name}` : `- [note] ${String(item.text || "").slice(0, 160)}`)
      .join("\n");
    sections.push(`currentActivity: ${worker.currentActivity || "running"}${recent ? `\nrecentActivity:\n${recent}` : ""}`);
  }

  if (worker.finalOutput) {
    sections.push(`output:\n${worker.finalOutput}`);
  }

  return sections.join("\n\n");
}

function buildWorkerToolDefinitions() {
  return [
    {
      name: "pi_worker_list_models",
      description:
        "List Pi coding models currently available in pi-desktop and the user's configured default worker model (e.g. GPT-6.2-Sol).",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_run",
      description:
        "Delegate a coding, refactoring, debugging, or testing task to a Pi Worker (using the configured default Pi model such as GPT-6.2-Sol unless overridden) and wait up to waitSeconds for completion. " +
        "If the task is still running after waitSeconds, returns status='running' and workerId without cancelling it so you can call pi_worker_wait. " +
        "Keep the returned workerId to send follow-up review fixes via pi_worker_message.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Clear, self-contained task brief including target files, requirements, and acceptance criteria." },
          title: { type: "string", description: "Short 2-8 word label shown in the pi-desktop worker card." },
          role: { type: "string", description: "Optional worker role label (e.g. Implementer, Test Writer, Refactorer)." },
          cwd: { type: "string", description: "Optional working directory (defaults to the current project directory)." },
          model: { type: "string", description: "Optional Pi model override (provider/modelId, id, or display name). Omit to use the user's configured default worker model." },
          thinkingLevel: { type: "string", enum: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"], description: "Optional reasoning level override." },
          worktree: { type: "boolean", description: "Set true to isolate edits in a dedicated Git worktree branch (recommended for parallel writers)." },
          waitSeconds: { type: "integer", minimum: 5, maximum: 600, description: "Max seconds to wait before returning running status (default 180)." },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_start",
      description:
        "Launch a Pi Worker asynchronously in the background and return its workerId immediately. Ideal for fanning out parallel workers (use worktree=true when multiple workers edit code).",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Clear, self-contained task brief for the worker." },
          title: { type: "string", description: "Short 2-8 word label for the worker card." },
          role: { type: "string", description: "Optional role label." },
          cwd: { type: "string", description: "Optional working directory." },
          model: { type: "string", description: "Optional Pi model override. Omit to use the default worker model." },
          thinkingLevel: { type: "string", enum: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"] },
          worktree: { type: "boolean", description: "Set true to isolate this worker in its own Git worktree branch." },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_wait",
      description:
        "Wait for one or more Pi Workers to finish (mode='all' or 'any') up to waitSeconds, returning their current status, progress, and final outputs.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          workerIds: { type: "array", items: { type: "string" }, minItems: 1, description: "List of workerId values to wait for." },
          mode: { type: "string", enum: ["all", "any"], description: "Wait for all workers (default) or the first one to finish." },
          waitSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Max seconds to wait (default 180)." },
        },
        required: ["workerIds"],
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_status",
      description:
        "Non-blocking status snapshot of a specific Pi Worker (by workerId) or all active/recent workers.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          workerId: { type: "string", description: "Optional workerId; omit to list all active/recent workers." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_message",
      description:
        "Send a follow-up instruction or review feedback to an existing Pi Worker while preserving its full conversation context.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: "object",
        properties: {
          workerId: { type: "string", description: "Target workerId from a previous pi_worker_run or pi_worker_start call." },
          message: { type: "string", description: "Follow-up instructions, review findings, or fix requests." },
          wait: { type: "boolean", description: "Whether to wait for the follow-up turn to finish (default true)." },
          waitSeconds: { type: "integer", minimum: 5, maximum: 600, description: "Max seconds to wait when wait=true (default 180)." },
        },
        required: ["workerId", "message"],
        additionalProperties: false,
      },
    },
    {
      name: "pi_worker_abort",
      description: "Abort a running Pi Worker or stop its background process.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          workerId: { type: "string", description: "Target workerId to stop." },
        },
        required: ["workerId"],
        additionalProperties: false,
      },
    },
  ];
}

const WORKER_TOOLS = Object.freeze(buildWorkerToolDefinitions());
const WORKER_TOOL_NAMES = new Set(WORKER_TOOLS.map((item) => item.name));

function buildOrchestratorSystemPrompt(status) {
  const model = status && status.resolvedModel;
  const modelLabel = model
    ? `${model.name || model.id} (${model.provider}/${model.id})`
    : "用户已配置的 Pi 执行模型";
  const thinkingNote = status && status.thinkingLevel && status.thinkingLevel !== "default"
    ? `，思考强度 ${status.thinkingLevel}`
    : "";
  const worktreeNote = status && status.worktreeDefault
    ? "已开启默认 Git Worktree 隔离，任务完成后检查工作树分支差异。"
    : "多个执行代理并行改文件时请为各自传入 worktree=true 隔离工作区。";

  return [
    "## 协作指挥模式（已开启）",
    `你当前处于用户按需开启的协作指挥模式，负责需求理解、架构拆解与最终验收；实质性的代码实现、重构、Bug 修复与测试编写可委派给已选定的 Pi 执行模型 **${modelLabel}**${thinkingNote} 完成。`,
    "协作执行原则：",
    "1. **按需直接派活，不要征求确认**：默认执行模型已配置好，不要先调用 `pi_worker_list_models`，也不要向用户询问“要不要派给执行模型”或“用哪个模型”。简单问答、纯只读检索或微小的直接修改可自行完成；需要委派写代码或改文件时直接调用 `pi_worker_run`（单任务）或 `pi_worker_start` + `pi_worker_wait`（并行任务），省略 `model` 参数即可。",
    "2. **长任务自动续等**：若 `pi_worker_run` 或 `pi_worker_wait` 返回 `status: running`，说明任务仍在正常推进，直接继续调用 `pi_worker_wait` 等待完成，不要中途打断或让用户操作。",
    "3. **验收与返工**：执行代理完成后，用你的读文件/命令能力核对关键改动与测试结果；若有遗漏或报错，可通过 `pi_worker_message(workerId, ...)` 在同一上下文里下发返工指令，直到通过验收。",
    `4. **并行与隔离**：${worktreeNote}`,
    "5. **对外统一交付**：向用户汇报时呈现清晰的结果与验证结论，不要啰嗦内部工具名或调度细节（除非用户主动询问）。",
  ].join("\n");
}

async function executeWorkerTool(manager, name, args = {}, { signal = null, parentSessionFile = null } = {}) {
  if (!manager) {
    return { content: [{ type: "text", text: "Pi Worker 调度服务不可用" }], isError: true };
  }
  try {
    if (name === "pi_worker_list_models") {
      const status = manager.getStatus();
      const models = manager.listAvailableModels();
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            enabled: status.enabled,
            defaultModel: status.resolvedModel,
            defaultThinkingLevel: status.thinkingLevel,
            worktreeDefault: status.worktreeDefault,
            maxConcurrent: status.maxConcurrent,
            runningCount: status.runningCount,
            availableModels: models,
          }, null, 2),
        }],
      };
    }

    if (name === "pi_worker_run") {
      const { worker, timedOut } = await manager.runWorker({ ...args, parentSessionFile }, { signal });
      return {
        content: [{ type: "text", text: formatWorkerReport(worker, { timedOut }) }],
        isError: worker.status === "failed",
      };
    }

    if (name === "pi_worker_start") {
      const worker = await manager.startWorker({ ...args, parentSessionFile });
      return {
        content: [{
          type: "text",
          text: `Pi Worker 已启动。\n${formatWorkerReport(worker)}`,
        }],
      };
    }

    if (name === "pi_worker_wait") {
      const result = await manager.waitForWorkers(args.workerIds, {
        waitSeconds: args.waitSeconds,
        mode: args.mode || "all",
        signal,
      });
      const text = result.workers.map((w) => formatWorkerReport(w, { timedOut: result.timedOut && (w.status === "running" || w.status === "starting") })).join("\n\n---\n\n");
      return {
        content: [{ type: "text", text }],
        isError: result.workers.every((w) => w.status === "failed"),
      };
    }

    if (name === "pi_worker_status") {
      if (args.workerId) {
        const entry = manager.getWorker(args.workerId, { includeMessages: false });
        if (!entry) {
          return { content: [{ type: "text", text: `未找到 Worker：${args.workerId}` }], isError: true };
        }
        return { content: [{ type: "text", text: formatWorkerReport(entry.worker) }] };
      }
      const workers = manager.listWorkers();
      if (!workers.length) {
        return { content: [{ type: "text", text: "当前没有活跃或历史 Pi Worker。" }] };
      }
      const summary = workers.map((w) => `- ${w.id} [${w.status}] ${w.provider}/${w.modelId} · ${w.title} (${w.currentActivity || w.status})`).join("\n");
      return { content: [{ type: "text", text: summary }] };
    }

    if (name === "pi_worker_message") {
      const { worker, timedOut } = await manager.sendMessage(args.workerId, args.message, {
        wait: args.wait !== false,
        waitSeconds: args.waitSeconds,
        signal,
      });
      return {
        content: [{ type: "text", text: formatWorkerReport(worker, { timedOut }) }],
        isError: worker.status === "failed",
      };
    }

    if (name === "pi_worker_abort") {
      const worker = await manager.abortWorker(args.workerId);
      return {
        content: [{ type: "text", text: `已停止 Worker ${worker.id}（当前状态：${worker.status}）。` }],
      };
    }

    return { content: [{ type: "text", text: `未知 Pi Worker 工具：${name}` }], isError: true };
  } catch (error) {
    return { content: [{ type: "text", text: errorText(error) }], isError: true };
  }
}

class PiWorkerBridge {
  constructor({ manager, version = "1.0.0", getActiveSessionFile = () => null } = {}) {
    this.manager = manager;
    this.version = version;
    this.getActiveSessionFile = getActiveSessionFile;
    this.token = crypto.randomBytes(24).toString("hex");
    this.server = null;
    this.port = null;
    this.sessions = new Map();
    this.startPromise = null;
  }

  get url() {
    return this.port ? `http://127.0.0.1:${this.port}/mcp` : "";
  }

  start() {
    if (this.server && this.port) return Promise.resolve(this.url);
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._onRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, jsonRpcError(null, -32603, errorText(err)));
          }
        });
      });
      server.keepAliveTimeout = 60000;
      server.headersTimeout = 65000;
      server.once("error", (err) => {
        this.startPromise = null;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        this.server = server;
        this.port = server.address().port;
        resolve(this.url);
      });
    });
    return this.startPromise;
  }

  startIfEnabled() {
    const status = this.manager && typeof this.manager.getStatus === "function"
      ? this.manager.getStatus()
      : null;
    if (!status || !status.enabled) return Promise.resolve("");
    return this.start();
  }

  async shutdown() {
    this.startPromise = null;
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.port = null;
    this.sessions.clear();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  /** 返回注入给 Antigravity ACP `session/new` / `session/load` 的配置；未开启协作模式时返回空配置。 */
  acpSessionConfig() {
    const status = this.manager && typeof this.manager.getStatus === "function"
      ? this.manager.getStatus()
      : null;
    if (!status || !status.enabled || !this.url) {
      return { mcpServers: [], systemPromptAppend: "" };
    }
    return {
      mcpServers: [{
        type: "http",
        name: BRIDGE_SERVER_NAME,
        url: this.url,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      }],
      systemPromptAppend: buildOrchestratorSystemPrompt(status),
    };
  }

  _isAuthorized(req, res) {
    if (req.headers.origin) {
      sendJson(res, 403, jsonRpcError(null, -32000, "Forbidden: browser origin not allowed"));
      return false;
    }
    const host = String(req.headers.host || "");
    if (host && !VALID_HOST_PATTERN.test(host)) {
      sendJson(res, 403, jsonRpcError(null, -32000, "Forbidden: invalid Host header"));
      return false;
    }
    if (!tokenMatches(req.headers.authorization, this.token)) {
      sendJson(res, 401, jsonRpcError(null, -32001, "Unauthorized"));
      return false;
    }
    return true;
  }

  async _onRequest(req, res) {
    const pathname = String(req.url || "").split("?")[0];
    if (pathname !== "/mcp" && pathname !== "/mcp/") {
      sendJson(res, 404, jsonRpcError(null, -32004, "Not found"));
      return;
    }
    if (!this._isAuthorized(req, res)) return;

    if (req.method === "GET") {
      sendEmpty(res, 405, { allow: "POST, DELETE" });
      return;
    }
    if (req.method === "DELETE") {
      const sid = String(req.headers["mcp-session-id"] || "").trim();
      if (sid) this.sessions.delete(sid);
      sendEmpty(res, 204);
      return;
    }
    if (req.method !== "POST") {
      sendEmpty(res, 405, { allow: "POST, DELETE" });
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req, {
        limit: MAX_BODY_BYTES,
        tooLarge: "MCP 请求体过大",
        invalid: "MCP 请求不是有效 JSON",
      });
    } catch (error) {
      const status = error instanceof BridgeRequestError ? 400 : 500;
      sendJson(res, status, jsonRpcError(null, -32700, errorText(error)));
      return;
    }

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const incomingSessionId = String(req.headers["mcp-session-id"] || "").trim();
    const headerProtocol = String(req.headers["mcp-protocol-version"] || "").trim();
    const context = {
      sessionId: incomingSessionId,
      protocolVersion: SUPPORTED_PROTOCOLS.includes(headerProtocol) ? headerProtocol : FALLBACK_PROTOCOL,
      signal: controller.signal,
    };

    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = [];
    for (const message of messages) {
      const reply = await this._handleRpcMessage(message, context);
      if (reply !== null) responses.push(reply);
    }

    const headers = {};
    if (context.sessionId) headers["mcp-session-id"] = context.sessionId;
    if (context.protocolVersion) headers["mcp-protocol-version"] = context.protocolVersion;

    if (!responses.length) {
      sendEmpty(res, 202, headers);
      return;
    }
    sendJson(res, 200, Array.isArray(payload) ? responses : responses[0], headers);
  }

  _touchSession(sessionId, protocolVersion) {
    const id = sessionId || crypto.randomUUID();
    if (!this.sessions.has(id) && this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const session = { id, protocolVersion, lastSeen: Date.now() };
    this.sessions.set(id, session);
    return session;
  }

  async _handleRpcMessage(message, context) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
    const id = hasId ? message.id : null;
    const method = typeof message.method === "string" ? message.method : "";
    const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
      ? message.params
      : {};

    if (message.jsonrpc !== "2.0" || !method) {
      return hasId ? jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request") : null;
    }
    if (!hasId) return null;

    if (method === "initialize") {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const negotiated = SUPPORTED_PROTOCOLS.includes(requested) ? requested : FALLBACK_PROTOCOL;
      const session = this._touchSession(context.sessionId, negotiated);
      context.sessionId = session.id;
      context.protocolVersion = negotiated;
      return jsonRpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: BRIDGE_SERVER_NAME, version: this.version },
        instructions: "Connected to pi-desktop Pi Worker orchestrator bridge. Delegate coding/testing tasks to configured Pi models via pi_worker_run or pi_worker_start.",
      });
    }

    if (method === "ping") return jsonRpcResult(id, {});

    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: WORKER_TOOLS });
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      if (!WORKER_TOOL_NAMES.has(name)) {
        return jsonRpcResult(id, { content: [{ type: "text", text: `未知工具：${name}` }], isError: true });
      }
      const parentSessionFile = typeof this.getActiveSessionFile === "function" ? this.getActiveSessionFile() : null;
      const result = await executeWorkerTool(this.manager, name, args, {
        signal: context.signal,
        parentSessionFile,
      });
      return jsonRpcResult(id, result);
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

module.exports = {
  BRIDGE_SERVER_NAME,
  PiWorkerBridge,
  WORKER_TOOLS,
  buildOrchestratorSystemPrompt,
  buildWorkerToolDefinitions,
  executeWorkerTool,
  formatWorkerReport,
};
