#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const { prepareRelease } = require("../deploy/pi-desktop-site/prepare-release");
const { launchSftpWithMarker } = require("../src/main/ssh-core");
const sshRuntime = require("./ssh-runtime");
const { buildRemoteCommand, uploadArchive } = require("./site-upload");
const { PUBLISH_TARGETS, findPublishTarget, manifestUrlFor } = require("./publish-targets");

const ROOT = path.join(__dirname, "..");
const PACKAGE_FILE = path.join(ROOT, "package.json");
// 旧的单站点参数：任一出现时只发布一个站点，未指定的项沿用 --target（默认体检中心）的固定配置
const SINGLE_TARGET_ENV = [
  "PI_SITE_BASE_URL",
  "PI_SITE_SSH_HOST",
  "PI_SITE_SSH_USER",
  "PI_SITE_SSH_PORT",
  "PI_SITE_SSH_KEY",
  "PI_SITE_REMOTE_ROOT",
  "PI_SITE_VERIFY_URL",
];
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function platformRelease(release, key = platformKey()) {
  if (release && release.platforms && release.platforms[key]) return release.platforms[key];
  if (key === "win32-x64" && release && release.schemaVersion === 1) return release;
  return null;
}

function log(message) {
  process.stdout.write(`[site-publish] ${message}\n`);
}

function httpUrl(value, label) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`${label} must use HTTP or HTTPS`);
  return url.toString().replace(/\/$/, "");
}

function defaultIdentityFile(target) {
  const file = path.join(os.homedir(), ".ssh", target.defaultKey);
  return target.defaultKey && fs.existsSync(file) ? file : "";
}

