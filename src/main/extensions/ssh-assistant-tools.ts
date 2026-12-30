import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// SSH 工作区终端 AI 助手的工具：只在专用 RPC 进程里加载（--no-extensions -e 本文件），
// 经 pi-desktop 主进程的本机令牌桥在用户打开的远程终端里执行命令。权限判定与审批在主进程完成，
// 这里只负责把结果整理成模型可读的文本。

const MAX_OUTPUT_CHARS = 30000;

interface RunResult {
  ok: boolean;
  error?: string;
  status?: "done" | "rejected" | "denied" | "busy" | "interactive" | "cancelled";
  message?: string;
  command?: string;
  edited?: boolean;
  approvedBy?: string;
  review?: Record<string, unknown>;
  output?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  cancelled?: boolean;
  tracked?: boolean;
  durationMs?: number;
  cwd?: string;
}

interface ReadResult {
  ok: boolean;
  error?: string;
  text?: string;
  cwd?: string;
  busy?: string;
  integration?: boolean;
}

function endpoints(): { bridge: string; token: string; session: string } {
  const bridge = process.env.PI_SSH_ASSISTANT_BRIDGE;
  const token = process.env.PI_SSH_ASSISTANT_TOKEN;
  const session = process.env.PI_SSH_ASSISTANT_SESSION;
  if (!bridge || !token || !session) throw new Error("SSH 终端助手通道未就绪，请重新打开终端后重试");
  return { bridge, token, session };
}

async function callBridge<T>(route: string, body: Record<string, unknown>, signal: AbortSignal | undefined): Promise<T> {
  const { bridge, token, session } = endpoints();
  let response: Response;
  try {
    response = await fetch(`${bridge}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, session }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error("已取消");
    throw new Error(`无法连接 pi-desktop 终端通道：${error instanceof Error ? error.message : String(error)}`);
  }
  let result: (T & { ok?: boolean; error?: string }) | null = null;
  try {
    result = (await response.json()) as T & { ok?: boolean; error?: string };
  } catch {
    throw new Error(`pi-desktop 终端通道返回了无效响应（HTTP ${response.status}）`);
  }
  if (!response.ok || !result?.ok) throw new Error(result?.error || `终端通道请求失败（HTTP ${response.status}）`);
  return result;
}

function clip(text: string): string {
  const value = String(text || "");
  return value.length > MAX_OUTPUT_CHARS ? `[前部输出已截断]\n${value.slice(-MAX_OUTPUT_CHARS)}` : value;
}

export default function sshAssistantTools(pi: ExtensionAPI) {
  // 终端快照只用于当轮模型调用。会话文件里保存用户实际输入的文本。
  let terminalContext = "";
  pi.on("input", (event) => {
    if (event.source !== "rpc" || !event.text.startsWith('{"terminalContext":')) return;
    const boundary = event.text.indexOf("\n");
    terminalContext = JSON.parse(event.text.slice(0, boundary)).terminalContext;
    return { action: "transform", text: event.text.slice(boundary + 1) };
  });
  pi.on("context", (event) => {
    const user = event.messages.findLast((message) => message.role === "user");
    if (!terminalContext || user?.role !== "user") return;
    const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
    user.content = [{ type: "text", text: `${terminalContext}\n\n` }, ...content];
    return { messages: event.messages };
  });

  pi.registerTool({
    name: "terminal_run",
    label: "终端",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    description:
      "Run one shell command in the user's open SSH terminal on the remote server. The command is typed into the visible terminal, " +
      "and its output, exit code and resulting working directory are returned. Every command passes a permission check: read-only " +
      "commands may run directly, others may need the user's approval (the user can edit or reject them), and read-only mode refuses " +
      "modifications. Never run interactive or never-ending programs (vim, less, top, tail -f, watch, ping without -c, interactive " +
      "database shells); use non-interactive forms instead. Multi-line scripts are allowed.",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run in the remote terminal" }),
      purpose: Type.Optional(Type.String({ description: "One short sentence in the user's language explaining why this command is needed; shown on the approval card" })),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 1800, description: "Stop the command with Ctrl-C after this many seconds (default 120)" })),
    }),
    async execute(toolCallId, params, signal) {
      const result = await callBridge<RunResult>("/run", {
        toolCallId,
        command: params.command,
        purpose: params.purpose,
        timeoutSeconds: params.timeoutSeconds,
      }, signal);
      if (result.status !== "done") throw new Error(result.message || "命令未执行");
      const notes: string[] = [];
      if (result.edited) notes.push(`用户把命令改成了：${result.command}`);
      if (result.timedOut) notes.push("命令超时，已发送 Ctrl-C");
      if (result.cancelled) notes.push("命令被取消，已发送 Ctrl-C");
      if (!result.tracked) notes.push("该终端未启用命令跟踪：结束时间按输出静默判断，没有退出码");
      const status = result.exitCode === null || result.exitCode === undefined ? "exit 未知" : `exit ${result.exitCode}`;
      const footer = `[${status}${result.cwd ? `，当前目录 ${result.cwd}` : ""}，${Math.max(0, result.durationMs || 0)} ms]`;
      const text = [notes.length ? `（${notes.join("；")}）` : "", clip(result.output || "") || "（无输出）", footer].filter(Boolean).join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          command: result.command,
          edited: !!result.edited,
          approvedBy: result.approvedBy,
          review: result.review,
          exitCode: result.exitCode ?? null,
          timedOut: !!result.timedOut,
          cancelled: !!result.cancelled,
          cwd: result.cwd || "",
          durationMs: result.durationMs || 0,
        },
      };
    },
  });

  pi.registerTool({
    name: "terminal_read",
    label: "读取终端",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description:
      "Read the most recent output of the user's SSH terminal (ANSI codes removed), e.g. to see a command the user ran themselves " +
      "or an error message that is no longer in the context block.",
    parameters: Type.Object({
      maxChars: Type.Optional(Type.Number({ minimum: 200, maximum: 50000, description: "How many trailing characters to return (default 4000)" })),
    }),
    async execute(_toolCallId, params, signal) {
      const result = await callBridge<ReadResult>("/read", { maxChars: params.maxChars }, signal);
      const state = result.busy ? `终端忙：${result.busy}` : "终端空闲";
      return {
        content: [{ type: "text", text: `${clip(result.text || "") || "（终端暂无输出）"}\n[${state}${result.cwd ? `，当前目录 ${result.cwd}` : ""}]` }],
        details: { cwd: result.cwd || "", busy: result.busy || "" },
      };
    },
  });
}
