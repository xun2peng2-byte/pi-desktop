#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const { prepareRelease } = require("../deploy/pi-desktop-site/prepare-release");
const sshRuntime = require("./ssh-runtime");
const { buildRemoteCommand, uploadArchive } = require("./site-upload");

const ROOT = path.join(__dirname, "..");
const PACKAGE_FILE = path.join(ROOT, "package.json");
const DEFAULT_BASE_URL = "http://154.217.241.240";
const DEFAULT_SSH_HOST = "154.217.241.240";
const DEFAULT_SSH_USER = "root";
const DEFAULT_SSH_PORT = 22;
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

function parseArgs(argv, env = process.env) {
  const options = {
    baseUrl: env.PI_SITE_BASE_URL || DEFAULT_BASE_URL,
    host: env.PI_SITE_SSH_HOST || DEFAULT_SSH_HOST,
    user: env.PI_SITE_SSH_USER || DEFAULT_SSH_USER,
    port: Number(env.PI_SITE_SSH_PORT || DEFAULT_SSH_PORT),
    identityFile: env.PI_SITE_SSH_KEY || "",
    identityPassphrase: env.PI_SITE_SSH_KEY_PASSPHRASE || "",
    keyAuth: env.PI_SITE_SSH_AUTH === "key" || !!env.PI_SITE_SSH_KEY,
    knownHostsFile: env.PI_SITE_KNOWN_HOSTS || path.join(os.homedir(), ".pi-desktop", "release-known-hosts"),
    notes: env.PI_SITE_RELEASE_NOTES || "",
    buildOnly: false,
    deployOnly: false,
    updateOnly: false,
    skipTests: false,
    keepArchive: false,
  };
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
    else if ((value = take("--base-url")) !== null) options.baseUrl = value;
    else if ((value = take("--host")) !== null) options.host = value;
    else if ((value = take("--user")) !== null) options.user = value;
    else if ((value = take("--port")) !== null) options.port = Number(value);
    else if ((value = take("--identity")) !== null) options.identityFile = value;
    else if (argument === "--build-only") options.buildOnly = true;
    else if (argument === "--deploy-only") options.deployOnly = true;
    else if (argument === "--update-only") options.updateOnly = true;
    else if (argument === "--skip-tests") options.skipTests = true;
    else if (argument === "--keep-archive") options.keepArchive = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (options.buildOnly && options.deployOnly) throw new Error("--build-only and --deploy-only cannot be combined");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("SSH port must be between 1 and 65535");
  if (!options.host || /\s/.test(options.host)) throw new Error("Invalid SSH host");
  if (!options.user || /\s/.test(options.user)) throw new Error("Invalid SSH user");
  const baseUrl = new URL(options.baseUrl);
  if (!/^https?:$/.test(baseUrl.protocol)) throw new Error("Base URL must use HTTP or HTTPS");
  options.baseUrl = baseUrl.toString().replace(/\/$/, "");
  if (!options.deployOnly && !options.notes.trim()) throw new Error("Release notes are required (--notes)");
  return options;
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

function createDeployArchive(version) {
  const stageRoot = path.join(ROOT, "release", `.site-publish-${version}`);
  const archive = path.join(ROOT, "release", `pi-desktop-site-${version}.tar`);
  try {
    createDeployStage({
      stageRoot,
      siteRoot: path.join(ROOT, "deploy", "pi-desktop-site", "site"),
      releaseRoot: path.join(ROOT, "release", "site"),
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
    "-o", "NumberOfPasswordPrompts=0",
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
    "-B", "262144",
    "-R", "128",
    "-b", "-",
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
    "-o", "NumberOfPasswordPrompts=0",
    "-o", "BatchMode=yes",
  ];
  if (config.identityFile) common.push("-o", "IdentitiesOnly=yes", "-i", portablePath(config.identityFile));
  const target = `${config.user}@${config.host}`;
  if (config.identityPassphrase) {
    return {
      command: runtime.path,
      args: ["-P", "Enter passphrase for key", "-e", runtime.sftpPath, ...common, target],
      env: { SSHPASS: config.identityPassphrase },
    };
  }
  return { command: runtime.sftpPath, args: [...common, target], env: {} };
}

function sftpUploadFiles(files, invocation) {
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: ROOT,
      env: { ...process.env, ...invocation.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    const batch = files
      .map(([local, remote]) => {
        const temporary = `${remote}.part-${process.pid}`;
        return `put ${sftpQuote(portablePath(local))} ${sftpQuote(temporary)}\nrename ${sftpQuote(temporary)} ${sftpQuote(remote)}\n`;
      })
      .join("");
    let stderrTail = "";
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrTail = `${stderrTail}${text}`.slice(-2000);
      process.stderr.write(chunk);
    });
    child.once("error", (error) => reject(new Error(`Could not start SFTP (${error.message})`)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`SFTP 上传失败（退出码 ${code}）：${stderrTail.trim().slice(-500)}`));
    });
    child.stdin.end(batch);
  });
}

