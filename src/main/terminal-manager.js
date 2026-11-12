"use strict";

const crypto = require("node:crypto");
const { errorText } = require("./error-text");

const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 200;
const MAX_INPUT_LENGTH = 1024 * 1024;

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

class TerminalManager {
  constructor({ pty, fs, path, platform, env, homeDir, integration = null, completion = null, ai = null, suggestMode = () => "off", remote = null }) {
    this.pty = pty;
    // 远程后端（SSH）：{ openShell(connectionId, { cols, rows }) → { terminal, label, target, connection } }
    this.remote = remote;
    this.fs = fs;
    this.path = path;
    this.platform = platform;
    this.env = env;
    this.homeDir = homeDir;
    this.integration = integration;
    this.completion = completion;
    this.ai = ai;
    this.suggestMode = suggestMode;
    this.sessions = new Map();
    this.destroyBound = new Set();
  }

  registerIpc(ipcMain) {
    ipcMain.handle("terminal:create", async (event, payload) => {
      try {
        return { ok: true, ...(await this.create(event.sender, payload)) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    });
    // 每次按键一条消息：单向发送，不为每个字符往返一次 Promise；会话已结束等失败直接忽略。
    ipcMain.on("terminal:write", (event, id, data) => { this.result(() => this.write(event.sender, id, data)); });
    ipcMain.handle("terminal:resize", (event, id, cols, rows) => this.result(() => this.resize(event.sender, id, cols, rows)));
    ipcMain.handle("terminal:kill", (event, id) => this.result(() => this.kill(event.sender, id)));
    ipcMain.handle("terminal:status", (event, id) => this.result(() => this.status(event.sender, id)));
    ipcMain.handle("terminal:remember", (event, id, command) => this.result(() => this.remember(event.sender, id, command)));
    ipcMain.handle("terminal:aiCancel", (event, id) => this.result(() => this.cancelAi(event.sender, id)));
    ipcMain.handle("terminal:ai", async (event, id, request) => {
      try {
        return await this.generateCommand(event.sender, id, request);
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
  }

  result(action) {
    try {
      return { ok: true, ...action() };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  create(sender, payload = {}) {
    if (!sender || typeof sender.id !== "number") throw new TypeError("终端窗口无效");
    if (payload && payload.connectionId) return this.createRemote(sender, payload);
    const cwd = this.resolveCwd(payload.cwd);
    const cols = clampDimension(payload.cols, MIN_COLS, MAX_COLS, 100);
    const rows = clampDimension(payload.rows, MIN_ROWS, MAX_ROWS, 30);
    const shell = selectShell({
      platform: this.platform,
      env: this.env,
      existsSync: (file) => this.fs.existsSync(file),
    });
    const integration = this.integration ? this.integration.launch(shell, this.env) : { kind: "", args: [], env: {} };
    const id = crypto.randomUUID();
    const terminal = this.pty.spawn(shell.file, [...shell.args, ...integration.args], {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: {
        ...this.env,
        ...integration.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const session = { id, ownerId: sender.id, sender, terminal, cwd, shell: shell.label, shellFile: shell.file, integration: integration.kind, closed: false };
    this.sessions.set(id, session);
    this.bindSender(sender);
    terminal.onData((data) => this.send(session, "terminal:data", { id, data }));
    terminal.onExit(({ exitCode, signal }) => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(id);
      this.send(session, "terminal:exit", { id, exitCode, signal });
    });
    return { id, cwd, shell: shell.label, integration: integration.kind, suggest: integration.kind ? this.suggestMode() : "off" };
  }

  /** SSH 终端：shell 通道包装成 pty 形态后与本地终端共用读写、缩放、关闭与窗口回收逻辑。 */
  async createRemote(sender, payload) {
    if (!this.remote || typeof this.remote.openShell !== "function") throw new Error("当前版本不支持 SSH 终端");
    const connectionId = String(payload.connectionId || "");
    const cols = clampDimension(payload.cols, MIN_COLS, MAX_COLS, 100);
    const rows = clampDimension(payload.rows, MIN_ROWS, MAX_ROWS, 30);
    const opened = await this.remote.openShell(connectionId, { cols, rows });
    if (typeof sender.isDestroyed === "function" && sender.isDestroyed()) {
      opened.terminal.kill();
      throw new Error("终端窗口已关闭");
    }
    const id = crypto.randomUUID();
    const terminal = opened.terminal;
    const session = {
      id, ownerId: sender.id, sender, terminal, cwd: opened.target, shell: opened.label, shellFile: "",
      integration: "", remote: true, closed: false,
    };
    this.sessions.set(id, session);
    this.bindSender(sender);
    terminal.onData((data) => this.send(session, "terminal:data", { id, data }));
    terminal.onExit(({ exitCode, signal }) => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(id);
      this.send(session, "terminal:exit", { id, exitCode, signal });
    });
    return { id, cwd: opened.target, shell: opened.label, integration: "", suggest: "off", remote: opened.connection || { id: connectionId } };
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
    this.ownedSession(sender, id).terminal.write(data);
    return {};
  }

  resize(sender, id, cols, rows) {
    const session = this.ownedSession(sender, id);
    session.terminal.resize(
      clampDimension(cols, MIN_COLS, MAX_COLS, 100),
      clampDimension(rows, MIN_ROWS, MAX_ROWS, 30)
    );
    return {};
  }

  // 聊天代码块「运行」只往空闲的 shell 里输入：前台进程不是 shell 本身（如正在跑 dev server）就算忙。
  // Windows 的 node-pty 拿不到前台进程，始终视为空闲。
  status(sender, id) {
    const session = this.ownedSession(sender, id);
    if (session.remote) return { busy: false, remote: true };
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
    return this.ai.generate(id, { request: payload.request, cwd, shell: session.shell, sessionModel: payload.sessionModel });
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

  kill(sender, id) {
    const session = this.ownedSession(sender, id);
    this.closeSession(session);
    return {};
  }

  closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    if (this.ai) this.ai.cancel(session.id);
    this.sessions.delete(session.id);
    try {
      session.terminal.kill();
    } catch {
      // The process may have exited between the UI action and this call.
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

module.exports = { TerminalManager, selectShell, shellLabel, clampDimension };
