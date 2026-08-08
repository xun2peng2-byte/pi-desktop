"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const PRODUCT_NAME = "pi-desktop";
const PUBLIC_BASE_URL = "http://154.217.241.240";
const RELEASE_TARGET = Object.freeze({ host: "154.217.241.240", port: 22, username: "root" });
const MAX_NOTES_LENGTH = 4000;
const MAX_OUTPUT_LENGTH = 256 * 1024;
const PUBLIC_VERSION_TTL_MS = 15000;

function currentPlatformRelease(release) {
  const key = `${process.platform}-${process.arch}`;
  if (release && release.platforms && release.platforms[key]) return release.platforms[key];
  if (key === "win32-x64" && release && release.schemaVersion === 1) return release;
  return null;
}

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function semverTuple(value) {
  if (!/^\d+\.\d+\.\d+$/.test(String(value || ""))) throw new Error(`版本号必须是 x.y.z 格式：${value || "空"}`);
  return String(value).split(".").map(Number);
}

function compareVersions(left, right) {
  const a = semverTuple(left);
  const b = semverTuple(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function nextPatch(version) {
  const tuple = semverTuple(version);
  return `${tuple[0]}.${tuple[1]}.${tuple[2] + 1}`;
}

function matchingReleaseTarget(connection) {
  return Boolean(
    connection &&
    connection.host === RELEASE_TARGET.host &&
    Number(connection.port) === RELEASE_TARGET.port &&
    connection.username === RELEASE_TARGET.username
  );
}

function inspectProject(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return { eligible: false, reason: "当前 Git 标签没有绑定项目目录" };
  let root;
  try {
    root = fs.realpathSync(cwd.trim());
  } catch {
    return { eligible: false, reason: "项目目录不存在" };
  }
  const packageFile = path.join(root, "package.json");
  const scriptFile = path.join(root, "tools", "publish-site.js");
  if (!fs.existsSync(packageFile) || !fs.existsSync(scriptFile)) {
    return { eligible: false, cwd: root, reason: "当前仓库没有 PI Desktop 发布脚本" };
  }
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  } catch (error) {
    return { eligible: false, cwd: root, reason: `package.json 无法读取：${errorText(error)}` };
  }
  if (packageJson.name !== PRODUCT_NAME) {
    return { eligible: false, cwd: root, reason: "当前仓库不是 PI Desktop" };
  }
  try {
    semverTuple(packageJson.version);
  } catch (error) {
    return { eligible: false, cwd: root, reason: errorText(error) };
  }
  return {
    eligible: true,
    cwd: root,
    localVersion: packageJson.version,
    packageFile,
    scriptFile,
  };
}

function requestJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;
    const request = client.get(parsed, { timeout: timeoutMs }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          response.destroy(new Error("版本响应过大"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          reject(new Error(`版本服务返回 HTTP ${response.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(new Error(`版本响应无法解析：${errorText(error)}`));
        }
      });
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("版本服务连接超时")));
    request.on("error", reject);
  });
}

function atomicWritePackageVersion(file, version) {
  const packageJson = JSON.parse(fs.readFileSync(file, "utf8"));
  if (packageJson.name !== PRODUCT_NAME) throw new Error("发布过程中 package.json 产品标识发生变化");
  semverTuple(version);
  packageJson.version = version;
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(packageJson, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function stripTerminalControls(value) {
  return String(value || "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function phaseForOutput(output, current = "starting") {
  const text = String(output || "");
  if (/Running unit tests|TAP version/i.test(text)) return "testing";
  if (/Building portable|打包 Electron|生成增量更新包/i.test(text)) return "building";
  if (/Inno Setup installer|Successful compile|安装程序/i.test(text)) return "installer";
  if (/Creating the deployment archive|Creating deployment archive/i.test(text)) return "packaging";
  if (/Opening resumable SSH upload|Uploading \d|Reconnecting with the SSH key/i.test(text)) return "uploading";
  if (/Candidate validated|site-deploy|DEPLOY_OK/i.test(text)) return "deploying";
  if (/Public verification|Public release/i.test(text)) return "verifying";
  return current;
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    cwd: job.cwd,
    version: job.version,
    notes: job.notes,
    connection: job.connection,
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

function defaultNodeRuntime() {
  const { resolveNodeForSpawn } = require("../../tools/node-runtime");
  const executable = resolveNodeForSpawn();
  if (executable) return { executable, electronAsNode: false };
  return { executable: process.execPath, electronAsNode: true };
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

class SitePublisher {
  constructor(options = {}) {
    this.spawn = options.spawn || spawn;
    this.nodeRuntime = options.nodeRuntime || defaultNodeRuntime;
    this.killTree = options.killTree || defaultKillTree;
    this.listConnections = options.listConnections || (() => []);
    this.resolveConnection = options.resolveConnection || (() => null);
    this.knownHostsFile = options.knownHostsFile || (() => "");
    this.sshRuntime = options.sshRuntime || (() => null);
    this.sendToRenderer = options.sendToRenderer || (() => {});
    this.baseUrl = String(options.baseUrl || PUBLIC_BASE_URL).replace(/\/$/, "");
    this.fetchPublicVersion = options.fetchPublicVersion || (async () => {
      const release = await requestJson(`${this.baseUrl}/api/v1/release`);
      const platform = currentPlatformRelease(release);
      const version = platform ? platform.version : "0.0.0";
      semverTuple(version);
      return version;
    });
    this.now = options.now || Date.now;
    this.active = null;
    this.last = null;
    this.publicVersionCache = null;
  }

  matchingConnections() {
    return this.listConnections().filter((connection) =>
      matchingReleaseTarget(connection) && connection.authType === "key").map((connection) => ({
      id: connection.id,
      name: connection.name,
      host: connection.host,
      port: connection.port,
      username: connection.username,
      authType: "key",
      hasPassword: false,
      hasCredential: true,
    }));
  }

  async currentPublicVersion(force = false) {
    const cached = this.publicVersionCache;
    if (!force && cached && this.now() - cached.at < PUBLIC_VERSION_TTL_MS) return cached.version;
    const version = await this.fetchPublicVersion();
    semverTuple(version);
    this.publicVersionCache = { version, at: this.now() };
    return version;
  }

  async status(cwd) {
    const project = inspectProject(cwd);
    if (!project.eligible) return { ...project, target: RELEASE_TARGET, active: publicJob(this.active), last: publicJob(this.last) };
    let publicVersion = null;
    let publicError = null;
    try {
      publicVersion = await this.currentPublicVersion();
    } catch (error) {
      publicError = errorText(error);
    }
    let suggestedVersion = project.localVersion;
    if (publicVersion && compareVersions(project.localVersion, publicVersion) <= 0) suggestedVersion = nextPatch(publicVersion);
    return {
      eligible: true,
      cwd: project.cwd,
      localVersion: project.localVersion,
      publicVersion,
      publicError,
      suggestedVersion,
      target: RELEASE_TARGET,
      connections: this.matchingConnections(),
      active: publicJob(this.active),
      last: publicJob(this.last),
    };
  }

  sanitizeOutput(value, secrets) {
    let text = stripTerminalControls(value);
    for (const secret of secrets) {
      if (secret) text = text.split(secret).join("[已隐藏]");
    }
    return text;
  }

  appendOutput(job, chunk, stream) {
    if (!job || job.finished) return;
    const output = this.sanitizeOutput(chunk, job.secrets);
    if (!output) return;
    job.output = (job.output + output).slice(-MAX_OUTPUT_LENGTH);
    job.phase = phaseForOutput(output, job.phase);
    this.sendToRenderer("git:sitePublishEvent", {
      type: "output",
      id: job.id,
      cwd: job.cwd,
      chunk: output,
      stream,
      phase: job.phase,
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
      job.error = error ? errorText(error) : `发布脚本退出码 ${code}`;
    } else {
      job.state = "succeeded";
      job.phase = "completed";
    }
    job.secrets.length = 0;
    this.last = job;
    if (this.active === job) this.active = null;
    this.sendToRenderer("git:sitePublishEvent", { type: "finished", job: publicJob(job) });
  }

  async start(cwd, payload = {}) {
    const project = inspectProject(cwd);
    if (!project.eligible) throw new Error(project.reason);
    if (this.active && !this.active.finished) {
      if (this.active.cwd !== project.cwd) throw new Error("另一个 PI Desktop 仓库正在发布");
      return { started: false, job: publicJob(this.active) };
    }

    const version = String(payload.version || "").trim();
    const notes = String(payload.notes || "").trim();
    semverTuple(version);
    if (!notes) throw new Error("请填写更新说明");
    if (notes.length > MAX_NOTES_LENGTH) throw new Error(`更新说明不能超过 ${MAX_NOTES_LENGTH} 个字符`);
    if (compareVersions(version, project.localVersion) < 0) throw new Error(`发布版本不能低于本地版本 ${project.localVersion}`);

    const publicVersion = await this.currentPublicVersion(true);
    if (compareVersions(version, publicVersion) <= 0) throw new Error(`发布版本 ${version} 必须高于线上版本 ${publicVersion}`);

    const connection = this.resolveConnection(String(payload.connectionId || ""));
    if (!connection) throw new Error("请选择已保存的核云 SSH 连接");
    if (!matchingReleaseTarget(connection)) throw new Error("所选 SSH 连接不是 PI Desktop 核云发布目标");
    const keyAuth = connection.authType === "key";
    if (!keyAuth) throw new Error("官网发布仅允许 SSH 私钥或 SSH Agent 认证，请先把核云连接切换为密钥认证");
    if (connection.keyPath && !fs.existsSync(connection.keyPath)) throw new Error(`所选 SSH 私钥不存在：${connection.keyPath}`);

    if (version !== project.localVersion) atomicWritePackageVersion(project.packageFile, version);
    const runtime = this.nodeRuntime();
    if (!runtime || !runtime.executable) throw new Error("找不到可运行发布脚本的内置 Node");
    const environment = {
      ...process.env,
      PI_SITE_BASE_URL: this.baseUrl,
      PI_SITE_SSH_HOST: connection.host,
      PI_SITE_SSH_PORT: String(connection.port),
      PI_SITE_SSH_USER: connection.username,
      PI_SITE_KNOWN_HOSTS: this.knownHostsFile(),
    };
    delete environment.PI_SITE_SSH_PASSWORD;
    delete environment.PI_SITE_SSH_KEY;
    delete environment.PI_SITE_SSH_KEY_PASSPHRASE;
    delete environment.PI_SITE_SSH_AUTH;
    environment.PI_SITE_SSH_AUTH = "key";
    if (connection.keyPath) environment.PI_SITE_SSH_KEY = connection.keyPath;
    if (connection.passphrase) environment.PI_SITE_SSH_KEY_PASSPHRASE = connection.passphrase;
    const sshRuntime = this.sshRuntime();
    if (sshRuntime && sshRuntime.available && sshRuntime.sshpassPath && sshRuntime.sshPath) {
      environment.PI_SITE_SSHPASS_PATH = sshRuntime.sshpassPath;
      environment.PI_SITE_SSH_PATH = sshRuntime.sshPath;
    }
    if (runtime.electronAsNode) environment.ELECTRON_RUN_AS_NODE = "1";
    else delete environment.ELECTRON_RUN_AS_NODE;
    const job = {
      id: crypto.randomBytes(10).toString("hex"),
      cwd: project.cwd,
      version,
      notes,
      connection: { id: connection.id, name: connection.name },
      state: "running",
      phase: "starting",
      startedAt: this.now(),
      finishedAt: null,
      exitCode: null,
      cancelled: false,
      cancelRequested: false,
      error: null,
      output: "",
      secrets: [connection.passphrase].filter(Boolean),
      child: null,
      finished: false,
    };
    this.active = job;

    let child;
    try {
      child = this.spawn(runtime.executable, [project.scriptFile, `--notes=${notes}`], {
        cwd: project.cwd,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      job.child = child;
    } catch (error) {
      this.finish(job, null, error);
      throw error;
    }

    this.sendToRenderer("git:sitePublishEvent", { type: "started", job: publicJob(job) });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk) => this.appendOutput(job, stdoutDecoder.write(chunk), "stdout"));
    child.stderr?.on("data", (chunk) => this.appendOutput(job, stderrDecoder.write(chunk), "stderr"));
    child.once("error", (error) => this.finish(job, null, error));
    child.once("close", (code) => {
      this.appendOutput(job, stdoutDecoder.end(), "stdout");
      this.appendOutput(job, stderrDecoder.end(), "stderr");
      this.finish(job, code, null);
    });
    return { started: true, job: publicJob(job) };
  }

  cancel(id) {
    const job = this.active;
    if (!job || job.finished || (id && job.id !== id)) return { cancelled: false, job: publicJob(job || this.last) };
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.phase = "cancelling";
      this.sendToRenderer("git:sitePublishEvent", { type: "cancelling", job: publicJob(job) });
      this.killTree(job.child);
    }
    return { cancelled: true, job: publicJob(job) };
  }

  shutdown() {
    if (this.active && !this.active.finished) this.cancel(this.active.id);
  }
}

module.exports = {
  MAX_NOTES_LENGTH,
  PUBLIC_BASE_URL,
  RELEASE_TARGET,
  SitePublisher,
  atomicWritePackageVersion,
  compareVersions,
  inspectProject,
  matchingReleaseTarget,
  nextPatch,
  phaseForOutput,
  publicJob,
  stripTerminalControls,
};
