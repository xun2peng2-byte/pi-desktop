"use strict";

// 终端里以 # 开头输入需求，AI 生成一条命令填回输入行。只填不执行：用户看过再按回车。
// 默认关思考、不开工具、不读项目上下文，追求速度；模型默认跟随当前聊天会话，可在常规设置里单独指定。

const os = require("node:os");
const { runPiOneShot } = require("./pi-oneshot");

const TIMEOUT_MS = 60000;
const MAX_REQUEST = 1000;
const MAX_COMMAND = 4000;

const PLATFORM_NAMES = { darwin: "macOS", linux: "Linux", win32: "Windows" };

function buildPrompt({ request, cwd, shell, platform }) {
  return `你是终端命令生成器，运行在非交互环境：没有工具可用，无法提问。你的输出会被原样填进用户的终端输入行，由用户确认后执行。
环境：${PLATFORM_NAMES[platform] || platform} · ${shell || "shell"} · 当前目录 ${cwd}
要求：
- 只输出一条可以直接执行的命令，写在一行里；需要多步时用 && 连接
- 不要解释，不要代码块标记，不要提示符前缀（如 $）
- 优先用系统自带或常见的工具；涉及删除、覆盖、强推等危险操作时选最保守的写法
用户需求：${request}`;
}

/** 模型偶尔仍会包一层代码块或带上提示符，取第一条命令行。 */
function cleanCommand(text) {
  const lines = String(text || "")
    .replace(/```[a-z]*\n?/gi, "\n")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:\$|%|>|PS [^>]*>)\s+/, ""))
    .filter(Boolean);
  const command = lines[0] || "";
  return command.length <= MAX_COMMAND ? command : "";
}

class TerminalAi {
  constructor({ run = runPiOneShot, settings = () => ({ model: "", thinking: "off" }), platform = process.platform, homeDir = os.homedir() } = {}) {
    this.run = run;
    this.settings = settings;
    this.platform = platform;
    this.homeDir = homeDir;
    this.active = new Map();
  }

  /** key 一般是终端会话 id：同一终端再次生成会取消上一次。 */
  async generate(key, { request, cwd, shell, sessionModel }) {
    const text = typeof request === "string" ? request.trim() : "";
    if (!text) return { ok: false, error: "请在 # 后面写下想做的事" };
    if (text.length > MAX_REQUEST) return { ok: false, error: "需求太长，请精简后再试" };
    this.cancel(key);
    const { model, thinking } = this.settings();
    let child = null;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      try {
        child?.kill();
      } catch {
        // The process may already have exited.
      }
    };
    this.active.set(key, cancel);
    const result = await this.run({
      cwd: cwd || this.homeDir,
      prompt: buildPrompt({ request: text, cwd: cwd || this.homeDir, shell, platform: this.platform }),
      model: model || (typeof sessionModel === "string" ? sessionModel : ""),
      thinking: thinking || "off",
      timeoutMs: TIMEOUT_MS,
      onSpawn: (proc) => { child = proc; },
    });
    if (this.active.get(key) === cancel) this.active.delete(key);
    if (cancelled) return { ok: false, cancelled: true, error: "已取消" };
    if (!result.ok) return { ok: false, error: result.error, detail: result.detail || null };
    const command = cleanCommand(result.text);
    return command ? { ok: true, command } : { ok: false, error: "AI 没有给出可用的命令" };
  }

  cancel(key) {
    const cancel = this.active.get(key);
    if (!cancel) return;
    this.active.delete(key);
    cancel();
  }
}

module.exports = { TerminalAi, buildPrompt, cleanCommand };
