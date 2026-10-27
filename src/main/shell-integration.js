"use strict";

// 终端 shell 集成：zsh 换 ZDOTDIR、bash 用 --init-file，照常加载用户配置后再挂上 OSC 133 提示符标记，
// 渲染层据此找到用户正在输入的命令（补全浮层用）。脚本先拷到用户数据目录再用：安装目录可能只读，
// macOS 的 .app 包里写文件会破坏签名，而 zsh 的全局配置可能往 ZDOTDIR 里写 .zcompdump 之类的文件。

const nodePath = require("node:path");

const SOURCE_DIR = nodePath.join(__dirname, "shell-integration");
const SCRIPTS = { zsh: [".zshenv", ".zshrc", "integration.zsh"], bash: ["integration.bash"] };
const NONE = Object.freeze({ kind: "", args: [], env: {} });

function integrationKind(file) {
  const base = String(file || "").replace(/\\/g, "/").split("/").pop().replace(/\.exe$/i, "").toLowerCase();
  return Object.hasOwn(SCRIPTS, base) ? base : "";
}

class ShellIntegration {
  constructor({ fs, path, targetDir, sourceDir = SOURCE_DIR, enabled = () => true }) {
    this.fs = fs;
    this.path = path;
    this.targetDir = targetDir;
    this.sourceDir = sourceDir;
    this.enabled = enabled;
  }

  /** 要追加的启动参数与环境变量；不支持的 shell、用户自定义的 shell 或脚本准备失败时照常启动普通终端。 */
  launch(shell, env) {
    const kind = shell.custom ? "" : integrationKind(shell.file);
    if (!kind || !this.enabled()) return NONE;
    let dir;
    try {
      dir = this.prepare(kind);
    } catch {
      return NONE;
    }
    if (kind === "zsh") return { kind, args: [], env: { ZDOTDIR: dir, PI_ZSH_USER_ZDOTDIR: env.ZDOTDIR || "" } };
    return { kind, args: ["--init-file", this.path.join(dir, "integration.bash")], env: {} };
  }

  prepare(kind) {
    const dir = this.path.join(this.targetDir, kind);
    this.fs.mkdirSync(dir, { recursive: true });
    for (const name of SCRIPTS[kind]) {
      const content = this.fs.readFileSync(this.path.join(this.sourceDir, kind, name), "utf8");
      const target = this.path.join(dir, name);
      let current = null;
      try {
        current = this.fs.readFileSync(target, "utf8");
      } catch {
        // First use, or the user cleared the app data directory.
      }
      if (current !== content) this.fs.writeFileSync(target, content);
    }
    return dir;
  }
}

module.exports = { ShellIntegration, integrationKind };
