import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const EXEC_TOOL_NAME = "ssh_exec";
const TRANSFER_TOOL_NAME = "ssh_transfer";
const TOOL_NAMES = [EXEC_TOOL_NAME, TRANSFER_TOOL_NAME];
const MAX_OUTPUT_CHARS = 50000;

interface BridgeResult {
  ok: boolean;
  error?: string;
  output?: string;
  review?: Record<string, unknown>;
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

interface TransferResult {
  ok: boolean;
  error?: string;
  direction?: "upload" | "download";
  localPath?: string;
  remotePath?: string;
  recursive?: boolean;
  kind?: "file" | "directory" | null;
  bytes?: number | null;
  output?: string;
  durationMs?: number;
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

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function bridgeEndpoints(): { bridge: string; token: string } {
  const bridge = process.env.PI_DESKTOP_SSH_BRIDGE;
  const token = process.env.PI_DESKTOP_SSH_TOKEN;
  if (!bridge || !token) throw new Error("pi-desktop SSH 代理尚未就绪，请重启应用后重试");
  return { bridge, token };
}

async function callBridge<T>(path: string, body: unknown, signal: AbortSignal, cancelledMessage: string): Promise<T> {
  const { bridge, token } = bridgeEndpoints();
  let response: Response;
  try {
    response = await fetch(`${bridge}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error(cancelledMessage);
    throw new Error(`无法连接 pi-desktop SSH 代理：${error instanceof Error ? error.message : String(error)}`);
  }

  let result: (T & { ok?: boolean; error?: string }) | null;
  try {
    result = (await response.json()) as T & { ok?: boolean; error?: string };
  } catch {
    throw new Error(`pi-desktop SSH 代理返回了无效响应（HTTP ${response.status}）`);
  }
  if (!response.ok || !result?.ok) throw new Error(result?.error || `SSH 代理请求失败（HTTP ${response.status}）`);
  return result;
}

export default function sshToolsExtension(pi: ExtensionAPI) {
  let userGoal = "";
  pi.registerTool({
    name: EXEC_TOOL_NAME,
    ...require("./tool-policy.js").toolPolicy(EXEC_TOOL_NAME),
    label: "SSH",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    outputSchema: Type.Object({}, { additionalProperties: true }),
    description:
      "Execute a shell command on a saved pi-desktop SSH connection. " +
      "Use the exact name inside an @ssh[name] reference as connection. " +
      "Credentials are resolved by pi-desktop and never returned to the model. " +
      "Commands reuse a persistent SSH session for up to ten idle minutes. " +
      "This tool only moves text: to copy file or directory content between this computer and the remote host, use ssh_transfer.",
    parameters: Type.Object({
      connection: Type.String({ description: "Saved SSH connection id or exact display name" }),
      command: Type.String({ description: "Shell command to execute on the remote host" }),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 600, description: "Timeout in seconds (default 120)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `正在连接 SSH「${params.connection}」...` }],
        details: { connection: params.connection, running: true },
      });

      const result = await callBridge<BridgeResult>("/execute", {
        connection: params.connection,
        command: params.command,
        userGoal,
        timeoutSeconds: params.timeoutSeconds,
      }, signal, "SSH 命令已取消");

      const output = compactOutput(result.output || "", !!result.truncated, result.totalBytes);
      const meta = `${result.reused ? "复用连接" : "新建连接"}，${Math.max(0, result.durationMs || 0)} ms`;
      if (result.timedOut) throw new Error(`SSH 命令执行超时。${output}`.trim());
      if (result.cancelled) throw new Error(`SSH 命令已取消。${output}`.trim());
      if (result.exitCode !== 0) {
        throw new Error(`${output}\n[SSH exit ${result.exitCode}${result.signal ? `, signal ${result.signal}` : ""}]`.trim());
      }
      return {
        content: [{ type: "text", text: output || `[SSH 命令成功，无输出；${meta}]` }],
        structuredContent: result,
        details: {
          review: result.review,
          connection: result.connection?.name || params.connection,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          reused: result.reused,
          truncated: result.truncated,
        },
      };
    },
  });

  pi.registerTool({
    name: TRANSFER_TOOL_NAME,
    ...require("./tool-policy.js").toolPolicy(TRANSFER_TOOL_NAME),
    label: "SSH 传输",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    outputSchema: Type.Object({}, { additionalProperties: true }),
    description:
      "Copy files and directories between this computer and a saved pi-desktop SSH connection over SFTP. " +
      "ssh_exec runs shell commands only and cannot carry file content, so use ssh_transfer whenever bytes must move. " +
      "direction=upload sends localPath to remotePath; direction=download fetches remotePath into localPath. " +
      "Use the exact name inside an @ssh[name] reference as connection. " +
      "Missing remote parent directories are created on upload and missing local ones on download; " +
      "a relative localPath resolves against the current project, and a relative remotePath against the remote home directory. " +
      "Credentials are resolved by pi-desktop and never returned to the model.",
    promptSnippet: "Upload or download files and directories over SFTP on a saved SSH connection",
    promptGuidelines: [
      "Use ssh_transfer instead of pasting file content into ssh_exec heredocs, base64 blobs, or cat pipelines; it is the only correct way to move binaries, archives, images, and large text files.",
      "Set recursive=true to move a whole directory; for uploads a directory source is detected automatically.",
      "Deploying built artifacts usually means one upload of the archive followed by ssh_exec to unpack and restart the service.",
      "Prefer downloading a remote log or config into the project before analysing it, rather than paging through it with repeated ssh_exec calls.",
      "Never ask for or embed SSH passwords; pi-desktop resolves credentials internally.",
    ],
    parameters: Type.Object({
      connection: Type.String({ description: "Saved SSH connection id or exact display name" }),
      direction: StringEnum(["upload", "download"] as const, {
        description: "upload sends localPath to the remote host; download fetches remotePath to this computer",
      }),
      localPath: Type.String({ description: "Path on this computer; relative paths resolve against the current project directory" }),
      remotePath: Type.String({ description: "Path on the remote host; relative paths resolve against the remote home directory" }),
      recursive: Type.Optional(Type.Boolean({ description: "Transfer a directory tree. Required for downloading a directory; detected automatically for uploads." })),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 3600, description: "Timeout in seconds (default 300)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const label = params.direction === "download" ? "下载" : "上传";
      onUpdate?.({
        content: [{ type: "text", text: `正在通过 SFTP ${label}「${params.connection}」...` }],
        details: { connection: params.connection, direction: params.direction, running: true },
      });

      const result = await callBridge<TransferResult>("/transfer", {
        connection: params.connection,
        direction: params.direction,
        localPath: params.localPath,
        remotePath: params.remotePath,
        recursive: params.recursive,
        timeoutSeconds: params.timeoutSeconds,
        cwd: ctx?.cwd,
      }, signal, "SSH 传输已取消");

      const size = formatBytes(result.bytes);
      const arrow = result.direction === "download"
        ? `${result.connection?.name || params.connection}:${result.remotePath} → ${result.localPath}`
        : `${result.localPath} → ${result.connection?.name || params.connection}:${result.remotePath}`;
      const summary = [
        `${label}完成：${arrow}`,
        `${result.kind === "directory" ? "目录" : "文件"}${size ? `，${size}` : ""}，${Math.max(0, result.durationMs || 0)} ms`,
      ].join("\n");
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: result,
        details: {
          connection: result.connection?.name || params.connection,
          direction: result.direction,
          localPath: result.localPath,
          remotePath: result.remotePath,
          recursive: result.recursive,
          kind: result.kind,
          bytes: result.bytes,
          durationMs: result.durationMs,
        },
      };
    },
  });

  pi.on("session_start", async () => {
    const active = pi.getActiveTools();
    const missing = TOOL_NAMES.filter((name) => !active.includes(name) && !require("./tool-policy.js").toolPolicy(name).exposure);
    if (missing.length) pi.setActiveTools([...active, ...missing]);
  });

  pi.on("before_agent_start", async (event) => {
    userGoal = String(event.prompt || "").slice(0, 600);
    const references = findSshReferences(event.prompt);
    if (!references.length) return;
    const quoted = references.map((name) => `"${name}"`).join(", ");
    return {
      systemPrompt:
        `${event.systemPrompt}\n\n` +
        `The current user prompt references saved SSH connection(s): ${quoted}. ` +
        `Use the ssh_exec tool with the exact referenced connection name for remote commands, ` +
        `and the ssh_transfer tool with the same name to upload or download files and directories over SFTP. ` +
        `Never move file content through ssh_exec heredocs or base64, and never ask for, print, or place SSH passwords in commands; ` +
        `pi-desktop resolves credentials internally.`,
    };
  });
}

export { compactOutput, findSshReferences, formatBytes };
