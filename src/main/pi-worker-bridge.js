"use strict";

// Shared tool schema and dispatch for scoped desktop MCP, Codex and external clients.
const { errorText } = require("./error-text");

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
        "List Pi, Codex and Antigravity models currently available in pi-desktop and the user's configured default worker model (e.g. GPT-6.2-Sol).",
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
          role: { type: "string", description: "Use @verifier for review or another role label (e.g. Implementer, Test Writer, Refactorer)." },
          cwd: { type: "string", description: "Optional working directory (defaults to the current project directory)." },
          model: { type: "string", description: "Optional provider/modelId override, including codex-app-server and antigravity-acp (provider/modelId, id, or display name). Omit to use the user's configured default worker model." },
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
          model: { type: "string", description: "Optional provider/modelId override, including codex-app-server and antigravity-acp. Omit to use the default worker model." },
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

async function executeWorkerTool(manager, name, args = {}, { signal = null, parentSessionFile = null } = {}) {
  if (!manager) {
    return { content: [{ type: "text", text: "Pi Worker 调度服务不可用" }], isError: true };
  }
  try {
    if (name === "pi_worker_list_models") {
      await manager.refreshNativeModels?.();
      const status = manager.getStatus();
      const models = manager.permittedModels?.(parentSessionFile) ?? manager.listAvailableModels();
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            enabled: status.enabled,
            defaultModel: models.find(m => m.provider === status.resolvedModel?.provider && m.id === status.resolvedModel.id) || null,
            lockModel: status.lockModel,
            allowParentModel: status.allowParentModel,
            defaultThinkingLevel: status.thinkingLevel,
            worktreeDefault: status.worktreeDefault,
            maxConcurrent: status.maxConcurrent,
            runningCount: status.runningCount,
            availableModels: models,
          }, null, 2),
        }],
      };
    }

    if (parentSessionFile && ["pi_worker_wait", "pi_worker_message", "pi_worker_status", "pi_worker_abort"].includes(name)) {
      const ids = name === "pi_worker_wait" ? (Array.isArray(args.workerIds) ? args.workerIds : [args.workerIds]) : [args.workerId];
      if (ids.some(id => id && manager.getWorker(id, { includeMessages: false })?.worker.parentSessionFile !== parentSessionFile))
        throw new Error("任务不属于当前会话");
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
      const workers = manager.listWorkers().filter(worker => !parentSessionFile || worker.parentSessionFile === parentSessionFile);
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

module.exports = { WORKER_TOOLS, buildWorkerToolDefinitions, executeWorkerTool, formatWorkerReport };
