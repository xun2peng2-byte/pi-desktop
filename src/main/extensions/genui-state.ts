import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 智能界面（```dil）的状态回环：用户在回答里的界面上做的操作（滑块值、选中的页签……）由桌面端按会话落盘，
// 新一轮开始前把「用户改过、模型还没看到」的状态以隐藏上下文交给模型（genui_state_snapshots），
// 用户不必复述自己调过什么。不改系统提示词，不破坏提示词缓存，聊天里也不显示。

type BridgeResult = { ok?: boolean; error?: string; count?: number; context?: string };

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
  if (!response.ok || !result.ok) throw new Error(result.error || `智能界面状态读取失败（HTTP ${response.status}）`);
  return result;
}

export default function genuiStateExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", async (_event, ctx) => {
    let result: BridgeResult;
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !process.env.PI_DESKTOP_ARTIFACT_BRIDGE) return;
      result = await callBridge({ action: "genui-state", sessionFile });
    } catch {
      return;
    }
    if (!result.count || !result.context) return;
    return {
      message: { customType: "pi-desktop-genui-state", content: result.context, display: false },
    };
  });
}
