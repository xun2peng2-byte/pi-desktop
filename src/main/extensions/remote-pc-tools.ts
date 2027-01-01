import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const { remotePcTool } = require("./remote-pc-spec.js");
const { postBridge } = require("./bridge-request.js");

export default function remotePcTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: remotePcTool.name,
    ...require("./tool-policy.js").toolPolicy(remotePcTool.name),
    label: "其他电脑",
    description: remotePcTool.description,
    promptSnippet: "Delegate work to another paired computer running PI Desktop",
    parameters: remotePcTool.inputSchema,
    async execute(_id: string, args: any, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
      const url = process.env.PI_DESKTOP_REMOTE_PC_BRIDGE;
      const token = process.env.PI_DESKTOP_REMOTE_PC_TOKEN;
      if (!url || !token) throw new Error("其他电脑服务未就绪，请重启 PI Desktop");
      const { ok, status, result } = await postBridge(`${url}/remote-pc`, {
        token, signal, body: { args, sessionFile: ctx.sessionManager.getSessionFile() || "" },
      });
      if (!ok) throw new Error(result?.error || `其他电脑请求失败（HTTP ${status}）`);
      return {
        content: [{ type: "text", text: JSON.stringify(result.data) }],
        details: { action: args.action, computer: args.computer, session: result.data.session, status: result.data.status },
      };
    },
  } as any);
}