function normalizeTarget(target, knownHostsFile) {
  const port = Number(target.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SSH port must be between 1 and 65535");
  if (!target.host || /\s/.test(target.host)) throw new Error("Invalid SSH host");
  if (!target.user || /\s/.test(target.user)) throw new Error("Invalid SSH user");
  if (!path.posix.isAbsolute(target.remoteRoot)) throw new Error("Remote root must be an absolute path");
  const baseUrl = httpUrl(target.baseUrl, "Base URL");
  return {
    ...target,
    port,
    baseUrl,
    // 公网验收地址，默认与 baseUrl 相同；站点尚未对外开放时可用隧道地址验收
    verifyUrl: target.verifyUrl ? httpUrl(target.verifyUrl, "Verify URL") : baseUrl,
    knownHostsFile,
    siteDir: path.join(ROOT, "release", "site", target.id),
  };
}

/**
 * 发布目标来源（按优先级）：
 *  1. PI_SITE_TARGETS：GUI 传入固定站点 id 与已保存 SSH 连接里的私钥；
 *  2. 旧的单站点参数（--host、PI_SITE_SSH_KEY 等）：只发布一个站点；
 *  3. --target=<id>[,<id>]，缺省为全部固定站点，私钥默认取 ~/.ssh/<defaultKey>。
 */
function resolveTargets(targetIds, single, env) {
  const knownHostsFile = env.PI_SITE_KNOWN_HOSTS || path.join(os.homedir(), ".pi-desktop", "release-known-hosts");
  const agent = env.PI_SITE_SSH_AUTH === "key";
  if (env.PI_SITE_TARGETS) {
    let entries;
    try {
      entries = JSON.parse(env.PI_SITE_TARGETS);
    } catch {
      throw new Error("PI_SITE_TARGETS must be a JSON array");
    }
    if (!Array.isArray(entries) || !entries.length) throw new Error("PI_SITE_TARGETS must be a non-empty JSON array");
    return entries.map((entry) => normalizeTarget({
      ...findPublishTarget(entry && entry.id),
      identityFile: String(entry.identityFile || ""),
      identityPassphrase: String(entry.identityPassphrase || ""),
      keyAuth: true,
    }, knownHostsFile));
  }
  if (Object.keys(single).length || SINGLE_TARGET_ENV.some((name) => env[name])) {
    if (targetIds.length > 1) throw new Error("Single-target overrides cannot be combined with several --target values");
    const base = findPublishTarget(targetIds[0] || PUBLISH_TARGETS[0].id);
    const identityFile = single.identityFile || env.PI_SITE_SSH_KEY || defaultIdentityFile(base);
    return [normalizeTarget({
      ...base,
      baseUrl: single.baseUrl || env.PI_SITE_BASE_URL || base.baseUrl,
      host: single.host || env.PI_SITE_SSH_HOST || base.host,
      user: single.user || env.PI_SITE_SSH_USER || base.user,
      port: single.port || env.PI_SITE_SSH_PORT || base.port,
      remoteRoot: single.remoteRoot || env.PI_SITE_REMOTE_ROOT || base.remoteRoot,
      verifyUrl: single.verifyUrl || env.PI_SITE_VERIFY_URL || "",
      identityFile,
      identityPassphrase: env.PI_SITE_SSH_KEY_PASSPHRASE || "",
      keyAuth: agent || !!identityFile,
    }, knownHostsFile)];
  }
  const ids = targetIds.length ? [...new Set(targetIds)] : PUBLISH_TARGETS.map((target) => target.id);
  return ids.map((id) => {
    const target = findPublishTarget(id);
    const identityFile = defaultIdentityFile(target);
    return normalizeTarget({
      ...target,
      identityFile,
      identityPassphrase: "",
      keyAuth: agent || !!identityFile,
    }, knownHostsFile);
  });
}

function parseArgs(argv, env = process.env) {
  const options = {
    notes: env.PI_SITE_RELEASE_NOTES || "",
    buildOnly: false,
    deployOnly: false,
    updateOnly: false,
    archiveDeploy: false,
    skipTests: false,
    keepArchive: false,
  };
  const targetIds = [];
  const single = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const take = (name) => {
      if (argument === name) {
        const value = argv[++index];
        if (!value) throw new Error(`${name} requires a value`);
        return value;
      }
      const prefix = `${name}=`;
      return argument.startsWith(prefix) ? argument.slice(prefix.length) : null;
    };
    let value;
    if ((value = take("--notes")) !== null) options.notes = value;
    else if ((value = take("--target")) !== null) targetIds.push(...value.split(",").map((id) => id.trim()).filter(Boolean));
    else if ((value = take("--base-url")) !== null) single.baseUrl = value;
    else if ((value = take("--host")) !== null) single.host = value;
    else if ((value = take("--user")) !== null) single.user = value;
    else if ((value = take("--port")) !== null) single.port = value;
    else if ((value = take("--identity")) !== null) single.identityFile = value;
    else if ((value = take("--remote-root")) !== null) single.remoteRoot = value;
    else if ((value = take("--verify-url")) !== null) single.verifyUrl = value;
    else if (argument === "--archive-deploy") options.archiveDeploy = true;
    else if (argument === "--build-only") options.buildOnly = true;
    else if (argument === "--deploy-only") options.deployOnly = true;
    else if (argument === "--update-only") options.updateOnly = true;
    else if (argument === "--skip-tests") options.skipTests = true;
    else if (argument === "--keep-archive") options.keepArchive = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (options.buildOnly && options.deployOnly) throw new Error("--build-only and --deploy-only cannot be combined");
  options.targets = resolveTargets(targetIds, single, env);
  if (options.archiveDeploy && options.targets.length !== 1) throw new Error("--archive-deploy publishes exactly one target");
  if (!options.deployOnly && !options.notes.trim()) throw new Error("Release notes are required (--notes)");
  return options;
}

/** 客户端更新清单地址：固定站点互为镜像，只发布其中一个也写入全部站点；自定义站点只写它自己 */
function updateManifestUrls(targets, key = platformKey()) {
  const known = targets.every((target) => PUBLISH_TARGETS.some((item) => item.baseUrl === target.baseUrl));
  const sources = known ? PUBLISH_TARGETS : targets;
  return [...new Set(sources.map((target) => manifestUrlFor(target.baseUrl, key)))];
}

function versionTuple(value) {
  if (!/^\d+\.\d+\.\d+$/.test(String(value || ""))) throw new Error(`Invalid semantic version: ${value}`);
  return String(value).split(".").map(Number);
}

function compareVersions(left, right) {
  const a = versionTuple(left);
  const b = versionTuple(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function run(command, args, label, options = {}) {
  log(label);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...(options.env || {}) },
    stdio: options.stdio || "inherit",
    windowsHide: true,
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}`);
  return result;
}

function testFiles() {
  return fs.readdirSync(path.join(ROOT, "test"))
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => path.join("test", name));
}

function findIscc() {
  const candidates = [
    "C:/Program Files (x86)/Inno Setup 6/ISCC.exe",
    "C:/Program Files/Inno Setup 6/ISCC.exe",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Inno Setup 6", "ISCC.exe"),
  ];
  // 用户级安装的目录名由安装者决定（本机是 "Programs/Inno"），按前缀补全候选
  const programsDir = path.join(process.env.LOCALAPPDATA || "", "Programs");
  if (fs.existsSync(programsDir)) {
    for (const name of fs.readdirSync(programsDir)) {
      if (/^inno/i.test(name)) candidates.push(path.join(programsDir, name, "ISCC.exe"));
    }
  }
  const file = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (file) return file;
  const lookup = spawnSync("where", ["iscc"], { encoding: "utf8", windowsHide: true, shell: true });
  if (lookup.status === 0) return lookup.stdout.split(/\r?\n/).find(Boolean);
  throw new Error("Inno Setup 6 was not found; install it with: winget install JRSoftware.InnoSetup");
}

function buildInstaller(version, packageName) {
  const source = path.join(ROOT, "release", `${packageName}-${process.platform}-${process.arch}`);
  const staging = "C:\\pi-installer-staging";
  const installerScript = path.join(ROOT, "tools", "installer", "pi-desktop.iss");
  const iscc = findIscc();
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    const copied = spawnSync("robocopy", [source, staging, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"], {
      stdio: "inherit",
      windowsHide: true,
    });
    if (copied.error) throw copied.error;
    if (copied.status === null || copied.status > 7) throw new Error(`robocopy failed with exit code ${copied.status}`);
    run(iscc, ["/Qp", `/DAppVersion=${version}`, `/DSourceDir=${staging}`, installerScript], "Building the Inno Setup installer");
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const installer = path.join(ROOT, "release", "installer", `pi-desktop-setup-${version}.exe`);
  if (!fs.existsSync(installer)) throw new Error(`Installer was not created: ${installer}`);
  return installer;
}

function linkTree(source, destination) {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) linkTree(path.join(source, name), path.join(destination, name));
    return;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
    return;
  }
  try {
    fs.linkSync(source, destination);
  } catch {
    fs.copyFileSync(source, destination);
  }
}

function createDeployStage(options) {
  fs.rmSync(options.stageRoot, { recursive: true, force: true });
  fs.mkdirSync(options.stageRoot, { recursive: true });
  linkTree(options.siteRoot, path.join(options.stageRoot, "site"));
  linkTree(options.releaseNotesFile || path.join(ROOT, "release-notes.js"), path.join(options.stageRoot, "site", "release-notes.js"));
  linkTree(options.releaseRoot, path.join(options.stageRoot, "releases"));
  linkTree(options.deployScript, path.join(options.stageRoot, "deploy-release.sh"));
  linkTree(options.composeFile, path.join(options.stageRoot, "compose.yaml"));
  linkTree(options.nginxConfig, path.join(options.stageRoot, "nginx.conf"));
  if (options.remoteRelayRoot) linkTree(options.remoteRelayRoot, path.join(options.stageRoot, "remote-relay"));
  return options.stageRoot;
}

function tarExecutable() {
  if (process.platform === "win32") return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return "tar";
}

function createDeployArchive(version, releaseRoot) {
  const stageRoot = path.join(ROOT, "release", `.site-publish-${version}`);
  const archive = path.join(ROOT, "release", `pi-desktop-site-${version}.tar`);
  try {
    createDeployStage({
      stageRoot,
      siteRoot: path.join(ROOT, "deploy", "pi-desktop-site", "site"),
      releaseRoot,
      deployScript: path.join(ROOT, "deploy", "pi-desktop-site", "deploy-release.sh"),
      composeFile: path.join(ROOT, "deploy", "pi-desktop-site", "compose.yaml"),
      nginxConfig: path.join(ROOT, "deploy", "pi-desktop-site", "nginx.conf"),
      remoteRelayRoot: path.join(ROOT, "deploy", "pi-desktop-site", "remote-relay"),
    });
    fs.rmSync(archive, { force: true });
    run(tarExecutable(), ["-cf", archive, "-C", stageRoot, "."], "Creating the deployment archive");
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
  return archive;
}

function portablePath(value) {
  return process.platform === "win32" ? String(value).replace(/\\/g, "/") : String(value);
}

function buildSshInvocation(config, runtime) {
  if (!config.keyAuth && !config.identityFile) {
    throw new Error("PI Desktop publication requires SSH key or SSH Agent authentication");
  }
  const common = [
    "-p", String(config.port),
    "-o", "ServerAliveInterval=20",
    "-o", "ServerAliveCountMax=15",
    "-o", "ConnectTimeout=15",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${portablePath(config.knownHostsFile)}`,
    "-o", "LogLevel=ERROR",
    "-T",
  ];
  const target = `${config.user}@${config.host}`;
  const remoteCommand = buildRemoteCommand(config.version, config.archiveSize, config.archiveSha256);
  const keyOptions = [
    ...common,
    "-o", "PreferredAuthentications=publickey",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    // 见 src/main/ssh-core.js：0 会让 ssh 不再索取私钥口令，带口令的 key 无法解锁。
    "-o", `NumberOfPasswordPrompts=${config.identityPassphrase ? 1 : 0}`,
  ];
  if (config.identityFile) keyOptions.push("-o", "IdentitiesOnly=yes", "-i", portablePath(config.identityFile));
  const upload = { version: config.version, size: config.archiveSize, sha256: config.archiveSha256 };
  if (config.identityPassphrase) {
    return {
      command: runtime.path,
      args: ["-P", "Enter passphrase for key", "-e", runtime.sshPath, ...keyOptions, target, remoteCommand],
      env: { SSHPASS: config.identityPassphrase },
      authType: "key",
      upload,
    };
  }
  return {
    command: runtime.sshPath,
    args: [
      ...keyOptions,
      "-o", "BatchMode=yes",
      target,
      remoteCommand,
    ],
    env: {},
    authType: "key",
    upload,
  };
}

