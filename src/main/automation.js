"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { LocalBridge } = require("./local-bridge");
const { SECRET } = require("./memory-store");
const { MAX_WAIT_SECONDS } = require("./pi-worker-manager");

const triggers = new Set(["cron", "turn_end", "tool_before", "tool_after", "git_before_commit", "test_failed"]);
const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseCron(expression) {
  const fields = String(expression).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron 需要分、时、日、月、星期五个字段");
  const sets = fields.map((field, index) => {
    const [min, max] = ranges[index];
    const values = new Set();
    for (const pattern of field.split(",")) {
      const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(pattern);
      if (!match || (match[1] === "*" && match[2])) throw new Error("Cron 字段格式错误 " + pattern);
      const start = match[1] === "*" ? min : Number(match[1]);
      const end = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : start;
      const step = match[3] ? Number(match[3]) : 1;
      if (start < min || end > max || start > end || step < 1 || step > max + 1) throw new Error("Cron 数值越界 " + pattern);
      for (let i = start; i <= end; i += step) values.add(index === 4 ? i % 7 : i);
    }
    return values;
  });
  return date => {
    const [minute, hour, day, month, weekday] =
      [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()].map((n, i) => sets[i].has(n));
    return minute && hour && month && (fields[2].startsWith("*") || fields[4].startsWith("*") ? day && weekday : day || weekday);
  };
}

function normalizeRule(input, projects) {
  if (!input || !triggers.has(input.trigger)) throw new Error("请选择触发条件");
  if (!input.cwd || !projects.includes(input.cwd)) throw new Error("请先将目录添加到项目列表");
  const title = String(input.title || "").trim().slice(0, 100);
  if (!title) throw new Error("请输入任务名称");
  const rule = {
    id: input.id || randomUUID(), title, cwd: input.cwd, trigger: input.trigger, enabled: input.enabled === true,
    action: input.action, notify: input.notify !== false, timeout: Math.min(3600, Math.max(5, Number(input.timeout) || 300)),
    filter: String(input.filter || "").trim().slice(0, 120),
  };
  if (rule.trigger === "cron") {
    rule.cron = String(input.cron || "").trim().slice(0, 120);
    parseCron(rule.cron);
  }
  if (rule.action === "program") {
    const file = String(input.program || "").trim();
    if (!path.isAbsolute(file) || /[\0\r\n]/.test(file)) throw new Error("请使用可执行程序的绝对路径");
    const args = input.args || [];
    if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== "string" || arg.length > 4096 || arg.includes("\0")))
      throw new Error("参数应为字符串数组");
    Object.assign(rule, { program: file, args });
  } else if (rule.action === "agent") {
    rule.task = String(input.task || "").trim().slice(0, 16000);
    rule.model = String(input.model || "").slice(0, 256);
    rule.worktree = input.worktree === true;
    if (!rule.task || !rule.model) throw new Error("请选择执行模型并输入任务");
  } else if (rule.action !== "notify") throw new Error("请选择动作");
  if (SECRET.test([title, rule.program, rule.task, ...(rule.args || [])].join("\n"))) throw new Error("请勿将密码或令牌写入规则");
  return rule;
}

function executeProgram(rule, event, signal) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PI_EVENT: rule.trigger, PI_TOOL: event.tool || "", PI_KERNEL: event.backend || "" };
    for (const key of Object.keys(env)) if (/^(PI_DESKTOP_|ELECTRON_|NODE_OPTIONS$)/i.test(key)) delete env[key];
    const child = spawn(rule.program, rule.args, { cwd: rule.cwd, env, shell: false, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const collect = chunk => { tail = (tail + chunk).slice(-3000); };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const stop = () => {
      if (!child.pid || child.exitCode != null) return;
      if (process.platform === "win32") {
        const kill = spawn(path.join(process.env.SystemRoot, "System32", "taskkill.exe"),
          ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        kill.on("error", () => child.kill());
      } else {
        try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.once("error", reject);
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(new Error("已取消或执行超时"));
      if (code !== 0) return reject(new Error("退出码 " + code + "\n" + tail));
      resolve(tail.trim());
    });
  });
}

class Automation {
  constructor({ config, projects, workers, report, now = Date.now, execute = executeProgram }) {
    Object.assign(this, { config, projects, workers, report, now, execute });
    this.running = new Map();
    this.bridge = new LocalBridge({
      routes: ["/hook"], limit: 16384, requestTimeout: 65000,
      envKeys: { url: "PI_DESKTOP_HOOK_URL", token: "PI_DESKTOP_HOOK_TOKEN" },
      errorPayload: error => ({ ok: false, error: error.message }),
      handle: async body => {
        if (body.type !== "tool_before") throw new Error("未知的 Hook");
        await this.fire(body.type, { cwd: body.cwd, tool: body.tool, backend: "pi" });
        return { ok: true };
      },
    });
  }

  rules() { return this.config.load().desktopRules || []; }

  async start() {
    if (this.closed || this.timer != null) return;
    await this.bridge.start();
    if (this.closed) return this.bridge.close();
    this.timer = setInterval(() => this.tick(), 15000);
    this.timer.unref?.();
    this.tick();
  }

  tick() {
    const date = new Date(this.now());
    const slot = Math.floor(date.getTime() / 60000);
    for (const rule of this.rules()) {
      if (!rule.enabled || rule.trigger !== "cron" || rule.lastSlot >= slot || this.running.has(rule.id)) continue;
      try {
        if (!parseCron(rule.cron)(date)) continue;
        this.config.update(config => { config.desktopRules.find(item => item.id === rule.id).lastSlot = slot; });
        this.run(rule).catch(() => {});
      } catch (error) { console.warn("Cron", error.message); }
    }
  }