async function uploadUpdateOnly(config, runtime, version) {
  const key = platformKey();
  const remoteRoot = "/opt/pi-desktop-site/releases";
  const siteDir = path.join(ROOT, "release", "site");

  // 只更新更新包：保留线上完整下载包，仅提升版本与更新清单。
  const release = JSON.parse(fs.readFileSync(path.join(siteDir, "release.json"), "utf8"));
  let online = null;
  try {
    online = await requestJson(`${config.baseUrl}/api/v1/release`);
  } catch { /* 线上 release.json 不可读时保留本地 downloads（update-only 下为空） */ }
  const onlinePlatform = online ? platformRelease(online, key) : null;
  if (onlinePlatform && Array.isArray(onlinePlatform.downloads) && onlinePlatform.downloads.length) {
    release.platforms[key].downloads = onlinePlatform.downloads;
  }
  const mergedRelease = path.join(siteDir, ".release-merged.json");
  fs.writeFileSync(mergedRelease, JSON.stringify(release, null, 2) + "\n");

  const files = [
    [path.join(siteDir, "update", key, `app-${version}.zip`), `${remoteRoot}/update/${key}/app-${version}.zip`],
    [path.join(siteDir, "update", key, "latest.json"), `${remoteRoot}/update/${key}/latest.json`],
    [mergedRelease, `${remoteRoot}/release.json`],
  ];
  if (key === "win32-x64") {
    files.push(
      [path.join(siteDir, "update", `app-${version}.zip`), `${remoteRoot}/update/app-${version}.zip`],
      [path.join(siteDir, "update", "latest.json"), `${remoteRoot}/update/latest.json`],
    );
  }

  const invocation = buildSftpInvocation(config, runtime);
  log(`Uploading v${version} update package via SFTP to ${config.user}@${config.host}:${config.port}`);
  await sftpUploadFiles(files, invocation);

  const latest = await requestJson(`${config.baseUrl}/update/${key}/latest.json`);
  if (latest.version !== version) {
    throw new Error(`Public ${key} latest.json mismatch: ${latest.version || "missing"}`);
  }
  log(`Public verification passed: PI Desktop v${version} update package`);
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

async function ensureNewerThanPublic(baseUrl, version) {
  const current = await requestJson(`${baseUrl}/api/v1/release`);
  const published = platformRelease(current);
  if (published && compareVersions(version, published.version) <= 0) {
    throw new Error(`package.json version ${version} must be greater than public ${platformKey()} version ${published.version}`);
  }
  log(`Version preflight passed: public ${platformKey()} v${published?.version || "none"} -> local v${version}`);
}

async function buildRelease(options, packageJson) {
  if (!options.skipTests) run(process.execPath, ["--test", ...testFiles()], "Running unit tests");
  const key = platformKey();
  const packArgs = ["tools/pack.js", "--update", `--update-url=${options.baseUrl}/update/${key}/latest.json`];
  if (!options.updateOnly) packArgs.push("--zip");
  if (process.platform === "darwin") packArgs.push("--dmg");
  run(process.execPath, packArgs, options.updateOnly ? "Building the update package" : "Building portable and update packages", {
    env: { PI_UPDATE_NOTES: options.notes },
  });
  if (process.platform === "win32" && !options.updateOnly) buildInstaller(packageJson.version, packageJson.name);
  await prepareRelease({
    baseUrl: options.baseUrl,
    version: packageJson.version,
    notes: options.notes,
    sourceRoot: path.join(ROOT, "release"),
    outputRoot: path.join(ROOT, "release", "site"),
    updateOnly: options.updateOnly,
  });
  log(`Release files prepared for v${packageJson.version}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(fs.readFileSync(PACKAGE_FILE, "utf8"));
  const version = packageJson.version;
  versionTuple(version);
  await ensureNewerThanPublic(options.baseUrl, version);
  if (!options.buildOnly && !options.keyAuth && !options.identityFile) {
    throw new Error("PI Desktop publication requires PI_SITE_SSH_KEY or SSH Agent authentication");
  }

  if (!options.deployOnly) await buildRelease(options, packageJson);
  const releaseJson = JSON.parse(fs.readFileSync(path.join(ROOT, "release", "site", "release.json"), "utf8"));
  if (releaseJson.version !== version || releaseJson.product !== "PI Desktop" || !platformRelease(releaseJson)) {
    throw new Error("Prepared release does not match package.json or the PI Desktop product name");
  }
  if (options.buildOnly) {
    log(`Build-only completed: PI Desktop v${version}`);
    return;
  }

  if (options.updateOnly) {
    const preparedRuntime = sshRuntimeFromEnvironment() || await sshRuntime.ensureSshpass();
    if (!preparedRuntime.available) throw new Error(preparedRuntime.reason || "Bundled SSH runtime is unavailable");
    fs.mkdirSync(path.dirname(options.knownHostsFile), { recursive: true });
    await uploadUpdateOnly(options, preparedRuntime, version);
    log(`Published PI Desktop v${version} update package via SFTP`);
    return;
  }

  const archive = createDeployArchive(version);
  try {
    const preparedRuntime = sshRuntimeFromEnvironment() || await sshRuntime.ensureSshpass();
    if (!preparedRuntime.available) throw new Error(preparedRuntime.reason || "Bundled SSH runtime is unavailable");
    fs.mkdirSync(path.dirname(options.knownHostsFile), { recursive: true });
    const archiveSize = fs.statSync(archive).size;
    const archiveSha256 = await fileSha256(archive);
    const invocation = buildSshInvocation({ ...options, version, archiveSize, archiveSha256 }, preparedRuntime);
    log(`Opening resumable SSH upload to ${options.user}@${options.host}:${options.port}`);
    await uploadArchive(archive, invocation);
    await verifyPublicRelease(options.baseUrl, version);
    log(`Published PI Desktop v${version} with a verified resumable upload`);
  } finally {
    if (!options.keepArchive) fs.rmSync(archive, { force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[site-publish] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildRemoteCommand,
  buildSftpInvocation,
  buildSshInvocation,
  compareVersions,
  createDeployArchive,
  createDeployStage,
  linkTree,
  parseArgs,
  platformKey,
  platformRelease,
  sftpUploadFiles,
  sshRuntimeFromEnvironment,
  uploadArchive,
  uploadUpdateOnly,
  verifyPublicRelease,
  versionTuple,
};
