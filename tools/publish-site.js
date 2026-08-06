#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn, spawnSync } = require("node:child_process");

const { prepareRelease } = require("../deploy/pi-desktop-site/prepare-release");
const sshRuntime = require("./ssh-runtime");

const ROOT = path.join(__dirname, "..");
const PACKAGE_FILE = path.join(ROOT, "package.json");
const DEFAULT_BASE_URL = "http://154.217.241.240";
const DEFAULT_SSH_HOST = "154.217.241.240";
const DEFAULT_SSH_USER = "root";
const DEFAULT_SSH_PORT = 22;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_REMOTE_COMPLETION_GRACE_MS = 5_000;
const MAX_REMOTE_ERROR_CHARS = 4096;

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
    password: env.PI_SITE_SSH_PASSWORD || "",
    notes: env.PI_SITE_RELEASE_NOTES || "",
    buildOnly: false,
    deployOnly: false,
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
  linkTree(options.releaseRoot, path.join(options.stageRoot, "releases"));
  linkTree(options.deployScript, path.join(options.stageRoot, "deploy-release.sh"));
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
    });
    fs.rmSync(archive, { force: true });
    run(tarExecutable(), ["-cf", archive, "-C", stageRoot, "."], "Creating the deployment archive");
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
  return archive;
}

function buildRemoteCommand(version) {
  versionTuple(version);
  return [
    "set -eu",
    "incoming=$(mktemp -d /opt/pi-desktop-incoming.XXXXXX)",
    "cleanup() { rm -rf -- \"$incoming\"; }",
    "trap cleanup EXIT HUP INT TERM",
    "tar --warning=no-timestamp -xf - -C \"$incoming\"",
    `bash \"$incoming/deploy-release.sh\" ${version} \"$incoming\"`,
  ].join("; ");
}

function portablePath(value) {
  return process.platform === "win32" ? String(value).replace(/\\/g, "/") : String(value);
}

function buildSshInvocation(config, runtime, password) {
  const common = [
    "-p", String(config.port),
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=15",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${portablePath(config.knownHostsFile)}`,
    "-o", "LogLevel=ERROR",
    "-T",
  ];
  const target = `${config.user}@${config.host}`;
  const remoteCommand = buildRemoteCommand(config.version);
  if (config.keyAuth || config.identityFile) {
    const keyOptions = [
      ...common,
      "-o", "PreferredAuthentications=publickey",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "-o", "NumberOfPasswordPrompts=0",
    ];
    if (config.identityFile) keyOptions.push("-o", "IdentitiesOnly=yes", "-i", portablePath(config.identityFile));
    if (config.identityPassphrase) {
      return {
        command: runtime.path,
        args: ["-P", "Enter passphrase for key", "-e", runtime.sshPath, ...keyOptions, target, remoteCommand],
        env: { SSHPASS: config.identityPassphrase },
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
    };
  }
  if (!password) throw new Error("SSH password is required when no identity file is configured");
  return {
    command: runtime.path,
    args: [
      "-e", runtime.sshPath,
      ...common,
      "-o", "PreferredAuthentications=password,keyboard-interactive",
      "-o", "PubkeyAuthentication=no",
      "-o", "NumberOfPasswordPrompts=1",
      target,
      remoteCommand,
    ],
    env: { SSHPASS: password },
  };
}

function terminateUploadProcess(child) {
  if (!child) return;
  try { child.stdin?.destroy(); } catch { /* already closed */ }
  if (process.platform === "win32" && Number.isInteger(child.pid)) {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {});
    return;
  }
  try { child.kill?.("SIGTERM"); } catch { /* already closed */ }
}

