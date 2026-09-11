"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { inspectFrontendProject, stripTerminalControls } = require("./frontend-packager");
const { buildSftpInvocation } = require("./ssh-core");

const MAX_OUTPUT_LENGTH = 256 * 1024;

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function validateRemotePath(value) {
  const remotePath = String(value || "").trim();
  if (!remotePath) throw new Error("请填写远端文件路径");
  if (remotePath.length > 2048) throw new Error("远端文件路径过长");
  if (/[\0\r\n]/.test(remotePath)) throw new Error("远端文件路径不能包含换行或空字符");
  if (remotePath.endsWith("/")) throw new Error("远端路径必须包含文件名");
  return remotePath;
}

function sftpQuote(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("SFTP 路径包含无效字符");
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function uploadBatch(localFile, remoteFile, jobId) {
  const local = process.platform === "win32" ? localFile.replace(/\\/g, "/") : localFile;
  const temporary = `${remoteFile}.part-${jobId}`;
  // 末尾 exit：带口令的私钥不带 -b，sftp 交互模式传完后会一直等输入（见 ssh-transfer.js）。
  return {
    temporary,
    commands: `put ${sftpQuote(local)} ${sftpQuote(temporary)}\nrename ${sftpQuote(temporary)} ${sftpQuote(remoteFile)}\nexit\n`,
  };
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    cwd: job.cwd,
    projectName: job.projectName,
    connection: job.connection,
    remotePath: job.remotePath,
    bytes: job.bytes,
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

function defaultKillTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, shell: false,
    });
    killer.on("error", () => {});
    killer.unref?.();
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* process already exited */ }
}

class FrontendPublisher {
  constructor(options = {}) {
    this.spawn = options.spawn || spawn;
    this.killTree = options.killTree || defaultKillTree;
    this.listConnections = options.listConnections || (() => []);
    this.resolveConnection = options.resolveConnection || (() => null);
    this.knownHostsFile = options.knownHostsFile || (() => "");
    this.sshRuntime = options.sshRuntime || (() => null);
    this.loadConfig = options.loadConfig || (() => null);
    this.saveConfig = options.saveConfig || (() => {});
    this.sendToRenderer = options.sendToRenderer || (() => {});
    this.now = options.now || Date.now;
    this.active = null;
    this.last = null;
  }

  status(cwd) {
    const project = inspectFrontendProject(cwd);
    const connections = this.listConnections();
    const raw = project.cwd && this.loadConfig(project.cwd);
    const configuration = raw && typeof raw === "object"
      ? { connectionId: String(raw.connectionId || ""), remotePath: String(raw.remotePath || "") }
      : { connectionId: "", remotePath: "" };
    let artifactBytes = null;
    if (project.eligible) {
      try {
        const stat = fs.statSync(project.artifactFile);
        if (stat.isFile()) artifactBytes = stat.size;
      } catch { /* dist.zip has not been built yet */ }
    }
    const runtime = this.sshRuntime() || {};
    return {
      ...project,
      artifactReady: artifactBytes !== null,
      artifactBytes,
      configuration,
      connections,
      sftpReady: !!(runtime.sftpAvailable && runtime.sftpPath),
      sftpError: runtime.sftpAvailable && runtime.sftpPath ? null : "包内 SFTP 运行时不可用",
      active: publicJob(this.active),
      last: publicJob(this.last),
    };
  }

  appendOutput(job, value, stream = "stdout") {
    if (!job || job.finished) return;
    let chunk = stripTerminalControls(value);
    for (const secret of job.secrets) if (secret) chunk = chunk.split(secret).join("[已隐藏]");
    if (!chunk) return;
    job.output = (job.output + chunk).slice(-MAX_OUTPUT_LENGTH);
    this.sendToRenderer("git:frontendPublishEvent", {
      type: "output", id: job.id, cwd: job.cwd, chunk, stream, phase: job.phase,
    });
  }

  finish(job, code, error) {
    if (!job || job.finished) return;
    job.finished = true;
    job.finishedAt = this.now();
    job.exitCode = Number.isInteger(code) ? code : null;
    if (job.cancelRequested) {
      job.state = "cancelled";
      job.cancelled = true;
      job.error = "发布已取消";
    } else if (error || code !== 0) {
      job.state = "failed";
      job.error = error ? errorText(error) : `SFTP 进程退出码 ${code}`;
    } else {
      job.state = "succeeded";
      job.phase = "completed";
    }
    job.secrets.length = 0;
    this.last = job;
    if (this.active === job) this.active = null;
    this.sendToRenderer("git:frontendPublishEvent", { type: "finished", job: publicJob(job) });
  }

