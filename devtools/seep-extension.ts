import { createRequire } from "node:module";
import type { ExtensionAPI } from "../vendor/pi/dist/index.js";

// Seep-Reverse-Lab 的 pi 侧接入：把开发者工作台里连接好的 Seep MCP 注册成本会话的 MCP 服务，
// 由模型按用户需求自动调用（工作台里的工具控制台仍可手动调用）。
//
// 只有主进程注入 PI_DESKTOP_SEEP=1 时，rpc-client 才会把本文件作为 --extension 传给 pi；
// registerMcpServer 不写 mcp.json，打包版没有本文件。
const require = createRequire(import.meta.url);
const { isSeepRoot, seepServerConfig } = require("./seep.js") as {
  isSeepRoot(root: string): boolean;
  seepServerConfig(root: string, python: string): Parameters<ExtensionAPI["registerMcpServer"]>[1];
};

const ROOT = process.env.PI_DESKTOP_SEEP_DIR || "";
const PYTHON = process.env.PI_DESKTOP_SEEP_PYTHON_PATH || "python";

export default function seepExtension(pi: ExtensionAPI) {
  let problem = ROOT && isSeepRoot(ROOT) ? "" : `不是完整的 Seep-Reverse-Lab 仓库：${ROOT || "（未指定）"}`;
  if (!problem) {
    try {
      pi.registerMcpServer("seep", seepServerConfig(ROOT, PYTHON));
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    if (problem) ctx.ui.notify(`Seep 不可用：${problem}`, "error");
  });
}
