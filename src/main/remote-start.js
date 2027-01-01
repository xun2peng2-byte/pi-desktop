// Prepare a device's empty composer without navigating the desktop or exposing a history entry.
"use strict";

const { providerBackend } = require("./chat-kernels");
const { remoteBundle } = require("./remote-view");

function normalizePreferred(preferred) {
  if (!preferred || typeof preferred !== "object") return { model: null, thinkingLevel: null };
  const rawModel = preferred.model;
  const provider = typeof rawModel?.provider === "string" ? rawModel.provider.trim() : "";
  const modelId = typeof (rawModel?.modelId || rawModel?.id) === "string" ? (rawModel.modelId || rawModel.id).trim() : "";
  const thinkingLevel = typeof preferred.thinkingLevel === "string" && preferred.thinkingLevel.trim()
    ? preferred.thinkingLevel.trim()
    : null;
  return {
    model: provider && modelId ? { provider, modelId } : null,
    thinkingLevel,
  };
}

/** Build the phone's first paint from existing preferences without starting a runtime or scanning history. */
function composerDefaults({ kernels, listPiModels, getLastSelectedThinkingLevel, antigravityAcp = null, acpCache = null, preferred = null }) {
  const codex = kernels.codex();
  const googleModels = kernels.googleModels();
  const models = [...codex.models, ...googleModels, ...listPiModels()];
  const pref = normalizePreferred(preferred);
  let selected = null;
  if (pref.model) {
    const resolvedPref = kernels.resolve(pref.model, "auto") || pref.model;
    const matchedPref = models.find(m => m.provider === resolvedPref.provider && m.id === resolvedPref.modelId)
      || models.find(m => m.provider === pref.model.provider && m.id === pref.model.modelId);
    if (matchedPref) selected = { provider: matchedPref.provider, modelId: matchedPref.id };
    else if (!models.length) selected = resolvedPref;
  }
  if (!selected) selected = kernels.resolve();
  const current = selected && models.find(m => m.provider === selected.provider && m.id === selected.modelId);
  const model = current || (selected && { provider: selected.provider, id: selected.modelId });
  const acpSnap = antigravityAcp?.peekStatus?.() || acpCache || null;
  const acpModes = Array.isArray(acpSnap?.modes) && acpSnap.modes.length
    ? acpSnap.modes.map(m => ({ id: m.id, name: m.name }))
    : undefined;
  const acpMode = typeof antigravityAcp?.getPermissionMode === "function"
    ? antigravityAcp.getPermissionMode()
    : (typeof acpSnap?.permissionMode === "string" ? acpSnap.permissionMode : (typeof acpSnap?.acpMode === "string" ? acpSnap.acpMode : undefined));
  const acpLevels = Array.isArray(acpSnap?.thinkingLevels) && acpSnap.thinkingLevels.length ? acpSnap.thinkingLevels : undefined;
  const levels = current?.levels || (model?.provider === "antigravity-acp" ? acpLevels : undefined);
  const preferredEffort = pref.thinkingLevel && (!Array.isArray(levels) || !levels.length || levels.includes(pref.thinkingLevel))
    ? pref.thinkingLevel
    : null;
  const state = { model, thinkingLevel: preferredEffort || getLastSelectedThinkingLevel?.(), acpMode, acpModes };
  const view = remoteBundle({ state, models });
  const describedKernels = typeof kernels.describe === "function" ? kernels.describe() : undefined;
  const backend = model?.provider ? providerBackend(model.provider) : undefined;
  return {
    ...(backend ? { backend } : {}),
    model: view.state.model,
    models: view.models,
    effort: state.thinkingLevel,
    levels,
    ...(Array.isArray(levels) && levels.length ? { thinkingLevels: levels } : {}),
    ...(acpMode ? { acpMode } : {}),
    ...(acpModes ? { acpModes } : {}),
    ...(describedKernels ? { kernels: describedKernels } : {}),
    fast: !!current?.fastTier && codex.fastMode === true && current.provider === "codex-app-server",
  };
}