async function request(method, url, options = {}) {
  const response = await fetch(url, {
    method,
    headers: options.headers || {},
    signal: AbortSignal.timeout(options.timeout || 30000),
  });
  const chunks = [];
  let bytes = 0;
  const maxBytes = options.maxBytes || MAX_RESPONSE_BYTES;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error(`Response exceeded ${maxBytes} bytes`);
      chunks.push(chunk);
    }
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: Buffer.concat(chunks),
  };
}

async function requestJson(url) {
  const response = await request("GET", url, { maxBytes: 1024 * 1024 });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${url}`);
  return JSON.parse(response.body.toString("utf8"));
}

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyPublicRelease(baseUrl, version) {
  const release = await requestJson(`${baseUrl}/api/v1/release`);
  const key = platformKey();
  const current = platformRelease(release, key);
  const latest = await requestJson(`${baseUrl}/update/${key}/latest.json`);
  if (release.product !== "PI Desktop" || !current || current.version !== version || latest.version !== version) {
    throw new Error(`Public ${key} release mismatch: ${current?.version || "missing"}`);
  }
  const installerKind = process.platform === "darwin" ? "dmg" : "installer";
  const portableKind = process.platform === "darwin" ? "app-zip" : "portable";
  const installer = current.downloads.find((item) => item.kind === installerKind);
  const portable = current.downloads.find((item) => item.kind === portableKind);
  if (!installer || !portable) throw new Error(`Public ${key} release is missing downloads`);
  const installerHead = await request("HEAD", installer.url);
  if (installerHead.status !== 200 || Number(installerHead.headers["content-length"]) !== installer.size || installerHead.headers["accept-ranges"] !== "bytes") {
    throw new Error("Public installer headers are invalid");
  }
  if (process.platform === "win32") {
    const signature = await request("GET", installer.url, { headers: { Range: "bytes=0-1" }, maxBytes: 2 });
    if (signature.status !== 206 || signature.body.toString("ascii") !== "MZ") throw new Error("Public installer does not have a valid PE signature");
  }
  const updatePackage = await request("GET", latest.url, { maxBytes: Math.max(latest.size + 1, 1024 * 1024), timeout: 5 * 60 * 1000 });
  const updateHash = crypto.createHash("sha256").update(updatePackage.body).digest("hex");
  if (updatePackage.status !== 200 || updatePackage.body.length !== latest.size || updateHash !== latest.sha256) {
    throw new Error("Public update package checksum mismatch");
  }
  log(`Public verification passed: PI Desktop v${version}`);
  return { release, latest };
}

function sftpQuote(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("SFTP 路径包含无效字符");
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function buildSftpInvocation(config, runtime) {
  if (!config.keyAuth && !config.identityFile) {
    throw new Error("PI Desktop publication requires SSH key or SSH Agent authentication");
  }
  if (!runtime || !runtime.sftpPath) throw new Error("SFTP runtime is unavailable");
  const common = [
    "-P", String(config.port),
    "-R", "128",
    // 带口令的私钥不能带 -b：sftp 会注入 BatchMode=yes，口令提示被跳过（见 ssh-core.js）。
    ...(config.identityPassphrase ? [] : ["-b", "-"]),
    "-o", "ServerAliveInterval=20",
    "-o", "ServerAliveCountMax=15",
    "-o", "ConnectTimeout=15",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${portablePath(config.knownHostsFile)}`,
    "-o", "LogLevel=ERROR",
    "-o", "PreferredAuthentications=publickey",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "-o", `NumberOfPasswordPrompts=${config.identityPassphrase ? 1 : 0}`,
    "-o", `BatchMode=${config.identityPassphrase ? "no" : "yes"}`,
  ];
  if (config.identityFile) common.push("-o", "IdentitiesOnly=yes", "-i", portablePath(config.identityFile));
  const target = `${config.user}@${config.host}`;
  if (config.identityPassphrase) {
    const launch = launchSftpWithMarker(runtime.sftpPath, [...common, target]);
    return {
      command: runtime.path,
      args: ["-P", "Enter passphrase for key", "-e", ...launch.args],
      env: { SSHPASS: config.identityPassphrase },
      marker: launch.marker,
      stagedUploads: true,
    };
  }
  return { command: runtime.sftpPath, args: [...common, target], env: {}, marker: null, stagedUploads: false };
}

