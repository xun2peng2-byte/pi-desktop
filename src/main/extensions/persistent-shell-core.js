// 持久 shell：把「每条命令启动一个 shell 进程」换成常驻 shell 复用。
//
// Windows 上每条命令的固定开销约 23~30ms（进程创建 + MSYS 初始化），
// 复用后内建命令降到 ~1ms、轻量外部命令降到 ~9ms（实测）。
//
// 隔离边界：每个 pi CLI 进程（= 每个对话 channel）持有自己的池，对话之间零共享。
// 一个 shell 同时只跑一条命令，并发命令由池里的多个 shell 承担。
//
// 接口契约见 vendor/pi/dist/core/tools/bash.d.ts 的 BashOperations：
// 错误消息 "aborted" / `timeout:<秒>` 必须逐字匹配，上层据此生成用户可见文案。
"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const { buildCommandBatch, createNonce, createSentinelScanner } = require("./persistent-shell-protocol");

const DEFAULT_POOL_SIZE = 2;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const STDERR_TAIL_LIMIT = 2000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    try {
      const child = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      child.once("error", () => {});
    } catch {
      // taskkill 缺失时留给进程自身退出（stdin 关闭会结束 bash -s）
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已经退出
    }
  }
}

function envKeyOf(env) {
  const keys = Object.keys(env || {}).sort();
  return keys.map((key) => `${key}=${env[key]}`).join("\u0000");
}

class PersistentShell {
  constructor({ shellPath, env, cwd, onExit }) {
    this.shellPath = shellPath;
    this.envKey = envKeyOf(env);
    this.dead = false;
    this.seq = 0;
    this.current = null;
    this.idleTimer = null;
    this.stderrTail = "";
    this.nonce = createNonce();
    this.onExit = onExit;

    this.child = spawn(shellPath, ["--norc", "--noprofile", "-s"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // POSIX 上先自成一个进程组，killTree 才能用负 pid 把整棵树（含孙进程）一起收掉。
      // Windows 走 taskkill /T，不需要这个。
      detached: process.platform !== "win32",
    });
    this.scanner = createSentinelScanner({
      nonce: this.nonce,
      onOutput: (text) => this._emit(Buffer.from(text)),
      onSentinel: (seq, exitCode) => this._settle(seq, exitCode),
    });
    this.child.stdout.on("data", (chunk) => this.scanner.push(chunk.toString()));
    this.child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
      this._emit(chunk);
    });
    this.child.on("error", (error) => this._fail(error));
    this.child.on("exit", (code) => {
      this.scanner.flush();
      this._fail(new Error(`shell 意外退出（code ${code}）${this.stderrTail ? `：${this.stderrTail.trim()}` : ""}`));
    });
  }

  _emit(chunk) {
    if (this.current) this.current.onData(chunk);
  }

  _settle(seq, exitCode) {
    if (!this.current || this.current.seq !== seq) return;
    const pending = this.current;
    this.current = null;
    pending.finish(null, exitCode);
  }

  _fail(error) {
    if (this.dead) return;
    this.dead = true;
    const pending = this.current;
    this.current = null;
    if (pending) pending.finish(error);
    if (this.onExit) this.onExit(this);
  }

  run(command, cwd, { onData, signal }) {
    if (this.dead) return Promise.reject(new Error("持久 shell 已退出"));
    if (this.current) return Promise.reject(new Error("持久 shell 正忙"));
    if (signal.aborted) return Promise.reject(new Error("aborted"));
    const seq = this.seq + 1;
    this.seq = seq;

    return new Promise((resolve, reject) => {
      const finish = (error, exitCode) => {
        if (this.current && this.current.seq === seq) this.current = null;
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve({ exitCode });
      };
      const onAbort = () => {
        this.scanner.flush();
        finish(new Error("aborted"));
        // MSYS2 下难以单独终止当前命令的进程组，回收整个 shell。
        this.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.current = { seq, onData, finish };
      this.child.stdin.write(buildCommandBatch({ nonce: this.nonce, seq, command, cwd }), (error) => {
        if (error) this._fail(error);
      });
    });
  }

  destroy() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this._fail(new Error("持久 shell 已被回收"));
    killTree(this.child.pid);
  }
}

