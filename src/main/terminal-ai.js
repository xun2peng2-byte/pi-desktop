"use strict";

// 终端里以 # 开头输入需求，AI 生成一条命令填回输入行。只填不执行：用户看过再按回车。
// 默认关思考、不开工具、不读项目上下文，追求速度；模型默认跟随当前聊天会话，可在常规设置里单独指定。

const os = require("node:os");
const { runPiOneShot } = require("./pi-oneshot");
const { runTitleCli, summarizeTask } = require("./terminal-title");

const TIMEOUT_MS = 60000;
const MAX_REQUEST = 1000;
const MAX_COMMAND = 4000;
const MAX_DIAGNOSE_OUTPUT = 6000;

const PLATFORM_NAMES = { darwin: "macOS", linux: "Linux", win32: "Windows" };

function buildPrompt({ request, cwd, shell, platform, contextBlocks = [] }) {
  const ctxLines = [];
  if (Array.isArray(contextBlocks) && contextBlocks.length) {
    ctxLines.push("用户附带的终端命令块上下文：");
    for (const blk of contextBlocks.slice(0, 4)) {
      if (!blk || typeof blk !== "object") continue;
      const cmd = String(blk.command || "").trim();
      const out = String(blk.output || "").trim().slice(-1500);
      const code = blk.exitCode != null ? ` (exit ${blk.exitCode})` : "";
      ctxLines.push(`- 命令：${cmd || "(未知)"}${code}`);
      if (out) ctxLines.push(`  输出片段：\n${out}`);
    }
    ctxLines.push("");
  }
  return `你是终端命令生成器，运行在非交互环境：没有工具可用，无法提问。你的输出会被原样填进用户的终端输入行，由用户确认后执行。
环境：${PLATFORM_NAMES[platform] || platform} · ${shell || "shell"} · 当前目录 ${cwd}
${ctxLines.length ? `${ctxLines.join("\n")}\n` : ""}要求：
- 只输出一条可以直接执行的命令，写在一行里；需要多步时用 && 连接
- 不要解释，不要代码块标记，不要提示符前缀（如 $）
- 优先用系统自带或常见的工具；涉及删除、覆盖、强推等危险操作时选最保守的写法
用户需求：${request}`;
}

function buildDiagnosePrompt({ command, exitCode, output, cwd, shell, platform }) {
  const trimmedOutput = String(output || "").slice(-MAX_DIAGNOSE_OUTPUT);
  return `你是终端排障助手，运行在非交互环境。请分析这条终端命令的执行结果并给出简洁诊断与可执行的修正命令。
环境：${PLATFORM_NAMES[platform] || platform} · ${shell || "shell"} · 当前目录 ${cwd}
命令：${command || "(未知)"}
退出码：${exitCode == null ? "未知" : exitCode}
终端输出（尾部截断）：
${trimmedOutput || "(无输出)"}

请严格只输出一个 JSON 对象，不要包含额外文字或 Markdown 围栏，字段如下：
{
  "summary": "一句话概括发生了什么（中文，不超过 40 字）",
  "cause": "核心原因分析（中文，1-3 句，清晰指出报错点）",
  "suggestedCommand": "可直接运行的修正或排查命令（单行，无提示符前缀；如无需命令则为空字符串）",
  "explanation": "补充说明或后续建议（中文，1-2 句）"
}`;
}

function parseDiagnosis(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          summary: String(parsed.summary || "").trim().slice(0, 200),
          cause: String(parsed.cause || "").trim().slice(0, 1200),
          suggestedCommand: cleanCommand(parsed.suggestedCommand || ""),
          explanation: String(parsed.explanation || "").trim().slice(0, 1200),
        };
      }
    } catch {
      // 回退为纯文本解释
    }
  }
  return {
    summary: raw.split(/\r?\n/)[0].slice(0, 120),
    cause: raw.slice(0, 1200),
    suggestedCommand: "",
    explanation: "",
  };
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
  constructor({ run = runPiOneShot, runCli = runTitleCli, settings = () => ({ model: "", thinking: "off" }), platform = process.platform, homeDir = os.homedir() } = {}) {
    this.run = run;
    this.runCli = runCli;
    this.settings = settings;
    this.platform = platform;
    this.homeDir = homeDir;
    this.active = new Map();
  }

  /** key 一般是终端会话 id：同一终端再次生成会取消上一次。 */
  async generate(key, { request, cwd, shell, sessionModel, contextBlocks = [] }) {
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
      prompt: buildPrompt({ request: text, cwd: cwd || this.homeDir, shell, platform: this.platform, contextBlocks }),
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

  /** 对终端命令块的输出与退出码进行 AI 诊断与修复建议。 */
  async diagnose(key, { command = "", exitCode = null, output = "", cwd = "", shell = "", sessionModel = "" } = {}) {
    const cleanCmd = typeof command === "string" ? command.trim() : "";
    const cleanOut = typeof output === "string" ? output.trim() : "";
    if (!cleanCmd && !cleanOut) return { ok: false, error: "没有可供分析的命令或输出内容" };
    const diagKey = `diag:${key}`;
    this.cancel(diagKey);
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
    this.active.set(diagKey, cancel);
    const result = await this.run({
      cwd: cwd || this.homeDir,
      prompt: buildDiagnosePrompt({
        command: cleanCmd,
        exitCode,
        output: cleanOut,
        cwd: cwd || this.homeDir,
        shell,
        platform: this.platform,
      }),
      model: model || (typeof sessionModel === "string" ? sessionModel : ""),
      thinking: thinking || "off",
      timeoutMs: TIMEOUT_MS,
      onSpawn: (proc) => { child = proc; },
    });
    if (this.active.get(diagKey) === cancel) this.active.delete(diagKey);
    if (cancelled) return { ok: false, cancelled: true, error: "已取消" };
    if (!result.ok) return { ok: false, error: result.error, detail: result.detail || null };
    const diagnosis = parseDiagnosis(result.text);
    return diagnosis ? { ok: true, diagnosis } : { ok: false, error: "AI 没有给出有效的诊断结果" };
  }

  async summarizeTitle(id, request) {
    const key = `title:${id}`;
    try {
      this.active.get(key)?.();
    } catch {
      // Previous process may have already exited.
    }
    let child;
    const killChild = (proc) => {
      try {
        proc?.kill("SIGKILL");
      } catch {
        // The process may already have exited or handle may be invalid on Windows.
      }
    };
    const cancel = () => killChild(child);
    const cancelled = () => this.active.get(key) !== cancel;
    this.active.set(key, cancel);
    try {
      return await summarizeTask(request, this.settings(), {
        run: this.run, runCli: this.runCli, cancelled,
        onSpawn: (proc) => {
          child = proc;
          if (cancelled()) killChild(proc);
        },
      });
    } finally {
      if (!cancelled()) this.active.delete(key);
    }
  }

  cancel(key) {
    for (const target of [key, `diag:${key}`, `title:${key}`]) {
      const cancel = this.active.get(target);
      if (!cancel) continue;
      this.active.delete(target);
      try {
        cancel();
      } catch {
        // Ignore cleanup errors so callers (e.g. PTY onExit) always finish teardown.
      }
    }
  }
}

module.exports = { TerminalAi, buildPrompt, buildDiagnosePrompt, cleanCommand, parseDiagnosis };
