// Prepare a device's empty composer without navigating the desktop or exposing a history entry.
"use strict";

const { remoteBundle } = require("./remote-view");

/** Build the phone's first paint from existing preferences without starting a runtime or scanning history. */
function composerDefaults({ kernels, listPiModels, getLastSelectedThinkingLevel }) {
  const selected = kernels.resolve();
  const codex = kernels.codex();
  const models = [...codex.models, ...kernels.googleModels(), ...listPiModels()];
  const current = selected && models.find(m => m.provider === selected.provider && m.id === selected.modelId);
  const model = current || (selected && { provider: selected.provider, id: selected.modelId });
  const state = { model, thinkingLevel: getLastSelectedThinkingLevel?.() };
  const view = remoteBundle({ state, models });
  return { model: view.state.model, models: view.models, effort: state.thinkingLevel,
    levels: current?.levels, fast: !!current?.fastTier && codex.fastMode === true && current.provider === "codex-app-server" };
}

/** Share only untouched starts, including concurrent reconnects. Used sessions stay in the normal pool. */
function createRemoteStart({ pool, state, kernels, getPreferredBackend, getLastSelectedThinkingLevel,
  spawnChannel, disposeChannel, channelBundle, isChannelBusy, now }) {
  const starting = new Map();

  /** Identify a launch by the desktop defaults that affect its initial state. */
  function preferences() {
    const selected = kernels.resolve();
    return JSON.stringify([getPreferredBackend(), selected?.provider, selected?.modelId, getLastSelectedThinkingLevel?.()]);
  }

  /** Check the live pool because a prepared channel may have expired, changed identity or received work. */
  function untouched(channel) {
    return channel.remoteOnly && channel.freshEmpty && !channel.dead && !channel.proxyStale
      && channel.client.running && !channel.pendingUi.size && !isChannelBusy(channel)
      && pool.get(channel.sessionFile) === channel && channel.sessionFile !== state.activeKey;
  }

  /** Reuse the same project's empty channel, releasing unused starts after a project or preference change. */
  function existing(device, cwd) {
    const key = preferences();
    for (const channel of pool.values()) {
      if (channel.preparedFor !== device || !untouched(channel)) continue;
      if (channel.cwd === cwd && channel.startPreferences === key) return channel;
      disposeChannel(channel, "superseded mobile start");
    }
    return null;
  }

  /** Keep speculative starts within the existing pool budget and off the desktop's active channel. */
  async function launch(device, cwd, interactive) {
    await kernels.prepare();
    const channel = await spawnChannel(cwd, {
      backend: getPreferredBackend(), remoteOnly: true, prewarm: !interactive,
      preparedFor: device, startPreferences: preferences(),
    });
    if (!channel) throw new Error("电脑会话池已满，暂时无法准备新会话");
    return channel;
  }

  /** Return the verified fresh bundle or fail explicitly if this request was superseded. */
  async function prepareRemoteSession(device, cwd, interactive = false) {
    if (!device || !cwd) throw new Error("请先在电脑上打开一个项目");
    if (state.maintenanceActive) throw new Error("Pi 正在更新，暂时不能启动新会话");
    const previous = starting.get(device);
    if (previous?.cwd === cwd) return previous.result;
    const request = { cwd };
    starting.set(device, request);
    request.result = (async () => {
      const channel = existing(device, cwd) || await launch(device, cwd, interactive);
      if (starting.get(device) !== request) {
        if (untouched(channel)) disposeChannel(channel, "cancelled mobile start");
        throw new Error("手机已切换项目");
      }
      channel.lastActive = now();
      const [bundle] = await Promise.all([
        channelBundle(channel, { stateResponse: channel.initialStateResponse }),
        channel.client.prepareServer?.(),
      ]);
      if (starting.get(device) !== request || !untouched(channel)) throw new Error("新会话已变化，请重新连接");
      return { file: channel.sessionFile, cwd, backend: channel.backend, bundle };
    })().finally(() => {
      if (starting.get(device) === request) starting.delete(device);
    });
    return request.result;
  }

  return prepareRemoteSession;
}

module.exports = { composerDefaults, createRemoteStart };