/** Share only untouched starts, including concurrent reconnects. Used sessions stay in the normal pool. */
function createRemoteStart({ pool, state, kernels, getPreferredBackend, getLastSelectedThinkingLevel,
  spawnChannel, disposeChannel, channelBundle, isChannelBusy, now, takeSpare = null,
  canUseAntigravityAcp = null, runChannelOperation = null, syncSessionSettings = null }) {
  const starting = new Map();

  /** Identify a launch by the effective target settings that affect its initial state. */
  function preferencesKey(target) {
    return JSON.stringify([target.backend, target.model?.provider, target.model?.modelId, target.thinkingLevel]);
  }

  async function resolveTarget(preferred) {
    const pref = normalizePreferred(preferred);
    const desiredThinking = pref.thinkingLevel || getLastSelectedThinkingLevel?.() || null;
    if (pref.model) {
      const preBackend = providerBackend(pref.model.provider);
      const skipPrepare = preBackend === "antigravity-acp" && kernels.googleModels().length > 0;
      if (!skipPrepare) await kernels.prepare(pref.model, "auto");
      const resolved = kernels.resolve(pref.model, "auto") || pref.model;
      const backend = providerBackend(resolved.provider);
      const googleModels = kernels.googleModels();
      const valid = backend === "codex"
        ? kernels.codex().models.some(m => m.id === resolved.modelId)
        : backend === "antigravity-acp"
          ? ((typeof canUseAntigravityAcp === "function" ? canUseAntigravityAcp() : googleModels.length > 0)
              && (googleModels.length === 0 || googleModels.some(m => m.id === resolved.modelId)))
          : true;
      if (valid) {
        return { backend, model: resolved, thinkingLevel: desiredThinking, explicit: true };
      }
    }
    const preBackend = getPreferredBackend();
    // Skip redundant warmStatus() probe when Antigravity ACP is preferred and cached models are already ready.
    const skipPrepare = preBackend === "antigravity-acp" && kernels.googleModels().length > 0;
    if (!skipPrepare) await kernels.prepare();
    const backend = getPreferredBackend();
    const selected = kernels.resolve();
    const model = selected && providerBackend(selected.provider) === backend ? selected : null;
    return { backend, model, thinkingLevel: desiredThinking, explicit: !!pref.thinkingLevel };
  }

  /** Check the live pool because a prepared channel may have expired, changed identity or received work. */
  function untouched(channel) {
    return channel.remoteOnly && channel.freshEmpty && !channel.dead && !channel.proxyStale
      && channel.client.running && !channel.pendingUi.size && !isChannelBusy(channel)
      && pool.get(channel.sessionFile) === channel && channel.sessionFile !== state.activeKey;
  }

  /** Reuse the same project's empty channel, releasing unused starts after a project or preference change. */
  function existing(device, cwd, key) {
    for (const channel of pool.values()) {
      if (channel.preparedFor !== device || !untouched(channel)) continue;
      if (channel.cwd === cwd && channel.startPreferences === key) return channel;
      disposeChannel(channel, "superseded mobile start");
    }
    return null;
  }

  /** Claim a prewarmed spare channel for (cwd, backend) when available to avoid cold-spawning. */
  async function claimSpare(device, cwd, backend, prefKey) {
    let channel = typeof takeSpare === "function" ? await takeSpare(cwd, backend) : null;
    if (!channel) {
      for (const candidate of pool.values()) {
        if (candidate && candidate.spare && candidate.cwd === cwd
            && (candidate.backend || "pi") === backend && !candidate.dead && !candidate.proxyStale
            && candidate.client.running && !candidate.pendingUi?.size && !isChannelBusy(candidate)
            && candidate.freshEmpty && candidate.sessionFile !== state.activeKey) {
          channel = candidate;
          break;
        }
      }
    }
    if (!channel) return null;
    channel.spare = false;
    channel.remoteOnly = true;
    channel.preparedFor = device;
    channel.startPreferences = prefKey;
    return channel;
  }

  async function alignChannelSettings(channel, target) {
    if (!channel || !target || typeof channel.client?.sendCommand !== "function") return;
    const currentModel = channel.settings?.model;
    const needModel = !!(target.model && (
      currentModel
        ? (currentModel.provider !== target.model.provider || currentModel.id !== target.model.modelId)
        : target.explicit
    ));
    const currentThinking = channel.settings?.thinkingLevel;
    const needThinking = !!(target.thinkingLevel && (
      currentThinking ? currentThinking !== target.thinkingLevel : target.explicit
    ));
    if (!needModel && !needThinking) return;
    const run = (fn) => (typeof runChannelOperation === "function" ? runChannelOperation(channel, fn) : fn());
    await run(async () => {
      let changed = false;
      if (needModel) {
        const res = await channel.client.sendCommand({
          type: "set_model",
          provider: target.model.provider,
          modelId: target.model.modelId,
        }, { timeoutMs: 30000 }).catch(() => null);
        if (res?.success) {
          channel.thinkingLevelsPromise = channel.extrasPromise = null;
          changed = true;
        }
      }
      if (needThinking) {
        const res = await channel.client.sendCommand({
          type: "set_thinking_level",
          level: target.thinkingLevel,
        }, { timeoutMs: 30000 }).catch(() => null);
        if (res?.success) changed = true;
      }
      if (changed) {
        channel.initialStateResponse = null;
        channel.bundleCache?.invalidate?.();
        if (typeof syncSessionSettings === "function") {
          const synced = await syncSessionSettings(channel, { clearOnFailure: false, invalidateBundle: false }).catch(() => null);
          if (synced?.ok && synced.stateResponse) channel.initialStateResponse = synced.stateResponse;
        }
      }
    });
  }

  /** Keep speculative starts within the existing pool budget and off the desktop's active channel. */
  async function launch(device, cwd, interactive, target, prefKey) {
    const spare = await claimSpare(device, cwd, target.backend, prefKey);
    if (spare) {
      await alignChannelSettings(spare, target);
      return spare;
    }
    const channel = await spawnChannel(cwd, {
      backend: target.backend,
      ...(target.model?.modelId ? { initialModelId: target.model.modelId } : {}),
      ...(target.thinkingLevel ? { initialThinkingLevel: target.thinkingLevel } : {}),
      remoteOnly: true, prewarm: !interactive,
      preparedFor: device, startPreferences: prefKey,
    });
    if (!channel) throw new Error("电脑会话池已满，暂时无法准备新会话");
    await alignChannelSettings(channel, target);
    return channel;
  }

  /** Return the verified fresh bundle or fail explicitly if this request was superseded. */
  async function prepareRemoteSession(device, cwd, interactive = false, preferred = null) {
    if (!device || !cwd) throw new Error("请先在电脑上打开一个项目");
    if (state.maintenanceActive) throw new Error("Pi 正在更新，暂时不能启动新会话");
    const pref = normalizePreferred(preferred);
    const requestPrefKey = JSON.stringify([pref.model?.provider || "", pref.model?.modelId || "", pref.thinkingLevel || ""]);
    const previous = starting.get(device);
    if (previous?.cwd === cwd && previous?.requestPrefKey === requestPrefKey) return previous.result;
    const request = { cwd, requestPrefKey };
    starting.set(device, request);
    request.result = (async () => {
      const target = await resolveTarget(pref);
      if (starting.get(device) !== request) throw new Error("手机已切换项目");
      const prefKey = preferencesKey(target);
      const channel = existing(device, cwd, prefKey) || await launch(device, cwd, interactive, target, prefKey);
      if (starting.get(device) !== request) {
        if (untouched(channel)) disposeChannel(channel, "cancelled mobile start");
        throw new Error("手机已切换项目");
      }
      channel.lastActive = now();
      // Warm shared backend process in background without blocking prepare_session's instant snapshot.
      void Promise.resolve().then(() => channel.client.prepareServer?.()).catch(() => {});
      const bundle = await channelBundle(channel, { stateResponse: channel.initialStateResponse, remote: true });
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
