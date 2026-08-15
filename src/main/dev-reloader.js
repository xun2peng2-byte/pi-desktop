"use strict";

const fs = require("node:fs");

const DEFAULT_DEBOUNCE_MS = 200;
const DEFAULT_POLL_MS = 250;

class DevReloadController {
  constructor({
    app,
    getWindow,
    allChannelsIdle,
    watchRoots,
    saveRestartRecovery = () => {},
    logger = () => {},
    watch = fs.watch,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    pollMs = DEFAULT_POLL_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  }) {
    this.app = app;
    this.getWindow = getWindow;
    this.allChannelsIdle = allChannelsIdle;
    this.watchRoots = watchRoots;
    this.saveRestartRecovery = saveRestartRecovery;
    this.logger = logger;
    this.watch = watch;
    this.debounceMs = debounceMs;
    this.pollMs = pollMs;
    this.setTimeout = setTimeoutFn;
    this.clearTimeout = clearTimeoutFn;
    this.setInterval = setIntervalFn;
    this.clearInterval = clearIntervalFn;
    this.watchers = [];
    this.debounceTimer = null;
    this.idleTimer = null;
    this.rendererPending = false;
    this.appPending = false;
    this.relaunching = false;
  }

  start() {
    for (const { kind, path } of this.watchRoots) {
      const onChange = () => this.notify(kind);
      let watcher;
      try {
        watcher = this.watch(path, { recursive: true, persistent: false }, onChange);
      } catch (error) {
        this.logger(`递归监听不可用，回退到单层监听：${error.code || error.message}`);
        watcher = this.watch(path, { persistent: false }, onChange);
      }
      this.watchers.push(watcher);
    }
  }

  notify(kind) {
    if (kind === "renderer") this.rendererPending = true;
    else this.appPending = true;
    if (this.debounceTimer) this.clearTimeout(this.debounceTimer);
    this.debounceTimer = this.setTimeout(() => {
      this.debounceTimer = null;
      this.flush();
    }, this.debounceMs);
  }

  flush() {
    if (this.relaunching) return;
    if (!this.allChannelsIdle()) {
      this.waitForIdle();
      return;
    }
    this.stopWaitingForIdle();
    if (this.appPending) {
      this.appPending = false;
      this.rendererPending = false;
      this.relaunching = true;
      this.logger("主进程源码已变化，当前会话空闲后重启应用");
      this.saveRestartRecovery();
      this.app.relaunch({ args: process.argv.slice(1) });
      this.app.exit(0);
      return;
    }
    if (!this.rendererPending) return;
    this.rendererPending = false;
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return;
    this.logger("renderer 源码已变化，重载页面");
    win.webContents.reloadIgnoringCache();
  }

  waitForIdle() {
    if (this.idleTimer) return;
    this.idleTimer = this.setInterval(() => this.flush(), this.pollMs);
  }

  stopWaitingForIdle() {
    if (!this.idleTimer) return;
    this.clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  stop() {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.debounceTimer) this.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.stopWaitingForIdle();
  }
}

module.exports = { DevReloadController };
