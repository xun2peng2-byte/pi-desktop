// 串行管理桌面更新检查、通知和用户确认后的下载与重启。
"use strict";

const { errorResult } = require("./ipc-result");

class UpdateController {
  constructor({ app, ipcMain, updater, sendToRenderer, openInstaller, killAllChannels, saveRestartRecovery = () => {}, notifyDesktop = () => {} }) {
    this.app = app;
    this.ipcMain = ipcMain;
    this.updater = updater;
    this.openInstaller = openInstaller;
    this.sendToRenderer = sendToRenderer;
    this.killAllChannels = killAllChannels;
    this.saveRestartRecovery = saveRestartRecovery;
    this.notifyDesktop = notifyDesktop;
    this.status = { isRepo: false, behind: 0, ahead: 0, commits: [] };
    this.announcedVersion = null;
    this.checkPromise = null;
    this.applyPromise = null;
    this.httpRestartPending = false;
    this.relaunchScheduled = false;
  }

  registerIpc() {
    this.ipcMain.handle("git:checkUpdates", () => this.check({ manual: true }));
    this.ipcMain.handle("git:getStatus", () => this.status);
    this.ipcMain.handle("git:update", () => this.apply());
    this.ipcMain.handle("app:relaunch", () => this.scheduleRelaunch());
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

  /** 合并并发检查。同一 HTTP 版本只自动提醒一次，暂时的网络错误不重置提醒。 */
  async check({ manual = false } = {}) {
    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = (async () => {
      const checked = await this.updater.checkForUpdates(this.app.getAppPath(), {
        currentVersion: this.app.getVersion(),
      });
      const status = { ...checked, checkedAt: Date.now() };
      if (status.behind === 0 && !status.error) this.announcedVersion = null;
      const version = status.mode === "http" ? status.latestVersion : "git";
      const isNew = status.behind > 0 && this.announcedVersion !== version;
      if (isNew && !manual) this.announcedVersion = version;
      this.status = status;
      this.sendToRenderer("git:updateStatus", status);
      if (!manual && isNew) this.announceUpdate(status);
      return status;
    })();
    try {
      return await this.checkPromise;
    } finally {
      this.checkPromise = null;
    }
  }

  /** 首次发现新版本：应用内 toast + 系统通知（窗口在前台时由主进程跳过系统通知，避免重复打扰） */
  announceUpdate(status) {
    this.sendToRenderer("git:updateToast", status);
    const action = status.packageType === "mac-dmg" ? "点击应用内更新按钮下载安装包。" : "点击应用内更新按钮即可升级。";
    const body = status.mode === "http"
      ? `v${status.latestVersion || "?"} 可更新（当前 v${status.currentVersion || "?"}），${action}`
      : `main 分支新增 ${status.behind} 个提交，点击应用内更新按钮即可升级并重启。`;
    this.notifyDesktop({ title: "PI Desktop 有新版本", body });
  }

  async apply() {
    if (this.applyPromise) return this.applyPromise;
    this.applyPromise = this.runUpdate();
    try {
      return await this.applyPromise;
    } finally {
      if (!this.httpRestartPending) this.applyPromise = null;
    }
  }

  /** 按用户点击时选定的渠道下载。手动安装不会进入自动退出和替换流程。 */
  async runUpdate() {
    try {
      const result = await this.updater.applyUpdate(this.app.getAppPath(), this.status, {
        currentVersion: this.app.getVersion(),
        onProgress: (progress) => this.sendToRenderer("git:updateProgress", progress),
        ...(this.status.packageType === "mac-dmg" && {
          downloadDir: this.app.getPath("downloads"), openInstaller: this.openInstaller,
        }),
      });
      if (result && result.ok && result.http) this.httpRestartPending = true;
      return result;
    } catch (error) {
      return { ...errorResult(error), detail: error && error.stack ? String(error.stack) : null, steps: [] };
    }
  }
}

module.exports = { UpdateController };
