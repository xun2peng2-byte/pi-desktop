"use strict";

const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");
const { shellQuoteArg } = require("./shell-quote");

const quote = (value) => shellQuoteArg(value, "linux");
const PATH_FIELDS = new Set(["cwd", "path", "filePath", "sessionFile", "sessionPath", "sessionDir", "parentSession", "outputPath"]);

// Keep Windows paths at the desktop boundary and Linux paths at the agent boundary.
// Only protocol path fields are translated; prompts, code and command text stay intact.
class AgentEnvironment {
  constructor({ environment = "native", distribution = "", platform = process.platform, execSync = execFileSync, exec = execFile } = {}) {
    this.platform = platform;
    this.environment = platform === "win32" && environment === "wsl" ? "wsl" : "native";
    this.distribution = distribution;
    this.execSync = execSync;
    this.exec = exec;
    this.pathCache = new Map();
    this.executableCache = new Map();
  }

  get isWsl() { return this.environment === "wsl"; }

  baseArgs() { return this.distribution ? ["--distribution", this.distribution] : []; }

  run(args) {
    return String(this.execSync("wsl.exe", [...this.baseArgs(), "--exec", ...args], {
      encoding: "utf8", windowsHide: true, timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
    })).trim();
  }

  toAgentPath(value) {
    if (!this.isWsl || typeof value !== "string" || !value) return value;
    if (value.startsWith("/")) return value;
    if (!path.win32.isAbsolute(value)) return value;
    const unc = value.match(/^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/i);
    if (unc) {
      const distribution = this.distribution || this.defaultDistribution();
      if (unc[1].toLowerCase() !== distribution.toLowerCase()) {
        throw new Error(`项目属于 WSL 发行版 ${unc[1]}，请在常规设置中选择该发行版`);
      }
      return unc[2].replace(/\\/g, "/") || "/";
    }
    const key = `linux:${value}`;
    if (!this.pathCache.has(key)) this.pathCache.set(key, this.run(["wslpath", "-a", "-u", value]));
    return this.pathCache.get(key);
  }

  defaultDistribution() {
    if (!this.detectedDistribution) this.detectedDistribution = this.run(["printenv", "WSL_DISTRO_NAME"]);
    return this.detectedDistribution;
  }

  sessionMetadata() {
    return { environment: this.environment, distribution: this.isWsl ? this.distribution || this.defaultDistribution() : "" };
  }

  assertSessionEnvironment(session) {
    if (!session) return;
    const saved = session.agentEnvironment || { environment: "native", distribution: "" };
    const current = this.sessionMetadata();
    if (saved.environment !== current.environment || (saved.environment === "wsl" && saved.distribution && saved.distribution !== current.distribution)) {
      const label = saved.environment === "wsl" ? `WSL（${saved.distribution || "系统默认发行版"}）` : "本机";
      throw new Error(`该会话创建于${label}环境，请在常规设置中切换到对应环境并重启后打开`);
    }
  }

  toHostPath(value) {
    if (this.platform !== "win32" || typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return value;
    const drive = value.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i);
    if (drive) return `${drive[1].toUpperCase()}:\\${(drive[2] || "").replace(/\//g, "\\")}`;
    if (this.distribution) return `\\\\wsl.localhost\\${this.distribution}${value.replace(/\//g, "\\")}`;
    if (!this.isWsl) return value;
    const key = `host:${value}`;
    if (!this.pathCache.has(key)) this.pathCache.set(key, this.run(["wslpath", "-a", "-w", value]));
    return this.pathCache.get(key);
  }

  mapMessage(value, direction) {
    if (!this.isWsl || !value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => this.mapMessage(item, direction));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      PATH_FIELDS.has(key) && typeof item === "string"
        ? this[direction](item)
        : this.mapMessage(item, direction),
    ]));
  }

  resolveExecutable(kernel) {
    const configured = kernel.path && kernel.path.startsWith("/") ? kernel.path : "";
    const command = configured || (kernel.id === "pi" ? "node" : kernel.id);
    if (this.executableCache.has(command)) return this.executableCache.get(command);
    let executable;
    try { executable = this.run(["sh", "-lc", `command -v ${quote(command)}`]).split(/\r?\n/).pop(); } catch {
      throw new Error(`WSL 中未找到 Linux 版 ${command}，请先在所选发行版中安装`);
    }
    // Windows npm shims inherited through PATH must never silently launch a Windows agent.
    if (!executable || !executable.startsWith("/") || /^\/mnt\//.test(executable) || /\.(exe|cmd|bat)$/i.test(executable)) {
      throw new Error(`WSL 中未找到 Linux 版 ${command}，请先在所选发行版中安装`);
    }
    this.executableCache.set(command, executable);
    return executable;
  }

  launch(executable, args, { cwd, env = {} } = {}) {
    const assignments = Object.entries(env).filter(([key, value]) => value != null && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      .map(([key, value]) => `${key}=${String(value)}`);
    // A fixed shell program with individually quoted arguments, never interpolated commands.
    const command = ["exec", "env", ...assignments.map(quote), quote(executable), ...args.map(quote)].join(" ");
    return {
      executable: "wsl.exe",
      args: [...this.baseArgs(), ...(cwd ? ["--cd", this.toAgentPath(cwd)] : []), "--exec", "sh", "-lc", command],
    };
  }

  agentEnv(extra = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /(?:_API_KEY|_BASE_URL|_AUTH_TOKEN)$/.test(key)));
    for (const [key, value] of Object.entries(extra)) {
      if (["PI_DESKTOP_BASH_PATH", "NODE_OPTIONS", "NODE_COMPILE_CACHE", "ELECTRON_RUN_AS_NODE", "PATH", "HOME", "USERPROFILE"].includes(key)) continue;
      env[key] = /(?:_DIR|_PATH)$/.test(key) ? this.toAgentPath(value) : value;
    }
    return env;
  }

  async check(kernel = { id: "pi" }) {
    if (!this.isWsl) return;
    // Do potentially slow distro startup outside Electron's main event loop.
    await new Promise((resolve, reject) => {
      this.exec("wsl.exe", [...this.baseArgs(), "--exec", "true"], { windowsHide: true, timeout: 20000 }, (error) => {
        if (error) reject(new Error("WSL 发行版无法启动，请检查 WSL 安装和发行版名称"));
        else resolve();
      });
    });
    const executable = this.resolveExecutable(kernel);
    if (kernel.id === "pi") {
      const version = this.run([executable, "-p", "process.versions.node"]);
      const [major, minor] = version.split(".").map(Number);
      if (!major || major < 22 || (major === 22 && minor < 19)) throw new Error("WSL 中运行 Pi 需要 Node.js 22.19 或更新版本");
    }
  }

  async distributions() {
    if (this.platform !== "win32") return [];
    return new Promise((resolve) => {
      this.exec("wsl.exe", ["--list", "--quiet"], { encoding: "buffer", windowsHide: true, timeout: 10000 }, (error, stdout) => {
        if (error) return resolve([]);
        const output = Buffer.isBuffer(stdout) ? stdout.toString(stdout.includes(0) ? "utf16le" : "utf8") : String(stdout || "");
        resolve(output.replace(/\u0000/g, "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean));
      });
    });
  }
}

let defaultEnvironment;
function configureAgentEnvironment(runtime) { defaultEnvironment = runtime; }
function getAgentEnvironment() { return defaultEnvironment; }

module.exports = { AgentEnvironment, configureAgentEnvironment, getAgentEnvironment };
