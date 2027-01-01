"use strict";

const { providerBackend } = require("./chat-kernels");
const { remoteSettings } = require("./remote-view");

// Mobile sessions use the normal pool, event stream and history, but never
// call setActive, move the desktop's project, or update its default model.
function createRemoteChannels({
  pool, state, kernels, isChannelBusy, spawnChannel, disposeChannel, getPreferredBackend,
  takeSpare, isFullAccess, mountSessionHeadless, runChannelOperation, syncSessionSettings, channelBundle,
  sendToRenderer, now, planModeStore, broadcastPlanMode,
}) {
  function idleTarget(channel, file) {
    if (!channel || channel.dead || pool.get(file) !== channel || channel.sessionFile !== file || !channel.client.running) {
      throw new Error("远程会话已变化，请刷新后重试");
    }
    if (state.maintenanceActive || isChannelBusy(channel) || channel.pendingUi?.size) {
      throw new Error("请先等待当前任务完成，再更改模型或思考强度");
    }
  }

  function liveStateOf(channel, rawState) {
    if (!rawState) return null;
    const swarmModeSupported = channel.backend === "antigravity-acp";
    return {
      ...rawState,
      planMode: !!planModeStore?.isOn(channel.sessionFile),
      backend: channel.backend,
      isStreaming: !!channel.streaming,
      fullAccess: typeof isFullAccess === "function" ? isFullAccess() : !!rawState.fullAccess,
      swarmMode: swarmModeSupported && rawState.swarmMode === true,
      swarmModeSupported,
    };
  }

  function liveModelsOf(channel, cached) {
    if (Array.isArray(cached?.models) && cached.models.length) return cached.models;
    const acpModels = Array.isArray(channel.client?.acpState?.models) ? channel.client.acpState.models : [];
    const googleModels = kernels?.googleModels?.() || [];
    const codexModels = kernels?.codex?.()?.models || [];
    const combined = [...acpModels, ...googleModels, ...codexModels];
    return combined.length ? combined : null;
  }

  function liveLevelsOf(channel, cached) {
    if (Array.isArray(cached?.thinkingLevels) && cached.thinkingLevels.length) return cached.thinkingLevels;
    const acpLevels = channel.client?.acpState?.thinkingLevels;
    if (Array.isArray(acpLevels) && acpLevels.length) return acpLevels;
    return null;
  }

  function liveRawStateOf(channel, cached) {
    if (cached?.state) return cached.state;
    const acp = channel.client?.acpState;
    if (acp) {
      return {
        sessionFile: channel.sessionFile,
        sessionId: channel.sessionId || channel.client?.sessionId,
        model: acp.currentModel || channel.settings?.model || null,
        thinkingLevel: acp.currentThinking || channel.settings?.thinkingLevel || "off",
        acpMode: acp.currentMode || acp.acpMode,
        acpModes: acp.modes || acp.acpModes,
        swarmMode: !!(acp.swarmMode ?? channel.client?.swarmMode ?? channel.settings?.swarmMode),
        selectionError: acp.selectionError ?? channel.selectionError,
      };
    }
    return null;
  }

  async function resolveTarget(file, { needModels = false, needLevels = false, needState = false, wantedModel = null } = {}) {
    const pooled = pool.get(file);
    if (pooled && !pooled.dead && pooled.client.running) {
      idleTarget(pooled, file);
      pooled.lastActive = now();
      const cached = pooled.bundleCache?.value;
      const models = liveModelsOf(pooled, cached);
      const levelsImmediate = liveLevelsOf(pooled, cached);
      const rawState = liveRawStateOf(pooled, cached);
      const hasModels = !needModels
        || (Array.isArray(cached?.models) && cached.models.length > 0)
        || (Array.isArray(models) && wantedModel
          && models.some(m => m.provider === wantedModel.provider && m.id === wantedModel.modelId));
      const hasLevels = !needLevels || Array.isArray(levelsImmediate) || !!pooled.thinkingLevelsPromise;
      const hasState = !needState || !!rawState;
      if (hasModels && hasLevels && hasState) {
        const thinkingLevels = needLevels && !Array.isArray(levelsImmediate) && pooled.thinkingLevelsPromise
          ? await pooled.thinkingLevelsPromise
          : levelsImmediate;
        const stateData = liveStateOf(pooled, rawState);
        return {
          channel: pooled,
          bundle: {
            ...(cached || {}),
            ...(models ? { models } : {}),
            state: stateData,
            thinkingLevels,
          },
        };
      }
    }
    const bundle = await mountSessionHeadless(file);
    const channel = pool.get(file);
    idleTarget(channel, file);
    return { channel, bundle };
  }

  async function apply(channel, cmd) {
    const file = channel.sessionFile;
    const type = cmd.type;
    const result = await runChannelOperation(channel, async () => {
      idleTarget(channel, file);
      const cachedBefore = channel.bundleCache?.value || null;
      const sent = await channel.client.sendCommand(cmd, { timeoutMs: 30000 });
      if (!sent?.success) throw new Error(sent?.error || "更新会话设置失败");
      channel.initialStateResponse = null;
      channel.bundleCache.invalidate();
      const revisionAfterInvalidate = channel.bundleCache?.revision;
      if (type === "set_model") {
        channel.thinkingLevelsPromise = channel.extrasPromise = null;
      }
      const levelsTask = type === "set_model"
        ? (channel.thinkingLevelsPromise = Promise.resolve()
          .then(() => channel.client.sendCommand({ type: "get_available_thinking_levels" }, { timeoutMs: 30000 }))
          .then((res) => (res?.success && Array.isArray(res.data?.levels) ? res.data.levels : ["off"]))
          .catch(() => {
            channel.thinkingLevelsPromise = null;
            return ["off"];
          }))
        : channel.thinkingLevelsPromise;
      const [next, levels] = await Promise.all([
        syncSessionSettings(channel, { clearOnFailure: false, invalidateBundle: false }),
        levelsTask ? levelsTask.catch(() => null) : Promise.resolve(null),
      ]);
      if (!next.ok || channel.sessionFile !== file) throw new Error("未能同步会话的最新设置");
      if (type === "set_model") {
        if (next.settings?.model?.id !== cmd.modelId || next.settings?.model?.provider !== cmd.provider) {
          throw new Error("所选内核无法启用这个模型");
        }
        channel.selectionError = null;
      }
      return { next, levels, cachedBefore, revisionAfterInvalidate };
    });
    channel.lastActive = now();
    const { next, levels, cachedBefore, revisionAfterInvalidate } = result;
    const rawState = next.stateResponse?.success && next.stateResponse.data ? next.stateResponse.data : null;
    let liveState;
    let thinkingLevels;
    if (rawState) {
      thinkingLevels = Array.isArray(levels) ? levels : cachedBefore?.thinkingLevels;
      if (cachedBefore && channel.bundleCache && "value" in channel.bundleCache
          && channel.bundleCache.revision === revisionAfterInvalidate) {
        channel.bundleCache.value = {
          ...cachedBefore,
          state: rawState,
          ...(Array.isArray(thinkingLevels) ? { thinkingLevels } : {}),
        };
        channel.bundleCache.cachedAt = typeof channel.bundleCache.now === "function" ? channel.bundleCache.now() : now();
      }
      liveState = liveStateOf(channel, rawState);
    } else {
      const bundle = await channelBundle(channel, { stateResponse: next.stateResponse, remote: true });
      liveState = bundle.state;
      thinkingLevels = bundle.thinkingLevels;
    }
    if (state.activeKey === file) {
      sendToRenderer("pi:event", { type: "__remote_settings__", __sf: file,
        model: liveState.model, thinkingLevel: liveState.thinkingLevel, fastMode: liveState.fastMode,
        permissionMode: liveState.permissionMode, acpMode: liveState.acpMode,
        swarmMode: liveState.swarmMode,
        speedOnly: cmd.type === "set_fast_mode" && channel.backend === "codex",
        swarmOnly: cmd.type === "set_acp_swarm_mode" && channel.backend === "antigravity-acp",
        levels: thinkingLevels });
    }
    return { state: liveState, thinkingLevels, stateResponse: next.stateResponse };
  }

  function summary(channel) {
    return { file: channel.sessionFile, cwd: channel.cwd, backend: channel.backend };
  }

  async function launchRemoteSession(cwd, model = null, thinkingLevel = null) {
    const target = cwd || state.currentCwd;
    if (!target) throw new Error("请先在电脑上打开一个项目");
    if (!model) await kernels.prepare();
    const backend = model ? providerBackend(model.provider) : getPreferredBackend();
    let channel = takeSpare ? await takeSpare(target, backend) : null;
    if (channel) {
      channel.remoteOnly = true;
      channel.spare = false;
    } else {
      channel = await spawnChannel(target, {
        backend,
        initialModelId: model?.modelId,
        ...(thinkingLevel ? { initialThinkingLevel: thinkingLevel } : {}),
        remoteOnly: true,
      });
    }
    if (!channel) throw new Error("没有可用的会话，请稍后再试");
    let stateResponse = channel.initialStateResponse || null;
    try {
      if (model && (channel.settings?.model?.provider !== model.provider || channel.settings.model.id !== model.modelId)) {
        const updated = await apply(channel, { type: "set_model", ...model });
        stateResponse = updated.stateResponse || null;
      }
      if (thinkingLevel && channel.settings?.thinkingLevel !== thinkingLevel) {
        const updated = await apply(channel, { type: "set_thinking_level", level: thinkingLevel }).catch(() => null);
        if (updated?.stateResponse) stateResponse = updated.stateResponse;
      }
      return { channel, stateResponse };
    } catch (error) {
      disposeChannel(channel, "failed mobile session");
      throw error;
    }
  }

  async function createRemoteSession(cwd, model = null, thinkingLevel = null) {
    const { channel } = await launchRemoteSession(cwd, model, thinkingLevel);
    return summary(channel);
  }

  async function changeRemoteSetting(file, command, allowed = () => true) {
    const needs = command.type === "set_model" ? { needModels: true, wantedModel: { provider: command.provider, modelId: command.modelId } }
      : command.type === "set_thinking_level" ? { needLevels: true }
      : ["set_fast_mode", "set_codex_permission", "set_acp_mode"].includes(command.type) ? { needState: true }
      : {};
    const { channel, bundle } = await resolveTarget(file, needs);
    if (!allowed()) throw new Error("设备授权已撤销");
    // A user-modified draft must never be handed out as a fresh composer.
    channel.preparedFor = null;
    if (["set_plan_mode", "set_codex_permission", "set_acp_mode"].includes(command.type)) {
      const setting = require("./desktop-policy").settingRequest(command, channel.backend);
      if (setting.type === "set_plan_mode") {
        const on = planModeStore.set(file, setting.enabled);
        broadcastPlanMode({ sessionFile: file, on });
        return { success: true, data: { ...summary(channel), planMode: on, settings: { planMode: on } } };
      } else {
        if (bundle.state.fullAccess) throw new Error("请先在电脑设置中关闭完全权限，再修改会话权限。");
        if (setting.type === "set_codex_permission") setting.sessionId = bundle.state.sessionId;
        if (setting.type === "set_acp_mode" && setting.mode !== "inherit" && !bundle.state.acpModes?.some(m => m.id === setting.mode))
          throw new Error("当前 ACP 服务不支持此权限");
        const updated = await apply(channel, setting);
        return { success: true, data: { ...summary(channel), settings: remoteSettings(updated.state, updated.thinkingLevels) } };
      }
    } else if (command.type === "set_fast_mode") {
      const model = bundle.state?.model;
      if (channel.backend !== "codex" || !model?.fastTier || model.id !== command.modelId || typeof command.enabled !== "boolean")
        throw new Error("当前会话无法切换 Fast，请确认模型支持此设置且未切换");
      const updated = await apply(channel, { type: command.type, modelId: model.id, enabled: command.enabled });
      return {
        success: true,
        data: { ...summary(channel), fastMode: updated.state.fastMode, settings: remoteSettings(updated.state, updated.thinkingLevels) },
      };
    } else if (command.type === "set_acp_swarm_mode") {
      if (channel.backend !== "antigravity-acp" || typeof command.enabled !== "boolean")
        throw new Error("当前会话不支持蜂群模式");
      const updated = await apply(channel, { type: command.type, enabled: command.enabled });
      return {
        success: true,
        data: {
          ...summary(channel),
          swarmMode: updated.state.swarmMode,
          settings: remoteSettings(updated.state, updated.thinkingLevels),
        },
      };
    } else if (command.type === "set_thinking_level") {
      if (!bundle.thinkingLevels?.includes(command.level)) throw new Error("当前模型不支持这个思考强度");
      const updated = await apply(channel, { type: command.type, level: command.level });
      return { success: true, data: { ...summary(channel), settings: remoteSettings(updated.state, updated.thinkingLevels) } };
    } else if (command.type === "set_model") {
      const { provider, modelId } = command;
      if (!bundle.models?.some(m => m.provider === provider && m.id === modelId)) throw new Error("模型不在当前电脑的模型列表中");
      await kernels.prepare({ provider, modelId }, "auto");
      const resolved = kernels.resolve({ provider, modelId }, "auto");
      idleTarget(channel, file);
      if (providerBackend(resolved.provider) !== (channel.backend || "pi")) {
        const { channel: nextChannel, stateResponse } = await launchRemoteSession(channel.cwd, resolved);
        if (!allowed()) {
          disposeChannel(nextChannel, "revoked mobile kernel switch");
          throw new Error("设备授权已撤销");
        }
        if (channel.remoteOnly && channel.freshEmpty && !channel.settings?.messageCount) {
          disposeChannel(channel, "replaced empty mobile kernel");
        }
        const nextBundle = await channelBundle(nextChannel, stateResponse ? { stateResponse, remote: true } : { remote: true });
        return { success: true, data: summary(nextChannel), bundle: nextBundle };
      }
      const updated = await apply(channel, { type: "set_model", ...resolved });
      return { success: true, data: { ...summary(channel), settings: remoteSettings(updated.state, updated.thinkingLevels) } };
    } else throw new Error("无效的远程会话设置");
  }

  return { createRemoteSession, changeRemoteSetting };
}

module.exports = { createRemoteChannels };
