import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIONS = [
  "open", "goto", "snapshot", "click", "fill", "press", "hover", "screenshot",
  "mouse_move", "mouse_click", "eval", "wait", "tabs", "select_tab", "console", "network", "close",
] as const;
const SKILL_PATH = join(__dirname, "browser-use", "SKILL.md");

function requestBody(params: Record<string, unknown>, ctx: any) {
  return { ...params, sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
}

function browserPrompt(prompt: string): boolean {
  return /(浏览器|网页|页面|localhost|截图|前端|游戏|browser|web|website|frontend|game)/i.test(prompt);
}

function loadSkill(): string {
  return readFileSync(SKILL_PATH, "utf8");
}

/** 关闭 Pi 会话对应的浏览器会话；桌面端在没有会话时连浏览器进程一起退出。 */
async function closeBrowserSession(ctx: any) {
  const bridge = process.env.PI_DESKTOP_BROWSER_BRIDGE;
  const token = process.env.PI_DESKTOP_BROWSER_TOKEN;
  if (!bridge || !token) return;
  await fetch(`${bridge}/tool`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "close", sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd }),
  }).catch(() => {});
}

export default function browserToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "browser",
    label: "浏览器",
    description:
      "Control a visible Chromium browser with Playwright. Use snapshot for structured page elements, " +
      "screenshot for visual or canvas inspection, console/network for debugging, and mouse/keyboard " +
      "actions for games or pages without accessible elements.",
    promptSnippet: "Control a visible Chromium browser with Playwright and inspect real page results",
    promptGuidelines: [
      "Use browser snapshot before ref-based click, fill, or hover actions.",
      "Use browser screenshot for visual layouts, Canvas, games, and after UI changes.",
      "Use browser console and network after a page fails to load or behaves incorrectly.",
      "Keep the browser session open while iterating; it closes automatically once the run settles, so call close only to end inspection early.",
    ],
    parameters: Type.Object({
      action: StringEnum(ACTIONS),
      url: Type.Optional(Type.String({ description: "URL for open/goto" })),
      ref: Type.Optional(Type.String({ description: "Element ref from snapshot, such as e12" })),
      text: Type.Optional(Type.String({ description: "Text for fill" })),
      key: Type.Optional(Type.String({ description: "Keyboard key for press" })),
      expression: Type.Optional(Type.String({ description: "JavaScript expression for page evaluation" })),
      path: Type.Optional(Type.String({ description: "Project-relative screenshot path" })),
      fullPage: Type.Optional(Type.Boolean()),
      x: Type.Optional(Type.Number()),
      y: Type.Optional(Type.Number()),
      button: Type.Optional(StringEnum(["left", "middle", "right"] as const)),
      clickCount: Type.Optional(Type.Integer({ minimum: 1 })),
      ms: Type.Optional(Type.Integer({ minimum: 0 })),
      tab: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const bridge = process.env.PI_DESKTOP_BROWSER_BRIDGE;
      const token = process.env.PI_DESKTOP_BROWSER_TOKEN;
      if (!bridge || !token) throw new Error("pi-desktop 浏览器代理尚未就绪，请重启应用后重试");
      onUpdate?.({ content: [{ type: "text", text: `浏览器：${params.action}` }], details: { action: params.action, running: true } });
      const response = await fetch(`${bridge}/tool`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(requestBody(params as Record<string, unknown>, ctx)),
        signal,
      });
      const result = await response.json() as { ok: boolean; error?: string; text?: string; data?: string; mimeType?: string; path?: string; [key: string]: unknown };
      if (!response.ok || !result.ok) throw new Error(result.error || `浏览器代理请求失败（HTTP ${response.status}）`);
      const content: Array<{ type: "text" | "image"; text?: string; data?: string; mimeType?: string }> = [];
      if (result.text) content.push({ type: "text", text: result.text });
      if (result.data && result.mimeType) content.push({ type: "image", data: result.data, mimeType: result.mimeType });
      return { content, details: { action: params.action, artifactPath: result.path, result } };
    },
  });

  pi.on("before_agent_start", (event) => {
    if (!browserPrompt(event.prompt)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${loadSkill()}` };
  });

  // 一次运行结束后浏览器不再被使用，自动关掉，避免 Playwright 启动的 Chrome 窗口
  // 长期留在桌面上；下一次 browser 调用会按需重新拉起。
  pi.on("agent_settled", async (_event, ctx) => {
    if (!ctx.isIdle()) return;
    await closeBrowserSession(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await closeBrowserSession(ctx);
  });
}

export { browserPrompt, loadSkill };
