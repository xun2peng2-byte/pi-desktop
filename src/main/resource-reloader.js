"use strict";

const { errorText } = require("./error-text");

class ResourceReloader {
  constructor(channelManager, isChannelIdle, { afterInstall } = {}) {
    this.channels = channelManager;
    this.isChannelIdle = isChannelIdle;
    this.afterInstall = afterInstall;
  }

  stopIdleChannels({ piOnly = false } = {}) {
    const active = this.channels.activeChannel();
    const affected = channel => !piOnly || !channel?.backend || channel.backend === "pi";
    const activeWasIdle = affected(active) && this.isChannelIdle(active);
    const activeFile = activeWasIdle ? (active.freshEmpty ? "ephemeral-empty" : active.sessionFile) : null;

    this.channels.stopStartingChannels({ piOnly });
    for (const channel of [...this.channels.pool.values()]) {
      if (!affected(channel) || !this.isChannelIdle(channel)) continue;
      this.channels.pool.delete(channel.sessionFile);
      channel.client.stop();
    }
    return activeFile;
  }

  async restoreActive(activeFile) {
    if (!activeFile) return { restarted: false, bundle: null };
    if (!activeFile.startsWith("ephemeral-")) {
      return { restarted: true, bundle: await this.channels.switchToSession(activeFile) };
    }
    return {
      restarted: true,
      bundle: await this.channels.connectProject(this.channels.getCurrentCwd()),
    };
  }

  async restartIdleChannels() {
    const file = this.stopIdleChannels({ piOnly: true });
    this.channels.invalidateAllBundles?.();
    if (!file && this.isChannelIdle(this.channels.activeChannel())) {
      return { restarted: false, bundle: await this.channels.getActiveBundle() };
    }
    return this.restoreActive(file);
  }

  async installPi(maintenance) {
    let restorableFile = null;
    let maintenanceStarted = false;
    try {
      const result = await maintenance.install({
        beforeStart: () => {
          if (!this.channels.allChannelsIdle()) throw new Error("Pi 更新需要所有会话结束（包括后台任务、识图与待确认操作），请稍后重试");
          this.channels.setMaintenanceActive?.(true);
          maintenanceStarted = true;
          restorableFile = this.stopIdleChannels();
        },
      });
      // 新内核的 Pi 进程尚未启动：先整理与版本相关的用户数据，再恢复会话。
      this.afterInstall?.();
      this.channels.setMaintenanceActive?.(false);
      if (!restorableFile) return { ...result, restarted: false, bundle: null };
      return { ...result, ...(await this.restoreActive(restorableFile)) };
    } catch (error) {
      this.channels.setMaintenanceActive?.(false);
      if (maintenanceStarted && restorableFile) {
        try {
          await this.restoreActive(restorableFile);
        } catch (restoreError) {
          error.message += `；恢复当前会话失败：${errorText(restoreError)}`;
        }
      }
      throw error;
    } finally {
      this.channels.setMaintenanceActive?.(false);
    }
  }
}

module.exports = { ResourceReloader };
