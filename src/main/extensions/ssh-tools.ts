import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

const TOOL_NAME = "ssh_exec";
const MAX_OUTPUT_CHARS = 50000;

interface BridgeResult {
  ok: boolean;
  error?: string;
  output?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  reused?: boolean;
  durationMs?: number;
  truncated?: boolean;
  totalBytes?: number;
  connection?: { id: string; name: string };
}

function findSshReferences(prompt: string): string[] {
  const references: string[] = [];
  const seen = new Set<string>();
  for (const match of String(prompt || "").matchAll(/@ssh\[([^\]\r\n]+)\]/g)) {
    const name = match[1].trim();
    const key = name.toLocaleLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    references.push(name);
  }
  return references;
}

function compactOutput(value: string, truncatedByBridge: boolean, totalBytes?: number): string {
  const text = String(value || "");
  if (text.length <= MAX_OUTPUT_CHARS) {
    return truncatedByBridge
      ? `[前部输出已截断；远端总输出约 ${totalBytes || "未知"} bytes]\n${text}`
      : text;
  }
  return `[前部输出已截断；仅显示最后 ${MAX_OUTPUT_CHARS} 个字符]\n${text.slice(-MAX_OUTPUT_CHARS)}`;
}

export default function sshToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: TOOL_NAME,
    label: "SSH",
    description:
      "Execute a shell command on a saved pi-desktop SSH connection. " +
      "Use the exact name inside an @ssh[name] reference as connection. " +
      "Credentials are resolved by pi-desktop and never returned to the model. " +
      "Commands reuse a persistent SSH session for up to ten idle minutes.",
    parameters: Type.Object({
      connection: Type.String({ description: "Saved SSH connection id or exact display name" }),
      command: Type.String({ description: "Shell command to execute on the remote host" }),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 600, description: "Timeout in seconds (default 120)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const bridge = process.env.PI_DESKTOP_SSH_BRIDGE;
      const token = process.env.PI_DESKTOP_SSH_TOKEN;
      if (!bridge || !token) {
        throw new Error("pi-desktop SSH 代理尚未就绪，请重启应用后重试");
      }
      onUpdate?.({
        content: [{ type: "text", text: `正在连接 SSH「${params.connection}」...` }],
        details: { connection: params.connection, running: true },
      });

      let response: Response;
      try {
        response = await fetch(`${bridge}/execute`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            connection: params.connection,
            command: params.command,
            timeoutSeconds: params.timeoutSeconds,
          }),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw new Error("SSH 命令已取消");
        throw new Error(`无法连接 pi-desktop SSH 代理：${error instanceof Error ? error.message : String(error)}`);
      }

      let result: BridgeResult;
      try {
        result = (await response.json()) as BridgeResult;
      } catch {
        throw new Error(`pi-desktop SSH 代理返回了无效响应（HTTP ${response.status}）`);
      }
      if (!response.ok || !result.ok) throw new Error(result.error || `SSH 代理请求失败（HTTP ${response.status}）`);

      const output = compactOutput(result.output || "", !!result.truncated, result.totalBytes);
      const meta = `${result.reused ? "复用连接" : "新建连接"}，${Math.max(0, result.durationMs || 0)} ms`;
      if (result.timedOut) throw new Error(`SSH 命令执行超时。${output}`.trim());
      if (result.cancelled) throw new Error(`SSH 命令已取消。${output}`.trim());
      if (result.exitCode !== 0) {
        throw new Error(`${output}\n[SSH exit ${result.exitCode}${result.signal ? `, signal ${result.signal}` : ""}]`.trim());
      }
      return {
        content: [{ type: "text", text: output || `[SSH 命令成功，无输出；${meta}]` }],
        details: {
          connection: result.connection?.name || params.connection,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          reused: result.reused,
          truncated: result.truncated,
        },
      };
    },
  });

  pi.on("session_start", async () => {
    const active = pi.getActiveTools();
    if (!active.includes(TOOL_NAME)) pi.setActiveTools([...active, TOOL_NAME]);
  });

  pi.on("before_agent_start", async (event) => {
    const references = findSshReferences(event.prompt);
    if (!references.length) return;
    const quoted = references.map((name) => `"${name}"`).join(", ");
    return {
      systemPrompt:
        `${event.systemPrompt}\n\n` +
        `The current user prompt references saved SSH connection(s): ${quoted}. ` +
        `Use the ssh_exec tool with the exact referenced connection name for remote server operations. ` +
        `Never ask for, print, or place SSH passwords in commands; pi-desktop resolves credentials internally.`,
    };
  });
}

export { compactOutput, findSshReferences };
