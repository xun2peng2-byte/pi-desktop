import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_DIR_NAME,
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

const desktopTools = require("./desktop-tools-core.js") as typeof import("./desktop-tools-core.js");

const MISSING_GIT_BASH_MESSAGE =
  "未检测到 Git Bash，bash 工具已禁用；不会回退到 PowerShell、WSL、Cygwin 或 MSYS2。";

export default function desktopToolsExtension(pi: ExtensionAPI) {
  let gitBashPath: string | null = null;

  pi.on("session_start", async (_event, ctx) => {
    if (process.platform === "win32") {
      gitBashPath = desktopTools.resolveGitBashPath();
      if (gitBashPath) {
        const commandPrefix = desktopTools.resolveShellCommandPrefix(ctx.cwd, {
          agentDir: getAgentDir(),
          configDirName: CONFIG_DIR_NAME,
          projectTrusted: ctx.isProjectTrusted(),
        });
        pi.registerTool(createBashToolDefinition(ctx.cwd, {
          shellPath: gitBashPath,
          commandPrefix,
        }));
      }
    }

    const availableNames = pi.getAllTools().map((tool) => tool.name);
    const activeNames = desktopTools.mergeDesktopToolNames(
      pi.getActiveTools(),
      availableNames,
      { disableBash: process.platform === "win32" && !gitBashPath },
    );
    pi.setActiveTools(activeNames);

    if (process.platform === "win32" && !gitBashPath) {
      ctx.ui.notify(MISSING_GIT_BASH_MESSAGE, "error");
    }
  });

  pi.on("user_bash", async () => {
    if (process.platform !== "win32") return;
    if (!gitBashPath) {
      return {
        result: {
          output: MISSING_GIT_BASH_MESSAGE,
          exitCode: 127,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return { operations: createLocalBashOperations({ shellPath: gitBashPath }) };
  });
}