function runSftpBatch(invocation, batch) {
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: ROOT,
      env: { ...process.env, ...invocation.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    let stderrTail = "";
    let tail = "";
    let markerExit = null;
    const markerPattern = invocation.marker
      ? new RegExp(`${String(invocation.marker).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)`)
      : null;
    // Windows 版 sshpass 在 sftp 退出后仍不回收，以 cmd.exe 回显的完成标记为准。
    const scanMarker = (text) => {
      tail = `${tail}${text}`.slice(-512);
      if (!markerPattern || markerExit !== null) return;
      const match = markerPattern.exec(tail);
      if (!match) return;
      markerExit = Number(match[1]);
      child.kill();
    };
    child.stdout.on("data", (chunk) => { process.stdout.write(chunk); scanMarker(chunk.toString("utf8")); });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrTail = `${stderrTail}${text}`.slice(-2000);
      process.stderr.write(chunk);
      scanMarker(text);
    });
    child.once("error", (error) => reject(new Error(`Could not start SFTP (${error.message})`)));
    child.once("close", (exitCode) => {
      const code = markerExit === null ? exitCode : markerExit;
      if (code === 0) resolve();
      else reject(new Error(`SFTP 上传失败（退出码 ${code}）：${stderrTail.trim().slice(-500)}`));
    });
    child.stdin.end(batch);
  });
}

