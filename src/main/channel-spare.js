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
    getPreferredBackend = null,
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
    const key = spareKey(cwd, targetBackend);
    if (!cwd || !projectNeedsSpare(cwd) || findSpare(cwd, targetBackend) || spareInflight.has(key)) return;
    // 已有空闲频道时不必再热一个：newSession 直接接管它（例如空项目的常驻备胎）。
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

  // 常驻空项目备用频道：Ctrl+N 会先切到空项目，始终养着一个停在空项目的空闲进程。
  let persistentSparePending = null;

  function parkedEmptyProjectChannel(backend = null) {
    if (!emptyProjectCwd) return null;
    for (const channel of pool.values()) {
      if (channel.dead || !channel.client.running) continue;
      if (channel.cwd !== emptyProjectCwd || channel.sessionFile === state.activeKey) continue;
      if (backend && (channel.backend || "pi") !== backend) continue;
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
    const targetBackend = preferredBackend();
    const active = activeChannel();
    if (active && active.cwd === emptyProjectCwd && (active.backend || "pi") === targetBackend) return;
    // 若先前常驻的备胎属于另一个后端，先释放以免占槽位。
    for (const channel of [...pool.values()]) {
      if (channel.persistent && (channel.backend || "pi") !== targetBackend && channel.sessionFile !== state.activeKey && isChannelIdle(channel)) {
        channel.persistent = false;
        disposeChannel(channel, "persistent spare backend switched");
      }
    }
    const parked = parkedEmptyProjectChannel(targetBackend);
    if (parked) {
      parked.persistent = true;
      return;
    }
    if (persistentSparePending === targetBackend) return;
    persistentSparePending = targetBackend;
    spawnChannel(emptyProjectCwd, { prewarm: true, backend: targetBackend })
      .then(async (channel) => {
        if (!channel) return;
        channel.persistent = true;
        await prewarmSpareBundle(channel);
        smokeLog(`empty-project spare ready cwd=${channel.cwd} backend=${targetBackend}`);
        reapPool();
      })
      .catch((error) => {
        smokeLog(`empty-project spare failed: ${errorText(error)}`);
      })
      .finally(() => {
        if (persistentSparePending === targetBackend) persistentSparePending = null;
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
