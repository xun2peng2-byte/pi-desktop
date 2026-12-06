"use strict";

const { errorText } = require("./error-text");

function createChannelSpares(ctx) {
  const {
    pool,
    spareInflight,
    state,
    emptyProjectCwd,
    isChannelBusy,
    isChannelIdle,
    activeChannel,
    disposeChannel,
    ensureChannelCapacity,
    spawnChannel,
    reapPool,
    smokeLog,
    getFindIdleProjectChannel,
  } = ctx;

  // 备用频道只覆盖活动会话运行期间的冷启动窗口；空闲活动频道本身即可新建会话。
  function projectNeedsSpare(cwd) {
    const active = activeChannel();
    return !!(active && active.cwd === cwd && isChannelBusy(active));
  }

  function findSpare(cwd) {
    for (const channel of pool.values()) {
      if (channel.spare && channel.cwd === cwd && isChannelIdle(channel) && channel.client.running) {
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

  function ensureSpare(cwd) {
    if (!cwd || !projectNeedsSpare(cwd) || findSpare(cwd) || spareInflight.has(cwd)) return;
    // 已有空闲频道时不必再热一个：newSession 直接接管它（例如空项目的常驻备胎）。
    if (getFindIdleProjectChannel()(cwd)) return;
    if (!ensureChannelCapacity({ prewarm: true })) return;

    const launch = { claimed: false, promise: null };
    launch.promise = spawnChannel(cwd, { prewarm: true })
      .then((channel) => {
        if (!channel) return null;
        channel.spare = true;
        if (!launch.claimed && !projectNeedsSpare(cwd)) {
          disposeSpare(channel, "no longer needed");
          return null;
        }
        smokeLog(`standby channel ready cwd=${cwd}`);
        reapPool();
        return channel;
      })
      .catch((error) => {
        console.warn(`[pi-desktop] standby channel failed: ${errorText(error)}`);
        return null;
      })
      .finally(() => {
        if (spareInflight.get(cwd) === launch) spareInflight.delete(cwd);
      });
    spareInflight.set(cwd, launch);
  }

  async function takeSpare(cwd) {
    const ready = findSpare(cwd);
    if (ready) {
      ready.spare = false;
      return ready;
    }
    const launch = spareInflight.get(cwd);
    if (!launch) return null;
    launch.claimed = true;
    const channel = await launch.promise;
    if (!channel || channel.dead || !channel.spare || !channel.client.running) return null;
    channel.spare = false;
    return channel;
  }

  // 常驻空项目备用频道：Ctrl+N 会先切到空项目，始终养着一个停在空项目的空闲进程。
  let persistentSparePending = false;

  function parkedEmptyProjectChannel() {
    if (!emptyProjectCwd) return null;
    for (const channel of pool.values()) {
      if (channel.dead || !channel.client.running) continue;
      if (channel.cwd !== emptyProjectCwd || channel.sessionFile === state.activeKey) continue;
      if (!isChannelIdle(channel)) continue;
      return channel;
    }
    return null;
  }

  function releaseParkedSpare(reason) {
    const parked = [...pool.values()].find(
      (channel) => channel.persistent && channel.sessionFile !== state.activeKey && isChannelIdle(channel),
    );
    return parked ? disposeChannel(parked, reason) : false;
  }

  function ensurePersistentSpare() {
    if (!emptyProjectCwd) return;
    const active = activeChannel();
    if (active && active.cwd === emptyProjectCwd) return;
    const parked = parkedEmptyProjectChannel();
    if (parked) {
      parked.persistent = true;
      return;
    }
    if (persistentSparePending) return;
    persistentSparePending = true;
    spawnChannel(emptyProjectCwd, { prewarm: true })
      .then((channel) => {
        if (!channel) return;
        channel.persistent = true;
        smokeLog(`empty-project spare ready cwd=${channel.cwd}`);
        reapPool();
      })
      .catch((error) => {
        smokeLog(`empty-project spare failed: ${errorText(error)}`);
      })
      .finally(() => {
        persistentSparePending = false;
      });
  }

  return {
    releaseSpareIfRedundant,
    ensureSpare,
    takeSpare,
    releaseParkedSpare,
    ensurePersistentSpare,
  };
}

module.exports = { createChannelSpares };
