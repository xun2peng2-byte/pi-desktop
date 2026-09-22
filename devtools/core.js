"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fork } = require("node:child_process");
const { snapshot, snapshots, proposal, applyChanges, restoreChanges } = require("./workspace");
const { runIsolatedTest } = require("../src/main/extensions/test-runner-core");
const { shellQuoteArg } = require("../src/main/shell-quote");

const STEPS = Object.freeze(["lint", "test", "build", "pack"]);
const BUSY = new Set(["planning", "awaiting_approval", "running", "cancelling"]);

function sidecar({ root, agentDir, nodePath, request, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("任务已取消"));
    const child = fork(path.join(__dirname, "agent.js"), [], {
      execPath: nodePath, cwd: root, windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      // Model authentication stays in this local process, never in renderer IPC.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_SKIP_VERSION_CHECK: "1" },
    });
    let result;
    let failure;
    const stop = () => { failure = new Error("任务已取消或超时"); child.kill(); };
    const timer = setTimeout(stop, request.action === "models" ? 30000 : 190000);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("message", (message) => { result = message; });
    child.on("error", (error) => { failure = error; });
    child.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (failure || !result?.ok) reject(failure || new Error(result?.error || "sidecar 异常退出"));
      else resolve(result.result);
    });
    child.send({ ...request, root, agentDir }, (error) => { if (error) { failure = error; child.kill(); } });
  });
}

async function runStep({ root, step, nodePath, signal, onOutput }) {
  if (!STEPS.includes(step)) throw new Error("未知流水线步骤");
  let timer;
  try {
    const executable = shellQuoteArg((nodePath || process.execPath).replace(/\\/g, "/"), "linux");
    return await runIsolatedTest({ cwd: root, command: `ELECTRON_RUN_AS_NODE=1 ${executable} devtools/check.js ${step}`, nodePath,
      timeoutMs: step === "pack" ? 20 * 60 * 1000 : 5 * 60 * 1000, signal,
      onReady({ isolation }) {
        const file = path.join(isolation.artifactDir, "test.log");
        let previous = "";
        timer = setInterval(() => {
          let fd;
          try {
            fd = fs.openSync(file, "r");
            const size = fs.fstatSync(fd).size;
            const buffer = Buffer.alloc(Math.min(size, 16000));
            fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
            const tail = buffer.toString("utf8");
            if (previous !== tail) { previous = tail; onOutput(tail); }
          } catch { /* log may not be created yet */ }
          finally { if (fd !== undefined) fs.closeSync(fd); }
        }, 750);
      },
    });
  } finally { clearInterval(timer); }
}

