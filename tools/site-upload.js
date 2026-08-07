"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const DEFAULT_IDLE_WARNING_MS = 45_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_COMPLETION_GRACE_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000];
const MAX_REMOTE_ERROR_CHARS = 4096;
const READY_PATTERN = /(?:^|\n)\[site-upload\] PI_DESKTOP_UPLOAD_READY offset=(\d+) size=(\d+)(?:\r?\n|$)/;
const DEPLOY_PATTERN = /(?:^|\n)\[site-deploy\] PI_DESKTOP_DEPLOY_OK version=\d+\.\d+\.\d+(?:\r?\n|$)/;
const TERMINAL_SSH_PATTERN = /(?:Read from remote host .*?: (?:Connection timed out|Connection reset)|client_loop: send disconnect|Connection (?:timed out|reset|closed)|Broken pipe|kex_exchange_identification|Connection refused|No route to host)/i;
const AUTH_FAILURE_PATTERN = /(?:Permission denied|Host key verification failed|Too many authentication failures|no such identity|Load key .*?:|incorrect passphrase)/i;

function log(message) {
  process.stdout.write(`[site-publish] ${message}\n`);
}

function formatWaitDuration(milliseconds) {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes} minute${minutes === 1 ? "" : "s"}${remainder ? ` ${remainder} seconds` : ""}`;
}

function buildRemoteCommand(version, size, sha256) {
  if (!/^\d+\.\d+\.\d+$/.test(String(version || ""))) throw new Error(`Invalid semantic version: ${version}`);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`Invalid archive size: ${size}`);
  if (!/^[a-f0-9]{64}$/.test(String(sha256 || ""))) throw new Error("Invalid archive SHA-256");
  const uploadId = `${version}-${sha256.slice(0, 16)}`;
  return [
    "set -eu",
    "umask 077",
    "upload_root=/opt/pi-desktop-upload",
    "install -d -m 700 \"$upload_root\"",
    "find \"$upload_root\" -mindepth 1 -maxdepth 1 -type f -mtime +2 ! -name '*.lock' -delete",
    `archive="$upload_root/pi-desktop-site-${uploadId}.tar.part"`,
    "complete=\"$archive.complete\"",
    "lock=\"$archive.lock\"",
    "incoming=",
    "heartbeat_pid=",
    "cleanup() { if [ -n \"$heartbeat_pid\" ]; then kill \"$heartbeat_pid\" 2>/dev/null || true; fi; if [ -n \"$incoming\" ]; then rm -rf -- \"$incoming\"; fi; rm -f -- \"$lock\"; }",
    "trap cleanup EXIT HUP INT TERM",
    "exec 8>\"$lock\"",
    "flock -n 8 || { printf '[site-upload] ERROR: another upload owns this archive lock\\n' >&2; exit 75; }",
    `if [ -f "$complete" ]; then printf '[site-deploy] PI_DESKTOP_DEPLOY_OK version=${version}\\n'; exit 0; fi`,
    `if [ -f /opt/pi-desktop-site/releases/release.json ] && grep -Eq '"version"[[:space:]]*:[[:space:]]*"${version}"' /opt/pi-desktop-site/releases/release.json; then touch "$complete"; rm -f "$archive"; printf '[site-deploy] PI_DESKTOP_DEPLOY_OK version=${version}\\n'; exit 0; fi`,
    "if [ -f \"$archive\" ]; then offset=$(stat -c %s \"$archive\"); else offset=0; fi",
    `if [ "$offset" -gt ${size} ]; then rm -f "$archive"; offset=0; fi`,
    `printf '[site-upload] PI_DESKTOP_UPLOAD_READY offset=%s size=${size}\\n' "$offset"`,
    `remaining=$(( ${size} - offset ))`,
    "if [ \"$remaining\" -gt 0 ]; then (while sleep 15; do printf '[site-upload] transfer heartbeat\\n'; done) & heartbeat_pid=$!; head -c \"$remaining\" >> \"$archive\"; kill \"$heartbeat_pid\" 2>/dev/null || true; wait \"$heartbeat_pid\" 2>/dev/null || true; heartbeat_pid=; fi",
    "received=$(stat -c %s \"$archive\")",
    `if [ "$received" -ne ${size} ]; then printf '[site-upload] PI_DESKTOP_UPLOAD_INCOMPLETE offset=%s size=${size}\\n' "$received" >&2; exit 75; fi`,
    "actual_sha=$(sha256sum \"$archive\" | awk '{print $1}')",
    `if [ "$actual_sha" != "${sha256}" ]; then rm -f "$archive"; printf '[site-upload] ERROR: archive SHA-256 mismatch\\n' >&2; exit 76; fi`,
    "incoming=$(mktemp -d /opt/pi-desktop-incoming.XXXXXX)",
    "tar --warning=no-timestamp -xf \"$archive\" -C \"$incoming\"",
    `bash "$incoming/deploy-release.sh" ${version} "$incoming"`,
    "touch \"$complete\"",
    "rm -f \"$archive\"",
  ].join("; ");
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

function uploadFailure(message, code, retryable, stderr = "") {
  const details = String(stderr || "").trim();
  const error = new Error(`${message}${details ? `: ${details}` : ""}`);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function numberOption(value, fallback, allowZero = false) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : fallback;
}

function runUploadAttempt(archive, invocation, spawnImpl, options, callbacks) {
  return new Promise((resolve, reject) => {
    const size = invocation.upload.size;
    const idleWarningMs = numberOption(options.idleWarningMs, DEFAULT_IDLE_WARNING_MS);
    const idleTimeoutMs = numberOption(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
    const readyTimeoutMs = numberOption(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS);
    const completionGraceMs = numberOption(options.completionGraceMs, DEFAULT_COMPLETION_GRACE_MS, true);
    const terminalErrorGraceMs = numberOption(options.terminalErrorGraceMs, 100, true);
    let source = null;
    let offset = null;
    let sentThisAttempt = 0;
    let lastProgressAt = Date.now();
    let idleWarningShown = false;
    let inputFinished = false;
    let remoteCompleted = false;
    let stdoutTail = "";
    let stderrTail = "";
    let closed = false;
    let watchdog;
    let completionTimer;
    let terminalTimer;
    const child = spawnImpl(invocation.command, invocation.args, {
      cwd: ROOT,
      env: {
        ...process.env,
        ...invocation.env,
        PATH: `${path.dirname(invocation.command)}${path.delimiter}${process.env.PATH || ""}`,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    const cleanup = () => {
      if (watchdog) clearInterval(watchdog);
      if (completionTimer) clearTimeout(completionTimer);
      if (terminalTimer) clearTimeout(terminalTimer);
    };
    const complete = (terminateWrapper = false) => {
      if (closed) return;
      closed = true;
      cleanup();
      source?.destroy();
      if (terminateWrapper) terminateUploadProcess(child);
      resolve();
    };
    const fail = (error, terminate = true) => {
      if (closed) return;
      closed = true;
      cleanup();
      if (source) {
        source.unpipe(child.stdin);
        source.destroy();
      }
      if (terminate) terminateUploadProcess(child);
      reject(error);
    };
    const startSource = (confirmedOffset) => {
      offset = confirmedOffset;
      lastProgressAt = Date.now();
      callbacks.onReady(confirmedOffset);
      if (confirmedOffset === size) {
        child.stdin.end();
        return;
      }
      source = fs.createReadStream(archive, { start: confirmedOffset, highWaterMark: 1024 * 1024 });
      source.on("error", (error) => fail(uploadFailure(`Archive read failed (${error.message})`, "ARCHIVE_READ_FAILED", false)));
      source.on("data", (chunk) => {
        if (closed) return;
        const now = Date.now();
        if (idleWarningShown) {
          log(`Upload resumed after waiting ${formatWaitDuration(now - lastProgressAt)}`);
          idleWarningShown = false;
        }
        sentThisAttempt += chunk.length;
        lastProgressAt = now;
        callbacks.onProgress(confirmedOffset + sentThisAttempt, chunk.length);
      });
      source.pipe(child.stdin);
    };

    child.once("error", (error) => {
      fail(uploadFailure(`Could not start SSH (${error.message})`, "SSH_SPAWN_FAILED", false), false);
    });
    child.stdout.on("data", (chunk) => {
      if (closed) return;
      const text = chunk.toString("utf8");
      stdoutTail = `${stdoutTail}${text}`.slice(-MAX_REMOTE_ERROR_CHARS);
      process.stdout.write(chunk);
      if (offset === null) {
        const ready = stdoutTail.match(READY_PATTERN);
        if (ready) {
          const confirmedOffset = Number(ready[1]);
          const confirmedSize = Number(ready[2]);
          if (confirmedSize !== size || !Number.isSafeInteger(confirmedOffset) || confirmedOffset < 0 || confirmedOffset > size) {
            fail(uploadFailure("Remote returned an invalid upload offset", "INVALID_REMOTE_OFFSET", false, stdoutTail));
            return;
          }
          startSource(confirmedOffset);
        }
      }
      if (!remoteCompleted && DEPLOY_PATTERN.test(stdoutTail)) {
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
      if (closed) return;
      const text = chunk.toString("utf8");
      stderrTail = `${stderrTail}${text}`.slice(-MAX_REMOTE_ERROR_CHARS);
      process.stderr.write(chunk);
      if (TERMINAL_SSH_PATTERN.test(stderrTail) && !terminalTimer) {
        terminalTimer = setTimeout(() => {
          fail(uploadFailure("SSH connection was interrupted", "SSH_CONNECTION_LOST", true, stderrTail));
        }, terminalErrorGraceMs);
      }
    });
    child.stdin.on("finish", () => { inputFinished = true; });
    child.stdin.on("error", (error) => {
      fail(uploadFailure(`SSH upload pipe closed (${error.code || error.message})`, "SSH_PIPE_CLOSED", true, stderrTail));
    });
    child.on("close", (code) => {
      process.stdout.write("\n");
      if (closed) return;
      if (remoteCompleted) {
        complete();
        return;
      }
      const authFailure = AUTH_FAILURE_PATTERN.test(stderrTail);
      const terminalFailure = TERMINAL_SSH_PATTERN.test(stderrTail);
      const retryable = !authFailure && (terminalFailure || code === 75 || code === 255 || inputFinished);
      const label = code === 0
        ? "SSH closed before the verified deploy marker"
        : `SSH deployment failed with exit code ${code}`;
      fail(uploadFailure(label, authFailure ? "SSH_AUTH_FAILED" : "SSH_ATTEMPT_FAILED", retryable, stderrTail), false);
    });

    const intervalMs = Math.min(1000, Math.max(10, Math.floor(Math.min(idleTimeoutMs, readyTimeoutMs) / 4)));
    watchdog = setInterval(() => {
      if (closed || remoteCompleted) return;
      const idleFor = Date.now() - lastProgressAt;
      if (offset === null && idleFor >= readyTimeoutMs) {
        fail(uploadFailure(`SSH did not return an upload offset within ${formatWaitDuration(readyTimeoutMs)}`, "SSH_READY_TIMEOUT", true, stderrTail));
        return;
      }
      if (offset === null || inputFinished) return;
      if (idleFor >= idleTimeoutMs) {
        process.stdout.write("\n");
        fail(uploadFailure(`SSH upload stalled for ${formatWaitDuration(idleTimeoutMs)}`, "SSH_UPLOAD_STALLED", true, stderrTail));
        return;
      }
      if (!idleWarningShown && idleFor >= idleWarningMs) {
        idleWarningShown = true;
        process.stdout.write("\n");
        log(
          `Upload temporarily paused for ${formatWaitDuration(idleFor)}; ` +
          `waiting up to ${formatWaitDuration(idleTimeoutMs)} before reconnecting`,
        );
      }
    }, intervalMs);
  });
}

function delay(milliseconds) {
  return milliseconds > 0 ? new Promise((resolve) => setTimeout(resolve, milliseconds)) : Promise.resolve();
}

async function uploadArchive(archive, invocation, spawnImpl = spawn, options = {}) {
  const size = fs.statSync(archive).size;
  if (!invocation || invocation.authType !== "key") {
    throw new Error("Resumable site publication requires SSH key or SSH Agent authentication");
  }
  if (!invocation.upload || invocation.upload.size !== size || !/^[a-f0-9]{64}$/.test(invocation.upload.sha256 || "")) {
    throw new Error("SSH invocation does not match the deployment archive");
  }
  const configuredAttempts = Number(options.maxAttempts);
  const maxAttempts = Number.isInteger(configuredAttempts) && configuredAttempts > 0
    ? configuredAttempts
    : DEFAULT_MAX_ATTEMPTS;
  const retryDelays = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep || delay;
  const startedAt = Date.now();
  let wireBytes = 0;
  let lastReport = 0;
  let lastError;
  let attemptsMade = 0;

  const reportProgress = (absoluteBytes, addedBytes) => {
    wireBytes += addedBytes;
    const now = Date.now();
    if (now - lastReport < 1000 && absoluteBytes !== size) return;
    lastReport = now;
    const elapsedSeconds = Math.max((now - startedAt) / 1000, 0.001);
    const bytesPerSecond = wireBytes / elapsedSeconds;
    const etaSeconds = bytesPerSecond > 0 ? Math.max(0, Math.round((size - absoluteBytes) / bytesPerSecond)) : 0;
    const eta = etaSeconds >= 60
      ? `${Math.floor(etaSeconds / 60)}m ${etaSeconds % 60}s`
      : `${etaSeconds}s`;
    process.stdout.write(
      `\r[site-publish] Uploading ${((absoluteBytes / size) * 100).toFixed(1)}% ` +
      `(${(bytesPerSecond / 1024 / 1024).toFixed(1)} MiB/s, ETA ${eta})  `,
    );
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attemptsMade = attempt;
    try {
      await runUploadAttempt(archive, invocation, spawnImpl, options, {
        onReady(offset) {
          if (offset > 0) {
            log(
              `Remote confirmed ${(offset / 1024 / 1024).toFixed(1)} MiB ` +
              `(${((offset / size) * 100).toFixed(1)}%); resuming from that offset`,
            );
          }
        },
        onProgress: reportProgress,
      });
      return;
    } catch (error) {
      lastError = error;
      if (!error.retryable || attempt >= maxAttempts) break;
      const configuredDelay = Number(retryDelays[Math.min(attempt - 1, retryDelays.length - 1)]);
      const retryDelayMs = Number.isFinite(configuredDelay) && configuredDelay >= 0 ? configuredDelay : 0;
      log(`SSH upload attempt ${attempt}/${maxAttempts} was interrupted; the remote partial archive was retained`);
      log(`Reconnecting with the SSH key in ${formatWaitDuration(retryDelayMs)} to verify the remote offset`);
      await sleep(retryDelayMs);
    }
  }

  const attemptsLabel = attemptsMade === 1 ? "1 attempt" : `${attemptsMade} attempts`;
  throw new Error(`${lastError ? lastError.message : "SSH upload failed"}; recovery exhausted after ${attemptsLabel}`);
}

module.exports = {
  buildRemoteCommand,
  formatWaitDuration,
  uploadArchive,
};
