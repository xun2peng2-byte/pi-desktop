"use strict";

// One SSH exec channel owns its timeout, abort signal and bounded output buffer.
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;

class TailCapture {
  constructor(limit = MAX_CAPTURE_BYTES) {
    this.limit = limit;
    this.parts = [];
    this.bytes = 0;
    this.totalBytes = 0;
  }

  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.totalBytes += buffer.length;
    this.parts.push(buffer);
    this.bytes += buffer.length;
    while (this.bytes > this.limit && this.parts.length > 1) {
      this.bytes -= this.parts.shift().length;
    }
    if (this.bytes > this.limit && this.parts.length === 1) {
      this.parts[0] = this.parts[0].subarray(this.parts[0].length - this.limit);
      this.bytes = this.parts[0].length;
    }
  }

  text() {
    return Buffer.concat(this.parts).toString("utf8");
  }
}


function runExec(client, command, options = {}) {
  return new Promise((resolve, reject) => {
    let channel = null;
    let settled = false;
    let reason = null;
    let grace;
    let exitCode = null;
    let exitSignal = null;
    const capture = new TailCapture();
    const { signal } = options;
    const seconds = Math.max(1, Math.min(600, Number(options.timeoutSeconds) || DEFAULT_TIMEOUT_SECONDS));
    const timer = setTimeout(() => stop("timeout"), seconds * 1000);
    const onAbort = () => stop("cancelled");

    function detach() {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
    }

    function finish() {
      if (settled) return;
      settled = true;
      detach();
      resolve({
        output: capture.text(), exitCode, signal: exitSignal,
        reason: reason || (exitCode === null && !exitSignal ? "disconnected" : "completed"),
        timedOut: reason === "timeout", cancelled: reason === "cancelled",
        truncated: capture.totalBytes > capture.bytes, totalBytes: capture.totalBytes,
      });
    }

    function stop(cause) {
      if (settled || reason) return;
      reason = cause;
      detach();
      if (!channel) return finish();
      grace = setTimeout(finish, 3000);
      try { channel.signal("KILL"); } catch { /* SSH server may not support signals */ }
      try { channel.close(); } catch { /* already closed */ }
    }

    function failed(error) {
      if (settled) return;
      settled = true;
      detach();
      reject(error);
    }

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    // The timeout also covers acquiring the exec channel. A late channel
    // must never receive the command after the caller has cancelled.
    try {
      client.exec("sh -s", (error, stream) => {
        if (error) return failed(error);
        stream.on("error", () => {});
        if (settled) {
          try { stream.close(); } catch { /* already closed */ }
          return;
        }
        channel = stream;
        stream.on("data", chunk => capture.push(chunk));
        stream.stderr.on("data", chunk => capture.push(chunk));
        stream.on("exit", (code, signalName) => {
          exitCode = Number.isInteger(code) ? code : null;
          exitSignal = signalName || null;
          if (!reason) {
            reason = "completed";
            detach();
            grace = setTimeout(finish, 3000);
          }
        });
        stream.once("close", finish);
        try { stream.end(`${command}\n`); } catch (error) {
          failed(error);
          try { stream.close(); } catch { /* already closed */ }
        }
      });
    } catch (error) {
      failed(error);
    }
  });
}

module.exports = { runExec, TailCapture };
