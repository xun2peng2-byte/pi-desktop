import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL_NAME = "describe_image";
const MAX_OUTPUT_CHARS = 50000;

interface BridgeResult {
  ok: boolean;
  error?: string;
  description?: string;
  modelId?: string;
  providerId?: string;
}

function compactOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `[描述已截断；仅显示前 ${MAX_OUTPUT_CHARS} 个字符]\n${text.slice(0, MAX_OUTPUT_CHARS)}`;
}

function syncToolForModel(pi: ExtensionAPI, model: { input?: readonly string[] } | undefined): void {
  if (require("./tool-policy.js").toolPolicy(TOOL_NAME).exposure) return;
  const active = pi.getActiveTools();
  const supportsImages = model?.input?.includes("image") === true;
  const hasTool = active.includes(TOOL_NAME);
  if (supportsImages && hasTool) pi.setActiveTools(active.filter((name) => name !== TOOL_NAME));
  if (!supportsImages && !hasTool) pi.setActiveTools([...active, TOOL_NAME]);
}

export default function visionToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: TOOL_NAME,
    ...require("./tool-policy.js").toolPolicy(TOOL_NAME),
    label: "识图",
    description:
      "Describe the visual content of an image file as text. Use this whenever you need to " +
      "understand an image (screenshot, UI, diagram, chart, photo, error screen, etc.) but " +
      "your current model cannot see images — e.g. after reading an image file with the read " +
      "tool, or when the user attaches or references an image file. " +
      "Returns a detailed text description of the image content. Cost-efficient: describe " +
      "each image at most once and do not re-read the same image.",
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the image file (png/jpg/jpeg/gif/webp/bmp/avif)" }),
      question: Type.Optional(Type.String({ description: "Optional question about the image to focus the description" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const bridge = process.env.PI_DESKTOP_VISION_BRIDGE;
      const token = process.env.PI_DESKTOP_VISION_TOKEN;
      if (!bridge || !token) {
        throw new Error("pi-desktop 识图代理尚未就绪，请重启应用后重试");
      }
      let response: Response;
      try {
        response = await fetch(`${bridge}/describe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            path: params.path,
            question: params.question,
            sessionId: ctx?.sessionManager?.getSessionId?.(),
          }),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw new Error("识图已取消");
        throw new Error(`无法连接 pi-desktop 识图代理：${error instanceof Error ? error.message : String(error)}`);
      }

      let result: BridgeResult;
      try {
        result = (await response.json()) as BridgeResult;
      } catch {
        throw new Error(`pi-desktop 识图代理返回了无效响应（HTTP ${response.status}）`);
      }
      if (!response.ok || !result.ok) throw new Error(result.error || `识图代理请求失败（HTTP ${response.status}）`);

      return {
        content: [{ type: "text", text: compactOutput(result.description || "") }],
        details: {
          provider: result.providerId,
          model: result.modelId,
        },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => syncToolForModel(pi, ctx.model));
  pi.on("model_select", (event) => syncToolForModel(pi, event.model));
}
