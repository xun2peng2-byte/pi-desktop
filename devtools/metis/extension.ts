import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { ExtensionAPI } from "../../vendor/pi/dist/index.js";

// metis-reverse 逆向 MCP 的 pi 侧实现：把 PI_DESKTOP_METIS_DIR 指向的本地仓库注册成本会话的
// MCP 服务，PI_DESKTOP_METIS_SKILL=1 时再把它自带的技能加进技能列表。
//
// 开关状态完全由桌面端决定：只有主进程注入 PI_DESKTOP_METIS=1 时，rpc-client 才会把本文件
// 作为 --extension 传给 pi。registerMcpServer 只对当前进程生效、不写 mcp.json，打包版没有
// 本文件，也就不会出现 metis。
const require = createRequire(import.meta.url);
const core = require("./metis-core.js") as {
  SERVER_NAME: string;
  SYNC_ARGS: readonly string[];
  metisStatus(root: string): { cloned: boolean; ready: boolean; executable: string };
  serverConfig(root: string): Parameters<ExtensionAPI["registerMcpServer"]>[1];
  prepareSkill(root: string, baseDir: string): string;
};

const ROOT = process.env.PI_DESKTOP_METIS_DIR || "";
const SKILL = process.env.PI_DESKTOP_METIS_SKILL === "1";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function problemOf(): string {
  if (!ROOT) return "未指定仓库目录（PI_DESKTOP_METIS_DIR）";
  const status = core.metisStatus(ROOT);
  if (!status.cloned) return `目录里没有 metis-reverse：${ROOT}`;
  // WSL 内核读的是 Linux 布局的 .venv；在 Windows 侧装的依赖用不了，需要在 WSL 里再 sync 一次。
  if (!status.ready) return `没有找到 ${status.executable}，先在仓库目录执行 uv ${core.SYNC_ARGS.join(" ")}`;
  return "";
}

export default function metisExtension(pi: ExtensionAPI) {
  let problem = problemOf();
  let skillProblem = "";
  if (!problem) {
    try {
      pi.registerMcpServer(core.SERVER_NAME, core.serverConfig(ROOT));
    } catch (error) {
      problem = messageOf(error);
    }
  }
  if (!problem && SKILL) {
    try {
      const skillDir = core.prepareSkill(ROOT, join(tmpdir(), "pi-desktop-metis-skill"));
      pi.on("resources_discover", () => ({ skillPaths: [skillDir] }));
    } catch (error) {
      skillProblem = messageOf(error);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    if (problem) ctx.ui.notify(`metis-reverse 不可用：${problem}`, "error");
    else if (skillProblem) ctx.ui.notify(`metis-reverse 技能未加载（工具仍可用）：${skillProblem}`, "warning");
  });
}
