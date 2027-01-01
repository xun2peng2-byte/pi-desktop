"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { errorText } = require("./error-text");
const { discoverProfiles, resolveProfile } = require("./terminal-profiles");
const { TerminalPathIndex, pathDirectories } = require("./terminal-path");
const { OutputCoalescer } = require("./terminal-output-coalescer");
const { ensureWindowsSystemPath, expandWindowsEnvVars, windowsSystemExe } = require("./windows-path");

const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 200;
const MAX_INPUT_LENGTH = 1024 * 1024;
const PATH_INDEX_TTL_MS = 60000;
const WIN_REG_PATH_TTL_MS = 60000;
const PROFILES_CACHE_TTL_MS = 30000;
const REG_QUERY_TIMEOUT_MS = 1500;
const REG_COLD_WAIT_MS = 350;
const CONPTY_MODERN_BUILD = 22621;
const CONPTY_DA1_WINDOW_MS = 2000;
const CONPTY_DA1_MAX_BYTES = 256;
const CONPTY_DA1_CARRY_TIMEOUT_MS = 60;
const CONPTY_WORKER_CLEANUP_CLOSE_MS = 80;
const CONPTY_WORKER_CLEANUP_EXIT_MS = 200;
const CONPTY_NATIVE_EXIT_TIMEOUT_MS = 2000;
const CONPTY_SHUTDOWN_DRAIN_MS = 600;
const FLOW_HIGH_WATERMARK = 256 * 1024;
const FLOW_LOW_WATERMARK = 64 * 1024;
const FLOW_FAILSAFE_RESUME_MS = 1500;
const WIN_PATHEXT = [".com", ".exe", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".msc"];
const SHELL_BUILTINS = new Set([
  ".", ":", "[", "[[", "alias", "bg", "bind", "break", "builtin", "call", "case", "cat", "cd", "chdir",
  "clear", "cls", "command", "compgen", "complete", "continue", "copy", "cp", "date", "declare", "del",
  "diff", "dir", "dirs", "disown", "do", "done", "echo", "elif", "else", "enable", "env", "erase",
  "esac", "eval", "exec", "exit", "export", "false", "fc", "fg", "fi", "for", "foreach", "ft", "fl",
  "function", "gal", "gc", "gci", "gcm", "gi", "gl", "gm", "gp", "gv", "h", "hash", "help", "history",
  "iex", "if", "in", "irm", "iwr", "jobs", "kill", "la", "let", "ll", "local", "logout", "ls", "man",
  "md", "measure", "mi", "mkdir", "mklink", "more", "move", "mv", "ni", "nohup", "ogv", "oh", "path",
  "pause", "popd", "printf", "ps", "pushd", "pwd", "r", "rd", "read", "readonly", "rem", "ren", "rename",
  "return", "ri", "rm", "rmdir", "rni", "rv", "sc", "select", "set", "setlocal", "shift", "shopt", "sl",
  "sls", "sort", "source", "start", "sudo", "suspend", "sv", "tee", "test", "then", "time", "times",
  "title", "trap", "true", "type", "typeset", "ulimit", "umask", "unalias", "unset", "until", "ver",
  "wait", "where", "which", "while", "xargs",
]);
const PS_CMDLET_RE = /^(?:get|set|new|remove|add|clear|copy|move|rename|test|select|where|foreach|sort|group|measure|format|out|write|read|start|stop|restart|invoke|import|export|convertto|convertfrom|join|split|resolve|push|pop|enter|exit|enable|disable|install|uninstall|update|find|register|unregister|show|use|wait|watch|reset|open|close|save|send|receive|connect|disconnect|compare|trace|debug|checkpoint)-[a-z][a-z0-9]*$/i;

function clampDimension(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function selectShell({ platform, env, existsSync }) {
  const override = String(env.PI_DESKTOP_TERMINAL_SHELL || "").trim();
  if (override) return { file: override, args: [], label: shellLabel(override), custom: true };

  if (platform === "win32") {
    const root = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const powershell = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    if (existsSync(powershell)) return { file: powershell, args: ["-NoLogo"], label: "PowerShell" };
    const commandPrompt = env.ComSpec || env.COMSPEC || "cmd.exe";
    return { file: commandPrompt, args: [], label: "Command Prompt" };
  }

  const file = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return { file, args: [], label: shellLabel(file) };
}

function shellLabel(file) {
  const base = String(file || "shell").replace(/\\/g, "/").split("/").pop().replace(/\.exe$/i, "");
  if (/^pwsh$/i.test(base)) return "PowerShell";
  if (/^powershell$/i.test(base)) return "PowerShell";
  if (/^cmd$/i.test(base)) return "Command Prompt";
  return base || "Terminal";
}

function queryWindowsRegistryPathValueAsync(key) {
  return new Promise((resolve) => {
    try {
      execFile(windowsSystemExe("reg.exe"), ["query", key, "/v", "Path"], {
        encoding: "utf8",
        timeout: REG_QUERY_TIMEOUT_MS,
        windowsHide: true,
      }, (error, stdout) => {
        if (error || !stdout) {
          resolve("");
          return;
        }
        const match = String(stdout).match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im);
        resolve(match ? match[1].trim() : "");
      });
    } catch {
      resolve("");
    }
  });
}

/**
 * 合并 Windows 注册表最新 Machine + User PATH 与当前进程 PATH：
 * 解决父进程（如 IDE / 旧资源管理器）启动早于 CLI 工具（如 agy / uv / cargo）安装导致终端找不到命令的问题。
 */
function mergeWindowsPathEntries(processPath, machinePath, userPath, env) {
  const combined = [
    ...expandWindowsEnvVars(processPath, env).split(";"),
    ...expandWindowsEnvVars(machinePath, env).split(";"),
    ...expandWindowsEnvVars(userPath, env).split(";"),
  ];
  const seen = new Set();
  const out = [];
  for (const raw of combined) {
    const clean = raw.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    const norm = clean.replace(/[\\/]+$/, "").toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
  }
  return out.join(";");
}

function findEnvPathKey(env) {
  for (const key of Object.keys(env || {})) {
    if (key.toLowerCase() === "path") return key;
  }
  return "PATH";
}

// 剥离从外部宿主终端（Warp / Windows Terminal / iTerm2 / PyCharm / Kitty / WezTerm / Ghostty 等）
// 继承来的终端身份与私有协议环境变量，避免内嵌 xterm.js 里的 CLI（如 agy / claude）误判终端能力。
const FOREIGN_TERMINAL_ENV_EXACT = new Set([
  "term_program",
  "term_program_version",
  "term_session_id",
  "wt_session",
  "wt_profile_id",
  "lc_terminal",
  "lc_terminal_version",
  "terminal_emulator",
  "vscode_shell_integration",
]);
const FOREIGN_TERMINAL_ENV_PREFIXES = [
  "warp_",
  "iterm_",
  "kitty_",
  "wezterm_",
  "ghostty_",
  "alacritty_",
  "konsole_",
];

function stripForeignTerminalEnv(env) {
  const cleaned = {};
  for (const [key, value] of Object.entries(env || {})) {
    const low = key.toLowerCase();
    if (FOREIGN_TERMINAL_ENV_EXACT.has(low)) continue;
    if (FOREIGN_TERMINAL_ENV_PREFIXES.some((prefix) => low.startsWith(prefix))) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function parseWindowsBuildNumber(release = os.release()) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(release || ""));
  return match ? parseInt(match[3], 10) : 0;
}

