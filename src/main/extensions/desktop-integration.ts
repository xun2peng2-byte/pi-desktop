import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, mkdirSync, appendFileSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";

const policy = require("./tool-policy.js");
const STATUS = "pi-desktop:integration";
const PAGE_STATUS = "pi-desktop:branch-page";

function settings(): any {
  try { return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
}

function preview(message: any): string {
  const content = message?.content;
  return (typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => part.type === "text").map((part) => part.text).join("") : "").slice(0, 160);
}

export default function desktopIntegration(pi: ExtensionAPI) {
  let frames = 0;
  let diagnosticsEnabled = false;
  const types: Record<string, number> = {};
  let responseId: string | undefined;
  const report = (_event: any, ctx: any) => {
    const branch = ctx.sessionManager.getBranch();
    const latest = [...branch].reverse().find((entry: any) => entry.type === "message" && entry.message.role === "assistant" && !["error", "aborted"].includes(entry.message.stopReason));
    ctx.ui.setStatus(STATUS, JSON.stringify({ leafId: ctx.sessionManager.getLeafId(),
      routedModel: ctx.model?.api === "pi-virtual" && latest ? { provider: latest.message.provider, id: latest.message.model, thinkingLevel: latest.message.thinkingLevel } : null,
      virtual: ctx.model?.api === "pi-virtual", toolCount: pi.getActiveTools().length }));
  };
  pi.on("session_start", report);
  pi.on("model_select", report);
  // message_end 早于 append：只在已落盘的边界同步，避免重挂时截掉当前消息。
  pi.on("context", report);
  pi.on("tool_execution_start", report);
  pi.on("turn_end", report);
  pi.on("agent_settled", report);
  pi.on("session_tree", report);
  pi.on("tool_call", async (event, ctx) => {
    if (policy.toolPolicy(event.toolName).exposure === "hidden") return { block: true, reason: "桌面工具策略已禁用此工具（包含嵌套调用）" };
    // MCP annotations 来自服务端，不能以 readOnlyHint 替代用户授权。
    if (event.toolName.startsWith("mcp__")) {
      if (!ctx.hasUI || !await ctx.ui.confirm("MCP 工具调用授权", `允许 ${event.toolName}？服务端权限提示未经验证；该操作可能修改文件或远程数据。`, { signal: ctx.signal })) {
        return { block: true, reason: "用户未授权 MCP 工具调用" };
      }
    }
    return undefined;
  });

  pi.registerCommand("desktop-branches", {
    description: "Read a bounded desktop session-tree metadata page (no model request)",
    handler: async (args, ctx) => {
      const [token, cursorText] = args.trim().split(/\s+/);
      const cursor = Number(cursorText || 0);
      if (!/^[A-Za-z0-9_-]+$/.test(token || "") || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("分支分页参数无效");
      const branch = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
      const entries = ctx.sessionManager.getEntries();
      const page = entries.slice(cursor, cursor + 40).map((entry: any) => ({ id: entry.id, parentId: entry.parentId,
        type: entry.type, role: entry.message?.role, label: entry.label, targetId: entry.targetId,
        preview: entry.message?.role === "system" ? "系统提示词 / 工具声明" : preview(entry.message) || String(entry.summary || "").slice(0, 160),
        active: branch.has(entry.id) }));
      ctx.ui.setStatus(PAGE_STATUS, JSON.stringify({ token, entries: page, leafId: ctx.sessionManager.getLeafId(),
        cursor: cursor + page.length, total: entries.length, hasMore: cursor + page.length < entries.length }));
    },
  });
  pi.registerCommand("desktop-branch", {
    description: "Navigate a desktop session branch without an LLM summary",
    handler: async (id, ctx) => {
      if (!ctx.isIdle()) throw new Error("请等待当前会话完成后再切换分支");
      if (!ctx.sessionManager.getEntry(id.trim())) throw new Error("分支条目不存在");
      const result = await ctx.navigateTree(id.trim(), { summarize: false });
      if (result.cancelled) throw new Error("分支切换被扩展取消");
      report(undefined, ctx);
    },
  });

  // 每轮开始读取一次配置；开关更改在下一轮生效，不在每个 provider 帧上同步读盘。
  pi.on("before_agent_start", () => {
    diagnosticsEnabled = settings().desktopProviderDiagnostics === true;
  });
  pi.on("provider_stream_event", (event) => {
    if (!diagnosticsEnabled) return;
    frames++;
    const data = event.data as any;
    const type = typeof data?.type === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(data.type) ? data.type : "provider_event";
    if (Object.keys(types).length < 100 || types[type]) types[type] = (types[type] || 0) + 1;
    const id = data?.response?.id;
    if (typeof id === "string" && /^[A-Za-z0-9_:.-]{1,200}$/.test(id)) responseId = id;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!frames) return;
    const dir = join(ctx.cwd, ".pi", "diagnostics");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "provider-events.ndjson");
    try { if (statSync(file).size > 1024 * 1024) renameSync(file, `${file}.previous`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), provider: ctx.model?.provider, model: ctx.model?.id, responseId, frames, types }) + "\n");
    frames = 0; responseId = undefined; for (const key of Object.keys(types)) delete types[key];
  });
}