  async start(cwd, payload = {}) {
    const project = inspectFrontendProject(cwd);
    if (!project.eligible) throw new Error(project.reason);
    if (this.active && !this.active.finished) {
      if (this.active.cwd !== project.cwd) throw new Error(`${this.active.projectName} 正在发布，请等待其完成`);
      return { started: false, job: publicJob(this.active) };
    }
    const stat = await fs.promises.stat(project.artifactFile).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error("请先打包生成 dist.zip");
    const connectionId = String(payload.connectionId || "").trim();
    const connection = this.resolveConnection(connectionId);
    if (!connection) throw new Error("请选择已保存的 SSH 连接");
    const remotePath = validateRemotePath(payload.remotePath);
    const runtime = this.sshRuntime() || {};
    if (!runtime.sftpAvailable || !runtime.sftpPath) throw new Error("包内 SFTP 运行时不可用");
    const id = crypto.randomBytes(10).toString("hex");
    const batch = uploadBatch(project.artifactFile, remotePath, id);
    const invocation = buildSftpInvocation(runtime, connection, { knownHostsPath: this.knownHostsFile() });
    const job = {
      id,
      cwd: project.cwd,
      projectName: project.name,
      connection: { id: connection.id, name: connection.name },
      remotePath,
      bytes: stat.size,
      state: "running",
      phase: "uploading",
      startedAt: this.now(),
      finishedAt: null,
      exitCode: null,
      cancelled: false,
      cancelRequested: false,
      error: null,
      output: `[PI Desktop] 通过 SFTP 上传 dist.zip 到 ${connection.name}:${remotePath}\n`,
      secrets: [connection.password, connection.passphrase].filter(Boolean),
      child: null,
      finished: false,
    };
    this.active = job;
    this.saveConfig(project.cwd, { connectionId: connection.id, remotePath });

    let child;
    try {
      child = this.spawn(invocation.command, invocation.args, {
        cwd: project.cwd,
        env: { ...process.env, ...invocation.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      job.child = child;
    } catch (error) {
      this.finish(job, null, error);
      throw error;
    }
    this.sendToRenderer("git:frontendPublishEvent", { type: "started", job: publicJob(job) });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    // Windows 版 sshpass 不会自己退出，sftp 结束时由包层的完成标记回传退出码（见 ssh-core.js）。
    const markerPattern = invocation.marker
      ? new RegExp(`${String(invocation.marker).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)`)
      : null;
    const settleFromMarker = () => {
      if (!markerPattern || job.finished) return false;
      const match = markerPattern.exec(job.output);
      if (!match) return false;
      this.killTree(child);
      this.finish(job, Number(match[1]), null);
      return true;
    };
    child.stdout?.on("data", (chunk) => {
      this.appendOutput(job, stdoutDecoder.write(chunk), "stdout");
      settleFromMarker();
    });
    child.stderr?.on("data", (chunk) => {
      this.appendOutput(job, stderrDecoder.write(chunk), "stderr");
      settleFromMarker();
    });
    child.stdin?.on("error", () => {});
    child.once("error", (error) => this.finish(job, null, error));
    child.once("close", (code) => {
      this.appendOutput(job, stdoutDecoder.end(), "stdout");
      this.appendOutput(job, stderrDecoder.end(), "stderr");
      if (code === 0 && !job.cancelRequested) this.appendOutput(job, `[PI Desktop] 已发布 ${stat.size} bytes。\n`, "system");
      this.finish(job, code, null);
    });
    child.stdin.end(batch.commands);
    return { started: true, job: publicJob(job) };
  }

  cancel(id) {
    const job = this.active;
    if (!job || job.finished || (id && id !== job.id)) return { cancelled: false, job: publicJob(job || this.last) };
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.phase = "cancelling";
      this.sendToRenderer("git:frontendPublishEvent", { type: "cancelling", job: publicJob(job) });
      this.killTree(job.child);
    }
    return { cancelled: true, job: publicJob(job) };
  }

  shutdown() {
    if (this.active && !this.active.finished) this.cancel(this.active.id);
  }
}

module.exports = { FrontendPublisher, publicJob, sftpQuote, uploadBatch, validateRemotePath };