  async run(rule, event = {}) {
    if (this.closed || this.running.has(rule.id)) throw new Error("任务已在运行或应用正在退出");
    if (this.running.size >= 4) throw new Error("同时执行的自动化任务已达到上限");
    const controller = new AbortController();
    this.running.set(rule.id, controller);
    const timer = setTimeout(() => controller.abort(), rule.timeout * 1000);
    const start = this.now();
    let output = "", failure;
    try {
      const validated = normalizeRule(rule, this.projects());
      if (!(await fs.stat(rule.cwd)).isDirectory()) throw new Error("项目目录不可用");
      controller.signal.throwIfAborted();
      if (rule.action === "program") output = await this.execute(validated, event, controller.signal);
      if (rule.action === "agent") {
        const worker = await this.workers.startWorker({ cwd: rule.cwd, task: rule.task, model: rule.model,
          role: rule.trigger === "git_before_commit" ? "@verifier" : "automation", title: rule.title, worktree: rule.worktree });
        let stopping;
        const abort = () => stopping ||= this.workers.abortWorker(worker.id).catch(() => {});
        controller.signal.addEventListener("abort", abort, { once: true });
        if (controller.signal.aborted) abort();
        // Individual interactive waits are capped. Scheduled work may have
        // a longer deadline and is still cancelled by the single timer.
        let result, remaining = validated.timeout;
        do {
          const waitSeconds = Math.min(remaining, MAX_WAIT_SECONDS);
          result = await this.workers.waitForWorkers([worker.id], { waitSeconds, signal: controller.signal });
          remaining -= waitSeconds;
        } while (result.timedOut && remaining > 0 && !controller.signal.aborted);
        if (result.timedOut || controller.signal.aborted) { await abort(); throw new Error("任务超时或取消"); }
        if (result.workers[0]?.status !== "completed") throw new Error(result.workers[0]?.error || "代理任务未完成");
        output = result.workers[0].finalOutput || "";
      }
      return { ok: true };
    } catch (error) {
      failure = error;
      output = error.message;
      throw error;
    } finally {
      clearTimeout(timer);
      this.running.delete(rule.id);
      const result = { id: rule.id, title: rule.title, trigger: rule.trigger, startedAt: start, duration: this.now() - start,
        status: failure ? "失败" : "成功", detail: SECRET.test(output) ? "输出可能包含敏感内容，已隐藏" : String(output).slice(-1200) };
      this.config.update(config => { config.desktopRuleHistory = [result, ...(config.desktopRuleHistory || [])].slice(0, 60); });
      this.report(result, rule.notify || rule.action === "notify");
    }
  }

  async fire(trigger, event) {
    if (this.closed) return;
    for (const rule of this.rules()) {
      if (rule.enabled && rule.trigger === trigger && rule.cwd === event.cwd && (!rule.filter || event.tool === rule.filter))
        await this.run(rule, event);
    }
  }

  onEvent({ cwd, event, backend }) {
    if (!this.rules().some(r => r.enabled && r.cwd === cwd)) return;
    const data = { cwd, backend, tool: event.toolName };
    const emit = type => this.fire(type, data).catch(() => {});
    if (event.type === "agent_end" && !event.willRetry && !event.autoRetryPending) emit("turn_end");
    if (event.type === "tool_execution_start" && backend !== "pi") {
      // Desktop tools call the awaited hook at the service boundary.
      const managed = /^(artifact|draw_diagram|exit_plan_mode|window_debug|memory|database|browser|generate_image|describe_image|ssh_(?:list|exec|transfer)|pi_worker_\w+)$/;
      if (!managed.test(event.toolName)) emit("tool_before");
    }
    if (event.type === "tool_execution_end") {
      emit("tool_after");
      if (event.isError && /test|pytest|vitest|jest|gradle.*check/i.test(event.toolName + " " + (event.args?.command || ""))) emit("test_failed");
    }
  }

  register(ipcMain) {
    ipcMain.handle("automation:request", async (_, request = {}) => {
      try {
        const current = this.rules();
        const existing = current.find(r => r.id === request.id);
        if (request.action === "save") {
          const next = normalizeRule({ ...request.rule, id: existing?.id }, this.projects());
          if (!existing && current.length >= 100) throw new Error("规则数量已达到上限");
          if (existing?.cron === next.cron) next.lastSlot = existing?.lastSlot;
          this.config.update(config => { config.desktopRules = [...current.filter(r => r.id !== next.id), next]; });
        } else if (request.action === "stop") this.running.get(request.id)?.abort();
        else if (request.action === "remove" && existing) {
          this.running.get(request.id)?.abort();
          this.config.update(config => { config.desktopRules = current.filter(r => r.id !== request.id); });
        } else if (request.action === "run" && existing) await this.run(existing);
        else if (request.action !== "list") throw new Error("无效的规则操作");
        return { ok: true, rules: this.rules(), running: [...this.running.keys()],
          history: this.config.load().desktopRuleHistory || [], projects: this.projects() };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }

  shutdown() {
    this.closed = true;
    clearInterval(this.timer);
    for (const job of this.running.values()) job.abort();
    return this.bridge.close();
  }
}

module.exports = { Automation, parseCron, normalizeRule, executeProgram };
