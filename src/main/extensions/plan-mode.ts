import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// 计划模式（交互参照 Claude Code）：
// - 用户在输入框用 Shift+Tab / 「计划」开关 / /plan 打开；模型也可以对大改动主动调用 enter_plan_mode 进入；
// - 计划模式下只调研：不改可用工具列表（那会改动系统提示词、破坏提示词缓存，恢复会话时还会带回限制），
//   而是用 tool_call 拦截会改动项目的调用（含 codemode 脚本里的嵌套调用），并注入一条隐藏说明；
// - 方案准备好后模型调用 exit_plan_mode：方案以卡片显示在聊天里，工具通过扩展 UI 等待用户「按方案执行 /
//   编辑后执行 / 继续完善」；批准即关闭计划模式，模型在同一轮里接着实施；
// - 开关存在桌面端（按会话文件），经本地桌面桥读写；关闭后历史里的计划模式说明不再发给模型。
const core = require("./plan-mode-core.js");

async function callBridge(body: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok?: boolean; plan?: boolean; error?: string }> {
  const bridge = process.env.PI_DESKTOP_ARTIFACT_BRIDGE;
  const token = process.env.PI_DESKTOP_ARTIFACT_TOKEN;
  if (!bridge || !token) throw new Error("pi-desktop 桌面服务尚未就绪");
  const response = await fetch(`${bridge}/artifact`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const result = await response.json() as { ok?: boolean; plan?: boolean; error?: string };
  if (!response.ok || !result.ok) throw new Error(result.error || `计划模式状态读写失败（HTTP ${response.status}）`);
  return result;
}

const text = (value: string) => [{ type: "text" as const, text: value }];

export default function planModeExtension(pi: ExtensionAPI) {
  // 最近一次查到的开关状态：每次发消息前刷新；会被拦截的调用再实时确认一次（用户可能刚切换）
  let enabled = false;

  async function refresh(ctx: any): Promise<boolean> {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile || !process.env.PI_DESKTOP_ARTIFACT_BRIDGE) return (enabled = false);
    try {
      enabled = (await callBridge({ action: "plan-state", sessionFile })).plan === true;
    } catch {
      // 桥暂时不可用时沿用上一次的状态
    }
    return enabled;
  }

  async function setPlan(ctx: any, on: boolean) {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) throw new Error("会话还没有文件，无法切换计划模式");
    enabled = (await callBridge({ action: "plan-set", sessionFile, on })).plan === true;
  }

  pi.registerTool({
    name: "exit_plan_mode",
    label: "提交方案",
    description:
      "Plan mode only: present your finished plan to the user for approval. The plan is shown in the chat with options to " +
      "approve it, edit it before approving, or send it back with feedback. Approval turns plan mode off so you can implement it right away.",
    promptSnippet: "Submit the finished plan for user approval while in plan mode",
    promptGuidelines: [
      "exit_plan_mode is only for plan mode (you are told when it is on). When the plan is ready, call it once with the complete plan in Markdown as `plan` and do not repeat the plan in chat. If the user approves, plan mode is off and you implement the plan immediately in the same turn (if they edited it, follow their version); if they ask for changes, revise and call exit_plan_mode again.",
      "enter_plan_mode: before a large or ambiguous change (several files, unclear approach, risky refactor or migration) you may call enter_plan_mode to research read-only and propose a plan first. Do not use it for small, clear tasks or when the user asked you to just do it.",
    ],
    parameters: Type.Object({
      plan: Type.String({ description: "The complete plan in Markdown: goal, key findings, the files to change and how (in order), risks and how to verify" }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx: any) {
      if (!(await refresh(ctx))) {
        return { content: text("计划模式没有开启，不需要审批：直接按计划实施。"), details: { decision: "skipped" } };
      }
      const raw = await ctx.ui.select(core.PLAN_REVIEW_TITLE, core.PLAN_REVIEW_OPTIONS, { signal });
      const decision = core.parsePlanDecision(raw);
      if (decision.decision === "approve") {
        await setPlan(ctx, false);
        const edited = !!decision.plan && decision.plan.trim() !== String(params.plan || "").trim();
        return {
          content: text(core.approvedText(edited ? decision.plan : "")),
          details: { decision: "approve", edited, ...(edited ? { plan: decision.plan } : {}) },
        };
      }
      if (decision.decision === "revise") {
        return { content: text(core.reviseText(decision.feedback)), details: { decision: "revise", feedback: decision.feedback } };
      }
      return { content: text(core.CANCEL_TEXT), details: { decision: "cancel" } };
    },
  });

  pi.registerTool({
    name: "enter_plan_mode",
    label: "进入计划模式",
    description:
      "Switch this session into plan mode before a large or ambiguous change: research read-only, then present a plan with exit_plan_mode for the user to approve before editing anything.",
    promptSnippet: "Enter plan mode to research and propose a plan before a large change",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "One short sentence on why this task needs a plan first" })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx: any) {
      if (await refresh(ctx)) return { content: text("已经在计划模式中。"), details: { entered: false } };
      await setPlan(ctx, true);
      return { content: text(core.PLAN_INSTRUCTION), details: { entered: true } };
    },
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (!(await refresh(ctx))) return;
    return { message: { customType: core.PLAN_CUSTOM_TYPE, content: core.PLAN_INSTRUCTION, display: false } };
  });

  pi.on("tool_call", async (event, ctx) => {
    const reason = core.planBlockReason(event.toolName, event.input);
    if (!reason) return;
    if (!(await refresh(ctx))) return;
    return { block: true, reason };
  });

  pi.on("context", async (event) => {
    if (enabled) return;
    const messages = event.messages.filter((message: any) => message.customType !== core.PLAN_CUSTOM_TYPE);
    if (messages.length === event.messages.length) return;
    return { messages };
  });
}
