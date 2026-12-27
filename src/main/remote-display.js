"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { createInterface } = require("node:readline");

const REARM_MS = 250;
const START_TIMEOUT_MS = 15000;
const CONFIRM_MS = 8000;
const RETRY_MS = 60000;

function startWindowsDisplay() {
  const exe = path.resolve(__dirname, "../../runtime/native/windows-ui/remote-display.exe");
  const child = spawn(exe, [], { cwd: __dirname, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => child.emit("display", line));
  child.stdin.on("error", error => child.emit("error", error));
  return child;
}

// The Electron main process owns the sleep blocker. This helper controls the
// display only. It has no network listener and exits on EOF even after a crash.
class RemoteDisplay {
  constructor({ onChange, start = startWindowsDisplay,
    setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout }) {
    this.onChange = onChange;
    this.start = start;
    this.later = later;
    this.cancel = cancel;
    this.state = "inactive";
    this.active = false;
  }

  change(state) {
    if (this.state === state) return;
    this.state = state;
    this.onChange();
  }

  schedule(ms) {
    this.cancel(this.timer);
    this.timer = this.later(() => this.check(), ms);
    this.timer?.unref?.();
  }

  enable(retry = false) {
    if (this.active && !retry) return;
    this.active = true;
    if (this.child && !this.ready) return;
    if (retry && this.state === "pending") return;
    this.check();
  }

  check() {
    if (!this.active) return;
    if (!this.child) return this.connect();
    if (!this.ready) return this.failed();
    if (this.state === "off") return;
    if (this.state === "pending") {
      this.change("unconfirmed");
      return this.schedule(RETRY_MS);
    }
    this.change("pending");
    this.schedule(CONFIRM_MS);
    this.child.stdin.write("off\n");
  }

  connect() {
    this.change("starting");
    this.ready = false;
    let child;
    try { child = this.child = this.start(); }
    catch { return this.failed(); }
    this.schedule(START_TIMEOUT_MS);
    const lost = () => { if (child === this.child) this.failed(); };
    child.on("error", lost);
    child.once("close", lost);
    child.on("display", state => {
      if (child !== this.child) return;
      if (state === "ready") {
        this.ready = true;
        this.check();
      } else if (state === "off") {
        this.cancel(this.timer);
        this.change("off");
      } else if ((state === "on" || state === "dim") && this.state === "off") {
        // Windows wakes a panel on input. Coalesce notifications without
        // intercepting keys or interfering with agent and local input.
        this.change("rearming");
        if (this.ready) this.schedule(REARM_MS);
      }
    });
  }

  failed() {
    const child = this.child;
    this.child = null;
    child?.kill();
    this.change("error");
    this.schedule(RETRY_MS);
  }

  stop(wake = false) {
    this.active = false;
    this.cancel(this.timer);
    const child = this.child;
    this.child = null;
    if (child) {
      child.stdin.end(wake && this.ready ? "on\n" : "");
      const kill = setTimeout(() => child.kill(), 3000);
      kill.unref();
      child.once("close", () => clearTimeout(kill));
    }
    this.state = "inactive";
  }
}

module.exports = { RemoteDisplay, startWindowsDisplay };
