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

  async installPi(piRuntime) {
    const active = this.channels.activeChannel();
    const restorableFile =
      this.isChannelIdle(active) && active.sessionFile && !active.sessionFile.startsWith("ephemeral-")
        ? active.sessionFile
        : null;
    this.stopIdleChannels();
    const result = await piRuntime.installOrUpdatePi();
    if (!result.updated || !restorableFile) {
      return { ...result, restarted: false, bundle: null };
    }
    return { ...result, ...(await this.restoreActive(restorableFile)) };
  }
}

module.exports = { ResourceReloader };