/** 站点根目录下需要预先创建的远程目录（由浅到深）；sftp 的 put 不会自动建目录 */
function remoteDirectories(files, root) {
  const directories = new Set();
  const base = path.posix.normalize(root).replace(/\/$/, "");
  for (const [, remote] of files) {
    for (let directory = path.posix.dirname(remote); directory.startsWith(`${base}/`); directory = path.posix.dirname(directory)) {
      directories.add(directory);
    }
  }
  return [base, ...[...directories].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))];
}

/**
 * 逐文件上传：先写 .part-<pid> 再 rename。没有 -b 时 sftp 出错会继续执行，
 * 因此带口令的私钥分两批跑，确认全部 put 成功后才开始 rename，避免半成品被换到线上。
 * 传入 root 时先用 -mkdir 补齐目录（"-" 前缀忽略已存在的错误），首次建站也能直接上传。
 * 批处理末尾补 exit：没有 -b 时 sftp 是交互模式，不补会在传完后一直等下一行输入。
 */
async function sftpUploadFiles(files, invocation, { root = "" } = {}) {
  const mkdirs = root ? remoteDirectories(files, root).map((directory) => `-mkdir ${sftpQuote(directory)}\n`).join("") : "";
  const pairs = files.map(([local, remote]) => {
    const temporary = `${remote}.part-${process.pid}`;
    return {
      put: `put ${sftpQuote(portablePath(local))} ${sftpQuote(temporary)}\n`,
      rename: `rename ${sftpQuote(temporary)} ${sftpQuote(remote)}\n`,
    };
  });
  if (!invocation.stagedUploads) {
    await runSftpBatch(invocation, `${mkdirs}${pairs.map((pair) => pair.put + pair.rename).join("")}exit\n`);
    return;
  }
  await runSftpBatch(invocation, `${mkdirs}${pairs.map((pair) => pair.put).join("")}exit\n`);
  await runSftpBatch(invocation, `${pairs.map((pair) => pair.rename).join("")}exit\n`);
}

/** 遍历站点目录，返回 [本地绝对路径, 上传相对路径] 列表（skip 为跳过的子目录名） */
function collectSiteFiles(root, { relative = "", skip = [] } = {}) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip.includes(entry.name)) continue;
    const local = path.join(root, entry.name);
    const nested = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...collectSiteFiles(local, { relative: nested, skip }));
    else if (entry.isFile()) files.push([local, nested]);
  }
  return files;
}

/** 公网验收地址：默认与发布地址相同 */
function verificationBase(config) {
  return config.verifyUrl || config.baseUrl;
}

