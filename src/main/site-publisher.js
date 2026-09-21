"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const PRODUCT_NAME = "pi-desktop";
const PUBLIC_BASE_URL = "http://175.16.7.116:10987";
const RELEASE_TARGET = Object.freeze({ host: "175.16.7.116", port: 1022, username: "ubuntu" });
const RELEASE_REMOTE_ROOT = "/opt/1panel/www/sites/175.16.7.116/index";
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

function normalizeBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("请填写发布网站地址");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("发布网站地址无效");
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("发布网站地址仅支持 HTTP 或 HTTPS");
  if (url.username || url.password) throw new Error("发布网站地址不能包含用户名或密码");
  if (url.search || url.hash) throw new Error("发布网站地址不能包含查询参数或锚点");
  return url.toString().replace(/\/$/, "");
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
  const releaseNotesFile = path.join(root, "release-notes.js");
  const scriptFile = path.join(root, "tools", "publish-site.js");
  if (!fs.existsSync(packageFile) || !fs.existsSync(releaseNotesFile) || !fs.existsSync(scriptFile)) {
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
    releaseNotesFile,
    scriptFile,
  };
}

async function requestJson(url, timeoutMs = 8000) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error && error.name === "TimeoutError") throw new Error("版本服务连接超时");
    throw error;
  }
  if (response.status !== 200) throw new Error(`版本服务返回 HTTP ${response.status}`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error("版本响应过大");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new Error(`版本响应无法解析：${errorText(error)}`);
  }
}

