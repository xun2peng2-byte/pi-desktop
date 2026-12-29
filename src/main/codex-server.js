"use strict";

const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

// A Windows npm install exposes .ps1/.cmd shims. Launch the native executable
// directly so stopping a channel also stops the server, even for paths with spaces.
function resolveCodexBinary({ env = process.env, platform = process.platform, arch = process.arch, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const valid = file => {
    if (!file || !path.isAbsolute(file) || (win && !/\.exe$/i.test(file))) return false;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  };
  const override = env.PI_DESKTOP_CODEX_PATH?.trim();
  if (override) return valid(override) ? override : null;
  const dirs = (env.PATH || env.Path || "").split(path.delimiter)
    .map(p => p.replace(/^"|"$/g, "")).filter(p => path.isAbsolute(p));
  if (!win) {
    for (const dir of [...dirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", path.join(home, ".local", "bin")]) {
      const file = path.join(dir, "codex");
      if (valid(file)) return file;
    }
    return null;
  }
  const target = (arch === "arm64" ? "aarch64" : "x86_64") + "-pc-windows-msvc";
  const prefix = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "npm");
  for (const dir of new Set([...dirs, prefix])) {
    const root = path.join(dir, "node_modules", "@openai", "codex");
    const pkg = "codex-win32-" + arch;
    for (const base of [path.join(root, "node_modules", "@openai", pkg), path.join(dir, "node_modules", "@openai", pkg), root]) {
      for (const bin of ["bin", "codex"]) {
        const file = path.join(base, "vendor", target, bin, "codex.exe");
        if (valid(file)) return file;
      }
    }
    const exe = path.join(dir, "codex.exe");
    if (valid(exe)) return exe;
  }
  // An Explorer-launched app may not inherit a recent PATH change.
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const directory = path.join(local, "OpenAI", "Codex", "bin");
  try {
    return fs.readdirSync(directory).map(name => path.join(directory, name, "codex.exe"))
      .filter(valid).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
  } catch { return null; }
}

function codexEnvironment(extra) {
  const env = { ...process.env, ...extra };
  // Do not inherit the parent agent's session or allow an API key to displace
  // the subscription the user selected. Codex owns its own credential store.
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_(?!HOME$|INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED$)|OPENAI_|PI_DESKTOP_|ELECTRON_RUN_AS_NODE$)/i.test(key)) delete env[key];
  }
  return env;
}

function codexError(detail) {
  const message = String(detail || "Codex 服务请求失败")
    .replace(/https?:\/\/[^\s]+[?][^\s]*/gi, "[链接已隐藏]")
    .replace(/(?:Bearer\s+|sk-|eyJ)[\w._~-]+/gi, "[已隐藏]");
  return message.slice(0, 1200);
}

// Bidirectional JSON-RPC over the CLI's stdio transport. No TCP listener.
class CodexServer extends EventEmitter {
  constructor({ binary, cwd, env, version, spawnFn = spawn }) {
    super();
    this.binary = binary;
    this.cwd = cwd;
    this.env = env;
    this.version = version;
    this.spawnFn = spawnFn;
    this.pending = new Map();
    this.sequence = 0;
    this.proc = null;
  }

  async start() {
    if (!this.binary) throw new Error("没有找到 Codex CLI，请安装后刷新。");
    const proc = require("./agent-budget").agentBudget.spawn("codex", () => this.spawnFn(this.binary, ["app-server", "-c", 'model_provider="openai"'], {
      cwd: this.cwd, env: codexEnvironment(this.env), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    }));
    this.proc = proc;
    const closed = (code, signal, error) => {
      if (proc !== this.proc) return;
      this.proc = null;
      this.rejectPending(error || new Error("Codex 服务已退出，请重新打开会话。"));
      this.emit("exit", { code, signal, intentional: false });
    };
    proc.once("error", err => closed(null, null, err));
    proc.once("exit", (code, signal) => closed(code, signal));
    proc.stdin.on("error", err => this.rejectPending(err));
    const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      if (this.proc !== proc) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.method) {
        if (message.id == null) this.emit("notification", message.method, message.params || {});
        else if (!this.emit("request", message)) this.unsupported(message.id);
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(Object.assign(new Error(codexError(message.error.message)), { code: message.error.code }));
      else waiter.resolve(message.result);
    });
    const info = await this.request("initialize", {
      clientInfo: { name: "pi_desktop", title: "PI Desktop", version: this.version || "1" },
      capabilities: { experimentalApi: true },
    }, 10000);
    this.write({ method: "initialized", params: {} });
    this.agentVersion = info?.userAgent?.match(/^[^/]+\/([^\s]+)/)?.[1] || null;
    return this;
  }

  write(message) {
    if (!this.proc || this.proc.stdin.destroyed) throw new Error("Codex 服务未运行。");
    this.proc.stdin.write(JSON.stringify(message) + "\n");
  }

  request(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex " + method + " 请求超时，请检查 CLI 及网络。"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  unsupported(id) {
    this.write({ id, error: { code: -32601, message: "Unsupported request in PI Desktop" } });
  }

  rejectPending(error) {
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  stop() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.rejectPending(new Error("Codex 服务已停止。"));
    proc.stdin.end();
    // Give the CLI time to close its session database and flush the rollout.
    const timer = setTimeout(() => { if (proc.exitCode == null) proc.kill(); }, 1800);
    timer.unref();
    proc.once("exit", () => clearTimeout(timer));
  }
}

module.exports = { CodexServer, resolveCodexBinary, codexEnvironment, codexError };
