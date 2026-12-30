"use strict";

// SSH 工作区的交互式终端会话：独占一条 SSH 连接，向界面转发 pty 输出，同时给 AI 助手提供
// 「在用户眼前的终端里执行命令并拿回输出与退出码」的能力。
//
// bash / zsh 会注入一段 shell integration：每次出提示符前输出
//   OSC 133;D;<退出码> BEL   OSC 7337;cwd;<当前目录> BEL
// 据此判断命令何时结束、退出码与当前目录。注入行的回显在界面上隐藏，只留登录横幅与新提示符。
// 其他 shell（fish、sh、Windows OpenSSH …）不注入，退化为按输出静默判断命令结束。

const { EventEmitter } = require("node:events");
const { StringDecoder } = require("node:string_decoder");

const MAX_RAW_CHARS = 512 * 1024;
const MAX_CARRY_CHARS = 4096;
const DEFAULT_TIMING = Object.freeze({
  readyIdleMs: 180, // 登录输出静默这么久即视为 shell 就绪
  readyMaxMs: 2500, // 输出一直不停时最多等这么久
  injectTimeoutMs: 3000, // 注入后等不到提示符标记即放弃 integration
  quietMs: 1500, // 无 integration 时输出静默这么久视为命令结束
  interruptGraceMs: 3000, // Ctrl-C 后再等提示符的时间
});
const DEFAULT_COMMAND_TIMEOUT_MS = 120 * 1000;

const HOOK_PRINTF = "printf '\\033]133;D;%s\\007\\033]7337;cwd;%s\\007' \"$s\" \"$PWD\"";
const INTEGRATION = {
  bash: ` __pi_hook(){ local s=$?; ${HOOK_PRINTF}; return $s; }; PROMPT_COMMAND="__pi_hook\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"`,
  zsh: ` __pi_hook(){ local s=$?; ${HOOK_PRINTF}; return $s; }; precmd_functions=(__pi_hook $precmd_functions)`,
};

// 主机信息探测：经 exec 通道执行，不经过交互终端。
const PROBE_SCRIPT = [
  "printf 'shell=%s\\n' \"${SHELL:-}\"",
  "printf 'user=%s\\n' \"$(id -un 2>/dev/null || whoami 2>/dev/null)\"",
  "printf 'host=%s\\n' \"$(hostname 2>/dev/null || uname -n 2>/dev/null)\"",
  "printf 'uname=%s\\n' \"$(uname -srm 2>/dev/null)\"",
  "printf 'home=%s\\n' \"$HOME\"",
  "if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; printf 'os=%s\\n' \"${PRETTY_NAME:-$NAME}\"; fi",
].join("; ");

function parseProbe(output) {
  const info = {};
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = /^(shell|user|host|uname|home|os)=(.*)$/.exec(line);
    if (match) info[match[1]] = match[2].trim().slice(0, 200);
  }
  return info;
}

function shellKind(shellPath) {
  const name = String(shellPath || "").replace(/^.*\//, "");
  return name === "bash" || name === "zsh" ? name : "";
}

// ---------------------------------------------------------------------------
// 终端文本清洗：去掉控制序列，按 \r 覆盖、\b 退格还原成人能读的文本。
// ---------------------------------------------------------------------------

const ESCAPE_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()*+][0-9A-Za-z]|\x1b[@-Z\\-_=>78]|\x9b[0-?]*[ -/]*[@-~]/g;

function stripAnsi(text) {
  return String(text || "").replace(ESCAPE_PATTERN, "");
}

