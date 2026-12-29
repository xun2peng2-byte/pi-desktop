"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { stripTerminalControls, defaultKillTree } = require("./frontend-packager");
const { errorText } = require("./error-text");
const { PUBLISH_TARGETS } = require("../../tools/publish-targets");

const PRODUCT_NAME = "pi-desktop";
const MAX_NOTES_LENGTH = 4000;
const MAX_OUTPUT_LENGTH = 256 * 1024;
const PUBLIC_VERSION_TTL_MS = 15000;

function currentPlatformRelease(release) {
  const key = `${process.platform}-${process.arch}`;
  if (release && release.platforms && release.platforms[key]) return release.platforms[key];
  if (key === "win32-x64" && release && release.schemaVersion === 1) return release;
  return null;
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

function highestVersion(versions) {
  return versions.filter(Boolean).reduce((best, version) => (!best || compareVersions(version, best) > 0 ? version : best), null);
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

function matchingReleaseTarget(connection, target = PUBLISH_TARGETS[0]) {
  return Boolean(
    connection &&
    require("./site-endpoints").matchesSiteHost(connection.host, target.host) &&
    Number(connection.port) === target.port &&
    connection.username === target.user
  );
}

const TARGET_IDS = PUBLISH_TARGETS.map((target) => target.id);

/** 渲染层传来的发布站点选择：至少一个，且只能是固定清单里的站点 */
function parseSelection(value) {
  if (!Array.isArray(value)) throw new Error("发布服务器选择无效");
  const unknown = value.find((id) => !TARGET_IDS.includes(id));
  if (unknown !== undefined) throw new Error(`未知的发布服务器：${unknown}`);
  if (!value.length) throw new Error("请至少选择一台发布服务器");
  return TARGET_IDS.filter((id) => value.includes(id));
}

/** 已保存的选择；未保存或旧版配置默认全部站点 */
function savedSelection(raw) {
  try {
    return parseSelection(raw && raw.selected);
  } catch {
    return [...TARGET_IDS];
  }
}

function missingTargetsError(targets) {
  const missing = targets.filter((target) => !target.connectionId).map((target) => `${target.name}（${target.user}@${target.host}:${target.port}）`);
  return missing.length ? `未找到${missing.join("、")}的密钥 SSH 连接，请先在 SSH 管理中添加` : null;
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
  // 新加入的发布站点还没有版本信息：按尚未部署处理，发布时自动整站上传
  if (response.status === 404) return null;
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
    targets: job.targets,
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
    // 返回 { version, installers }；站点尚未部署或没有当前平台时 version 为 null
    this.fetchPublicRelease = options.fetchPublicRelease || (async (baseUrl) => {
      const platform = currentPlatformRelease(await requestJson(`${baseUrl}/api/v1/release`));
      if (!platform) return { version: null, installers: false };
      semverTuple(platform.version);
      return { version: platform.version, installers: Array.isArray(platform.downloads) && platform.downloads.length > 0 };
    });
    this.now = options.now || Date.now;
    this.active = null;
    this.last = null;
    this.publicReleaseCache = new Map();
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

  /** 固定发布站点与匹配的密钥连接（按主机、端口、用户名精确匹配） */
  publishTargets() {
    const connections = this.publishConnections();
    return PUBLISH_TARGETS.map((target) => {
      const connection = connections.find(item => item.host === target.host && matchingReleaseTarget(item, target))
        || connections.find(item => matchingReleaseTarget(item, target)) || null;
      return {
        id: target.id,
        name: target.name,
        baseUrl: target.baseUrl,
        host: target.host,
        port: target.port,
        user: target.user,
        connectionId: connection ? connection.id : "",
        connectionName: connection ? connection.name : "",
      };
    });
  }

  /** selection 为本次选择的站点 id；省略时沿用上次保存的选择。选择有效时会保存为下次一键发布的默认值 */
  readConfiguration(selection = null) {
    const connections = this.publishConnections();
    const raw = this.loadPublishConfig();
    const selected = selection || savedSelection(raw);
    const targets = this.publishTargets().map((target) => ({ ...target, selected: selected.includes(target.id) }));
    const configError = missingTargetsError(targets.filter((target) => target.selected));
    const configuration = {
      targets: targets.map((target) => ({ id: target.id, connectionId: target.connectionId })),
      selected,
    };
    if (!configError && JSON.stringify(raw) !== JSON.stringify(configuration)) this.savePublishConfig(configuration);
    return { configured: !configError, configError, configuration, connections, targets, selected };
  }

  async configure(cwd, payload = {}) {
    const project = inspectProject(cwd);
    if (!project.eligible) throw new Error(project.reason);
    if (this.active && !this.active.finished) throw new Error("发布进行中，不能修改发布配置");
    const publish = this.readConfiguration(payload.targets === undefined ? null : parseSelection(payload.targets));
    if (!publish.configured) throw new Error(publish.configError);
    this.publicReleaseCache.clear();
    return this.status(project.cwd, true);
  }

  async currentPublicRelease(baseUrl, force = false) {
    const cached = this.publicReleaseCache.get(baseUrl);
    if (!force && cached && this.now() - cached.at < PUBLIC_VERSION_TTL_MS) return cached.release;
    const release = await this.fetchPublicRelease(baseUrl);
    if (release.version !== null) semverTuple(release.version);
    this.publicReleaseCache.set(baseUrl, { release, at: this.now() });
    return release;
  }

  /** 并行读取每个站点的线上版本；单个站点失败只记在该站点上 */
  async targetReleases(targets, force = false) {
    return Promise.all(targets.map(async (target) => {
      try {
        const release = await this.currentPublicRelease(target.baseUrl, force);
        return { ...target, publicVersion: release.version, publicError: null, fullDeploy: !release.installers };
      } catch (error) {
        return { ...target, publicVersion: null, publicError: errorText(error), fullDeploy: false };
      }
    }));
  }

  async status(cwd, forcePublicVersion = false) {
    const project = inspectProject(cwd);
    const publish = this.readConfiguration();
    if (!project.eligible) return { ...project, ...publish, active: publicJob(this.active), last: publicJob(this.last) };
    // 线上版本只读公网地址，不需要 SSH 连接：未选中的站点也读取，方便切换选择
    const targets = await this.targetReleases(publish.targets, forcePublicVersion);
    // 只有选中站点的读取失败会阻止发布
    const failed = targets.find((target) => target.selected && target.publicError);
    const publicError = failed ? `${failed.name}：${failed.publicError}` : null;
    // 建议版本高于所有站点：只发一台时也不会和另一台出现同版本号、不同内容的包
    const publicVersion = highestVersion(targets.map((target) => target.publicVersion));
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
      targets,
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

    const publish = this.readConfiguration(payload.targets === undefined ? null : parseSelection(payload.targets));
    if (!publish.configured) throw new Error(publish.configError || "请先配置发布服务器");
    const targets = await this.targetReleases(publish.targets.filter((target) => target.selected), true);
    for (const target of targets) {
      if (target.publicError) throw new Error(`${target.name}：${target.publicError}`);
      if (target.publicVersion && compareVersions(version, target.publicVersion) <= 0) {
        throw new Error(`发布版本 ${version} 必须高于${target.name}线上版本 ${target.publicVersion}`);
      }
    }

    const credentials = targets.map((target) => {
      const connection = this.resolveConnection(target.connectionId);
      if (!connection) throw new Error(`${target.name} 的 SSH 连接不存在，请在 SSH 管理中重新添加`);
      if (connection.authType !== "key") throw new Error("网站发布仅允许 SSH 私钥或 SSH Agent 认证");
      const definition = PUBLISH_TARGETS.find((item) => item.id === target.id);
      if (!matchingReleaseTarget(connection, definition)) throw new Error(`SSH 连接「${connection.name}」不是${target.name}`);
      if (connection.keyPath && !fs.existsSync(connection.keyPath)) throw new Error(`${target.name} 的 SSH 私钥不存在：${connection.keyPath}`);
      return { target, connection };
    });

    atomicWriteReleaseMetadata(
      project.packageFile,
      project.releaseNotesFile,
      version,
      notes,
      new Date(this.now()).toISOString().slice(0, 10),
    );
    const runtime = this.nodeRuntime();
    if (!runtime || !runtime.executable) throw new Error("找不到可运行发布脚本的内置 Node");
    const environment = { ...process.env };
    // 站点地址、远程目录由发布脚本的固定清单决定；这里只传站点 id 与密钥，单站点覆盖变量一律清掉
    for (const name of [
      "PI_SITE_BASE_URL", "PI_SITE_SSH_HOST", "PI_SITE_SSH_PORT", "PI_SITE_SSH_USER", "PI_SITE_REMOTE_ROOT",
      "PI_SITE_VERIFY_URL", "PI_SITE_SSH_PASSWORD", "PI_SITE_SSH_KEY", "PI_SITE_SSH_KEY_PASSPHRASE",
    ]) delete environment[name];
    environment.PI_SITE_SSH_AUTH = "key";
    environment.PI_SITE_KNOWN_HOSTS = this.knownHostsFile();
    environment.PI_SITE_TARGETS = JSON.stringify(credentials.map(({ target, connection }) => ({
      id: target.id,
      identityFile: connection.keyPath || "",
      identityPassphrase: connection.passphrase || "",
    })));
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
      targets: credentials.map(({ target, connection }) => ({ id: target.id, name: target.name, connectionId: connection.id, fullDeploy: target.fullDeploy })),
      state: "running",
      phase: "starting",
      startedAt: this.now(),
      finishedAt: null,
      exitCode: null,
      cancelled: false,
      cancelRequested: false,
      error: null,
      output: "",
      secrets: credentials.map(({ connection }) => connection.passphrase).filter(Boolean),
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
  PUBLISH_TARGETS,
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