function createShellPool({ shellPath, size = DEFAULT_POOL_SIZE, idleMs = DEFAULT_IDLE_MS }) {
  const idle = [];
  const busy = new Set();
  const waiting = new Set();
  let disposed = false;

  const total = () => idle.length + busy.size;
  const wake = () => {
    const next = waiting.values().next().value;
    if (next) next();
  };

  function waitForSlot(signal) {
    return new Promise((resolve, reject) => {
      const resume = () => {
        waiting.delete(resume);
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        waiting.delete(resume);
        reject(new Error("aborted"));
      };
      waiting.add(resume);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function discard(entry) {
    clearTimeout(entry.shell.idleTimer);
    entry.shell.destroy();
  }

  function takeIdle(envKey) {
    for (let index = 0; index < idle.length; index += 1) {
      const entry = idle[index];
      idle.splice(index, 1);
      if (entry.shell.envKey !== envKey || entry.shell.dead) {
        discard(entry);
        index -= 1;
        continue;
      }
      clearTimeout(entry.shell.idleTimer);
      return entry.shell;
    }
    return null;
  }

  async function acquire(cwd, env, signal) {
    const envKey = envKeyOf(env);
    while (!disposed) {
      if (signal.aborted) throw new Error("aborted");
      const reuse = takeIdle(envKey);
      if (reuse) {
        busy.add(reuse);
        return reuse;
      }
      if (total() < size) {
        const shell = new PersistentShell({
          shellPath,
          env,
          cwd,
          onExit: (dead) => {
            busy.delete(dead);
            const index = idle.findIndex((entry) => entry.shell === dead);
            if (index >= 0) idle.splice(index, 1);
          },
        });
        busy.add(shell);
        return shell;
      }
      await waitForSlot(signal);
      if (signal.aborted) wake();
    }
    throw new Error("持久 shell 池已关闭");
  }

  function release(shell) {
    busy.delete(shell);
    if (!disposed && !shell.dead) {
      shell.idleTimer = setTimeout(() => {
        const index = idle.findIndex((entry) => entry.shell === shell);
        if (index >= 0) idle.splice(index, 1);
        shell.destroy();
      }, idleMs);
      shell.idleTimer.unref?.();
      idle.push({ shell });
    } else {
      shell.destroy();
    }
    wake();
  }

  function dispose() {
    disposed = true;
    for (const entry of idle.splice(0)) discard(entry);
    for (const shell of busy) shell.destroy();
    busy.clear();
    for (const resume of waiting) resume();
  }

  return { acquire, release, dispose };
}

function resolveTimeoutMs(timeout) {
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return timeoutMs;
}

/**
 * 生成 BashOperations。dispose() 必须挂到 session_shutdown，否则 pi 进程
 * 被强杀时会留下常驻 bash；正常退出时 stdin 关闭也会让 bash 自行结束。
 */
function createPersistentShell({ shellPath, size, idleMs } = {}) {
  const pool = createShellPool({ shellPath, size, idleMs });
  return {
    operations: {
      async exec(command, cwd, { onData, signal, timeout, env }) {
        const deadline = new AbortController();
        const executionSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
        const timer = timeout === undefined ? undefined : setTimeout(() => deadline.abort(), resolveTimeoutMs(timeout));
        let shell;
        try {
          shell = await pool.acquire(cwd, env || process.env, executionSignal);
          return await shell.run(command, cwd, { onData, signal: executionSignal });
        } catch (error) {
          if (deadline.signal.aborted && executionSignal.reason === deadline.signal.reason && error.message === "aborted") {
            throw new Error(`timeout:${timeout}`);
          }
          throw error;
        } finally {
          clearTimeout(timer);
          if (shell) pool.release(shell);
        }
      },
    },
    dispose: () => pool.dispose(),
  };
}

module.exports = { DEFAULT_POOL_SIZE, createPersistentShell, killTree };
