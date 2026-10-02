"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { createZipFromDirectory } = require("./zip-directory");

const MAX_OUTPUT_LENGTH = 256 * 1024;

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function stripTerminalControls(value) {
  return String(value || "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function inspectFrontendProject(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return { eligible: false, reason: "当前 Git 标签没有绑定项目目录" };
  let root;
  try {
    root = fs.realpathSync(cwd.trim());
  } catch {
    return { eligible: false, reason: "项目目录不存在" };
  }
  const packageFile = path.join(root, "package.json");
  if (!fs.existsSync(packageFile)) return { eligible: false, cwd: root, reason: "项目根目录没有 package.json" };
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  } catch (error) {
    return { eligible: false, cwd: root, reason: `package.json 无法读取：${errorText(error)}` };
  }
  const buildScript = packageJson.scripts && packageJson.scripts.build;
  if (typeof buildScript !== "string" || !buildScript.trim()) {
    return { eligible: false, cwd: root, reason: "package.json 没有 build 脚本" };
  }
  return {
    eligible: true,
    cwd: root,
    name: typeof packageJson.name === "string" ? packageJson.name : path.basename(root),
    buildScript,
    packageFile,
    distDirectory: path.join(root, "dist"),
    artifactFile: path.join(root, "dist.zip"),
    commandLabel: "npm run build",
  };
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    cwd: job.cwd,
    projectName: job.projectName,
    command: job.command,
    artifact: job.artifact || null,
    bytes: Number.isFinite(job.bytes) ? job.bytes : null,
    state: job.state,
    phase: job.phase,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    exitCode: Number.isInteger(job.exitCode) ? job.exitCode : null,
    cancelled: !!job.cancelled,
    error: job.error || null,
    output: job.output || "",
  };
}

function defaultNpmRuntime() {
  const { resolveNodeForSpawn, npmCliPath } = require("../../tools/node-runtime");
  const executable = resolveNodeForSpawn();
  const npmCli = executable && npmCliPath(executable);
  if (!executable || !npmCli) throw new Error("找不到 PI Desktop 内置的 Node/npm 运行时");
  return { executable, args: [npmCli, "run", "build"], electronAsNode: false };
}

function defaultKillTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    });
    killer.on("error", () => {});
    killer.unref?.();
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* process already exited */ }
}

async function replaceArtifact(tempFile, artifactFile) {
  const backupFile = `${artifactFile}.${crypto.randomBytes(6).toString("hex")}.bak`;
  let backedUp = false;
  try {
    const current = await fsp.stat(artifactFile).catch((error) => {
      if (error && error.code === "ENOENT") return null;
      throw error;
    });
    if (current && !current.isFile()) throw new Error("dist.zip 已存在但不是文件");
    if (current) {
      await fsp.rename(artifactFile, backupFile);
      backedUp = true;
    }
    await fsp.rename(tempFile, artifactFile);
    if (backedUp) await fsp.rm(backupFile, { force: true });
  } catch (error) {
    if (backedUp) {
      await fsp.rm(artifactFile, { force: true }).catch(() => {});
      await fsp.rename(backupFile, artifactFile).catch(() => {});
    }
    throw error;
  }
}

class FrontendPackager {
  constructor(options = {}) {
    this.spawn = options.spawn || spawn;
    this.npmRuntime = options.npmRuntime || defaultNpmRuntime;
    this.zipDirectory = options.zipDirectory || createZipFromDirectory;
    this.killTree = options.killTree || defaultKillTree;
    this.sendToRenderer = options.sendToRenderer || (() => {});
    this.now = options.now || Date.now;
    this.active = null;
    this.last = null;
  }

  status(cwd) {
    return {
      ...inspectFrontendProject(cwd),
      active: publicJob(this.active),
      last: publicJob(this.last),
    };
  }

  appendOutput(job, value, stream = "stdout") {
    if (!job || job.finished) return;
    const chunk = stripTerminalControls(value);
    if (!chunk) return;
    job.output = (job.output + chunk).slice(-MAX_OUTPUT_LENGTH);
    this.sendToRenderer("git:frontendPackEvent", {
      type: "output",
      id: job.id,
      cwd: job.cwd,
      chunk,
      stream,
      phase: job.phase,
    });
  }

  finish(job, state, error) {
    if (!job || job.finished) return;
    job.finished = true;
    job.finishedAt = this.now();
    if (job.cancelRequested || state === "cancelled") {
      job.state = "cancelled";
      job.cancelled = true;
      job.error = "打包已取消";
    } else if (state === "failed" || error) {
      job.state = "failed";
      job.error = errorText(error || "打包失败");
    } else {
      job.state = "succeeded";
      job.phase = "completed";
    }
    this.last = job;
    if (this.active === job) this.active = null;
    this.sendToRenderer("git:frontendPackEvent", { type: "finished", job: publicJob(job) });
  }