/**
 * 线上版本信息；首次建站（HTTP 404）时返回 null。
 * 其他错误必须中止：把不可达当成空站点会让合并后的 release.json 丢掉另一个平台。
 */
async function readOnlineRelease(config) {
  const url = `${verificationBase(config)}/api/v1/release`;
  let response;
  try {
    response = await request("GET", url, { maxBytes: 1024 * 1024 });
  } catch (error) {
    throw new Error(`${config.name || config.host} 版本信息读取失败（${error.message}）：${url}`);
  }
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`${config.name || config.host} 版本信息读取失败（HTTP ${response.status}）：${url}`);
  try {
    return JSON.parse(response.body.toString("utf8"));
  } catch {
    throw new Error(`${config.name || config.host} 版本信息不是有效 JSON：${url}`);
  }
}

/** 线上当前平台已有安装包（整站发布过）时才能只推更新包 */
function hasOnlineInstallers(release, key = platformKey()) {
  const current = platformRelease(release, key);
  return !!(current && Array.isArray(current.downloads) && current.downloads.length);
}

/** 合成版本信息：保留线上其他平台条目，当前平台在本地没有安装包时沿用线上安装包
 *  （只推更新包时本地清单的 downloads 为空，整站发布时本地下载条目才是最新的） */
function mergeOnlinePlatforms(localRelease, onlineRelease, key) {
  const onlinePlatform = onlineRelease && onlineRelease.platforms ? onlineRelease.platforms[key] : null;
  const current = { ...localRelease.platforms[key] };
  const localDownloads = Array.isArray(current.downloads) ? current.downloads : [];
  const onlineDownloads = onlinePlatform && Array.isArray(onlinePlatform.downloads) ? onlinePlatform.downloads : [];
  if (!localDownloads.length && onlineDownloads.length) current.downloads = onlineDownloads;
  return {
    ...localRelease,
    platforms: { ...(onlineRelease && onlineRelease.platforms), [key]: current },
  };
}

/** 写出待上传的版本信息（合并线上其他平台），返回文件路径 */
function writeMergedRelease(siteDir, onlineRelease, key) {
  const localRelease = JSON.parse(fs.readFileSync(path.join(siteDir, "release.json"), "utf8"));
  const merged = mergeOnlinePlatforms(localRelease, onlineRelease, key);
  const file = path.join(siteDir, ".release-merged.json");
  fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n");
  return file;
}

/** 整站发布：页面、安装包与更新包一起上传（首次建站、安装包更新时使用） */
async function uploadFullSite(config, runtime, version) {
  const key = platformKey();
  const siteDir = config.siteDir;
  if (!fs.existsSync(path.join(siteDir, "release.json"))) throw new Error(`站点目录缺少 release.json：${siteDir}`);
  const mergedRelease = writeMergedRelease(siteDir, await readOnlineRelease(config), key);
  const prefix = (files) => files.map(([local, relative]) => [local, `${config.remoteRoot}/${relative}`]);
  // 页面文件（手机远程控制页由中继单独部署）、更新说明、安装包与更新包
  const files = [
    ...prefix(collectSiteFiles(path.join(ROOT, "deploy", "pi-desktop-site", "site"), { skip: ["remote", "android"] })),
    [path.join(ROOT, "release-notes.js"), `${config.remoteRoot}/release-notes.js`],
    ...prefix(collectSiteFiles(siteDir, { skip: [".release-merged.json", "release.json"] })),
    // 官网版本信息是静态文件，与合并后的 release.json 同源
    [mergedRelease, `${config.remoteRoot}/release.json`],
    [mergedRelease, `${config.remoteRoot}/api/v1/release`],
  ];
  const megabytes = files.reduce((total, [local]) => total + fs.statSync(local).size, 0) / 1024 / 1024;
  log(`${config.name} 整站上传 v${version} via SFTP：${files.length} 个文件 / ${megabytes.toFixed(1)}MB → ${config.user}@${config.host}:${config.port}:${config.remoteRoot}`);
  await sftpUploadFiles(files, buildSftpInvocation(config, runtime), { root: config.remoteRoot });
  const release = await requestJson(`${verificationBase(config)}/api/v1/release`);
  if (platformRelease(release, key)?.version !== version) {
    throw new Error(`${config.name} 公网站点校验失败：期望 v${version}，实际 v${platformRelease(release, key)?.version || "未知"}`);
  }
  log(`Public verification passed: ${config.name} PI Desktop v${version} full site`);
}

