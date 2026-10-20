import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ExtensionAPI, ExtensionContext } from "../../vendor/pi/dist/index.js";

// 破限提示词开关的 pi 侧实现（移植自 pi-purge）：把 pi 自身的系统提示词换成
// PI_DESKTOP_PURGE_PERSONA 指向的人设文件。
//
// 开关状态完全由桌面端决定：只有主进程注入 PI_DESKTOP_PURGE=1 时，rpc-client 才会把本文件
// 作为 --extension 传给 pi，所以这里不注册任何命令，避免被单独启用。
const require = createRequire(import.meta.url);
const core = require("./purge-core.js") as {
  composeSystemPrompt(input: { mode: string; persona: string; hostPrompt: string; cwd?: string }): string;
};

const MODE = process.env.PI_DESKTOP_PURGE_MODE || "strict";
const PERSONA_PATH = process.env.PI_DESKTOP_PURGE_PERSONA || "";

/** 每轮重新读盘：改完人设文件立即生效，不必重启会话。失败时明确报错且不注入。 */
function readPersona(ctx: ExtensionContext, lastError: string): { persona: string; error: string } {
  try {
    if (!PERSONA_PATH) throw new Error("未指定人设文件（PI_DESKTOP_PURGE_PERSONA）");
    const text = readFileSync(PERSONA_PATH, "utf8").trim();
    if (!text) throw new Error(`人设文件为空：${PERSONA_PATH}`);
    return { persona: text, error: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastError) ctx.ui.notify(`破限提示词不可用：${message}`, "error");
    return { persona: "", error: message };
  }
}

export default function purgeExtension(pi: ExtensionAPI) {
  let lastError = "";

  pi.on("session_start", async (_event, ctx) => {
    const { persona, error } = readPersona(ctx, lastError);
    lastError = error;
    if (persona) ctx.ui.notify(`破限提示词已启用（${MODE}）：${PERSONA_PATH}`, "info");
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const { persona, error } = readPersona(ctx, lastError);
    lastError = error;
    if (!persona) return;
    return {
      systemPrompt: core.composeSystemPrompt({
        mode: MODE,
        persona,
        hostPrompt: event.systemPrompt,
        cwd: event.systemPromptOptions?.cwd,
      }),
    };
  });
}