function uploadArchive(archive, invocation, spawnImpl = spawn, options = {}) {
  return new Promise((resolve, reject) => {
    const size = fs.statSync(archive).size;
    const configuredTimeout = Number(options.idleTimeoutMs);
    const idleTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : DEFAULT_UPLOAD_IDLE_TIMEOUT_MS;
    const configuredCompletionGrace = Number(options.completionGraceMs);
    const completionGraceMs = Number.isFinite(configuredCompletionGrace) && configuredCompletionGrace >= 0
      ? configuredCompletionGrace
      : DEFAULT_REMOTE_COMPLETION_GRACE_MS;
    let sent = 0;
    let lastReport = 0;
    const uploadStartedAt = Date.now();
    let lastProgressAt = uploadStartedAt;
    let inputFinished = false;
    let remoteCompleted = false;
    let stdoutTail = "";
    let stderrTail = "";
    let closed = false;
    const child = spawnImpl(invocation.command, invocation.args, {
      cwd: ROOT,
      env: { ...process.env, ...invocation.env, PATH: `${path.dirname(invocation.command)}${path.delimiter}${process.env.PATH || ""}` },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    const source = fs.createReadStream(archive, { highWaterMark: 1024 * 1024 });
    let watchdog;
    let completionTimer;
    const remoteError = (message) => {
      const details = stderrTail.trim();
      return new Error(`${message}${details ? `: ${details}` : ""}; no automatic retry was attempted`);
    };
    const cleanup = () => {
      if (watchdog) clearInterval(watchdog);
      if (completionTimer) clearTimeout(completionTimer);
    };
    const complete = (terminateWrapper = false) => {
      if (closed) return;
      closed = true;
      cleanup();
      source.destroy();
      if (terminateWrapper) terminateUploadProcess(child);
      resolve();
    };
    const fail = (error) => {
      if (closed) return;
      closed = true;
      cleanup();
      source.unpipe(child.stdin);
      source.destroy();
      terminateUploadProcess(child);
      reject(error);
    };
    child.on("error", fail);
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdoutTail = `${stdoutTail}${text}`.slice(-MAX_REMOTE_ERROR_CHARS);
      process.stdout.write(chunk);
      if (!remoteCompleted && /(?:^|\n)\[site-deploy\] PI_DESKTOP_DEPLOY_OK version=\d+\.\d+\.\d+(?:\r?\n|$)/.test(stdoutTail)) {
        remoteCompleted = true;
        completionTimer = setTimeout(() => {
          if (!closed) {
            log("Remote deployment completed; closing an idle SSH wrapper");
            complete(true);
          }
        }, completionGraceMs);
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrTail = `${stderrTail}${text}`.slice(-MAX_REMOTE_ERROR_CHARS);
      process.stderr.write(chunk);
    });
    child.stdin.on("finish", () => { inputFinished = true; });
    child.stdin.on("error", (error) => fail(remoteError(`SSH upload pipe closed (${error.code || error.message})`)));
    source.on("error", fail);
    source.on("data", (chunk) => {
      sent += chunk.length;
      lastProgressAt = Date.now();
      const now = Date.now();
      if (now - lastReport >= 1000 || sent === size) {
        lastReport = now;
        const elapsedSeconds = Math.max((now - uploadStartedAt) / 1000, 0.001);
        const bytesPerSecond = sent / elapsedSeconds;
        const etaSeconds = Math.max(0, Math.round((size - sent) / bytesPerSecond));
        const eta = etaSeconds >= 60
          ? `${Math.floor(etaSeconds / 60)}m ${etaSeconds % 60}s`
          : `${etaSeconds}s`;
        process.stdout.write(
          `\r[site-publish] Uploading ${((sent / size) * 100).toFixed(1)}% (${(bytesPerSecond / 1024 / 1024).toFixed(1)} MiB/s, ETA ${eta})  `,
        );
      }
    });
    watchdog = setInterval(() => {
      if (!closed && !inputFinished && Date.now() - lastProgressAt >= idleTimeoutMs) {
        const idleLabel = idleTimeoutMs >= 1000 ? `${Math.round(idleTimeoutMs / 1000)} seconds` : `${idleTimeoutMs} ms`;
        fail(remoteError(`SSH upload stalled for ${idleLabel}`));
      }
    }, Math.min(1000, Math.max(10, Math.floor(idleTimeoutMs / 4))));
    source.pipe(child.stdin);
    child.on("close", (code) => {
      process.stdout.write("\n");
      if (closed) return;
      closed = true;
      cleanup();
      source.destroy();
      if (remoteCompleted && sent === size) resolve();
      else if (code === 0 && sent === size) resolve();
      else if (code === 0) reject(remoteError(`SSH closed after receiving only ${sent} of ${size} archive bytes`));
      else reject(remoteError(`SSH deployment failed with exit code ${code}`));
    });
  });
}

function request(method, url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;
    const requestObject = client.request(parsed, {
      method,
      headers: options.headers || {},
      timeout: options.timeout || 30000,
    }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > (options.maxBytes || MAX_RESPONSE_BYTES)) {
          response.destroy(new Error(`Response exceeded ${options.maxBytes || MAX_RESPONSE_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    requestObject.on("timeout", () => requestObject.destroy(new Error(`Request timed out: ${url}`)));
    requestObject.on("error", reject);
    requestObject.end();
  });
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
  const latest = await requestJson(`${baseUrl}/update/latest.json`);
  if (release.product !== "PI Desktop" || release.version !== version || latest.version !== version) {
    throw new Error(`Public release mismatch: ${release.product || "?"} ${release.version || "?"}`);
  }
  const installer = release.downloads.find((item) => item.kind === "installer");
  const portable = release.downloads.find((item) => item.kind === "portable");
  if (!installer || !portable) throw new Error("Public release is missing installer or portable downloads");
  const installerHead = await request("HEAD", installer.url);
  if (installerHead.status !== 200 || Number(installerHead.headers["content-length"]) !== installer.size || installerHead.headers["accept-ranges"] !== "bytes") {
    throw new Error("Public installer headers are invalid");
  }
  const signature = await request("GET", installer.url, { headers: { Range: "bytes=0-1" }, maxBytes: 2 });
  if (signature.status !== 206 || signature.body.toString("ascii") !== "MZ") throw new Error("Public installer does not have a valid PE signature");
  const updatePackage = await request("GET", latest.url, { maxBytes: Math.max(latest.size + 1, 1024 * 1024) });
  const updateHash = crypto.createHash("sha256").update(updatePackage.body).digest("hex");
  if (updatePackage.status !== 200 || updatePackage.body.length !== latest.size || updateHash !== latest.sha256) {
    throw new Error("Public update package checksum mismatch");
  }
  log(`Public verification passed: PI Desktop v${version}`);
  return { release, latest };
}

function sshRuntimeFromEnvironment(environment = process.env) {
  const sshpassPath = String(environment.PI_SITE_SSHPASS_PATH || "").trim();
  const sshPath = String(environment.PI_SITE_SSH_PATH || "").trim();
  if (!sshpassPath && !sshPath) return null;
  if (!sshpassPath || !sshPath) throw new Error("PI_SITE_SSHPASS_PATH and PI_SITE_SSH_PATH must be provided together");
  if (!path.isAbsolute(sshpassPath) || !path.isAbsolute(sshPath)) throw new Error("Explicit SSH runtime paths must be absolute");
  if (!fs.existsSync(sshpassPath) || !fs.existsSync(sshPath)) throw new Error("Explicit SSH runtime files do not exist");
  return { available: true, path: sshpassPath, sshPath };
}

async function readSecret(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Set PI_SITE_SSH_PASSWORD or PI_SITE_SSH_KEY for non-interactive deployment");
  }
  readline.emitKeypressEvents(process.stdin);
  const previousRaw = process.stdin.isRaw;
  process.stdout.write(question);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      process.stdin.off("keypress", onKeypress);
      process.stdin.setRawMode(previousRaw || false);
      process.stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onKeypress = (text, key) => {
      if (key && key.ctrl && key.name === "c") return finish(new Error("Deployment cancelled"));
      if (key && (key.name === "return" || key.name === "enter")) return finish();
      if (key && key.name === "backspace") value = value.slice(0, -1);
      else if (text && !/\r|\n/.test(text)) value += text;
    };
    process.stdin.on("keypress", onKeypress);
  });
}

async function ensureNewerThanPublic(baseUrl, version) {
  const current = await requestJson(`${baseUrl}/api/v1/release`);
  if (compareVersions(version, current.version) <= 0) {
    throw new Error(`package.json version ${version} must be greater than public version ${current.version}`);
  }
  log(`Version preflight passed: public v${current.version} -> local v${version}`);
}

async function buildRelease(options, packageJson) {
  if (!options.skipTests) run(process.execPath, ["--test", ...testFiles()], "Running unit tests");
  run(process.execPath, ["tools/pack.js", "--update", `--update-url=${options.baseUrl}/update/latest.json`, "--zip"], "Building portable and update packages", {
    env: { PI_UPDATE_NOTES: options.notes },
  });
  buildInstaller(packageJson.version, packageJson.name);
  await prepareRelease({
    baseUrl: options.baseUrl,
    version: packageJson.version,
    notes: options.notes,
    sourceRoot: path.join(ROOT, "release"),
    outputRoot: path.join(ROOT, "release", "site"),
  });
  log(`Release files prepared for v${packageJson.version}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(fs.readFileSync(PACKAGE_FILE, "utf8"));
  const version = packageJson.version;
  versionTuple(version);
  await ensureNewerThanPublic(options.baseUrl, version);

  if (!options.deployOnly) await buildRelease(options, packageJson);
  const releaseJson = JSON.parse(fs.readFileSync(path.join(ROOT, "release", "site", "release.json"), "utf8"));
  if (releaseJson.version !== version || releaseJson.product !== "PI Desktop") {
    throw new Error("Prepared release does not match package.json or the PI Desktop product name");
  }
  if (options.buildOnly) {
    log(`Build-only completed: PI Desktop v${version}`);
    return;
  }

  const archive = createDeployArchive(version);
  try {
    const preparedRuntime = sshRuntimeFromEnvironment() || await sshRuntime.ensureSshpass();
    if (!preparedRuntime.available) throw new Error(preparedRuntime.reason || "Bundled SSH runtime is unavailable");
    fs.mkdirSync(path.dirname(options.knownHostsFile), { recursive: true });
    let password = options.password;
    if (!options.keyAuth && !options.identityFile && !password) password = await readSecret("SSH password (one authentication, no retries): ");
    const invocation = buildSshInvocation({ ...options, version }, preparedRuntime, password);
    log(`Opening one SSH connection to ${options.user}@${options.host}:${options.port}`);
    await uploadArchive(archive, invocation);
    await verifyPublicRelease(options.baseUrl, version);
    log(`Published PI Desktop v${version} with one SSH connection`);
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
  buildSshInvocation,
  compareVersions,
  createDeployArchive,
  createDeployStage,
  linkTree,
  parseArgs,
  sshRuntimeFromEnvironment,
  uploadArchive,
  verifyPublicRelease,
  versionTuple,
};
