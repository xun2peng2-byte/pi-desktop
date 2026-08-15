"use strict";

const { errorResult } = require("./ipc-result");

class UpdateController {
  constructor({ app, ipcMain, updater, sendToRenderer, killAllChannels, saveRestartRecovery = () => {} }) {
    this.app = app;
    this.ipcMain = ipcMain;
    this.updater = updater;
    this.sendToRenderer = sendToRenderer;
    this.killAllChannels = killAllChannels;
    this.saveRestartRecovery = saveRestartRecovery;
    this.status = { isRepo: false, behind: 0, ahead: 0, commits: [] };
    this.checkPromise = null;
    this.httpRestartPending = false;
    this.relaunchScheduled = false;
  }

  registerIpc() {
    this.ipcMain.handle("git:checkUpdates", () => this.check({ manual: true }));
    this.ipcMain.handle("git:getStatus", () => this.status);
    this.ipcMain.handle("git:update", () => this.apply());
    this.ipcMain.handle("app:relaunch", () => this.scheduleRelaunch());
    this.ipcMain.handle("git:relaunch", () => this.scheduleRelaunch());
  }

  scheduleRelaunch() {
    if (this.relaunchScheduled) return { ok: true, alreadyScheduled: true };
    this.relaunchScheduled = true;
    setTimeout(() => {
      this.saveRestartRecovery();
      this.killAllChannels();
      if (!this.httpRestartPending) this.app.relaunch();
      this.app.exit(0);
    }, 400);
    return { ok: true, alreadyScheduled: false };
  }

  async check({ manual = false } = {}) {
    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = (async () => {
      const status = await this.updater.checkForUpdates(this.app.getAppPath(), {
        currentVersion: this.app.getVersion(),
      });
      status.checkedAt = Date.now();
      const isNew = status.behind > 0 && status.behind !== (this.status.behind || 0);
      this.status = status;
      this.sendToRenderer("git:updateStatus", status);
      if (!manual && isNew) this.sendToRenderer("git:updateToast", status);
      return status;
    })();
    try {
      return await this.checkPromise;
    } finally {
      this.checkPromise = null;
    }
  }

  async apply() {
    try {
      const result = await this.updater.applyUpdate(this.app.getAppPath(), this.status, {
        currentVersion: this.app.getVersion(),
      });
      if (result && result.ok && result.http) this.httpRestartPending = true;
      return result;
    } catch (error) {
      return { ...errorResult(error), detail: error && error.stack ? String(error.stack) : null, steps: [] };
    }
  }
}

module.exports = { UpdateController };
