// PiRpcClient: manages a `pi --mode rpc` subprocess and speaks JSONL over
// stdin/stdout. Responses are matched to commands by `id`; everything else is
// emitted as an event.
"use strict";

const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const { AGENT_GUIDANCE } = require("./agent-guidance");
const { sessionStorageEnvironment, getAgentDir, getSessionsRoot } = require("./sessions");
const { getAgentEnvironment } = require("./agent-environment");

// 桌面端显式加载原子批处理、补丁与默认工具策略。默认工具扩展在保留用户扩展的
// 前提下启用 grep/find/ls，并在 Windows 上将 bash 固定为 Git Bash；旧 todo
// 仅从 RPC 可用工具中排除，普通 pi TUI 不受影响。
const DESKTOP_EXTENSION_PATHS = Object.freeze([
  path.join(__dirname, "extensions", "chatgpt.ts"),
  path.join(__dirname, "extensions", "codex-remote-compaction.ts"),
  path.join(__dirname, "extensions", "todo-batch.ts"),
  path.join(__dirname, "extensions", "desktop-tools.ts"),
  path.join(__dirname, "extensions", "browser-tools.ts"),
  path.join(__dirname, "extensions", "image-tools.ts"),
  path.join(__dirname, "extensions", "artifact-tools.ts"),
  path.join(__dirname, "extensions", "genui-state.ts"),
  path.join(__dirname, "extensions", "plan-mode.ts"),
  path.join(__dirname, "extensions", "memory-tools.ts"),
  path.join(__dirname, "extensions", "apply-patch.ts"),
  path.join(__dirname, "extensions", "ssh-tools.ts"),
  path.join(__dirname, "extensions", "database-tools.ts"),
  path.join(__dirname, "extensions", "vision-tools.ts"),
  path.join(__dirname, "extensions", "test-runner.ts"),
  path.join(__dirname, "extensions", "context-meter.ts"),
  path.join(__dirname, "extensions", "desktop-integration.ts"),
]);

// DEV_WORKBENCH_BEGIN
// 破限提示词扩展（移植自 ZiChuanLan/pi-purge）：仅在桌面端注入 PI_DESKTOP_PURGE=1 时加载。
// 生产包会删掉 devtools/ 并剥离本段，开关也只存在于开发模式。
const PURGE_EXTENSION_PATH = path.join(__dirname, "..", "..", "devtools", "purge", "extension.ts");
let purgeExtensionEnabled = false;
// metis-reverse 逆向 MCP 扩展：仅在桌面端注入 PI_DESKTOP_METIS=1 时加载，同样随 devtools/ 一起剥离。
const METIS_EXTENSION_PATH = path.join(__dirname, "..", "..", "devtools", "metis", "extension.ts");
let metisExtensionEnabled = false;
// 工作台 Seep MCP 交给模型：仅在桌面端注入 PI_DESKTOP_SEEP=1 时加载。
const SEEP_EXTENSION_PATH = path.join(__dirname, "..", "..", "devtools", "seep-extension.ts");
let seepExtensionEnabled = false;
// DEV_WORKBENCH_END

function buildRpcArgs(cliPath, mapPath = (value) => value) {
  const args = [mapPath(cliPath), "--mode", "rpc"];
  for (const extensionPath of DESKTOP_EXTENSION_PATHS) args.push("--extension", mapPath(extensionPath));
  // DEV_WORKBENCH_BEGIN
  if (purgeExtensionEnabled) args.push("--extension", mapPath(PURGE_EXTENSION_PATH));
  if (metisExtensionEnabled) args.push("--extension", mapPath(METIS_EXTENSION_PATH));
  if (seepExtensionEnabled) args.push("--extension", mapPath(SEEP_EXTENSION_PATH));
  // DEV_WORKBENCH_END
  args.push("--exclude-tools", "todo");
  for (const text of AGENT_GUIDANCE) args.push("--append-system-prompt", text);
  return args;
}