async function uploadUpdateOnly(config, runtime, version) {
  const key = platformKey();
  const root = config.remoteRoot;
  const siteDir = config.siteDir;

  // 只更新更新包：保留线上完整下载包与其他平台条目，仅提升本平台版本与更新清单。
  const mergedRelease = writeMergedRelease(siteDir, await readOnlineRelease(config), key);

  const files = [
    [path.join(siteDir, "update", key, `app-${version}.zip`), `${root}/update/${key}/app-${version}.zip`],
    [path.join(siteDir, "update", key, "latest.json"), `${root}/update/${key}/latest.json`],
    [mergedRelease, `${root}/release.json`],
    [mergedRelease, `${root}/api/v1/release`],
  ];
  if (key === "win32-x64") {
    files.push(
      [path.join(siteDir, "update", `app-${version}.zip`), `${root}/update/app-${version}.zip`],
      [path.join(siteDir, "update", "latest.json"), `${root}/update/latest.json`],
    );
  }

  const invocation = buildSftpInvocation(config, runtime);
  log(`${config.name} Uploading v${version} update package via SFTP to ${config.user}@${config.host}:${config.port}:${root}`);
  await sftpUploadFiles(files, invocation, { root });

  const latest = await requestJson(`${verificationBase(config)}/update/${key}/latest.json`);
  if (latest.version !== version) {
    throw new Error(`${config.name} public ${key} latest.json mismatch: ${latest.version || "missing"}`);
  }
  const published = await requestJson(`${verificationBase(config)}/api/v1/release`);
  if (platformRelease(published, key)?.version !== version) {
    throw new Error(`${config.name} public ${key} release.json mismatch: ${platformRelease(published, key)?.version || "missing"}`);
  }
  log(`Public verification passed: ${config.name} PI Desktop v${version} update package`);
}

function sshRuntimeFromEnvironment(environment = process.env) {
  const sshpassPath = String(environment.PI_SITE_SSHPASS_PATH || "").trim();
  const sshPath = String(environment.PI_SITE_SSH_PATH || "").trim();
  const sftpPath = String(environment.PI_SITE_SFTP_PATH || "").trim();
  if (!sshpassPath && !sshPath) return null;
  if (!sshpassPath || !sshPath) throw new Error("PI_SITE_SSHPASS_PATH and PI_SITE_SSH_PATH must be provided together");
  if (!path.isAbsolute(sshpassPath) || !path.isAbsolute(sshPath)) throw new Error("Explicit SSH runtime paths must be absolute");
  if (!fs.existsSync(sshpassPath) || !fs.existsSync(sshPath)) throw new Error("Explicit SSH runtime files do not exist");
  return { available: true, path: sshpassPath, sshPath, sftpPath };
}

/** 发布版本必须高于每个站点上当前平台的线上版本 */
function ensureNewerThanPublic(targets, onlineReleases, version) {
  for (const target of targets) {
    const published = platformRelease(onlineReleases.get(target.id));
    if (published && compareVersions(version, published.version) <= 0) {
      throw new Error(`package.json version ${version} must be greater than ${target.name} ${platformKey()} version ${published.version}`);
    }
    log(`Version preflight passed: ${target.name} ${platformKey()} v${published?.version || "none"} -> local v${version}`);
  }
}

/**
 * 决定每个站点的上传方式：默认整站；--update-only 时只推更新包，
 * 但线上还没有当前平台安装包的站点（新加入的发布服务器）自动整站发布一次。
 */
function planTargets(options, onlineReleases, key = platformKey()) {
  return options.targets.map((target) => {
    const full = !options.updateOnly || !hasOnlineInstallers(onlineReleases.get(target.id), key);
    if (options.updateOnly && full) log(`${target.name} 线上还没有 ${key} 安装包，本次对该站点整站发布`);
    return { ...target, full };
  });
}