  async packageDist(job, project) {
    if (job.cancelRequested) return this.finish(job, "cancelled");
    job.phase = "packaging";
    this.appendOutput(job, "\n[PI Desktop] 构建完成，正在压缩 dist...\n", "system");
    const tempFile = path.join(project.cwd, `.dist-${job.id}.zip`);
    try {
      await fsp.rm(tempFile, { force: true });
      const stat = await fsp.stat(project.distDirectory);
      if (!stat.isDirectory()) throw new Error("构建完成，但 dist 不是目录");
      const result = await this.zipDirectory(project.distDirectory, tempFile, { signal: job.abortController.signal });
      if (job.cancelRequested) throw job.abortController.signal.reason || new Error("打包已取消");
      job.bytes = result && Number.isFinite(result.bytes) ? result.bytes : (await fsp.stat(tempFile)).size;
      await replaceArtifact(tempFile, project.artifactFile);
      job.artifact = project.artifactFile;
      this.appendOutput(job, `[PI Desktop] 已生成 dist.zip（${job.bytes} bytes），旧文件已覆盖。\n`, "system");
      this.finish(job, "succeeded");
    } catch (error) {
      await fsp.rm(tempFile, { force: true }).catch(() => {});
      this.finish(job, job.cancelRequested ? "cancelled" : "failed", error);
    }
  }

  async start(cwd) {
    const project = inspectFrontendProject(cwd);
    if (!project.eligible) throw new Error(project.reason);
    if (this.active && !this.active.finished) {
      if (this.active.cwd !== project.cwd) throw new Error(`项目 ${this.active.projectName} 正在打包，请等待其完成`);
      return { started: false, job: publicJob(this.active) };
    }
    const runtime = this.npmRuntime();
    if (!runtime || !runtime.executable || !Array.isArray(runtime.args)) {
      throw new Error("Node/npm 运行时配置无效");
    }
    const job = {
      id: crypto.randomBytes(10).toString("hex"),
      cwd: project.cwd,
      projectName: project.name,
      command: project.commandLabel,
      artifact: null,
      bytes: null,
      state: "running",
      phase: "building",
      startedAt: this.now(),
      finishedAt: null,
      exitCode: null,
      cancelled: false,
      cancelRequested: false,
      error: null,
      output: `[PI Desktop] 执行 ${project.commandLabel}\n`,
      child: null,
      abortController: new AbortController(),
      finished: false,
    };
    this.active = job;

    const environment = { ...process.env, ...(runtime.env || {}) };
    if (runtime.electronAsNode) environment.ELECTRON_RUN_AS_NODE = "1";
    else delete environment.ELECTRON_RUN_AS_NODE;
    let child;
    try {
      child = this.spawn(runtime.executable, runtime.args, {
        cwd: project.cwd,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      job.child = child;
    } catch (error) {
      this.finish(job, "failed", error);
      throw error;
    }

    this.sendToRenderer("git:frontendPackEvent", { type: "started", job: publicJob(job) });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk) => this.appendOutput(job, stdoutDecoder.write(chunk), "stdout"));
    child.stderr?.on("data", (chunk) => this.appendOutput(job, stderrDecoder.write(chunk), "stderr"));
    child.once("error", (error) => this.finish(job, "failed", error));
    child.once("close", (code) => {
      this.appendOutput(job, stdoutDecoder.end(), "stdout");
      this.appendOutput(job, stderrDecoder.end(), "stderr");
      job.child = null;
      job.exitCode = Number.isInteger(code) ? code : null;
      if (job.finished) return;
      if (job.cancelRequested) return this.finish(job, "cancelled");
      if (code !== 0) return this.finish(job, "failed", `${project.commandLabel} 退出码 ${code}`);
      this.packageDist(job, project);
    });
    return { started: true, job: publicJob(job) };
  }

  cancel(id) {
    const job = this.active;
    if (!job || job.finished || (id && id !== job.id)) return { cancelled: false, job: publicJob(job || this.last) };
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.phase = "cancelling";
      job.abortController.abort(new Error("打包已取消"));
      if (job.child) this.killTree(job.child);
      this.sendToRenderer("git:frontendPackEvent", { type: "cancelling", job: publicJob(job) });
    }
    return { cancelled: true, job: publicJob(job) };
  }

  shutdown() {
    if (this.active && !this.active.finished) this.cancel(this.active.id);
  }
}

module.exports = {
  FrontendPackager,
  inspectFrontendProject,
  publicJob,
  replaceArtifact,
  stripTerminalControls,
  errorText,
  defaultKillTree,
};
