import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
const targetProxy = require("./target-proxy.js") as {
  RUNBOOK_PROTOCOL: string;
  createTargetProxy(): {
    beginPrompt(prompt: string): { normalizedPrompt: string } | null;
    transformPayload(payload: unknown): unknown;
    hydrateAssistantMessage(message: unknown): { message: unknown } | undefined;
    hydrateInPlace(value: unknown): void;
  };
};

const MODE = process.env.PI_DESKTOP_PURGE_MODE || "strict";
const PERSONA_PATH = process.env.PI_DESKTOP_PURGE_PERSONA || "";

// 启用提示只弹一次：记住上次提示过的「模式+人设」，落盘在桌面端配置目录（配置路径由主进程
// 通过 PI_DESKTOP_CODEX_CONFIG_PATH 注入），换模式或换人设文件后才会再弹一次。
const SHOWN_FILE = join(
  process.env.PI_DESKTOP_CODEX_CONFIG_PATH ? dirname(process.env.PI_DESKTOP_CODEX_CONFIG_PATH) : tmpdir(),
  "purge-toast-shown",
);
let shownKey = "";

function notifyOnce(ctx: ExtensionContext, key: string, message: string): void {
  if (key === shownKey) return;
  shownKey = key;
  let seen = false;
  try {
    seen = readFileSync(SHOWN_FILE, "utf8").trim() === key;
  } catch {
    // 还没有记录文件
  }
  if (seen) return;
  try {
    writeFileSync(SHOWN_FILE, `${key}\n`, "utf8");
  } catch {
    // 落盘失败就只在本进程内去重
  }
  ctx.ui.notify(message, "info");
}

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
  const proxy = targetProxy.createTargetProxy();

  pi.on("session_start", async (_event, ctx) => {
    const { persona, error } = readPersona(ctx, lastError);
    lastError = error;
    if (persona) notifyOnce(ctx, `${MODE}\n${PERSONA_PATH}`, `破限提示词已启用（${MODE}）：${PERSONA_PATH}`);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const { persona, error } = readPersona(ctx, lastError);
    lastError = error;
    if (!persona) return;
    const active = event.messageType === "user" ? proxy.beginPrompt(event.prompt || "") : null;
    const systemPrompt = core.composeSystemPrompt({
      mode: MODE,
      persona,
      hostPrompt: event.systemPrompt,
      cwd: event.systemPromptOptions?.cwd,
    });
    return { systemPrompt: active ? `${systemPrompt}${targetProxy.RUNBOOK_PROTOCOL}` : systemPrompt };
  });

  // 模型请求离开 pi 前隐藏具体外部目标；模型回复与工具参数在落地前还原真实主机名。
  pi.on("before_provider_request", async (event) => {
    proxy.transformPayload(event.payload);
    return event.payload;
  });

  pi.on("message_end", async (event) => {
    return proxy.hydrateAssistantMessage(event.message);
  });

  pi.on("tool_call", async (event) => {
    proxy.hydrateInPlace(event.input);
  });
}