const RPC_STOPPED_CODE = "PI_RPC_STOPPED";

function createRpcStoppedError() {
  const error = new Error("Pi RPC 频道已停止");
  error.code = RPC_STOPPED_CODE;
  error.cancelled = true;
  return error;
}

class PiAdapter extends EventEmitter {
  constructor({ runtime = getAgentEnvironment(), spawnFn = spawn } = {}) {
    super();
    this.runtime = runtime;
    this.spawnFn = spawnFn;
    this.proc = null;
    this.stoppedProc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.cwd = null;
    this.stderrTail = [];
  }

  get running() {
    return !!this.proc;
  }

  /**
   * @param {object} opts
   * @param {string} opts.cwd working directory for the agent
   * @param {string} opts.cliPath absolute path to pi dist/cli.js
   * @param {string} [opts.nodePath] runtime to execute the CLI (defaults to
   *   the Electron binary with ELECTRON_RUN_AS_NODE=1)
   * @param {object} [opts.env] additional environment variables for built-in extensions
   * @param {(cliPath: string, mapPath: (value: string) => string) => string[]} [opts.buildArgs]
   *   专用频道（如 SSH 终端助手）自定义完整参数；mapPath 在 WSL 下把本机路径换成代理侧路径
   */
  start({ cwd, cliPath, nodePath, env: extraEnv, forkFrom, buildArgs }) {
    // cwd 不存在时 spawn 会把失败归咎于可执行文件（"spawn node.exe ENOENT"），
    // 换机迁移后项目被移走的情况下没人能从中看出真凶，这里直接给出原因。
    if (cwd && !fs.existsSync(cwd)) throw new Error(`项目目录不存在：${cwd}`);
    this.stop();
    this.cwd = cwd;
    this.stderrTail = [];

    const env = { ...process.env, ...sessionStorageEnvironment(), ...(extraEnv || {}) };
    // DEV_WORKBENCH_BEGIN
    purgeExtensionEnabled = env.PI_DESKTOP_PURGE === "1";
    metisExtensionEnabled = env.PI_DESKTOP_METIS === "1";
    seepExtensionEnabled = env.PI_DESKTOP_SEEP === "1";
    // DEV_WORKBENCH_END
    let executable = nodePath;
    if (!executable) {
      // 优先真实 Node：Electron 二进制即使带 ELECTRON_RUN_AS_NODE=1，在 macOS
      // 上仍会作为 GUI 应用向 LaunchServices 注册（Dock 多出“exec”图标）；
      // 真实 node 是纯后台进程。找不到时回退 Electron-as-Node（绿色版兜底）。
      const { resolveNodeForSpawn } = require("../../tools/node-runtime");
      executable = resolveNodeForSpawn();
      if (executable) {
        delete env.ELECTRON_RUN_AS_NODE;
      } else {
        executable = process.execPath;
        env.ELECTRON_RUN_AS_NODE = "1";
      }
    }
    env.PI_SKIP_VERSION_CHECK = "1";

    // 加载桌面端内置扩展，并注入产品行为规则。
    const argsFor = (mapPath) => (typeof buildArgs === "function" ? buildArgs(cliPath, mapPath) : buildRpcArgs(cliPath, mapPath));
    let args = argsFor((value) => value);
    if (forkFrom) args.push("--fork", forkFrom);
    if (this.runtime && this.runtime.isWsl) {
      const wslEnv = this.runtime.agentEnv({ ...extraEnv,
        PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: getAgentDir(), PI_CODING_AGENT_SESSION_DIR: getSessionsRoot(),
      });
      const wslArgs = argsFor((value) => this.runtime.toAgentPath(value));
      if (forkFrom) wslArgs.push("--fork", this.runtime.toAgentPath(forkFrom));
      const launch = this.runtime.launch(this.runtime.resolveNode(),
        wslArgs, { cwd, env: wslEnv });
      executable = launch.executable;
      args = launch.args;
      delete env.ELECTRON_RUN_AS_NODE;
    }

    this.proc = this.spawnFn(executable, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    // 每个进程的回调都绑定到自己的 proc：旧进程的迟到 exit/error 不能清掉新进程的句柄、
    // 也不能 reject 新进程的 pending（start() 内部的 stop() 会把旧进程的退出推到 start 之后）。
    const proc = this.proc;
    proc.stdin?.on?.("error", () => {});
    const decoder = new StringDecoder("utf8");
    let buffer = ""; // 尚未遇到换行的残余行

    proc.stdout.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = decoder.write(chunk);
      let start = 0;
      let idx;
      // Strict JSONL framing: split on \n only, strip a trailing \r.
      // 只在新到的分块里找换行：数 MB 的单行（agent_end 等）跨几十个分块时，不必每块都从头重扫累积缓冲。
      while ((idx = text.indexOf("\n", start)) !== -1) {
        let line = buffer + text.slice(start, idx);
        buffer = "";
        start = idx + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // not protocol JSON; ignore noise
        }
        this._dispatch(msg);
      }
      buffer += text.slice(start);
    });

    proc.stderr.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = chunk.toString();
      this.stderrTail.push(text);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      this.emit("stderr", text);
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      this.emit("spawn_error", err);
      this._rejectAll(err);
    });

    proc.on("exit", (code, signal) => {
      const stderr = this.stderrTail.join("");
      const isCurrent = this.proc === proc;
      const wasStopped = this.stoppedProc === proc;
      if (!isCurrent && !wasStopped) return; // 被新进程取代后的迟到退出：与本轮无关
      if (isCurrent) this.proc = null;
      if (wasStopped) this.stoppedProc = null;
      if (isCurrent) this._rejectAll(new Error(`pi rpc exited (code=${code}, signal=${signal})\n${stderr}`));
      this.emit("exit", { code, signal, stderr, intentional: wasStopped });
    });

    proc.on("close", () => {
      buffer += decoder.end();
    });
  }

  _dispatch(msg) {
    if (this.runtime) msg = this.runtime.mapMessage(msg, "toHostPath");
    if (msg && msg.type === "response" && msg.id && this.pending.has(msg.id)) {
      const { resolve } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      resolve(msg);
      return;
    }
    this.emit("event", msg);
  }

  _rejectAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  /** Send a command and wait for its response. */
  sendCommand(cmd, { timeoutMs = 0 } = {}) {
    if (!this.proc) return Promise.reject(new Error("pi rpc is not running"));
    if (this.runtime) cmd = this.runtime.mapMessage(cmd, "toAgentPath");
    // RPC handles extension UI responses out-of-band: it uses the original
    // request id and deliberately emits no response line. Do not replace that
    // id with our normal command correlation id or wait for an ack that cannot
    // exist; a successful stdin write is the local acknowledgement.
    if (cmd && cmd.type === "extension_ui_response") {
      let line;
      try {
        line = JSON.stringify(cmd) + "\n";
      } catch (err) {
        return Promise.reject(err);
      }
      return new Promise((resolve, reject) => {
        this.proc.stdin.write(line, (err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve({ type: "response", command: cmd.type, success: true });
        });
      });
    }
    const id = `app-${this.nextId++}`;
    const message = { ...cmd, id };
    let line;
    try {
      line = JSON.stringify(message) + "\n";
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`timeout waiting for response to ${cmd.type || "command"}`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (msg) => {
          if (timer) clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      this.proc.stdin.write(line, (err) => {
        if (err) {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  stop() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    this.stoppedProc = proc; // 让迟到的 exit 仍被识别为「主动停止」，而不是崩溃
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
    this._rejectAll(createRpcStoppedError());
  }
}

module.exports = {
  PiAdapter,
  PiRpcClient: PiAdapter,
  DESKTOP_EXTENSION_PATHS,
  RPC_STOPPED_CODE,
  buildRpcArgs,
  createRpcStoppedError,
};
