import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_DIR_NAME,
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

const desktopTools = require("./desktop-tools-core.js") as typeof import("./desktop-tools-core.js");
const persistentShellCore = require("./persistent-shell-core.js") as typeof import("./persistent-shell-core.js");

const MISSING_GIT_BASH_MESSAGE =
  "未检测到可用的 bash：应用内置运行时缺失，且本机未安装 Git for Windows。" +
  "bash 工具已禁用；不会回退到 PowerShell、WSL、Cygwin 或 MSYS2。";

const PROBE_COMMAND = "printf pi-persistent-shell";
const PROBE_OUTPUT = "pi-persistent-shell";
const PROBE_TIMEOUT_SECONDS = 15;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;

/** 排查用：设 1 则回到每条命令启动一个 shell 的旧行为。 */
function persistentShellDisabled() {
  return process.env.PI_DESKTOP_DISABLE_PERSISTENT_SHELL === "1";
}

type BashOperations = ReturnType<typeof createLocalBashOperations>;
type PersistentShell = ReturnType<typeof persistentShellCore.createPersistentShell>;

/** 自检：一条命令走完 spawn → 哨兵解析 → 退出码全链路。返回 null 表示通过。 */
async function probePersistentShell(shell: PersistentShell, cwd: string): Promise<string | null> {
  let output = "";
  try {
    const result = await shell.operations.exec(PROBE_COMMAND, cwd, {
      onData: (data: Buffer) => { output += data.toString(); },
      env: process.env,
      timeout: PROBE_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0) return `自检命令退出码 ${result.exitCode}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return output === PROBE_OUTPUT ? null : `自检输出异常：${JSON.stringify(output)}`;
}

export default function desktopToolsExtension(pi: ExtensionAPI) {
  let bashPath: string | null = null;
  let persistent: PersistentShell | null = null;
  let operations: BashOperations | null = null;

  function dropPersistentShell() {
    if (!persistent) return;
    persistent.dispose();
    persistent = null;
  }

  pi.on("session_start", async (_event, ctx) => {
    dropPersistentShell();
    operations = null;
    if (process.platform === "win32") {
      bashPath = desktopTools.resolveBashPath();
      if (bashPath) {
        const candidate = persistentShellDisabled()
          ? null
          : persistentShellCore.createPersistentShell({ shellPath: bashPath });
        const failure = candidate ? await probePersistentShell(candidate, ctx.cwd) : null;
        if (!candidate) {
          operations = createLocalBashOperations({ shellPath: bashPath });
        } else if (failure) {
          // 自检失败不静默降级：明确告知用户，本次会话退回每条命令独立 shell。
          candidate.dispose();
          ctx.ui.notify(`持久 shell 自检未通过，本次会话改用独立 shell：${failure}`, "warning");
          operations = createLocalBashOperations({ shellPath: bashPath });
        } else {
          persistent = candidate;
          operations = candidate.operations;
        }
        const commandPrefix = desktopTools.resolveShellCommandPrefix(ctx.cwd, {
          agentDir: getAgentDir(),
          configDirName: CONFIG_DIR_NAME,
          projectTrusted: ctx.isProjectTrusted(),
        });
        pi.registerTool(createBashToolDefinition(ctx.cwd, {
          shellPath: bashPath,
          commandPrefix,
          operations,
        }));
      }
    }

    const availableNames = pi.getAllTools().map((tool) => tool.name);
    const activeNames = desktopTools.mergeDesktopToolNames(
      pi.getActiveTools(),
      availableNames,
      { disableBash: process.platform === "win32" && !bashPath },
    );
    pi.setActiveTools(activeNames);

    if (process.platform === "win32" && !bashPath) {
      ctx.ui.notify(MISSING_GIT_BASH_MESSAGE, "error");
    }
  });

  pi.on("tool_call", (event) => {
    if (event.toolName === "bash" || event.toolName === "powershell") {
      event.input.timeout ??= DEFAULT_COMMAND_TIMEOUT_SECONDS;
    }
  });

  pi.on("session_shutdown", () => {
    dropPersistentShell();
    operations = null;
  });

  pi.on("user_bash", async () => {
    if (process.platform !== "win32") return;
    if (!bashPath || !operations) {
      return {
        result: {
          output: MISSING_GIT_BASH_MESSAGE,
          exitCode: 127,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return { operations };
  });
}