function releaseNoteEntry(version, date, notes, eol) {
  const highlights = String(notes || "")
    .split(/\r?\n|[；;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const title = (highlights[0] || `PI Desktop v${version} 更新`).replace(/[。；;]+$/, "");
  return [
    "    {",
    `      version: ${JSON.stringify(version)},`,
    `      date: ${JSON.stringify(date)},`,
    `      title: ${JSON.stringify(title)},`,
    "      highlights: [",
    ...highlights.map((item) => `        ${JSON.stringify(item)},`),
    "      ],",
    "    },",
  ].join(eol) + eol;
}

function atomicWriteText(file, content) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, content, "utf8");
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function atomicWriteReleaseMetadata(packageFile, releaseNotesFile, version, notes, date) {
  const packageOriginal = fs.readFileSync(packageFile, "utf8");
  const releaseNotesOriginal = fs.readFileSync(releaseNotesFile, "utf8");
  const packageJson = JSON.parse(packageOriginal);
  if (packageJson.name !== PRODUCT_NAME) throw new Error("发布过程中 package.json 产品标识发生变化");
  semverTuple(version);
  packageJson.version = version;
  const packageNext = JSON.stringify(packageJson, null, 2) + "\n";
  const eol = releaseNotesOriginal.includes("\r\n") ? "\r\n" : "\n";
  const marker = `  const releases = [${eol}`;
  let releaseNotesNext = releaseNotesOriginal;
  if (!releaseNotesOriginal.includes(`version: ${JSON.stringify(version)}`)) {
    if (!releaseNotesOriginal.includes(marker)) throw new Error("release-notes.js 缺少 releases 清单");
    releaseNotesNext = releaseNotesOriginal.replace(marker, marker + releaseNoteEntry(version, date, notes, eol));
  }
  const writes = [
    [releaseNotesFile, releaseNotesOriginal, releaseNotesNext],
    [packageFile, packageOriginal, packageNext],
  ].filter(([, before, after]) => before !== after);
  const completed = [];
  try {
    for (const [file, before, after] of writes) {
      atomicWriteText(file, after);
      completed.push([file, before]);
    }
  } catch (error) {
    for (const [file, before] of completed.reverse()) {
      try { atomicWriteText(file, before); } catch { /* keep the original failure */ }
    }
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
  if (/Building (?:portable|the update package)|打包 Electron|生成增量更新包/i.test(text)) return "building";
  if (/Inno Setup installer|Successful compile|安装程序/i.test(text)) return "installer";
  if (/Creating the deployment archive|Creating deployment archive/i.test(text)) return "packaging";
  if (/Opening resumable SSH upload|Uploading \d|via SFTP|Reconnecting with the SSH key/i.test(text)) return "uploading";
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
    this.loadPublishConfig = options.loadPublishConfig || (() => null);
    this.savePublishConfig = options.savePublishConfig || (() => {});
    this.fetchPublicVersion = options.fetchPublicVersion || (async (baseUrl) => {
      const release = await requestJson(`${baseUrl}/api/v1/release`);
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

  publishConnections() {
    return this.listConnections().filter((connection) => connection && connection.authType === "key").map((connection) => ({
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

  readConfiguration() {
    const connections = this.publishConnections();
    const raw = this.loadPublishConfig();
    const selected = connections.find(matchingReleaseTarget) || null;
    const configuration = { baseUrl: PUBLIC_BASE_URL, connectionId: selected ? selected.id : "" };
    if (selected && (!raw || raw.baseUrl !== configuration.baseUrl || raw.connectionId !== configuration.connectionId)) {
      this.savePublishConfig(configuration);
    }
    const configError = selected ? null : "未找到体检中心服务器的密钥 SSH 连接，请先在 SSH 管理中添加";
    return {
      configured: Boolean(selected),
      configError,
      configuration,
      connections,
      target: selected ? {
        host: selected.host,
        port: selected.port,
        username: selected.username,
      } : null,
    };
  }

  async configure(cwd) {
    const project = inspectProject(cwd);
    if (!project.eligible) throw new Error(project.reason);
    if (this.active && !this.active.finished) throw new Error("发布进行中，不能修改发布配置");
    const connection = this.publishConnections().find(matchingReleaseTarget);
    if (!connection) throw new Error("未找到体检中心服务器的密钥 SSH 连接，请先在 SSH 管理中添加");
    this.savePublishConfig({ baseUrl: PUBLIC_BASE_URL, connectionId: connection.id });
    this.publicVersionCache = null;
    return this.status(project.cwd, true);
  }

  async currentPublicVersion(baseUrl, force = false) {
    const cached = this.publicVersionCache;
    if (!force && cached && cached.baseUrl === baseUrl && this.now() - cached.at < PUBLIC_VERSION_TTL_MS) return cached.version;
    const version = await this.fetchPublicVersion(baseUrl);
    semverTuple(version);
    this.publicVersionCache = { baseUrl, version, at: this.now() };
    return version;
  }

  async status(cwd, forcePublicVersion = false) {
    const project = inspectProject(cwd);
    const publish = this.readConfiguration();
    if (!project.eligible) return { ...project, ...publish, active: publicJob(this.active), last: publicJob(this.last) };
    let publicVersion = null;
    let publicError = null;
    if (publish.configured) {
      try {
        publicVersion = await this.currentPublicVersion(publish.configuration.baseUrl, forcePublicVersion);
      } catch (error) {
        publicError = errorText(error);
      }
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
      ...publish,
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

    const publish = this.readConfiguration();
    if (!publish.configured) throw new Error(publish.configError || "请先配置发布服务器和网站地址");
    const publicVersion = await this.currentPublicVersion(publish.configuration.baseUrl, true);
    if (compareVersions(version, publicVersion) <= 0) throw new Error(`发布版本 ${version} 必须高于线上版本 ${publicVersion}`);

    const connection = this.resolveConnection(publish.configuration.connectionId);
    if (!connection) throw new Error("已配置的 SSH 连接不存在，请重新选择发布服务器");
    const keyAuth = connection.authType === "key";
    if (!keyAuth) throw new Error("网站发布仅允许 SSH 私钥或 SSH Agent 认证");
    if (!matchingReleaseTarget(connection)) throw new Error("发布服务器不是体检中心服务器");
    if (connection.keyPath && !fs.existsSync(connection.keyPath)) throw new Error(`所选 SSH 私钥不存在：${connection.keyPath}`);

    atomicWriteReleaseMetadata(
      project.packageFile,
      project.releaseNotesFile,
      version,
      notes,
      new Date(this.now()).toISOString().slice(0, 10),
    );
    const runtime = this.nodeRuntime();
    if (!runtime || !runtime.executable) throw new Error("找不到可运行发布脚本的内置 Node");
    const environment = {
      ...process.env,
      PI_SITE_BASE_URL: publish.configuration.baseUrl,
      PI_SITE_SSH_HOST: connection.host,
      PI_SITE_SSH_PORT: String(connection.port),
      PI_SITE_SSH_USER: connection.username,
      PI_SITE_REMOTE_ROOT: RELEASE_REMOTE_ROOT,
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
      if (sshRuntime.sftpPath) environment.PI_SITE_SFTP_PATH = sshRuntime.sftpPath;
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
      child = this.spawn(runtime.executable, [project.scriptFile, `--notes=${notes}`, "--update-only"], {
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
  RELEASE_REMOTE_ROOT,
  RELEASE_TARGET,
  SitePublisher,
  atomicWriteReleaseMetadata,
  compareVersions,
  inspectProject,
  matchingReleaseTarget,
  nextPatch,
  normalizeBaseUrl,
  phaseForOutput,
  publicJob,
  stripTerminalControls,
};
