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
  let resolvedOps: BashOperations | null = null;
  let resolvingOps: Promise<BashOperations> | null = null;
  let sessionGeneration = 0;

  function dropPersistentShell() {
    sessionGeneration += 1;
    resolvedOps = null;
    resolvingOps = null;
    if (!persistent) return;
    persistent.dispose();
    persistent = null;
  }

  /**
   * 懒初始化持久 shell：仅在真正执行首条 bash 命令时才拉起并自检 bash.exe，
   * 避免每个空闲频道/常驻备胎及每次会话切换都预拉 bash.exe + conhost.exe（既拖慢启动又多占 ~20MB/频道）。
   */
  function createLazyBashOperations(targetBashPath: string, defaultCwd: string, notify: (msg: string, level: "warning") => void): BashOperations {
    const generation = sessionGeneration;
    const ensureOperations = async (cwd: string): Promise<BashOperations> => {
      if (generation !== sessionGeneration) {
        return createLocalBashOperations({ shellPath: targetBashPath });
      }
      if (resolvedOps) return resolvedOps;
      if (resolvingOps) return resolvingOps;
      const promise = (async () => {
        if (persistentShellDisabled()) {
          const fallback = createLocalBashOperations({ shellPath: targetBashPath });
          if (generation === sessionGeneration) resolvedOps = fallback;
          return fallback;
        }
        let candidate: PersistentShell | null = null;
        let failure: string | null = null;
        try {
          candidate = persistentShellCore.createPersistentShell({ shellPath: targetBashPath });
          // 优先使用会话默认工作目录自检，避免某次工具调用传入异常 cwd 时误判持久 shell 不可用。
          failure = await probePersistentShell(candidate, defaultCwd || cwd);
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
        if (generation !== sessionGeneration) {
          candidate?.dispose();
          return createLocalBashOperations({ shellPath: targetBashPath });
        }
        if (failure || !candidate) {
          // 自检失败不静默降级：明确告知用户，本次会话退回每条命令独立 shell。
          candidate?.dispose();
          notify(`持久 shell 自检未通过，本次会话改用独立 shell：${failure || "未知错误"}`, "warning");
          resolvedOps = createLocalBashOperations({ shellPath: targetBashPath });
          return resolvedOps;
        }
        persistent = candidate;
        resolvedOps = candidate.operations;
        return resolvedOps;
      })();
      resolvingOps = promise;
      try {
        return await promise;
      } finally {
        if (resolvingOps === promise) resolvingOps = null;
      }
    };
    return {
      async exec(command, cwd, options) {
        if (options?.signal?.aborted) {
          throw new Error("aborted");
        }
        const active = await ensureOperations(cwd);
        if (options?.signal?.aborted) {
          throw new Error("aborted");
        }
        return active.exec(command, cwd, options);
      },
    };
  }

  pi.on("session_start", async (_event, ctx) => {
    dropPersistentShell();
    operations = null;
    if (process.platform === "win32") {
      bashPath = desktopTools.resolveBashPath();
      if (bashPath) {
        operations = createLazyBashOperations(bashPath, ctx.cwd, (msg, level) => ctx.ui.notify(msg, level));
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
