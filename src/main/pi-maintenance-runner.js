"use strict";

const path = require("path");
const { spawn } = require("child_process");

const RESULT_PREFIX = "__PI_DESKTOP_MAINTENANCE_RESULT__";
const DEFAULT_TIMEOUT_MS = 8 * 60 * 1000;
const OUTPUT_LIMIT = 64 * 1024;

function appendTail(current, chunk) {
  const next = current + chunk.toString("utf8");
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

function parseWorkerResult(stdout) {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((entry) => entry.startsWith(RESULT_PREFIX));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(RESULT_PREFIX.length));
  } catch {
    return null;
  }
}

class PiMaintenanceRunner {
  constructor({
    appRoot,
    resolveNode,
    spawnFn = spawn,
    env = process.env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    workerPath = path.join(appRoot, "tools", "pi-runtime-worker.js"),
  }) {
    this.appRoot = appRoot;
    this.resolveNode = resolveNode;
    this.spawnFn = spawnFn;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.workerPath = workerPath;
    this.installQueue = Promise.resolve();
    this.children = new Set();
  }

  latestVersion() {
    return this.run("latest-version");
  }

  install({ beforeStart } = {}) {
    return this.enqueueInstall("install", beforeStart);
  }

  ensureAndUpdate() {
    return this.enqueueInstall("ensure-and-update");
  }

  prepareStartup() {
    return this.enqueueInstall("prepare-startup");
  }

  enqueueInstall(operation, beforeStart) {
    const task = this.installQueue.catch(() => {}).then(() => {
      if (typeof beforeStart === "function") beforeStart();
      return this.run(operation);
    });
    this.installQueue = task;
    return task;
  }

  run(operation) {
    const executable = this.resolveNode(operation);
    if (!executable) return Promise.reject(new Error("未找到可用于 Pi 维护的内置 Node 运行时"));
    const env = { ...this.env };
    if (process.versions.electron && executable === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
    else delete env.ELECTRON_RUN_AS_NODE;

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = this.spawnFn(executable, [this.workerPath, operation], {
        cwd: this.appRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.children.add(child);

      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(new Error(`Pi 维护超时（${Math.round(this.timeoutMs / 1000)} 秒）`));
      }, this.timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      child.stdout.on("data", (chunk) => {
        stdout = appendTail(stdout, chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr = appendTail(stderr, chunk);
      });
      child.on("error", (error) => finish(error));
      child.on("close", (code, signal) => {
        const message = parseWorkerResult(stdout);
        if (message && message.ok) return finish(null, message.result);
        const detail = message && message.error ? message.error : stderr.trim() || stdout.trim();
        finish(new Error(detail || `Pi 维护进程异常退出（code=${code}, signal=${signal || "none"}）`));
      });
    });
  }

  shutdown() {
    for (const child of this.children) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.children.clear();
  }
}

module.exports = { DEFAULT_TIMEOUT_MS, PiMaintenanceRunner, RESULT_PREFIX, parseWorkerResult };
