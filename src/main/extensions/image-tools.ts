import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_PATH = join(__dirname, "image-generation", "SKILL.md");

function imagePrompt(prompt: string): boolean {
  return /(生成图片|生图|图片素材|图标|插画|海报|image generation|generate an image|game asset)/i.test(prompt);
}

export default function imageToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "generate_image",
    ...require("./tool-policy.js").toolPolicy("generate_image"),
    label: "生成图片",
    description:
      "Generate an image with the configured OpenAI Images-compatible model and save it inside the current project. " +
      "Returns the image to the model and the exact artifact path so code can reference it.",
    promptSnippet: "Generate an image asset and save it into the current project",
    promptGuidelines: [
      "Use generate_image when a project needs a real image asset, icon, background, sprite, or illustration. Use draw_diagram for structured diagrams.",
      "Choose a project-relative path when the generated image should be used by source code.",
      "After generating an asset, reference the returned path in the project and verify it in the browser.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ minLength: 1, maxLength: 32000, description: "Detailed image generation prompt" }),
      path: Type.Optional(Type.String({ description: "Project-relative output path, for example assets/player.png" })),
      size: Type.Optional(StringEnum(["auto", "1024x1024", "1536x1024", "1024x1536"] as const)),
      quality: Type.Optional(StringEnum(["auto", "low", "medium", "high"] as const)),
      background: Type.Optional(StringEnum(["auto", "transparent", "opaque"] as const)),
      outputFormat: Type.Optional(StringEnum(["png", "webp", "jpeg"] as const)),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const bridge = process.env.PI_DESKTOP_IMAGE_BRIDGE;
      const token = process.env.PI_DESKTOP_IMAGE_TOKEN;
      if (!bridge || !token) throw new Error("pi-desktop 生图代理尚未就绪，请重启应用后重试");
      onUpdate?.({ content: [{ type: "text", text: "正在生成图片…" }], details: { running: true } });
      const response = await fetch(`${bridge}/generate`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...params, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() }),
        signal,
      });
      const result = await response.json() as { ok: boolean; error?: string; path?: string; data?: string; mimeType?: string; providerId?: string; modelId?: string; bytes?: number; usage?: any };
      if (!response.ok || !result.ok) throw new Error(result.error || `生图代理请求失败（HTTP ${response.status}）`);
      return {
        usage: result.usage,
        content: [
          { type: "text", text: `图片已生成：${result.path}\n模型：${result.providerId} / ${result.modelId}\n大小：${result.bytes} bytes` },
          { type: "image", data: result.data || "", mimeType: result.mimeType || "image/png" },
        ],
        details: { path: result.path, providerId: result.providerId, modelId: result.modelId, bytes: result.bytes },
      };
    },
  });

  pi.on("before_agent_start", (event) => {
    if (!imagePrompt(event.prompt)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${readFileSync(SKILL_PATH, "utf8")}` };
  });
}

export { imagePrompt };
