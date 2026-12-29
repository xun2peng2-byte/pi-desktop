"use strict";

// 一次性调用 pi CLI 生成一段文本（提交信息、终端命令）：不建会话、不开工具，
// 跳过扩展/上下文/技能/提示模板/主题加载。智能体环境是 WSL 时在 WSL 里启动，和聊天用同一份凭据。

const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { resolvePiCli } = require("./pi-path");

const MAX_MODEL_CHARS = 200;
const MAX_OUTPUT_BYTES = 256 * 1024;
const EXIT_CLOSE_GRACE_MS = 500;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

/** 命令行参数（argv）不允许包含 NUL 字节，转为可读转义以保留 diff/文本语义并避免 spawn 抛错。 */
function sanitizeArg(value) {
  return String(value == null ? "" : value).replaceAll("\0", "\\x00");
}

/**
 * 返回 { ok: true, text } 或 { ok: false, error, detail }。onSpawn 拿到子进程，调用方可以中途 kill 取消。
 * thinking 默认 off：否则会继承 settings.json 的 defaultThinkingLevel（如 max），同样的提交信息实测 13.4s → 6.4s。
 */
function runPiOneShot({ cwd, prompt, model = "", thinking = "off", timeoutMs, onSpawn, spawnProcess = spawn, cliPath = resolvePiCli() }) {
  if (!cliPath) return Promise.resolve({ ok: false, error: "找不到 pi CLI，无法使用 AI 生成（请先安装 @earendil-works/pi-coding-agent）" });
  const modelArg = typeof model === "string" ? sanitizeArg(model.trim().slice(0, MAX_MODEL_CHARS)) : "";
  const level = THINKING_LEVELS.has(thinking) ? thinking : "off";
  const promptArg = sanitizeArg(prompt);

  const env = { ...process.env, PI_SKIP_VERSION_CHECK: "1" };
  const { resolveNodeForSpawn } = require("../../tools/node-runtime");
  let executable = resolveNodeForSpawn();
  if (!executable) {
    executable = process.execPath;
    env.ELECTRON_RUN_AS_NODE = "1";
  }

  return new Promise((resolve) => {
    let args = [cliPath, "-p", "--no-session", "--no-tools", "--thinking", level, "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes"];
    if (modelArg) args.push("--model", modelArg);
    args.push(promptArg);
    const runtime = require("./agent-environment").getAgentEnvironment();
    if (runtime && runtime.isWsl) {
      args[0] = runtime.toAgentPath(cliPath);
      const launch = runtime.launch(runtime.resolveNode(), args, { cwd,
        env: runtime.agentEnv({ PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: require("./sessions").getAgentDir() }),
      });
      executable = launch.executable;
      args = launch.args;
      delete env.ELECTRON_RUN_AS_NODE;
    }
    // stdin 必须 ignore —— pi 检测到非 TTY stdin 会等待读取管道输入直到 EOF，
    // 默认 pipe 永不关闭会让进程一直挂起（已实测复现）
    let proc;
    try {
      proc = require("./agent-budget").agentBudget.spawn("pi", () => spawnProcess(executable, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }));
    } catch (error) {
      resolve({ ok: false, error: String((error && error.message) || error), detail: null });
      return;
    }
    if (typeof onSpawn === "function") onSpawn(proc);
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    proc.stdout.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = stdoutBytes + buf.length > MAX_OUTPUT_BYTES ? buf.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes) : buf;
      stdoutBytes += slice.length;
      stdout += stdoutDecoder.write(slice);
    });
    proc.stderr.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = stderrBytes + buf.length > MAX_OUTPUT_BYTES ? buf.subarray(0, MAX_OUTPUT_BYTES - stderrBytes) : buf;
      stderrBytes += slice.length;
      stderr += stderrDecoder.write(slice);
    });
    // spawn 的 timeout 选项对 GUI 应用宿主不可靠，手动看门狗：超时杀进程并按失败处理
    const watchdog = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    let settled = false;
    let closeGraceTimer = null;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      const text = stdout.trim();
      if (code === 0 && text) return resolve({ ok: true, text });
      resolve({
        ok: false,
        error: error ? String(error.message || error) : `AI 生成失败（退出码 ${code}）`,
        detail: (stderr || stdout || "").trim() || null,
      });
    };
    const isRealStream = !!(proc.stdout && typeof proc.stdout.pipe === "function");
    proc.on("error", (err) => done(-1, err));
    proc.on("close", (code) => done(code));
    proc.on("exit", (code) => {
      if (!isRealStream) {
        done(code);
        return;
      }
      // 真实子进程等待 close 确保 stdout 管道排空；若孙进程继承了管道 FD 导致 close 迟迟不来，兜底收尾
      closeGraceTimer = setTimeout(() => done(code), EXIT_CLOSE_GRACE_MS);
      if (typeof closeGraceTimer.unref === "function") closeGraceTimer.unref();
    });
  });
}

module.exports = { runPiOneShot, THINKING_LEVELS };
