"use strict";

class ResourceReloader {
  constructor(channelManager, isChannelIdle) {
    this.channels = channelManager;
    this.isChannelIdle = isChannelIdle;
  }

  stopIdleChannels() {
    const active = this.channels.activeChannel();
    const activeWasIdle = this.isChannelIdle(active);
    const activeFile = activeWasIdle ? active.sessionFile : null;

    this.channels.stopStartingChannels();
    for (const channel of [...this.channels.pool.values()]) {
      if (!this.isChannelIdle(channel)) continue;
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
    return this.restoreActive(this.stopIdleChannels());
  }

  async installPi(maintenance) {
    let restorableFile = null;
    let maintenanceStarted = false;
    try {
      const result = await maintenance.install({
        beforeStart: () => {
          maintenanceStarted = true;
          restorableFile = this.stopIdleChannels();
        },
      });
      if (!restorableFile) return { ...result, restarted: false, bundle: null };
      return { ...result, ...(await this.restoreActive(restorableFile)) };
    } catch (error) {
      if (maintenanceStarted && restorableFile) {
        try {
          await this.restoreActive(restorableFile);
        } catch (restoreError) {
          error.message += `；恢复当前会话失败：${restoreError && restoreError.message ? restoreError.message : restoreError}`;
        }
      }
      throw error;
    }
  }
}

module.exports = { ResourceReloader };
