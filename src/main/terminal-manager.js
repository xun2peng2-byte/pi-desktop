"use strict";

const crypto = require("node:crypto");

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
  if (override) return { file: override, args: [], label: shellLabel(override) };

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
  constructor({ pty, fs, path, platform, env, homeDir }) {
    this.pty = pty;
    this.fs = fs;
    this.path = path;
    this.platform = platform;
    this.env = env;
    this.homeDir = homeDir;
    this.sessions = new Map();
    this.destroyBound = new Set();
  }

  registerIpc(ipcMain) {
    ipcMain.handle("terminal:create", (event, payload) => this.result(() => this.create(event.sender, payload)));
    ipcMain.handle("terminal:write", (event, id, data) => this.result(() => this.write(event.sender, id, data)));
    ipcMain.handle("terminal:resize", (event, id, cols, rows) => this.result(() => this.resize(event.sender, id, cols, rows)));
    ipcMain.handle("terminal:kill", (event, id) => this.result(() => this.kill(event.sender, id)));
    ipcMain.handle("terminal:status", (event, id) => this.result(() => this.status(event.sender, id)));
  }

  result(action) {
    try {
      return { ok: true, ...action() };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }

  create(sender, payload = {}) {
    if (!sender || typeof sender.id !== "number") throw new TypeError("终端窗口无效");
    const cwd = this.resolveCwd(payload.cwd);
    const cols = clampDimension(payload.cols, MIN_COLS, MAX_COLS, 100);
    const rows = clampDimension(payload.rows, MIN_ROWS, MAX_ROWS, 30);
    const shell = selectShell({
      platform: this.platform,
      env: this.env,
      existsSync: (file) => this.fs.existsSync(file),
    });
    const id = crypto.randomUUID();
    const terminal = this.pty.spawn(shell.file, shell.args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: {
        ...this.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const session = { id, ownerId: sender.id, sender, terminal, cwd, shell: shell.label, shellFile: shell.file, closed: false };
    this.sessions.set(id, session);
    this.bindSender(sender);
    terminal.onData((data) => this.send(session, "terminal:data", { id, data }));
    terminal.onExit(({ exitCode, signal }) => {
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(id);
      this.send(session, "terminal:exit", { id, exitCode, signal });
    });
    return { id, cwd, shell: shell.label };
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

  kill(sender, id) {
    const session = this.ownedSession(sender, id);
    this.closeSession(session);
    return {};
  }

  closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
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