async function buildRelease(options, packageJson, { runCommand = run, prepare = prepareRelease, installer = buildInstaller } = {}) {
  runCommand(process.execPath, ["tools/pi-runtime-worker.js", "install"], "Preparing the supported Pi runtime");
  runCommand(process.execPath, ["tools/sync-remote-assets.js"], "Synchronizing remote shared assets");
  if (process.platform === "win32") {
    runCommand(process.execPath, ["tools/pi-offline-asset.js"], "Preparing the offline Pi runtime asset");
  }
  if (!options.skipTests) runCommand(process.execPath, ["--test", ...testFiles()], "Running unit tests");
  const key = platformKey();
  // 任一站点需要整站发布时才生成安装包，否则只打更新包
  const full = options.targets.some((target) => target.full);
  const [manifestUrl, ...mirrors] = updateManifestUrls(options.targets, key);
  const packArgs = ["tools/pack.js", "--update", `--update-url=${manifestUrl}`, ...mirrors.map((url) => `--update-mirror=${url}`)];
  if (full) packArgs.push("--zip");
  if (process.platform === "darwin" && full) packArgs.push("--dmg");
  runCommand(process.execPath, packArgs, full ? "Building portable and update packages" : "Building the update package", {
    env: { PI_UPDATE_NOTES: options.notes },
  });
  if (process.platform === "win32" && full) installer(packageJson.version, packageJson.name);
  for (const target of options.targets) {
    await prepare({
      baseUrl: target.baseUrl,
      version: packageJson.version,
      notes: options.notes,
      sourceRoot: path.join(ROOT, "release"),
      outputRoot: target.siteDir,
      updateOnly: !target.full,
    });
  }
  log(`Release files prepared for v${packageJson.version}: ${options.targets.map((target) => `${target.name}（${target.full ? "整站" : "更新包"}）`).join("、")}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(fs.readFileSync(PACKAGE_FILE, "utf8"));
  const version = packageJson.version;
  versionTuple(version);
  const onlineReleases = new Map();
  for (const target of options.targets) onlineReleases.set(target.id, await readOnlineRelease(target));
  ensureNewerThanPublic(options.targets, onlineReleases, version);
  options.targets = planTargets(options, onlineReleases);
  if (!options.buildOnly) {
    for (const target of options.targets) {
      if (!target.keyAuth && !target.identityFile) {
        throw new Error(`${target.name} requires ~/.ssh/${target.defaultKey}, PI_SITE_SSH_KEY or SSH Agent authentication (PI_SITE_SSH_AUTH=key)`);
      }
    }
  }

  if (!options.deployOnly) await buildRelease(options, packageJson);
  for (const target of options.targets) {
    const releaseJson = JSON.parse(fs.readFileSync(path.join(target.siteDir, "release.json"), "utf8"));
    if (releaseJson.version !== version || releaseJson.product !== "PI Desktop" || !platformRelease(releaseJson)) {
      throw new Error(`Prepared release for ${target.name} does not match package.json or the PI Desktop product name`);
    }
  }
  if (options.buildOnly) {
    log(`Build-only completed: PI Desktop v${version}`);
    return;
  }

  const preparedRuntime = sshRuntimeFromEnvironment() || await sshRuntime.ensureSshpass();
  if (!preparedRuntime.available) throw new Error(preparedRuntime.reason || "Bundled SSH runtime is unavailable");
  fs.mkdirSync(path.dirname(options.targets[0].knownHostsFile), { recursive: true });

  if (options.archiveDeploy) {
    const [target] = options.targets;
    const archive = createDeployArchive(version, target.siteDir);
    try {
      const archiveSize = fs.statSync(archive).size;
      const archiveSha256 = await fileSha256(archive);
      const invocation = buildSshInvocation({ ...target, version, archiveSize, archiveSha256 }, preparedRuntime);
      log(`Opening resumable SSH upload to ${target.user}@${target.host}:${target.port}`);
      await uploadArchive(archive, invocation);
      await verifyPublicRelease(target.baseUrl, version);
      log(`Published PI Desktop v${version} with a verified resumable upload`);
    } finally {
      if (!options.keepArchive) fs.rmSync(archive, { force: true });
    }
    return;
  }

  // 逐个站点上传，任一失败即停止；已成功的站点保持新版本，下次发布用更高版本号补齐
  for (const target of options.targets) {
    if (target.full) {
      await uploadFullSite(target, preparedRuntime, version);
      log(`Published PI Desktop v${version} full site to ${target.name} via SFTP`);
    } else {
      await uploadUpdateOnly(target, preparedRuntime, version);
      log(`Published PI Desktop v${version} update package to ${target.name} via SFTP (installers kept online)`);
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[site-publish] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildInstaller,
  buildRelease,
  buildRemoteCommand,
  buildSftpInvocation,
  buildSshInvocation,
  collectSiteFiles,
  compareVersions,
  createDeployArchive,
  createDeployStage,
  ensureNewerThanPublic,
  hasOnlineInstallers,
  linkTree,
  mergeOnlinePlatforms,
  parseArgs,
  planTargets,
  platformKey,
  platformRelease,
  readOnlineRelease,
  remoteDirectories,
  sftpUploadFiles,
  sshRuntimeFromEnvironment,
  uploadArchive,
  uploadFullSite,
  updateManifestUrls,
  uploadUpdateOnly,
  verifyPublicRelease,
  versionTuple,
};