function cleanTerminalText(raw) {
  const text = stripAnsi(raw).replace(/[\x00-\x07\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
  const lines = text.split("\n").map((line) => {
    let current = "";
    for (const segment of line.split("\r")) {
      let piece = "";
      for (const char of segment) {
        if (char === "\b") piece = piece.slice(0, -1);
        else piece += char;
      }
      current = piece + current.slice(piece.length);
    }
    return current.replace(/\s+$/, "");
  });
  return lines.join("\n");
}

const MARKER_PATTERN = /\x1b\](133;D(?:;(-?\d*))?|7337;cwd;([^\x07\x1b]*))(?:\x07|\x1b\\)/g;

class ShellSession extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.id
   * @param {{id:string,name:string,host:string,port:number,username:string}} options.connection
   * @param {{client:object, close:Function}} options.opened ssh2 连接（会话独占，退出时关闭）
   * @param {object} options.stream ssh2 shell 通道
   * @param {object} options.info 探测到的主机信息
   */
  constructor({ id, ownerId = 0, connection, opened, stream, info = {}, probePending = false, timers = {}, timing = {} }) {
    super();
    this.id = id;
    this.ownerId = ownerId;
    this.connection = connection;
    this.opened = opened;
    this.stream = stream;
    this.info = info;
    this.probePending = probePending;
    this.kind = shellKind(info.shell);
    this.integration = false;
    this.phase = "starting"; // starting → injecting → ready
    this.atPrompt = false;
    this.cwd = "";
    this.exited = false;
    this.exitInfo = null;
    this.raw = "";
    this.rawBase = 0; // raw 之前已丢弃的字符数：偏移量全部按累计字符计
    this.carry = "";
    this.hidden = "";
    this.queuedInput = "";
    this.typedSincePrompt = false; // 用户在当前提示符后敲过字：AI 执行前先清行
    this.injectOffset = 0;
    this.lastDataAt = 0;
    this.command = null; // 正在执行的 AI 命令
    this.timers = { setTimeout: timers.setTimeout || setTimeout, clearTimeout: timers.clearTimeout || clearTimeout };
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.readyTimer = null;
    this.readyDeadline = null;
    this.injectTimer = null;

    const stdout = new StringDecoder("utf8");
    const stderr = new StringDecoder("utf8");
    stream.on("data", (chunk) => this.onData(stdout.write(chunk)));
    stream.stderr?.on("data", (chunk) => this.onData(stderr.write(chunk)));
    stream.on("exit", (code, signalName) => {
      this.exitInfo = { exitCode: Number.isInteger(code) ? code : null, signal: signalName || null };
    });
    stream.on("error", () => {});
    const finish = () => this.finish();
    stream.once("close", finish);
    opened.client.once("close", finish);
    this.readyDeadline = this.timers.setTimeout(() => this.becomeReady(), this.timing.readyMaxMs);
  }

  get totalChars() {
    return this.rawBase + this.raw.length;
  }

  summary() {
    return {
      id: this.id,
      connection: { id: this.connection.id, name: this.connection.name },
      info: this.info,
      integration: this.integration,
      cwd: this.cwd,
      atPrompt: this.atPrompt,
      exited: this.exited,
    };
  }

  // -------------------------------------------------------------------------
  // 输出
  // -------------------------------------------------------------------------

  onData(text) {
    if (!text) return;
    this.lastDataAt = Date.now();
    const offset = this.totalChars;
    this.raw += text;
    if (this.raw.length > MAX_RAW_CHARS) {
      const drop = this.raw.length - MAX_RAW_CHARS;
      this.raw = this.raw.slice(drop);
      this.rawBase += drop;
    }
    const markers = this.scan(text, offset);

    if (this.phase === "starting") {
      this.emit("data", text);
      this.scheduleReady();
    } else if (this.phase === "injecting") {
      this.hidden += text;
      const first = markers.find((marker) => marker.type === "done");
      if (first) {
        // 注入完成：抹掉第一行提示符，后面紧跟新提示符（带上了 integration）。
        // 记录里同样去掉注入行的回显，AI 读到的终端内容里不出现它。
        const after = this.hidden.slice(this.hidden.length - (this.totalChars - first.end));
        this.hidden = "";
        const cut = Math.max(0, this.injectOffset - this.rawBase);
        this.raw = `${this.raw.slice(0, cut)}\r\x1b[2K${after}`;
        this.timers.clearTimeout(this.injectTimer);
        this.integration = true;
        this.phase = "ready";
        this.emit("data", `\r\x1b[2K${after}`);
        this.flushQueuedInput();
        this.emit("state", this.summary());
      }
    } else {
      this.emit("data", text);
    }

    // 先处理完本块的全部标记（目录标记紧跟在结束标记之后），再结束等待中的命令。
    let finished = null;
    for (const marker of markers) {
      if (marker.type === "cwd") {
        if (marker.cwd && marker.cwd !== this.cwd) {
          this.cwd = marker.cwd;
          this.emit("cwd", this.cwd);
        }
      } else if (marker.type === "done" && this.phase === "ready") {
        this.atPrompt = true;
        this.typedSincePrompt = false;
        if (!finished && this.command && this.command.integration && marker.start >= this.command.startOffset) finished = marker;
        this.emit("prompt", { exitCode: marker.exitCode });
      }
    }
    if (finished) this.completeCommand({ exitCode: finished.exitCode, endOffset: finished.start });
    if (this.command && !this.command.integration) this.command.touch();
  }

  /** 找出本块里的 integration 标记（跨块的半截序列留到下一块）。返回累计偏移。 */
  scan(text, offset) {
    const source = this.carry + text;
    const base = offset - this.carry.length;
    const markers = [];
    MARKER_PATTERN.lastIndex = 0;
    let match;
    let consumed = 0;
    while ((match = MARKER_PATTERN.exec(source))) {
      consumed = match.index + match[0].length;
      if (match[1].startsWith("133")) {
        const code = match[2] === undefined || match[2] === "" ? null : Number(match[2]);
        markers.push({ type: "done", exitCode: Number.isFinite(code) ? code : null, start: base + match.index, end: base + consumed });
      } else {
        markers.push({ type: "cwd", cwd: match[3], start: base + match.index, end: base + consumed });
      }
    }
    const tail = source.slice(consumed);
    const open = tail.lastIndexOf("\x1b]");
    this.carry = open >= 0 && !/[\x07]|\x1b\\/.test(tail.slice(open)) && tail.length - open < MAX_CARRY_CHARS ? tail.slice(open) : "";
    return markers;
  }

  applyProbe(info) {
    if (this.exited) return;
    this.probePending = false;
    this.info = info;
    this.kind = shellKind(info.shell);
    this.emit("state", this.summary());
    if (this.phase === "starting" && this.lastDataAt) this.scheduleReady();
  }

  scheduleReady() {
    // 只让集成脚本等待探测。登录输出立即显示，最晚仍由 readyDeadline 放行。
    if (this.probePending) return;
    this.timers.clearTimeout(this.readyTimer);
    const remaining = Math.max(0, this.timing.readyIdleMs - (Date.now() - this.lastDataAt));
    this.readyTimer = this.timers.setTimeout(() => this.becomeReady(), remaining);
  }

  /** 登录输出告一段落：bash / zsh 注入 integration，其余直接就绪。 */
  becomeReady({ skipIntegration = false } = {}) {
    if (this.phase !== "starting" || this.exited) return;
    this.timers.clearTimeout(this.readyTimer);
    this.timers.clearTimeout(this.readyDeadline);
    const snippet = !skipIntegration && INTEGRATION[this.kind];
    if (!snippet) {
      this.phase = "ready";
      this.flushQueuedInput();
      this.emit("state", this.summary());
      return;
    }
    this.phase = "injecting";
    this.hidden = "";
    this.injectOffset = this.totalChars;
    this.injectTimer = this.timers.setTimeout(() => this.injectFailed(), this.timing.injectTimeoutMs);
    this.writeRaw(`${snippet}\r`);
  }

  /** 注入没有生效（rc 文件改写了 shell、受限 shell 等）：把隐藏的输出原样补给界面。 */
  injectFailed() {
    if (this.phase !== "injecting") return;
    this.phase = "ready";
    if (this.hidden) this.emit("data", this.hidden);
    this.hidden = "";
    this.flushQueuedInput();
    this.emit("state", this.summary());
  }

  flushQueuedInput() {
    if (!this.queuedInput) return;
    const input = this.queuedInput;
    this.queuedInput = "";
    this.writeRaw(input);
  }

  // -------------------------------------------------------------------------
  // 输入
  // -------------------------------------------------------------------------

  writeRaw(data) {
    if (this.exited) return;
    try { this.stream.write(data); } catch { /* 通道已关闭 */ }
  }

  /** 用户键盘输入。注入期间先排队，避免与注入行交错。 */
  write(data) {
    const text = String(data || "");
    if (!text || this.exited) return;
    // 用户已经开始输入时，禁止把迟到的初始化脚本拼进命令或前台程序。
    if (this.phase === "starting") this.becomeReady({ skipIntegration: true });
    if (this.phase === "injecting") {
      this.queuedInput += text;
      return;
    }
    if (/[\r\n]/.test(text)) {
      this.atPrompt = false;
      this.typedSincePrompt = false;
    } else {
      this.typedSincePrompt = true;
    }
    this.writeRaw(text);
  }

  resize(cols, rows) {
    if (this.exited) return;
    try { this.stream.setWindow(rows, cols, 0, 0); } catch { /* 通道已关闭 */ }
  }

  // -------------------------------------------------------------------------
  // AI 执行命令
  // -------------------------------------------------------------------------

  /** 终端最近的可读文本（去掉控制序列）。 */
  recentText(maxChars = 4000) {
    const limit = Math.max(200, Math.min(200000, Number(maxChars) || 4000));
    const text = cleanTerminalText(this.raw.slice(-Math.min(this.raw.length, limit * 4)));
    return text.length > limit ? text.slice(-limit) : text;
  }

  busy() {
    if (this.exited) return "终端已关闭";
    if (this.command) return "AI 正在这个终端里执行另一条命令";
    if (this.phase !== "ready") return "终端仍在初始化，请稍后再试";
    if (this.integration && !this.atPrompt) return "终端前台正在运行程序（用户的命令尚未结束）";
    return "";
  }

  /**
   * 在终端里执行一条命令，等它结束后返回 { output, exitCode, timedOut, cancelled, durationMs, cwd }。
   * 有 integration 时以提示符标记判断结束，否则以输出静默判断（exitCode 为 null）。
   */
  runCommand(command, { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal } = {}) {
    const text = String(command || "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!text.trim()) return Promise.reject(new Error("命令不能为空"));
    const busy = this.busy();
    if (busy) return Promise.reject(new Error(busy));
    const multiline = text.includes("\n");
    const line = multiline ? `{ ${text}\n}` : text;
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const state = {
        integration: this.integration,
        startOffset: this.totalChars,
        lines: line.split("\n").length,
        resolve,
        timedOut: false,
        cancelled: false,
        quietTimer: null,
        timer: null,
        graceTimer: null,
        startedAt,
        signal,
        onAbort: null,
        touch: () => {
          this.timers.clearTimeout(state.quietTimer);
          state.quietTimer = this.timers.setTimeout(finishPending, this.timing.quietMs);
        },
      };
      // Abort, timeout and a prompt can arrive in the same event-loop tick.
      // Never let an old callback finish the next command on this terminal.
      const finishPending = () => {
        if (this.command === state) this.completeCommand({ exitCode: null, endOffset: this.totalChars });
      };
      const interrupt = reason => {
        if (this.command !== state || state.reason) return;
        state.reason = reason;
        state.timedOut = reason === "timeout";
        state.cancelled = reason === "cancelled";
        this.timers.clearTimeout(state.timer);
        signal?.removeEventListener("abort", state.onAbort);
        state.graceTimer = this.timers.setTimeout(finishPending, this.timing.interruptGraceMs);
        this.writeRaw("\x03");
      };
      state.timer = this.timers.setTimeout(() => interrupt("timeout"), Math.max(1000, Math.min(30 * 60 * 1000, Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS)));
      state.onAbort = () => interrupt("cancelled");
      if (signal?.aborted) {
        state.cancelled = true;
        this.timers.clearTimeout(state.timer);
        resolve({ output: "", exitCode: null, timedOut: false, cancelled: true, reason: "cancelled", tracked: state.integration, durationMs: 0, cwd: this.cwd });
        return;
      }
      signal?.addEventListener("abort", state.onAbort, { once: true });
      this.command = state;
      this.atPrompt = false;
      // 用户敲了一半的输入先用 Ctrl-E Ctrl-U 清掉，命令从干净的提示符开始（空行时不发，免得响铃）。
      try {
        this.stream.write(`${this.typedSincePrompt ? "\x05\x15" : ""}${line}\r`);
      } catch (error) {
        if (this.command === state) {
          state.reason = "start-failed";
          this.atPrompt = true;
          state.error = error.message;
          finishPending();
        }
        return;
      }
      this.typedSincePrompt = false;
      if (this.command === state && !state.integration) state.touch();
    });
  }

  completeCommand({ exitCode, endOffset }) {
    const state = this.command;
    if (!state) return;
    this.command = null;
    this.timers.clearTimeout(state.timer);
    this.timers.clearTimeout(state.quietTimer);
    this.timers.clearTimeout(state.graceTimer);
    state.signal?.removeEventListener("abort", state.onAbort);
    const startIndex = Math.max(0, state.startOffset - this.rawBase);
    const endIndex = Math.max(startIndex, Math.min(this.raw.length, endOffset - this.rawBase));
    let output = cleanTerminalText(this.raw.slice(startIndex, endIndex));
    // 去掉命令回显（多行命令每行都会回显一次，外加续行提示符）。
    const lines = output.split("\n");
    output = lines.slice(Math.min(lines.length, state.lines)).join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
    if (!state.integration) output = dropTrailingPrompt(output);
    state.resolve({
      output,
      exitCode: state.integration ? exitCode : null,
      reason: state.reason || (this.exited ? "disconnected" : "completed"),
      ...(state.error ? { error: state.error } : {}),
      timedOut: state.timedOut,
      cancelled: state.cancelled,
      tracked: state.integration,
      durationMs: Date.now() - state.startedAt,
      cwd: this.cwd,
    });
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  finish() {
    if (this.exited) return;
    this.exited = true;
    this.timers.clearTimeout(this.readyTimer);
    this.timers.clearTimeout(this.readyDeadline);
    this.timers.clearTimeout(this.injectTimer);
    if (this.hidden) this.emit("data", this.hidden);
    this.hidden = "";
    if (this.command) this.completeCommand({ exitCode: null, endOffset: this.totalChars });
    try { this.opened.close(); } catch { /* 已关闭 */ }
    this.emit("exit", this.exitInfo || { exitCode: null, signal: null });
  }

  close() {
    try { this.stream.close(); } catch { /* 已关闭 */ }
    this.finish();
  }
}

/** 无 integration 时输出末尾常带着新提示符（user@host:~$），按常见形态剥掉。 */
function dropTrailingPrompt(output) {
  const lines = output.split("\n");
  const last = lines[lines.length - 1] || "";
  if (/^[^\n]{0,120}[$#%>]\s*$/.test(last) && /[@:~\/\]]|^\S*[$#%>]\s*$/.test(last)) lines.pop();
  return lines.join("\n").replace(/\s+$/, "");
}

module.exports = {
  DEFAULT_TIMING,
  INTEGRATION,
  PROBE_SCRIPT,
  ShellSession,
  cleanTerminalText,
  parseProbe,
  shellKind,
  stripAnsi,
};