function detectWindowsPtyMeta(release = os.release(), { useConptyDll = false } = {}) {
  const buildNumber = parseWindowsBuildNumber(release);
  if (useConptyDll) {
    return {
      backend: "conpty",
      buildNumber: Math.max(buildNumber || 0, CONPTY_MODERN_BUILD),
    };
  }
  if (!(buildNumber > 0)) return { backend: "conpty" };
  return {
    backend: buildNumber >= 18309 ? "conpty" : "winpty",
    buildNumber,
  };
}

/** 检测 node-pty 是否随包内置现代 OpenConsole（conpty.dll + OpenConsole.exe）。 */
function hasBundledConptyDll({ fsModule, pathModule, platform = process.platform, arch = process.arch } = {}) {
  if (platform !== "win32" || !fsModule || !pathModule || typeof fsModule.existsSync !== "function") return false;
  try {
    const pkgPath = require.resolve("node-pty/package.json");
    const conptyDir = pathModule.join(pathModule.dirname(pkgPath), "prebuilds", `${platform}-${arch}`, "conpty");
    return fsModule.existsSync(pathModule.join(conptyDir, "conpty.dll"))
      && fsModule.existsSync(pathModule.join(conptyDir, "OpenConsole.exe"));
  } catch {
    return false;
  }
}

function isPriorityControlInput(data) {
  return typeof data === "string" && (data.includes("\x03") || data.includes("\x04") || data.includes("\x1c"));
}

/**
 * 现代 OpenConsole（conpty.dll）启动后会立刻发一次 DA1 探测（ESC[c）并等待最多 3 秒。
 * 块视图模式下 xterm 尚未挂载到 DOM，若不即时应答会导致新建终端卡顿 3 秒；
 * 同时若后端应答后仍把这条初始 ESC[c 透传给已挂载的 xterm，会触发二次应答打印垃圾字符 `1;2c`。
 * 本拦截器仅在启动窗口内截获并应答首次 ConPTY DA1，之后彻底透传不影响任何 TUI 探测。
 */
function createConptyDa1Interceptor({ writeReply, now = () => Date.now() }) {
  let pending = true;
  let seenBytes = 0;
  let carry = "";
  const createdAt = now();

  const finish = () => {
    pending = false;
    const tail = carry;
    carry = "";
    return tail;
  };

  return {
    isPending: () => pending,
    hasCarry: () => carry.length > 0,
    flushCarry() {
      return finish();
    },
    process(chunk) {
      if (!pending || typeof chunk !== "string" || !chunk) return chunk;
      const text = carry + chunk;
      carry = "";

      if ((now() - createdAt) > CONPTY_DA1_WINDOW_MS || seenBytes > CONPTY_DA1_MAX_BYTES || text.includes("\x1b]133;")) {
        pending = false;
        return text;
      }

      const match = /\x1b\[0?c/.exec(text);
      if (match) {
        pending = false;
        try {
          writeReply("\x1b[?1;2c");
        } catch {
          // PTY 可能在启动瞬间已关闭
        }
        return text.slice(0, match.index) + text.slice(match.index + match[0].length);
      }

      seenBytes += text.length;
      if (text.endsWith("\x1b[0")) {
        carry = "\x1b[0";
        return text.slice(0, -3);
      }
      if (text.endsWith("\x1b[")) {
        carry = "\x1b[";
        return text.slice(0, -2);
      }
      if (text.endsWith("\x1b")) {
        carry = "\x1b";
        return text.slice(0, -1);
      }
      return text;
    },
  };
}

function attachSafeSocketErrorGuard(socket) {
  if (!socket || typeof socket.on !== "function" || socket.__piErrorGuarded) return;
  socket.__piErrorGuarded = true;
  socket.on("error", () => {});
}

/**
 * 规避 node-pty 在 Windows ConPTY 下的退出残留缺陷：
 * 1) useConptyDll: true 下空闲会话 kill() 仅在下次 outSocket 'data' 才 dispose worker，导致 conoutSocketWorker 泄漏；
 * 2) 若在 _isReady 之前关闭会话，WindowsTerminal.kill() 仅压入 _deferreds 队列，不会立即终止进程；
 * 3) 进程直接 exit(0) 时若后台 SetupExitCallback 原生线程仍在收尾，会与 C++ 静态对象析构竞态。
 */
function cleanupConptyWorkerNow(terminal) {
  const agent = terminal && terminal._agent;
  if (!agent) return Promise.resolve();
  const worker = agent._conoutSocketWorker;
  const outSocket = agent._outSocket;
  const inSocket = agent._inSocket;
  attachSafeSocketErrorGuard(outSocket);
  attachSafeSocketErrorGuard(inSocket);
  try { inSocket?.destroy?.(); } catch { /* 已关闭 */ }
  try { outSocket?.destroy?.(); } catch { /* 已关闭 */ }
  if (!worker) return Promise.resolve();
  if (worker._drainTimeout) {
    clearTimeout(worker._drainTimeout);
    worker._drainTimeout = null;
  }
  worker._isDisposed = true;
  try {
    if (worker._worker && typeof worker._worker.terminate === "function") {
      return Promise.resolve(worker._worker.terminate()).catch(() => {});
    }
    worker.dispose?.();
  } catch {
    /* 已释放 */
  }
  return Promise.resolve();
}

function scheduleConptyWorkerCleanup(terminal, delayMs, { force = false } = {}) {
  const agent = terminal && terminal._agent;
  if (!agent || (!force && !agent._useConptyDll)) return null;
  let settled = false;
  let timer = null;
  let resolveDone;
  const promise = new Promise((resolve) => { resolveDone = resolve; });
  const run = () => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    cleanupConptyWorkerNow(terminal).finally(resolveDone);
  };
  if (delayMs > 0) {
    timer = setTimeout(run, delayMs);
    if (typeof timer.unref === "function") timer.unref();
  } else {
    run();
  }
  return { promise, flushNow: run };
}

function observeNativeConptyExit(agent) {
  if (!agent || typeof agent._$onProcessExit !== "function") return null;
  // 进程已退出或尚未 connect（未启动原生 SetupExitCallback 线程）时无需等待
  if (agent.exitCode !== undefined || agent._pendingPtyInfo) return null;
  return new Promise((resolve) => {
    const original = agent._$onProcessExit;
    let done = false;
    const finish = (deferTick) => {
      if (done) return;
      done = true;
      clearTimeout(failsafe);
      if (agent._$onProcessExit === wrappedOnProcessExit) agent._$onProcessExit = original;
      if (deferTick) setImmediate(resolve);
      else resolve();
    };
    const failsafe = setTimeout(() => finish(false), CONPTY_NATIVE_EXIT_TIMEOUT_MS);
    if (typeof failsafe.unref === "function") failsafe.unref();
    function wrappedOnProcessExit(code) {
      try {
        return original.call(this, code);
      } finally {
        // 留出一次事件循环 tick，确保 conpty.cc 的 ThreadSafeFunction finalizer 完成 th->join()
        finish(true);
      }
    }
    agent._$onProcessExit = wrappedOnProcessExit;
  });
}

function binaryNames(name, isWin) {
  if (!isWin) return [name];
  const lower = name.toLowerCase();
  const ext = WIN_PATHEXT.find((suffix) => lower.endsWith(suffix) && lower.length > suffix.length);
  return ext ? [lower, lower.slice(0, -ext.length)] : [lower];
}

