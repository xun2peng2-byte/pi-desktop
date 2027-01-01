"use strict";

const { errorText } = require("./error-text");

function createChannelSpares(ctx) {
  const {
    pool,
    spareInflight,
    isChannelBusy,
    isChannelIdle,
    activeChannel,
    disposeChannel,
    ensureChannelCapacity,
    spawnChannel,
    reapPool,
    smokeLog,
    getFindIdleProjectChannel,
    getPreferredBackend = null,
    hasSharedAcpHost = null,
    channelBundle = null,
  } = ctx;

  function preferredBackend() {
    return (typeof getPreferredBackend === "function" && getPreferredBackend()) || "pi";
  }

  function spareKey(cwd, backend) {
    return `${backend || "pi"}\0${cwd}`;
  }

  // 备用频道只覆盖活动会话运行期间的冷启动窗口；空闲活动频道本身即可新建会话。
  function projectNeedsSpare(cwd) {
    const active = activeChannel();
    return !!(active && active.cwd === cwd && isChannelBusy(active));
  }

  function findSpare(cwd, backend = null) {
    const targetBackend = backend || preferredBackend();
    for (const channel of pool.values()) {
      if (channel.spare && (channel.backend || "pi") === targetBackend && channel.cwd === cwd && isChannelIdle(channel) && channel.client.running) {
        return channel;
      }
    }
    return null;
  }

  function disposeSpare(channel, reason) {
    if (!channel || !channel.spare) return;
    if (disposeChannel(channel, `standby ${reason}`)) smokeLog(`standby channel ${reason} cwd=${channel.cwd}`);
  }

  function releaseSpareIfRedundant(cwd) {
    if (!cwd || projectNeedsSpare(cwd)) return;
    for (const channel of [...pool.values()]) {
      if (channel.spare && channel.cwd === cwd) disposeSpare(channel, "released");
    }
  }

  async function prewarmSpareBundle(channel) {
    if (typeof channelBundle !== "function" || !channel || channel.dead || !channel.client.running) return;
    try {
      await channelBundle(channel, channel.initialStateResponse ? { stateResponse: channel.initialStateResponse } : {});
    } catch {
      /* 预热模型与命令失败不影响备用频道继续使用 */
    }
  }

  function ensureSpare(cwd) {
    const targetBackend = preferredBackend();
    // 共享 AntigravityAcpHost 下逻辑会话懒打开耗时 <5ms，无需再预起备用进程。
    if (targetBackend === "antigravity-acp" && typeof hasSharedAcpHost === "function" && hasSharedAcpHost()) return;
    const key = spareKey(cwd, targetBackend);
    if (!cwd || !projectNeedsSpare(cwd) || findSpare(cwd, targetBackend) || spareInflight.has(key)) return;
    // 已有空闲频道时不必再热一个：newSession 直接接管它。
    if (getFindIdleProjectChannel()(cwd, targetBackend)) return;
    if (!ensureChannelCapacity({ prewarm: true })) return;

    const launch = { claimed: false, backend: targetBackend, promise: null };
    launch.promise = spawnChannel(cwd, { prewarm: true, backend: targetBackend })
      .then(async (channel) => {
        if (!channel) return null;
        channel.spare = true;
        if (!launch.claimed && !projectNeedsSpare(cwd)) {
          disposeSpare(channel, "no longer needed");
          return null;
        }
        await prewarmSpareBundle(channel);
        if (!launch.claimed && !projectNeedsSpare(cwd)) {
          disposeSpare(channel, "no longer needed");
          return null;
        }
        smokeLog(`standby channel ready cwd=${cwd} backend=${targetBackend}`);
        reapPool();
        return channel;
      })
      .catch((error) => {
        console.warn(`[pi-desktop] standby channel failed: ${errorText(error)}`);
        return null;
      })
      .finally(() => {
        if (spareInflight.get(key) === launch) spareInflight.delete(key);
      });
    spareInflight.set(key, launch);
  }

  async function takeSpare(cwd, backend = null) {
    const targetBackend = backend || preferredBackend();
    const ready = findSpare(cwd, targetBackend);
    if (ready) {
      ready.spare = false;
      return ready;
    }
    const launch = spareInflight.get(spareKey(cwd, targetBackend));
    if (!launch) return null;
    launch.claimed = true;
    const channel = await launch.promise;
    if (!channel || channel.dead || !channel.spare || !channel.client.running) return null;
    channel.spare = false;
    return channel;
  }

  return {
    releaseSpareIfRedundant,
    ensureSpare,
    takeSpare,
  };
}

module.exports = { createChannelSpares };
