"use strict";

const path = require("node:path");
const { execFile } = require("node:child_process");
const { shellQuoteArg } = require("./shell-quote");

const quote = (value) => shellQuoteArg(value, "linux");
const PATH_FIELDS = new Set(["cwd", "path", "filePath", "sessionFile", "sessionPath", "sessionDir", "parentSession", "outputPath"]);

// Keep Windows paths at the desktop boundary and Linux paths at the agent boundary.
// Only protocol path fields are translated; prompts, code and command text stay intact.
class AgentEnvironment {
  constructor({ environment = "native", distribution = "", platform = process.platform, exec = execFile } = {}) {
    this.platform = platform;
    this.environment = platform === "win32" && environment === "wsl" ? "wsl" : "native";
    this.distribution = distribution;
    this.exec = exec;
    this.driveRoots = new Map();
    this.executableCache = new Map();
  }

  get isWsl() { return this.environment === "wsl"; }

  baseArgs() { return this.distribution ? ["--distribution", this.distribution] : []; }

  run(args) {
    return new Promise((resolve, reject) => {
      this.exec("wsl.exe", [...this.baseArgs(), "--exec", ...args], {
        encoding: "utf8", windowsHide: true, timeout: 20000,
      }, (error, stdout) => error ? reject(error) : resolve(String(stdout).trim()));
    });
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
    const absolute = path.win32.normalize(value);
    const drive = absolute.match(/^([A-Za-z]):\\(.*)$/);
    if (!drive) throw new Error("请选择本地磁盘或当前 WSL 发行版中的目录");
    const letter = drive[1].toLowerCase();
    const root = this.driveRoots.get(letter) || "/mnt/" + letter;
    return root + "/" + drive[2].replace(/\\/g, "/");
  }

  defaultDistribution() {
    if (!this.detectedDistribution) throw new Error("WSL 发行版尚未初始化");
    return this.detectedDistribution;
  }

  toHostPath(value) {
    if (this.platform !== "win32" || typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return value;
    for (const [letter, root] of this.driveRoots) {
      if (value === root || value.startsWith(root + "/")) return letter.toUpperCase() + ":\\" + value.slice(root.length + 1).replace(/\//g, "\\");
    }
    const drive = value.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i);
    if (drive) return drive[1].toUpperCase() + ":\\" + (drive[2] || "").replace(/\//g, "\\");
    const distro = this.distribution || this.detectedDistribution;
    return distro ? "\\\\wsl.localhost\\" + distro + value.replace(/\//g, "\\") : value;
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

  /** WSL 发行版里运行内置 Pi CLI 的 Linux 版 Node.js。 */
  resolveNode() {
    const node = this.executableCache.get("node");
    if (!node) throw new Error("WSL 中的 Node.js 尚未就绪，请检查智能体环境设置");
    return node;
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

  async check() {
    if (!this.isWsl) return;
    // Resolve the distribution, executable and custom automount roots once.
    // Translating RPC messages then needs no additional process or disk access.
    const executable = (await this.run(["sh", "-lc", "command -v node"])).split(/\r?\n/).pop();
    if (!executable?.startsWith("/") || /^\/mnt\//.test(executable) || /\.(exe|cmd|bat)$/i.test(executable))
      throw new Error("请先在所选 WSL 发行版中安装 Linux 版 Node.js");
    const [version, distro, drives] = await Promise.all([
      this.run([executable, "-p", "process.versions.node"]),
      this.distribution || this.run(["printenv", "WSL_DISTRO_NAME"]),
      this.run(["sh", "-c", 'for d in a b c d e f g h i j k l m n o p q r s t u v w x y z; do p=$(wslpath -u "$d:/" 2>/dev/null) && printf "%s:%s\\n" "$d" "$p"; done; true']),
    ]);
    this.detectedDistribution = distro;
    for (const line of drives.split(/\r?\n/)) if (/^[a-z]:\//.test(line)) this.driveRoots.set(line[0], line.slice(2).replace(/\/+$/, ""));
    const [major, minor] = version.split(".").map(Number);
    if (!major || major < 22 || (major === 22 && minor < 19)) throw new Error("WSL 中运行 Pi 需要 Node.js 22.19 或更新版本");
    this.executableCache.set("node", executable);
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