class TerminalManager {
  constructor({
    pty,
    fs,
    path,
    platform,
    env,
    homeDir,
    integration = null,
    completion = null,
    ai = null,
    workflows = null,
    bundledBashPath = "",
    suggestMode = () => "off",
    osRelease = undefined,
    useConptyDll = undefined,
    outputCoalesceMs = undefined,
    outputMaxBatchBytes = undefined,
    flowHighWatermark = FLOW_HIGH_WATERMARK,
    flowLowWatermark = FLOW_LOW_WATERMARK,
  }) {
    this._ptyLoader = typeof pty === "function" ? pty : null;
    this.pty = this._ptyLoader ? null : pty;
    this.fs = fs;
    this.path = path;
    this.platform = platform;
    this.env = env;
    this.homeDir = homeDir;
    this.integration = integration;
    this.completion = completion;
    this.ai = ai;
    this.workflows = workflows;
    this.bundledBashPath = bundledBashPath;
    this.suggestMode = suggestMode;
    this.osRelease = osRelease;
    this.outputCoalesceMs = outputCoalesceMs;
    this.outputMaxBatchBytes = outputMaxBatchBytes;
    this.flowHighWatermark = Math.max(8192, Number(flowHighWatermark) || FLOW_HIGH_WATERMARK);
    this.flowLowWatermark = Math.max(2048, Math.min(this.flowHighWatermark - 1024, Number(flowLowWatermark) || FLOW_LOW_WATERMARK));

    if (typeof useConptyDll === "boolean") {
      this.useConptyDll = useConptyDll;
    } else {
      const envPref = String((env && env.PI_DESKTOP_CONPTY_DLL) || "").trim().toLowerCase();
      const disabledByEnv = envPref === "0" || envPref === "false" || envPref === "off";
      const build = parseWindowsBuildNumber(osRelease);
      const supportsConpty = build === 0 || build >= 18309;
      const isRealPty = !!(this._ptyLoader || (pty && typeof pty.fork === "function"));
      this.useConptyDll = platform === "win32"
        && !disabledByEnv
        && supportsConpty
        && isRealPty
        && hasBundledConptyDll({ fsModule: fs, pathModule: path, platform, arch: process.arch });
    }

    this.sessions = new Map();
    this.destroyBound = new Set();
    this.pendingCleanups = new Set();
    this.pathIndex = completion?.pathIndex || new TerminalPathIndex({ fsModule: fs, platform });
    this.syncPathIndexCache = new Map();
    this.winRegPathCache = null;
    this.winRegPathPromise = null;
    this.profilesCache = null;
  }

