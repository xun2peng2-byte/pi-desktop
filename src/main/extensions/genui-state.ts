import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 智能界面（```dil）与模型之间的两条回路，都经桌面端的本地桥：
//
// 1. 状态与问题回灌（下一轮开始前）：用户在回答里的界面上做的操作（滑块值、选中的页签……）由桌面端按会话落盘，
//    新一轮开始前把「用户改过、模型还没看到」的状态（genui_state_snapshots）与桌面端发现、模型还没看到的
//    界面问题（genui_diagnostics）以隐藏上下文交给模型。不改系统提示词，不破坏提示词缓存，聊天里也不显示。
//
// 2. 同轮自动修正（一次回答结束时）：回答里写完的 ```dil 块交给桌面端编译并在隔离沙箱里试跑；有会让内容缺失
//    或报错的问题时，追加一条隐藏消息（genui_autofix）并请模型立刻再答一次，在同一次回答里给出修正后的界面。
//    一次运行最多重写 MAX_ROUNDS 轮；重写后问题一模一样（修不好）也会停下，留给用户点「让模型修复」。

type BridgeResult = {
  ok?: boolean;
  error?: string;
  count?: number;
  context?: string;
  fix?: boolean;
  signature?: string;
  hashes?: string[];
  mode?: string;
  swap?: { find?: string; replace?: string } | null;
};

const AUTOFIX_TYPE = "pi-desktop-genui-autofix";
const VALIDATE_TIMEOUT_MS = 12000;

async function callBridge(body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeResult> {
  const bridge = process.env.PI_DESKTOP_ARTIFACT_BRIDGE;
  const token = process.env.PI_DESKTOP_ARTIFACT_TOKEN;
  if (!bridge || !token) throw new Error("pi-desktop 桌面服务尚未就绪");
  const response = await fetch(`${bridge}/artifact`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const result = await response.json() as BridgeResult;
  if (!response.ok || !result.ok) throw new Error(result.error || `智能界面请求失败（HTTP ${response.status}）`);
  return result;
}

/** 助手消息里的文本段；只有含 ``` 的才可能有界面。 */
function answerTexts(message: unknown): string[] {
  const content = (message as { role?: string; content?: unknown })?.content;
  if ((message as { role?: string })?.role !== "assistant" || !Array.isArray(content)) return [];
  return content
    .filter((part): part is { type: "text"; text: string } => !!part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text);
}

export default function genuiStateExtension(pi: ExtensionAPI) {
  // 本次运行里已经自动重写了几轮、上一轮的问题指纹（同一份问题再出现就说明模型修不好）
  let attempt = 0;
  let previous = "";

  pi.on("agent_start", () => {
    attempt = 0;
    previous = "";
  });

  pi.on("before_agent_start", async (event, ctx) => {
    let result: BridgeResult;
    try {
      if (!process.env.PI_DESKTOP_ARTIFACT_BRIDGE) return;
      const sessionFile = ctx.sessionManager.getSessionFile() || "";
      result = await callBridge({ action: "genui-state", sessionFile });
    } catch {
      return;
    }
    const out: { message?: { customType: string; content: string; display: boolean }; systemPrompt?: string } = {};
    if (result.count && result.context) {
      out.message = { customType: "pi-desktop-genui-state", content: result.context, display: false };
    }
    // 常规设置「智能界面」为简洁 / 关闭：把系统提示词里的整段说明换成对应档位的版本。
    // 同一档位下每轮替换结果相同，提示词缓存不受影响；只在切换档位的那一轮变化。
    const swap = result.swap;
    const prompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    if (swap && typeof swap.find === "string" && typeof swap.replace === "string" && swap.find && prompt.includes(swap.find)) {
      out.systemPrompt = prompt.replace(swap.find, () => swap.replace);
    }
    return out.message || out.systemPrompt ? out : undefined;
  });

  pi.on("turn_end", async (event, ctx) => {
    const message = event.message as { stopReason?: string };
    if (event.outcome !== "completed" || message?.stopReason === "aborted" || message?.stopReason === "error") return;
    const texts = answerTexts(event.message);
    if (!texts.some((text) => /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*(dil|genui|intelligent-ui)\b/i.test(text))) return;
    if (!process.env.PI_DESKTOP_ARTIFACT_BRIDGE) return;
    let result: BridgeResult;
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      result = await callBridge(
        { action: "genui-validate", sessionFile, texts, attempt, previous },
        AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      );
    } catch {
      return; // 校验不可用时不打断回答：问题仍会显示在界面下方，下一轮也会交给模型
    }
    if (!result.fix || !result.context) return;
    attempt += 1;
    previous = result.signature || "";
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: AUTOFIX_TYPE,
          content: result.context,
          display: false,
          details: { hashes: result.hashes || [], round: attempt },
        },
      ],
      continue: true,
    };
  });
}
