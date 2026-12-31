"use strict";

const { providerBackend } = require("./chat-kernels");

// Mobile sessions use the normal pool, event stream and history, but never
// call setActive, move the desktop's project, or update its default model.
function createRemoteChannels({
  pool, state, kernels, isChannelBusy, spawnChannel, disposeChannel, getPreferredBackend,
  mountSessionHeadless, runChannelOperation, syncSessionSettings, channelBundle,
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

  async function apply(channel, cmd) {
    const file = channel.sessionFile;
    const synced = await runChannelOperation(channel, async () => {
      idleTarget(channel, file);
      const type = cmd.type;
      const result = await channel.client.sendCommand(cmd, { timeoutMs: 30000 });
      if (!result?.success) throw new Error(result?.error || "更新会话设置失败");
      channel.initialStateResponse = null;
      channel.bundleCache.invalidate();
      channel.thinkingLevelsPromise = channel.extrasPromise = null;
      const next = await syncSessionSettings(channel, { clearOnFailure: false });
      if (!next.ok || channel.sessionFile !== file) throw new Error("未能同步会话的最新设置");
      if (type === "set_model") {
        if (next.settings?.model?.id !== cmd.modelId || next.settings?.model?.provider !== cmd.provider) {
          throw new Error("所选内核无法启用这个模型");
        }
        channel.selectionError = null;
      }
      return next;
    });
    channel.lastActive = now();
    const bundle = await channelBundle(channel, { stateResponse: synced.stateResponse });
    if (state.activeKey === file) {
      sendToRenderer("pi:event", { type: "__remote_settings__", __sf: file,
        model: bundle.state.model, thinkingLevel: bundle.state.thinkingLevel, fastMode: bundle.state.fastMode,
        permissionMode: bundle.state.permissionMode, acpMode: bundle.state.acpMode,
        speedOnly: cmd.type === "set_fast_mode" && channel.backend === "codex", levels: bundle.thinkingLevels });
    }
    return bundle;
  }

  function summary(channel) {
    return { file: channel.sessionFile, cwd: channel.cwd, backend: channel.backend };
  }

  async function createRemoteSession(cwd, model = null) {
    const target = cwd || state.currentCwd;
    if (!target) throw new Error("请先在电脑上打开一个项目");
    if (!model) await kernels.prepare();
    const backend = model ? providerBackend(model.provider) : getPreferredBackend();
    const channel = await spawnChannel(target, { backend, initialModelId: model?.modelId, remoteOnly: true });
    if (!channel) throw new Error("没有可用的会话，请稍后再试");
    try {
      if (model && (channel.settings?.model?.provider !== model.provider || channel.settings.model.id !== model.modelId)) {
        await apply(channel, { type: "set_model", ...model });
      }
      return summary(channel);
    } catch (error) {
      disposeChannel(channel, "failed mobile session");
      throw error;
    }
  }

  async function changeRemoteSetting(file, command, allowed = () => true) {
    const bundle = await mountSessionHeadless(file);
    const channel = pool.get(file);
    idleTarget(channel, file);
    if (!allowed()) throw new Error("设备授权已撤销");
    // A user-modified draft must never be handed out as a fresh composer.
    channel.preparedFor = null;
    if (["set_plan_mode", "set_codex_permission", "set_acp_mode"].includes(command.type)) {
      const setting = require("./desktop-policy").settingRequest(command, channel.backend);
      if (setting.type === "set_plan_mode") {
        const on = planModeStore.set(file, setting.enabled);
        broadcastPlanMode({ sessionFile: file, on });
        return { success: true, data: { ...summary(channel), planMode: on } };
      } else {
        if (bundle.state.fullAccess) throw new Error("请先在电脑设置中关闭完全权限，再修改会话权限。");
        if (setting.type === "set_codex_permission") setting.sessionId = bundle.state.sessionId;
        if (setting.type === "set_acp_mode" && setting.mode !== "inherit" && !bundle.state.acpModes?.some(m => m.id === setting.mode))
          throw new Error("当前 ACP 服务不支持此权限");
        await apply(channel, setting);
      }
    } else if (command.type === "set_fast_mode") {
      const model = bundle.state?.model;
      if (!["codex", "antigravity-acp"].includes(channel.backend) || !model?.fastTier || model.id !== command.modelId || typeof command.enabled !== "boolean")
        throw new Error("当前会话无法切换 Fast，请确认模型支持此设置且未切换");
      const updated = await apply(channel, { type: command.type, modelId: model.id, enabled: command.enabled });
      return { success: true, data: { ...summary(channel), fastMode: updated.state.fastMode } };
    } else if (command.type === "set_thinking_level") {
      if (!bundle.thinkingLevels?.includes(command.level)) throw new Error("当前模型不支持这个思考强度");
      await apply(channel, { type: command.type, level: command.level });
    } else if (command.type === "set_model") {
      const { provider, modelId } = command;
      if (!bundle.models?.some(m => m.provider === provider && m.id === modelId)) throw new Error("模型不在当前电脑的模型列表中");
      await kernels.prepare({ provider, modelId }, "auto");
      const resolved = kernels.resolve({ provider, modelId }, "auto");
      idleTarget(channel, file);
      if (providerBackend(resolved.provider) !== (channel.backend || "pi")) {
        const created = await createRemoteSession(channel.cwd, resolved);
        return { success: true, data: created };
      }
      await apply(channel, { type: "set_model", ...resolved });
    } else throw new Error("无效的远程会话设置");
    return { success: true, data: summary(channel) };
  }

  return { createRemoteSession, changeRemoteSetting };
}

module.exports = { createRemoteChannels };