  refreshWindowsRegistryPathsAsync() {
    if (this.platform !== "win32" || this.env !== process.env) return Promise.resolve(null);
    const now = Date.now();
    if (this.winRegPathCache && now - this.winRegPathCache.time < WIN_REG_PATH_TTL_MS) {
      return Promise.resolve(this.winRegPathCache);
    }
    if (this.winRegPathPromise) return this.winRegPathPromise;
    this.winRegPathPromise = Promise.all([
      queryWindowsRegistryPathValueAsync("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
      queryWindowsRegistryPathValueAsync("HKCU\\Environment"),
    ])
      .then(([machine, user]) => {
        this.winRegPathCache = { time: Date.now(), machine, user };
        return this.winRegPathCache;
      })
      .catch(() => this.winRegPathCache)
      .finally(() => {
        this.winRegPathPromise = null;
      });
    return this.winRegPathPromise;
  }

  async ensureWindowsRegistryPathsAsync(waitMs = REG_COLD_WAIT_MS) {
    if (this.platform !== "win32" || this.env !== process.env) return null;
    const now = Date.now();
    if (this.winRegPathCache) {
      if (now - this.winRegPathCache.time >= WIN_REG_PATH_TTL_MS) {
        this.refreshWindowsRegistryPathsAsync().catch(() => {});
      }
      return this.winRegPathCache;
    }
    const refresh = this.refreshWindowsRegistryPathsAsync();
    let timer;
    return Promise.race([
      refresh.finally(() => clearTimeout(timer)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(this.winRegPathCache), waitMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  }

  getCachedWindowsRegistryPaths() {
    if (this.platform !== "win32" || this.env !== process.env) return null;
    const now = Date.now();
    if (!this.winRegPathCache || now - this.winRegPathCache.time >= WIN_REG_PATH_TTL_MS) {
      this.refreshWindowsRegistryPathsAsync().catch(() => {});
    }
    return this.winRegPathCache;
  }

  buildSpawnEnv(extra = {}) {
    const merged = stripForeignTerminalEnv(this.env);
    let winPathMerged = false;
    if (this.platform === "win32") {
      const reg = this.getCachedWindowsRegistryPaths();
      if (reg && (reg.machine || reg.user)) {
        const pathKey = findEnvPathKey(merged);
        const mergedPath = mergeWindowsPathEntries(merged[pathKey] || merged.PATH || merged.Path || "", reg.machine, reg.user, merged);
        // 清理大小写冲突的 Path / PATH 键，只保留单一标准键
        for (const k of Object.keys(merged)) {
          if (k.toLowerCase() === "path" && k !== pathKey) delete merged[k];
        }
        merged[pathKey] = mergedPath;
        winPathMerged = true;
      }
      ensureWindowsSystemPath(merged, this.platform);
    }
    return {
      ...merged,
      ...extra,
      ...(winPathMerged ? { PI_WIN_PATH_MERGED: "1" } : {}),
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "pi-desktop",
    };
  }

  registerIpc(ipcMain, toolsReady = null) {
    // 异步预热 Windows 注册表 PATH 缓存，避免首次新建终端或键入校验时主线程阻塞
    if (this.platform === "win32" && this.env === process.env) {
      this.refreshWindowsRegistryPathsAsync().catch(() => {});
    }
    ipcMain.handle("terminal:create", async (event, payload) => {
      try {
        await Promise.all([this.ensureWindowsRegistryPathsAsync(), toolsReady]);
        return { ok: true, ...this.create(event.sender, payload) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:profiles", async () => {
      try {
        await Promise.all([this.ensureWindowsRegistryPathsAsync(), toolsReady]);
        return { ok: true, ...this.listProfiles() };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    // 每次按键一条消息：单向发送，不为每个字符往返一次 Promise；会话已结束等失败直接忽略。
    ipcMain.on("terminal:write", (event, id, data) => { this.result(() => this.write(event.sender, id, data)); });
    // 渲染层消费终端数据后的轻量背压回执，用于高吞吐流控（pause/resume）
    ipcMain.on("terminal:ack", (event, id, bytes) => { this.ack(event.sender, id, bytes); });
    ipcMain.handle("terminal:resize", (event, id, cols, rows) => this.result(() => this.resize(event.sender, id, cols, rows)));
    ipcMain.handle("terminal:kill", (event, id) => this.result(() => this.kill(event.sender, id)));
    ipcMain.handle("terminal:status", (event, id) => this.result(() => this.status(event.sender, id)));
    ipcMain.handle("terminal:remember", (event, id, command) => this.result(() => this.remember(event.sender, id, command)));
    ipcMain.handle("terminal:history", async (event, id, options) => {
      try {
        return { ok: true, ...(await this.getHistory(event.sender, id, options)) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:aiCancel", (event, id) => this.result(() => this.cancelAi(event.sender, id)));
    ipcMain.handle("terminal:ai", async (event, id, request) => {
      try {
        return await this.generateCommand(event.sender, id, request);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:aiTitle", async (event, id, request) => {
      try {
        this.ownedSession(event.sender, id);
        if (!this.ai || typeof this.ai.summarizeTitle !== "function") {
          return { ok: false, error: "当前版本不支持 AI 标题生成" };
        }
        return await this.ai.summarizeTitle(id, request);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:aiDiagnose", async (event, id, request) => {
      try {
        return await this.diagnoseBlock(event.sender, id, request);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:complete", async (event, id, request) => {
      try {
        return { ok: true, ...(await this.complete(event.sender, id, request)) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:validate", async (event, id, request) => {
      try {
        return { ok: true, ...(await this.validateInputAsync(event.sender, id, request)) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:resolveDirectory", async (event, id, request) => {
      try {
        return { ok: true, ...(await this.resolveTargetDirectoryAsync(event.sender, id, request)) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    ipcMain.handle("terminal:workflowsList", (_event, cwd) => this.result(() => ({
      workflows: this.workflows ? this.workflows.list(typeof cwd === "string" ? cwd : "") : [],
    })));
    ipcMain.handle("terminal:workflowsSave", (_event, workflow) => this.result(() => {
      if (!this.workflows) throw new Error("工作流服务不可用");
      return { workflow: this.workflows.save(workflow) };
    }));
    ipcMain.handle("terminal:workflowsDelete", (_event, id) => this.result(() => {
      if (!this.workflows) throw new Error("工作流服务不可用");
      return this.workflows.remove(id);
    }));
    ipcMain.handle("terminal:workflowsImportYaml", (_event, yamlText) => this.result(() => {
      if (!this.workflows) throw new Error("工作流服务不可用");
      return this.workflows.importYaml(yamlText);
    }));
  }

  setBundledBashPath(file) {
    this.bundledBashPath = file;
    this.profilesCache = null;
  }

  profileDiscoveryEnv() {
    if (this.platform !== "win32") return this.env;
    const reg = this.getCachedWindowsRegistryPaths();
    if (!reg || (!reg.machine && !reg.user)) return this.env;
    const pathKey = findEnvPathKey(this.env);
    const mergedPath = mergeWindowsPathEntries(this.env[pathKey] || this.env.PATH || this.env.Path || "", reg.machine, reg.user, this.env);
    return { ...this.env, [pathKey]: mergedPath };
  }

  listProfiles({ force = false } = {}) {
    const now = Date.now();
    const regTime = this.platform === "win32" ? (this.winRegPathCache?.time || 0) : 0;
    if (!force && this.profilesCache && this.profilesCache.env === this.env && this.profilesCache.regTime === regTime && (now - this.profilesCache.time) < PROFILES_CACHE_TTL_MS) {
      return this.profilesCache.value;
    }
    const value = discoverProfiles({
      platform: this.platform,
      env: this.profileDiscoveryEnv(),
      existsSync: (file) => this.fs.existsSync(file),
      bundledBashPath: this.bundledBashPath,
      homeDir: this.homeDir,
    });
    this.profilesCache = { env: this.env, regTime, time: now, value };
    return value;
  }

  result(action) {
    try {
      return { ok: true, ...action() };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  detectRuntimeLabel(cwd) {
    if (!cwd || !this.fs || !this.path) return "";
    let cur = cwd;
    for (let depth = 0; depth < 5 && cur; depth += 1) {
      try {
        if (this.fs.existsSync(this.path.join(cur, "package.json"))) {
          return process.versions && process.versions.node ? `v${process.versions.node}` : "";
        }
      } catch {
        break;
      }
      const parent = this.path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
    return "";
  }

  create(sender, payload = {}) {
    if (!sender || typeof sender.id !== "number") throw new TypeError("终端窗口无效");
    const cwd = this.resolveCwd(payload.cwd);
    const cols = clampDimension(payload.cols, MIN_COLS, MAX_COLS, 100);
    const rows = clampDimension(payload.rows, MIN_ROWS, MAX_ROWS, 30);
    let shell;
    let profileId = "";
    let startupCommand = "";
    let startupEnv = {};
    let directAgentFallback = null;
    if (typeof payload.profileId === "string" && payload.profileId.trim()) {
      const { profiles } = this.listProfiles();
      const chosen = resolveProfile(profiles, payload.profileId);
      if (chosen) {
        profileId = chosen.id;
        if (chosen.kind === "agent") {
          startupCommand = chosen.command || chosen.id;
          directAgentFallback = { file: chosen.file, args: [...chosen.args], label: chosen.label };
          const hostShell = profiles.find((p) => p.kind !== "agent" && p.supportsIntegration);
          if (hostShell && this.integration) {
            shell = { file: hostShell.file, args: [...hostShell.args], label: chosen.label, custom: false };
            startupEnv = {
              PI_TERMINAL_STARTUP_BIN: chosen.file,
              PI_TERMINAL_STARTUP_CMD: startupCommand,
            };
          } else if (this.platform === "win32" && /\.(?:cmd|bat)$/i.test(chosen.file)) {
            const cmdExe = this.env.ComSpec || this.env.COMSPEC || "cmd.exe";
            shell = { file: cmdExe, args: ["/d", "/s", "/c", `"${chosen.file.replace(/"/g, '""')}"`], label: chosen.label, custom: true };
          } else {
            shell = { file: chosen.file, args: [...chosen.args], label: chosen.label, custom: true };
          }
        } else {
          shell = { file: chosen.file, args: [...chosen.args], label: chosen.label, custom: !!chosen.custom };
        }
      }
    }
    if (!shell) {
      shell = selectShell({
        platform: this.platform,
        env: this.env,
        existsSync: (file) => this.fs.existsSync(file),
      });
    }
    const forceIntegration = payload.shellIntegration === true || !!startupEnv.PI_TERMINAL_STARTUP_BIN;
    const integration = this.integration
      ? this.integration.launch(shell, this.env, { force: forceIntegration })
      : { kind: "", args: [], env: {} };
    if (startupEnv.PI_TERMINAL_STARTUP_BIN && !integration.kind && directAgentFallback) {
      startupEnv = {};
      if (this.platform === "win32" && /\.(?:cmd|bat)$/i.test(directAgentFallback.file)) {
        const cmdExe = this.env.ComSpec || this.env.COMSPEC || "cmd.exe";
        shell = { file: cmdExe, args: ["/d", "/s", "/c", `"${directAgentFallback.file.replace(/"/g, '""')}"`], label: directAgentFallback.label, custom: true };
      } else {
        shell = { file: directAgentFallback.file, args: [...directAgentFallback.args], label: directAgentFallback.label, custom: true };
      }
    }
    const id = crypto.randomUUID();
    const spawnEnv = this.buildSpawnEnv({ ...integration.env, ...startupEnv });
    if (directAgentFallback && directAgentFallback.file && this.path) {
      const pathMod = (this.platform === "win32" ? this.path.win32 : this.path.posix) || this.path;
      const binDir = pathMod.dirname(directAgentFallback.file);
      if (binDir && binDir !== ".") {
        const sep = this.platform === "win32" ? ";" : ":";
        const pathKey = findEnvPathKey(spawnEnv);
        const curPath = String(spawnEnv[pathKey] || "");
        const entries = curPath.split(sep).filter(Boolean);
        const norm = (v) => (this.platform === "win32" ? v.replace(/[\\/]+$/, "").toLowerCase() : v.replace(/\/+$/, ""));
        if (!entries.some((entry) => norm(entry) === norm(binDir))) {
          spawnEnv[pathKey] = curPath ? `${binDir}${sep}${curPath}` : binDir;
        }
      }
    }
    let usedConptyDll = this.useConptyDll;
    const shellArgs = integration.kind === "bash"
      ? shell.args.filter((arg) => arg !== "-l" && arg !== "--login")
      : shell.args;
    const spawnArgs = [...shellArgs, ...integration.args];
    const baseSpawnOptions = {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: spawnEnv,
    };
    if (!this.pty && this._ptyLoader) {
      this.pty = this._ptyLoader();
    }
    let terminal;
    try {
      terminal = this.pty.spawn(shell.file, spawnArgs, usedConptyDll ? { ...baseSpawnOptions, useConptyDll: true } : baseSpawnOptions);
    } catch (error) {
      if (!usedConptyDll) throw error;
      // 某些受限策略环境可能拦截内置 OpenConsole.exe / conpty.dll；回退系统默认 ConPTY 保证终端仍可启动
      usedConptyDll = false;
      terminal = this.pty.spawn(shell.file, spawnArgs, baseSpawnOptions);
    }
    if (terminal && terminal._agent) {
      attachSafeSocketErrorGuard(terminal._agent._inSocket);
    }

    const session = {
      id,
      ownerId: sender.id,
      sender,
      terminal,
      cwd,
      cols,
      rows,
      shell: shell.label,
      shellFile: shell.file,
      profileId,
      integration: integration.kind,
      useConptyDll: usedConptyDll,
      closed: false,
      flowControlEnabled: payload.flowControl === true,
      unackedBytes: 0,
      paused: false,
      flowResumeTimer: null,
      da1CarryTimer: null,
      da1Interceptor: null,
      coalescer: null,
    };

    if (usedConptyDll) {
      session.da1Interceptor = createConptyDa1Interceptor({
        writeReply: (reply) => {
          if (!session.closed) session.terminal.write(reply);
        },
      });
    }

    session.coalescer = new OutputCoalescer({
      intervalMs: this.outputCoalesceMs,
      maxBytes: this.outputMaxBatchBytes,
      onFlush: (chunk) => {
        if (session.closed || !chunk) return;
        this.send(session, "terminal:data", { id, data: chunk });
        if (session.flowControlEnabled) {
          session.unackedBytes += chunk.length;
          if (!session.paused && session.unackedBytes >= this.flowHighWatermark) {
            this.pauseSession(session);
          }
        }
      },
    });

    this.sessions.set(id, session);
    this.bindSender(sender);

    terminal.onData((data) => {
      if (session.closed || typeof data !== "string" || !data) return;
      let out = data;
      if (session.da1Interceptor && session.da1Interceptor.isPending()) {
        if (session.da1CarryTimer) {
          clearTimeout(session.da1CarryTimer);
          session.da1CarryTimer = null;
        }
        out = session.da1Interceptor.process(out);
        if (session.da1Interceptor.hasCarry()) {
          session.da1CarryTimer = setTimeout(() => {
            session.da1CarryTimer = null;
            if (session.closed || !session.da1Interceptor) return;
            const tail = session.da1Interceptor.flushCarry();
            if (tail) session.coalescer?.push(tail);
          }, CONPTY_DA1_CARRY_TIMEOUT_MS);
          if (typeof session.da1CarryTimer.unref === "function") session.da1CarryTimer.unref();
        }
      }
      if (out) session.coalescer.push(out);
    });

    terminal.onExit(({ exitCode, signal }) => {
      if (session.closed) return;
      if (session.da1CarryTimer) {
        clearTimeout(session.da1CarryTimer);
        session.da1CarryTimer = null;
      }
      if (session.da1Interceptor && session.da1Interceptor.hasCarry()) {
        const tail = session.da1Interceptor.flushCarry();
        if (tail) session.coalescer?.push(tail);
      }
      // 退出前先把缓冲区末尾数据（如 OSC 133;D 与最后几行输出）同步刷出，确保顺序不乱、不丢尾部输出
      session.coalescer?.flush();
      session.closed = true;
      this.clearSessionTimers(session);
      session.coalescer?.dispose();
      this.ai?.cancel(id);
      this.sessions.delete(id);
      if (session.useConptyDll) {
        this.trackCleanup(scheduleConptyWorkerCleanup(terminal, CONPTY_WORKER_CLEANUP_EXIT_MS));
      }
      this.send(session, "terminal:exit", { id, exitCode, signal });
    });

    return {
      id,
      cwd,
      shell: shell.label,
      profileId,
      integration: integration.kind,
      ...(startupCommand ? { initialCommand: startupCommand } : {}),
      suggest: integration.kind ? this.suggestMode() : "off",
      runtimeLabel: this.detectRuntimeLabel(cwd),
      windowsPty: this.platform === "win32"
        ? detectWindowsPtyMeta(this.osRelease, { useConptyDll: usedConptyDll })
        : null,
    };
  }

  pauseSession(session) {
    if (!session || session.closed || session.paused) return;
    if (typeof session.terminal.pause !== "function") return;
    try {
      session.terminal.pause();
      session.paused = true;
      if (session.flowResumeTimer) clearTimeout(session.flowResumeTimer);
      session.flowResumeTimer = setTimeout(() => {
        session.flowResumeTimer = null;
        if (!session.closed && session.paused) {
          session.unackedBytes = 0;
          this.resumeSession(session);
        }
      }, FLOW_FAILSAFE_RESUME_MS);
      if (typeof session.flowResumeTimer.unref === "function") session.flowResumeTimer.unref();
    } catch {
      session.paused = false;
    }
  }

  resumeSession(session) {
    if (!session || !session.paused) return;
    if (session.flowResumeTimer) {
      clearTimeout(session.flowResumeTimer);
      session.flowResumeTimer = null;
    }
    session.paused = false;
    if (session.closed || typeof session.terminal.resume !== "function") return;
    try {
      session.terminal.resume();
    } catch {
      // PTY 可能已结束
    }
  }

  clearSessionTimers(session) {
    if (session.flowResumeTimer) {
      clearTimeout(session.flowResumeTimer);
      session.flowResumeTimer = null;
    }
    if (session.da1CarryTimer) {
      clearTimeout(session.da1CarryTimer);
      session.da1CarryTimer = null;
    }
  }

  ack(sender, id, bytes) {
    if (!sender || typeof sender.id !== "number" || typeof id !== "string" || !id) return;
    const session = this.sessions.get(id);
    if (!session || session.ownerId !== sender.id || session.closed) return;
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return;
    session.flowControlEnabled = true;
    session.unackedBytes = Math.max(0, session.unackedBytes - Math.floor(n));
    if (session.paused && session.unackedBytes <= this.flowLowWatermark) {
      this.resumeSession(session);
    }
  }

  resolveCwd(value) {
    const candidate = typeof value === "string" && value.trim() ? value : this.homeDir;
    const resolved = this.path.resolve(candidate);
    let stat;
    try {
      stat = this.fs.statSync(resolved);
    } catch {
      throw new Error(`终端工作目录不存在：${resolved}`);
    }
    if (!stat.isDirectory()) throw new Error(`终端工作目录不是文件夹：${resolved}`);
    return resolved;
  }

  bindSender(sender) {
    if (this.destroyBound.has(sender.id) || typeof sender.once !== "function") return;
    this.destroyBound.add(sender.id);
    sender.once("destroyed", () => {
      this.killAllForSender(sender.id);
      this.destroyBound.delete(sender.id);
    });
  }

  ownedSession(sender, id) {
    if (typeof id !== "string" || !id) throw new TypeError("终端 ID 无效");
    const session = this.sessions.get(id);
    if (!session || session.ownerId !== sender.id || session.closed) throw new Error("终端会话不存在");
    return session;
  }

  write(sender, id, data) {
    if (typeof data !== "string") throw new TypeError("终端输入无效");
    if (data.length > MAX_INPUT_LENGTH) throw new Error("终端输入过长");
    const session = this.ownedSession(sender, id);
    if (isPriorityControlInput(data)) {
      // Ctrl+C / Ctrl+D / Ctrl+\ 高优放行：立即解除流控暂停并取消下帧合并延迟，避免被输出管道反压拖慢
      session.unackedBytes = 0;
      this.resumeSession(session);
      session.coalescer?.prioritizeNext();
    }
    session.terminal.write(data);
    return {};
  }

  resize(sender, id, cols, rows) {
    const session = this.ownedSession(sender, id);
    const nextCols = clampDimension(cols, MIN_COLS, MAX_COLS, 100);
    const nextRows = clampDimension(rows, MIN_ROWS, MAX_ROWS, 30);
    if (session.cols === nextCols && session.rows === nextRows) return {};
    // 调整 PTY 尺寸前先刷出旧列宽缓冲，避免旧尺寸与新尺寸输出混入同一批帧。
    session.coalescer?.flush();
    session.terminal.resize(nextCols, nextRows);
    session.cols = nextCols;
    session.rows = nextRows;
    return {};
  }

  // 聊天代码块「运行」只往空闲的 shell 里输入：前台进程不是 shell 本身（如正在跑 dev server）就算忙。
  // Windows 的 node-pty 拿不到前台进程，始终视为空闲。
  status(sender, id) {
    const session = this.ownedSession(sender, id);
    if (this.platform === "win32") return { busy: false };
    let foreground = "";
    try {
      foreground = String(session.terminal.process || "");
    } catch {
      // Some platforms cannot report the foreground process.
    }
    const name = (value) => String(value || "").replace(/\\/g, "/").split("/").pop().replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
    return { busy: !!foreground && name(foreground) !== name(session.shellFile) };
  }

  /** 补全浮层的候选；shell 上报的目录无效时退回终端启动目录。 */
  async complete(sender, id, request) {
    const session = this.ownedSession(sender, id);
    if (!this.completion) return { items: [] };
    const payload = request && typeof request === "object" ? request : {};
    return this.completion.complete({
      line: payload.line,
      cwd: typeof payload.cwd === "string" && payload.cwd ? payload.cwd : session.cwd,
      path: payload.path,
      histfile: payload.histfile,
      shell: session.integration,
      manual: payload.manual === true,
    });
  }

  /** 输入行里 # 后面的需求交给 AI 生成命令；cwd 无效时退回终端启动目录。 */
  async generateCommand(sender, id, request) {
    const session = this.ownedSession(sender, id);
    if (!this.ai) return { ok: false, error: "当前版本不支持 AI 生成命令" };
    const payload = request && typeof request === "object" ? request : {};
    let cwd = session.cwd;
    if (typeof payload.cwd === "string" && this.path.isAbsolute(payload.cwd)) {
      try {
        if (this.fs.statSync(payload.cwd).isDirectory()) cwd = payload.cwd;
      } catch {
        // Keep the directory the terminal started in.
      }
    }
    return this.ai.generate(id, {
      request: payload.request,
      cwd,
      shell: session.shell,
      sessionModel: payload.sessionModel,
      contextBlocks: Array.isArray(payload.contextBlocks) ? payload.contextBlocks : [],
    });
  }

  /** 异步非阻塞校验输入行中的命令与路径（IPC 热路径，彻底消除主进程同步 I/O 卡顿）。 */
  async validateInputAsync(sender, id, request = {}) {
    const session = id && this.sessions.has(id) ? this.ownedSession(sender, id) : null;
    const payload = request && typeof request === "object" ? request : {};
    const cwd = await this.resolveExistingDirAsync(payload.cwd, (session && session.cwd) || this.homeDir);
    let rawPath = typeof payload.path === "string" && payload.path ? payload.path : (this.env.PATH || this.env.Path || "");
    if (this.platform === "win32") {
      const reg = this.getCachedWindowsRegistryPaths();
      if (reg && (reg.machine || reg.user)) {
        rawPath = mergeWindowsPathEntries(rawPath, reg.machine, reg.user, this.env);
      }
    }
    const isWin = this.platform === "win32";
    const isPs = session && session.integration === "powershell";

    const commandsOut = {};
    const reqCmds = Array.isArray(payload.commands) ? payload.commands.slice(0, 12) : [];
    const binIndex = await this.getPathBinaryIndexAsync(rawPath, cwd, reqCmds);
    await Promise.all(reqCmds.map(async (raw) => {
      const cmd = typeof raw === "string" ? raw.trim() : "";
      if (!cmd || cmd.length > 260) return;
      commandsOut[cmd] = await this.commandExistsAsync(cmd, { cwd, binIndex, isWin, isPs });
    }));

    const pathsOut = {};
    const reqPaths = Array.isArray(payload.paths) ? payload.paths.slice(0, 16) : [];
    await Promise.all(reqPaths.map(async (raw) => {
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token || token.length > 512) return;
      pathsOut[token] = await this.pathTokenExistsAsync(token, cwd);
    }));

    return { commands: commandsOut, paths: pathsOut };
  }

  /** 校验输入行中的命令是否可执行、路径是否存在（同步兼容入口，供直接单测调用）。 */
  validateInput(sender, id, request = {}) {
    const session = id && this.sessions.has(id) ? this.ownedSession(sender, id) : null;
    const payload = request && typeof request === "object" ? request : {};
    const cwd = this.resolveExistingDir(payload.cwd, (session && session.cwd) || this.homeDir);
    let rawPath = typeof payload.path === "string" && payload.path ? payload.path : (this.env.PATH || this.env.Path || "");
    if (this.platform === "win32") {
      const reg = this.getCachedWindowsRegistryPaths();
      if (reg && (reg.machine || reg.user)) {
        rawPath = mergeWindowsPathEntries(rawPath, reg.machine, reg.user, this.env);
      }
    }
    const binIndex = this.getPathBinaryIndex(rawPath, cwd);
    const isWin = this.platform === "win32";
    const isPs = session && session.integration === "powershell";

    const commandsOut = {};
    const reqCmds = Array.isArray(payload.commands) ? payload.commands.slice(0, 12) : [];
    for (const raw of reqCmds) {
      const cmd = typeof raw === "string" ? raw.trim() : "";
      if (!cmd || cmd.length > 260) continue;
      commandsOut[cmd] = this.commandExists(cmd, { cwd, binIndex, isWin, isPs });
    }

    const pathsOut = {};
    const reqPaths = Array.isArray(payload.paths) ? payload.paths.slice(0, 16) : [];
    for (const raw of reqPaths) {
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token || token.length > 512) continue;
      pathsOut[token] = this.pathTokenExists(token, cwd);
    }

    return { commands: commandsOut, paths: pathsOut };
  }

  resolveExistingDir(candidate, fallback) {
    if (typeof candidate === "string" && candidate.trim() && this.path.isAbsolute(candidate)) {
      try {
        if (this.fs.statSync(candidate).isDirectory()) return candidate;
      } catch {
        // 回退默认目录
      }
    }
    return fallback;
  }

  async resolveExistingDirAsync(candidate, fallback) {
    if (typeof candidate === "string" && candidate.trim() && this.path.isAbsolute(candidate)) {
      const statAsync = this.fs && this.fs.promises && typeof this.fs.promises.stat === "function"
        ? this.fs.promises.stat
        : null;
      if (!statAsync) return this.resolveExistingDir(candidate, fallback);
      try {
        if ((await statAsync(candidate)).isDirectory()) return candidate;
      } catch {
        // 回退默认目录
      }
    }
    return fallback;
  }

  getPathBinaryIndex(rawPath, cwd = this.homeDir) {
    const dirs = pathDirectories(rawPath, cwd, this.platform);
    const key = JSON.stringify(dirs);
    const now = Date.now();
    const cached = this.syncPathIndexCache.get(key);
    if (cached && now - cached.time < PATH_INDEX_TTL_MS) return cached.set;
    const set = new Set();
    const isWin = this.platform === "win32";
    for (const dir of dirs) {
      let entries;
      try {
        entries = typeof this.fs.readdirSync === "function" ? this.fs.readdirSync(dir) : [];
      } catch {
        continue;
      }
      for (const entry of entries) binaryNames(entry, isWin).forEach((name) => set.add(name));
    }
    this.syncPathIndexCache.set(key, { time: now, set });
    if (this.syncPathIndexCache.size > 16) this.syncPathIndexCache.delete(this.syncPathIndexCache.keys().next().value);
    return set;
  }

  async getPathBinaryIndexAsync(rawPath, cwd = this.homeDir, commands) {
    const isWin = this.platform === "win32";
    const wanted = commands && new Set(commands.filter((cmd) => typeof cmd === "string").map((cmd) => {
      const name = cmd.trim().replace(/^["']|["']$/g, "");
      return isWin ? name.toLowerCase() : name;
    }));
    if (wanted?.size === 0) return wanted;
    const dirs = pathDirectories(rawPath, cwd, this.platform);
    const files = await this.pathIndex.matchingNames(dirs, (file) =>
      !wanted || binaryNames(file, isWin).some((name) => wanted.has(name)));
    return new Set(files.flatMap((file) => binaryNames(file, isWin)));
  }

  commandExists(cmd, { cwd, binIndex, isWin, isPs }) {
    const clean = cmd.replace(/^["']|["']$/g, "");
    if (!clean) return true;
    const lower = clean.toLowerCase();
    if (SHELL_BUILTINS.has(lower)) return true;
    if ((isPs || isWin) && PS_CMDLET_RE.test(clean)) return true;
    // 显式路径（./foo、../foo、/usr/bin/foo、C:\foo.exe）按文件存在检查
    if (clean.includes("/") || clean.includes("\\") || clean.startsWith("~")) {
      return this.pathTokenExists(clean, cwd, isWin);
    }
    if (isWin) return binIndex.has(lower);
    return binIndex.has(clean);
  }

  async commandExistsAsync(cmd, { cwd, binIndex, isWin, isPs }) {
    const clean = cmd.replace(/^["']|["']$/g, "");
    if (!clean) return true;
    const lower = clean.toLowerCase();
    if (SHELL_BUILTINS.has(lower)) return true;
    if ((isPs || isWin) && PS_CMDLET_RE.test(clean)) return true;
    if (clean.includes("/") || clean.includes("\\") || clean.startsWith("~")) {
      return this.pathTokenExistsAsync(clean, cwd, isWin);
    }
    if (isWin) return binIndex.has(lower);
    return binIndex.has(clean);
  }

  pathTokenExists(token, cwd, checkWinExts = false) {
    let clean = String(token || "").replace(/^["']|["']$/g, "");
    if (!clean) return false;
    if (clean === "~" || clean.startsWith("~/") || clean.startsWith("~\\")) {
      clean = this.path.join(this.homeDir, clean.slice(2));
    }
    const resolved = this.path.resolve(cwd, clean);
    try {
      if (this.fs.existsSync(resolved)) return true;
      if (checkWinExts) {
        for (const ext of WIN_PATHEXT) {
          if (this.fs.existsSync(`${resolved}${ext}`)) return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  async pathTokenExistsAsync(token, cwd, checkWinExts = false) {
    const accessAsync = this.fs && this.fs.promises && typeof this.fs.promises.access === "function"
      ? this.fs.promises.access
      : null;
    if (!accessAsync) return this.pathTokenExists(token, cwd, checkWinExts);
    let clean = String(token || "").replace(/^["']|["']$/g, "");
    if (!clean) return false;
    if (clean === "~" || clean.startsWith("~/") || clean.startsWith("~\\")) {
      clean = this.path.join(this.homeDir, clean.slice(2));
    }
    const resolved = this.path.resolve(cwd, clean);
    try {
      await accessAsync(resolved);
      return true;
    } catch {
      if (!checkWinExts) return false;
    }
    for (const ext of WIN_PATHEXT) {
      try {
        await accessAsync(`${resolved}${ext}`);
        return true;
      } catch {
        // 尝试下一个扩展名
      }
    }
    return false;
  }

  async isDirectoryAsync(targetPath) {
    if (typeof targetPath !== "string" || !targetPath) return false;
    const statAsync = this.fs && this.fs.promises && typeof this.fs.promises.stat === "function"
      ? this.fs.promises.stat
      : null;
    try {
      const stat = statAsync ? await statAsync(targetPath) : this.fs.statSync(targetPath);
      return !!(stat && stat.isDirectory());
    } catch {
      return false;
    }
  }

  /**
   * 异步解析并校验自然语言或终端确认输出中的目标工作目录。
   * 仅接受真实存在的文件夹；syncSession 为 true 时同步更新主进程 session.cwd。
   */
  async resolveTargetDirectoryAsync(sender, id, request = {}) {
    let session = null;
    if (typeof id === "string" && id && this.sessions.has(id)) {
      try {
        session = this.ownedSession(sender, id);
      } catch {
        session = null;
      }
    }
    const payload = request && typeof request === "object" ? request : {};
    const baseCwd = await this.resolveExistingDirAsync(payload.cwd, (session && session.cwd) || this.homeDir);
    const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates.slice(0, 10) : [];
    const rawProjects = Array.isArray(payload.projects) ? payload.projects.slice(0, 80) : [];
    const projects = rawProjects
      .filter((p) => typeof p === "string" && p.trim())
      .map((p) => this.path.resolve(p.trim()));

    const checkDir = async (candidatePath) => {
      if (!candidatePath) return "";
      const resolved = this.path.resolve(candidatePath);
      return (await this.isDirectoryAsync(resolved)) ? resolved : "";
    };

    let matched = "";
    for (const raw of rawCandidates) {
      let token = String(raw || "").trim()
        .replace(/^[`"'“‘「『《(（\[【]+/, "")
        .replace(/[`"'”’」』》)）\]】.,;:!?，。；：！？]+$/, "")
        .trim();
      if (!token || token.length > 512) continue;

      if (token === "~" || token.startsWith("~/") || token.startsWith("~\\")) {
        token = this.path.join(this.homeDir, token.slice(2));
      }

      const isExplicitPath = this.path.isAbsolute(token)
        || /^[A-Za-z]:[\\/]/.test(token)
        || token.startsWith("\\\\")
        || token.startsWith("./")
        || token.startsWith(".\\")
        || token.startsWith("../")
        || token.startsWith("..\\")
        || token.includes("/")
        || token.includes("\\");

      if (isExplicitPath) {
        const direct = await checkDir(this.path.isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token) ? token : this.path.resolve(baseCwd, token));
        if (direct) {
          matched = direct;
          break;
        }
        continue;
      }

      // 裸项目名：优先匹配已知工作区列表（精确名 -> 唯一子串）
      const lower = token.toLowerCase();
      const exactProj = projects.find((proj) => this.path.basename(proj).toLowerCase() === lower);
      if (exactProj) {
        const ok = await checkDir(exactProj);
        if (ok) {
          matched = ok;
          break;
        }
      }
      if (lower.length >= 3) {
        const partialProjs = projects.filter((proj) => this.path.basename(proj).toLowerCase().includes(lower));
        if (partialProjs.length === 1) {
          const ok = await checkDir(partialProjs[0]);
          if (ok) {
            matched = ok;
            break;
          }
        }
      }

      // 其次检查当前目录的同级目录与直接子目录
      const parentDir = this.path.dirname(baseCwd);
      if (parentDir && parentDir !== baseCwd) {
        const sibling = await checkDir(this.path.join(parentDir, token));
        if (sibling) {
          matched = sibling;
          break;
        }
      }
      const child = await checkDir(this.path.join(baseCwd, token));
      if (child) {
        matched = child;
        break;
      }
    }

    if (matched && payload.syncSession === true && session) {
      session.cwd = matched;
    }
    return { cwd: matched };
  }

  /** 对单个命令块的输出与退出码进行 AI 排障与修复建议。 */
  async diagnoseBlock(sender, id, request) {
    const payload = request && typeof request === "object" ? request : {};
    let session = null;
    if (typeof id === "string" && id && this.sessions.has(id)) {
      try {
        session = this.ownedSession(sender, id);
      } catch {
        session = null;
      }
    }
    if (!this.ai || typeof this.ai.diagnose !== "function") {
      return { ok: false, error: "当前版本不支持 AI 终端诊断" };
    }
    let cwd = (session && session.cwd) || this.homeDir;
    if (typeof payload.cwd === "string" && this.path.isAbsolute(payload.cwd)) {
      try {
        if (this.fs.statSync(payload.cwd).isDirectory()) cwd = payload.cwd;
      } catch {
        // 回退会话目录
      }
    }
    return this.ai.diagnose(id || `adhoc:${sender.id}`, {
      command: payload.command,
      exitCode: payload.exitCode,
      output: payload.output,
      cwd,
      shell: payload.shell || (session && session.shell) || "",
      sessionModel: payload.sessionModel,
    });
  }

  /** 返回当前终端可检索的历史命令列表（供 Ctrl+R 历史面板使用）。 */
  async getHistory(sender, id, options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    let session = null;
    if (typeof id === "string" && id && this.sessions.has(id)) {
      session = this.ownedSession(sender, id);
    }
    const history = this.completion && this.completion.history;
    if (!history || typeof history.load !== "function") return { items: [] };
    const { entries } = await history.load(opts.histfile || "", (session && session.integration) || "");
    const query = typeof opts.query === "string" ? opts.query.trim().toLowerCase() : "";
    const limit = clampDimension(opts.limit, 1, 200, 80);
    const filtered = query
      ? entries.filter((item) => item.command.toLowerCase().includes(query))
      : entries;
    return { items: filtered.slice(0, limit).map((item) => ({ command: item.command, count: item.count })) };
  }

  cancelAi(sender, id) {
    this.ownedSession(sender, id);
    if (this.ai) this.ai.cancel(id);
    return {};
  }

  /** 用户在终端里按回车执行的命令，只记在内存里给历史补全用。 */
  remember(sender, id, command) {
    this.ownedSession(sender, id);
    if (this.completion && typeof this.completion.remember === "function") this.completion.remember(command);
    return {};
  }

  trackCleanup(entry) {
    if (!entry || !entry.promise) return;
    this.pendingCleanups.add(entry);
    entry.promise.finally(() => this.pendingCleanups.delete(entry));
  }

  kill(sender, id) {
    const session = this.ownedSession(sender, id);
    this.closeSession(session);
    return {};
  }

  closeSession(session, { immediate = false } = {}) {
    if (!session || session.closed) return;
    session.closed = true;
    this.clearSessionTimers(session);
    session.coalescer?.dispose();
    if (this.ai) this.ai.cancel(session.id);
    this.sessions.delete(session.id);

    const terminal = session.terminal;
    const agent = terminal && terminal._agent;
    const nativeExit = agent ? observeNativeConptyExit(agent) : null;
    if (agent) {
      attachSafeSocketErrorGuard(agent._outSocket);
      attachSafeSocketErrorGuard(agent._inSocket);
    }
    try {
      terminal.kill();
    } catch {
      // The process may have exited between the UI action and this call.
    }
    if (agent) {
      // 若在 _isReady 之前就关闭会话，WindowsTerminal.kill() 仅排队不会立即终止，此处主动兜底强杀
      if (terminal._isReady === false) {
        try { terminal._deferreds = []; } catch { /* 忽略 */ }
        try { terminal._close?.(); } catch { /* 忽略 */ }
        try { agent.kill(); } catch { /* 忽略 */ }
      }
      if (immediate && !session.useConptyDll && Number.isInteger(terminal.pid) && terminal.pid > 0) {
        try { process.kill(terminal.pid); } catch { /* 进程可能已退出 */ }
      }
    }
    const workerCleanup = agent
      ? scheduleConptyWorkerCleanup(terminal, immediate ? 0 : CONPTY_WORKER_CLEANUP_CLOSE_MS, { force: immediate })
      : null;
    if (nativeExit || workerCleanup) {
      const promises = [];
      if (nativeExit) promises.push(nativeExit);
      if (workerCleanup) promises.push(workerCleanup.promise);
      this.trackCleanup({
        promise: Promise.allSettled(promises),
        flushNow: workerCleanup ? workerCleanup.flushNow : null,
      });
    }
  }

  killAllForSender(ownerId) {
    for (const session of [...this.sessions.values()]) {
      if (session.ownerId === ownerId) this.closeSession(session);
    }
  }

  killAll() {
    for (const session of [...this.sessions.values()]) this.closeSession(session);
  }

  /** 应用退出或更新重启前终止全部终端，并等待 ConPTY 原生退出线程与 worker 排空。 */
  async shutdown({ timeoutMs = CONPTY_SHUTDOWN_DRAIN_MS } = {}) {
    for (const session of [...this.sessions.values()]) {
      this.closeSession(session, { immediate: true });
    }
    for (const entry of [...this.pendingCleanups]) {
      try { entry.flushNow?.(); } catch { /* 忽略 */ }
    }
    if (!this.pendingCleanups.size) return;
    const pending = Promise.allSettled([...this.pendingCleanups].map((entry) => entry.promise));
    const budget = Math.max(50, Number(timeoutMs) || CONPTY_SHUTDOWN_DRAIN_MS);
    let timer = null;
    try {
      await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(resolve, budget);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  send(session, channel, payload) {
    const sender = session.sender;
    if (!sender || (typeof sender.isDestroyed === "function" && sender.isDestroyed())) return;
    try {
      sender.send(channel, payload);
    } catch {
      this.closeSession(session);
    }
  }
}

module.exports = {
  TerminalManager,
  selectShell,
  shellLabel,
  clampDimension,
  expandWindowsEnvVars,
  mergeWindowsPathEntries,
  stripForeignTerminalEnv,
  detectWindowsPtyMeta,
  hasBundledConptyDll,
  createConptyDa1Interceptor,
  isPriorityControlInput,
  CONPTY_MODERN_BUILD,
};