class Workbench {
  constructor({ root, store, generate, execute = runStep, onUpdate = () => {}, idle = () => true, nodePath, leaseMs = 30 * 60 * 1000 }) {
    this.root = fs.realpathSync(root);
    this.store = store;
    this.generate = generate;
    this.execute = execute;
    this.onUpdate = onUpdate;
    this.idle = idle;
    this.nodePath = nodePath;
    this.leaseMs = leaseMs;
    this.active = null;
    this.pending = Promise.resolve();
  }
  busy() { return !!this.active && BUSY.has(this.active.state); }
  save(run) { this.store.save(run); this.onUpdate(run); }
  finish(run, state, error) {
    run.state = state;
    run.error = error || null;
    run.finishedAt = Date.now();
    clearTimeout(this.timer);
    this.save(run);
  }
  fail(run, error) {
    this.finish(run, this.controller.signal.aborted ? "cancelled" : "failed", error.message);
  }
  start(input) {
    if (this.busy()) throw new Error("已有任务，请先完成或取消（同一工作区串行执行）");
    if (!this.idle()) throw new Error("请等待现有会话完成，避免并发修改源码");
    if (!input || !["ai", "checks"].includes(input.mode) || typeof input.pack !== "boolean") throw new Error("任务参数无效");
    const files = input.mode === "ai" ? snapshots(this.root, input.paths) : [];
    if (input.mode === "ai" && (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 16000
      || typeof input.provider !== "string" || typeof input.model !== "string" || !input.provider || !input.model)) {
      throw new Error("请填写需求并选择模型");
    }
    this.controller = new AbortController();
    const run = this.active = { id: randomUUID(), root: this.root, mode: input.mode, prompt: input.prompt || "",
      provider: input.provider || "", model: input.model || "", state: input.mode === "ai" ? "planning" : "awaiting_approval",
      startedAt: Date.now(), expiresAt: Date.now() + this.leaseMs, steps: STEPS.filter((s) => s !== "pack" || input.pack)
        .map((name) => ({ name, state: "pending" })), summary: "验证当前源码，不生成改动", changes: [], applied: false };
    this.save(run);
    this.timer = setTimeout(() => this.cancel(run.id), this.leaseMs);
    if (input.mode === "ai") {
      this.pending = Promise.resolve().then(async () => {
        const profile = input.profileHash ? this.store.profiles().find((p) => p.sha256 === input.profileHash) : null;
        if (input.profileHash && !profile) throw new Error("静态证据不存在，请重新选择文件");
        const result = await this.generate({ prompt: input.prompt, files, provider: input.provider, model: input.model,
          profile, signal: this.controller.signal });
        if (this.controller.signal.aborted) throw new Error("任务已取消");
        // Revalidate the child result against the parent's original snapshots.
        const checked = proposal({ summary: result.summary, changes: result.changes.map((c) => ({ path: c.path, content: c.after })) }, files);
        Object.assign(run, checked, { state: "awaiting_approval", usage: result.usage });
        this.save(run);
      }).catch((error) => this.fail(run, error));
    }
    return run;
  }
  approve(id) {
    const run = this.active;
    if (!run || run.id !== id || run.state !== "awaiting_approval" || Date.now() >= run.expiresAt) throw new Error("审批已失效");
    if (!this.idle()) throw new Error("当前有会话运行，请等待其结束再审批");
    run.state = "running";
    this.save(run);
    this.pending = Promise.resolve().then(async () => {
      if (this.controller.signal.aborted) throw new Error("任务已取消");
      if (run.changes.length) {
        applyChanges(this.root, run.changes, this.store.runDir(id));
        run.applied = true;
        this.save(run);
      }
      for (const step of run.steps) {
        if (this.controller.signal.aborted) throw new Error("任务已取消");
        step.state = "running";
        step.startedAt = Date.now();
        this.save(run);
        const result = await this.execute({ root: this.root, step: step.name, nodePath: this.nodePath,
          signal: this.controller.signal, onOutput: (output) => {
            step.output = output.slice(-16000);
            this.onUpdate(run);
          } });
        Object.assign(step, { state: result.exitCode === 0 && !result.cancelled && !result.timedOut ? "passed" : "failed",
          exitCode: result.exitCode, artifactDir: result.artifactDir, output: String(result.output || "").slice(-50000), finishedAt: Date.now() });
        this.save(run);
        if (step.state !== "passed") throw new Error(`${step.name} ${result.timedOut ? "超时" : result.cancelled ? "已取消" : "失败"}；已停止后续步骤，保留证据和源码改动`);
        for (const change of run.changes) {
          if (snapshot(this.root, change.path).hash !== change.afterHash) throw new Error(`验证期间源码已变化，结果失效：${change.path}`);
        }
      }
      if (this.controller.signal.aborted) throw new Error("任务已取消");
      this.finish(run, "succeeded");
    }).catch((error) => {
      const step = run.steps.find((s) => s.state === "running");
      if (step) { step.state = "failed"; step.error = error.message; }
      this.fail(run, error);
    });
    return run;
  }
  cancel(id) {
    if (!this.busy() || this.active.id !== id) throw new Error("任务不在运行");
    const run = this.active;
    const waiting = run.state === "awaiting_approval";
    this.controller.abort();
    if (waiting) this.finish(run, "cancelled", "审批取消或租约已到期");
    else { run.state = "cancelling"; this.save(run); }
    return run;
  }
  restore(id) {
    if (this.busy() || !this.idle()) throw new Error("请等待任务和会话空闲");
    const run = this.store.get(id);
    if (!run?.applied || run.restoredAt) throw new Error("没有可恢复的事务");
    restoreChanges(this.root, run.changes);
    run.restoredAt = Date.now();
    this.save(run);
    return run;
  }
  async stop() {
    if (this.busy()) this.cancel(this.active.id);
    await this.pending;
    clearTimeout(this.timer);
  }
}

module.exports = { Workbench, STEPS, sidecar, runStep };
