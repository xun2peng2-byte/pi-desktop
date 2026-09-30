import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 桌面端上下文构成上报。
//
// pi 的 RPC 协议只暴露上下文总量（get_session_stats → contextUsage.tokens），
// 拿不到「系统提示词 / 工具定义 / 对话消息」的构成；界面要按 dsh 那样分段展示占用，
// 只能在会话进程内测量。扩展内可以拿到 getSystemPrompt()、getActiveTools()/
// getAllTools() 与 getContextUsage()，因此这里用固定密度启发式给前两者定价
// （与 dsh 的 token-meter 同法：字符数 / 4 + 结构开销），对话消息取总量减去两者，
// 保证各段之和等于 pi 报告的真实占用总量。
//
// 结果经 ctx.ui.setStatus 回传桌面端；该键名由渲染进程 extension-ui.js 拦截，不进入状态栏。

const STATUS_KEY = "pi-desktop:context-breakdown";
const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;

interface MeterContext {
  getContextUsage(): { tokens: number | null } | undefined;
  getSystemPrompt(): string;
  ui: { setStatus(key: string, text: string | undefined): void };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

/** 按实际随请求发送的启用工具（名称 + 描述 + 参数 schema）定价 */
function estimateToolsTokens(pi: ExtensionAPI): number {
  const active = new Set(pi.getActiveTools());
  const schemas = pi
    .getAllTools()
    .filter((tool) => active.has(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  return schemas.length ? estimateTokens(JSON.stringify(schemas)) : 0;
}

function reportBreakdown(pi: ExtensionAPI, ctx: MeterContext): void {
  const usage = ctx.getContextUsage();
  if (!usage || usage.tokens == null) {
    // 压缩后到下一次回复之前 pi 也不知道占用，界面此时只显示「暂无数据」
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  const systemTokens = Math.min(usage.tokens, estimateTokens(ctx.getSystemPrompt()));
  const toolsTokens = Math.min(Math.max(0, usage.tokens - systemTokens), estimateToolsTokens(pi));
  ctx.ui.setStatus(
    STATUS_KEY,
    JSON.stringify({
      estimated: true,
      systemTokens,
      toolsTokens,
      messageTokens: Math.max(0, usage.tokens - systemTokens - toolsTokens),
    }),
  );
}

export default function contextMeterExtension(pi: ExtensionAPI) {
  const report = (_event: unknown, ctx: MeterContext) => reportBreakdown(pi, ctx);
  pi.on("session_start", report);
  pi.on("turn_end", report);
  pi.on("session_compact", report);
  pi.on("model_select", report);
}
