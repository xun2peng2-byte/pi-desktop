"use strict";

function cloneSessionSettings(settings) {
  if (!settings || typeof settings !== "object") return null;
  const next = {};
  if (settings.model && typeof settings.model === "object" && typeof settings.model.id === "string" && settings.model.id) {
    next.model = { ...settings.model };
  }
  if (typeof settings.thinkingLevel === "string" && settings.thinkingLevel) next.thinkingLevel = settings.thinkingLevel;
  if (typeof settings.messageCount === "number") next.messageCount = settings.messageCount;
  return Object.keys(next).length ? next : null;
}

function sessionSwitchCommand(file, metadata) {
  const command = { type: "switch_session", sessionPath: file };
  // 外部内核（Codex / DeepSeek Harness）的会话参数存在桌面端索引里：内核自己的
  // 默认模型不一定等于用户上次的选择，切换时必须把模型与推理档位带过去。
  if (!metadata || !["codex", "dsh"].includes(metadata.kernel)) return command;
  if (metadata.model && typeof metadata.model.id === "string") command.model = metadata.model;
  if (typeof metadata.thinkingLevel === "string" && metadata.thinkingLevel) command.thinkingLevel = metadata.thinkingLevel;
  if (typeof metadata.name === "string" && metadata.name.trim()) {
    command.name = metadata.name;
    command.named = true;
  }
  return command;
}

function createChannelSettings({ sessionSettings, rememberSessionKernel, rememberExternalSession, getLastSelectedModel, smokeLog, assertCurrentNavigation, rekeyChannel, stopUnusableChannel }) {
  function rememberSessionKernelForChannel(channel) {
    if (!channel || !channel.sessionFile || channel.sessionFile.startsWith("ephemeral-")) return;
    if (channel.kernel !== "pi") {
      const metadata = channel.client && typeof channel.client.getSessionMetadata === "function"
        ? channel.client.getSessionMetadata()
        : null;
      if (!metadata || (!metadata.hasMessages && !metadata.named)) return;
      if (typeof rememberSessionKernel === "function") rememberSessionKernel(channel.sessionFile, channel.kernel);
      if (typeof rememberExternalSession === "function") rememberExternalSession(metadata);
      return;
    }
    if (typeof rememberSessionKernel === "function") rememberSessionKernel(channel.sessionFile, channel.kernel);
  }

  function replace(channel, data) {
    const settings = cloneSessionSettings(data);
    if (channel && channel.sessionFile) {
      if (settings) sessionSettings.set(channel.sessionFile, settings);
      else sessionSettings.delete(channel.sessionFile);
    }
    if (channel) channel.settings = settings ? cloneSessionSettings(settings) : null;
    return settings;
  }

  function remember(channel, data) {
    if (!channel || !data || typeof data !== "object") return;
    const next = cloneSessionSettings(sessionSettings.get(channel.sessionFile)) || {};
    if (data.model && typeof data.model === "object" && typeof data.model.id === "string" && data.model.id) next.model = { ...data.model };
    if (typeof data.thinkingLevel === "string" && data.thinkingLevel) next.thinkingLevel = data.thinkingLevel;
    replace(channel, next);
  }

  function clear(channel, sessionFile = channel && channel.sessionFile) {
    if (sessionFile) sessionSettings.delete(sessionFile);
    if (channel && (!sessionFile || channel.sessionFile === sessionFile)) channel.settings = null;
  }

  async function sync(channel, { clearOnFailure = true, invalidateBundle = true, expectedSessionFile = channel && channel.sessionFile } = {}) {
    if (!channel) return { ok: false, settings: null, stateResponse: null, sessionFile: null };
    const token = (channel.settingsSyncToken || 0) + 1;
    channel.settingsSyncToken = token;
    try {
      const response = await channel.client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
      if (token !== channel.settingsSyncToken) return { ok: false, settings: null, stateResponse: null, stale: true, sessionFile: channel.sessionFile };
      if (!response || !response.success || !response.data || typeof response.data !== "object") {
        if (clearOnFailure && expectedSessionFile) clear(channel, expectedSessionFile);
        return { ok: false, settings: null, stateResponse: response || null, sessionFile: channel.sessionFile };
      }
      const reportedFile = typeof response.data.sessionFile === "string" && response.data.sessionFile ? response.data.sessionFile : null;
      if (!reportedFile) {
        if (clearOnFailure && expectedSessionFile) clear(channel, expectedSessionFile);
        return { ok: false, settings: null, stateResponse: response, sessionFile: channel.sessionFile };
      }
      if (expectedSessionFile && reportedFile !== expectedSessionFile) {
        if (clearOnFailure) clear(channel, expectedSessionFile);
        return { ok: false, settings: null, stale: true, stateResponse: response, sessionFile: channel.sessionFile };
      }
      if (reportedFile !== channel.sessionFile) rekeyChannel(channel, reportedFile);
      const settings = replace(channel, response.data);
      if (invalidateBundle) channel.bundleCache.invalidate();
      return { ok: true, settings, stateResponse: response, sessionFile: channel.sessionFile };
    } catch (error) {
      if (token === channel.settingsSyncToken && clearOnFailure && expectedSessionFile) clear(channel, expectedSessionFile);
      smokeLog(`session settings sync failed: ${error && error.message ? error.message : error}`);
      return { ok: false, settings: null, stateResponse: { success: false, error: (error && error.message) || "会话状态读取失败" }, sessionFile: channel.sessionFile };
    }
  }

  async function read(channel) {
    const cached = cloneSessionSettings(channel && sessionSettings.get(channel.sessionFile));
    const result = await sync(channel, { clearOnFailure: false });
    if (result.stale) {
      stopUnusableChannel(channel);
      const error = new Error("会话身份校验失败");
      error.code = "PI_SESSION_STATE_SYNC_FAILED";
      throw error;
    }
    return result.ok ? result.settings : cached;
  }

  async function restore(channel, settings, { requestSeq, sessionFile } = {}) {
    if (!channel) return;
    const expectedFile = sessionFile || channel.sessionFile;
    const assertTarget = () => {
      if (requestSeq != null) assertCurrentNavigation(requestSeq, "新会话恢复请求已过期");
      if (channel.sessionFile === expectedFile) return;
      const error = new Error("新会话恢复目标已改变");
      error.stale = true;
      throw error;
    };
    const remembered = rememberedModelSelection(channel.kernel);
    const model = remembered || (settings && settings.model);
    if (model && typeof model.id === "string" && model.id) {
      try {
        assertTarget();
        const response = await channel.client.sendCommand({ type: "set_model", ...(typeof model.provider === "string" && model.provider ? { provider: model.provider } : {}), modelId: model.id });
        assertTarget();
        if (response && response.success) remember(channel, { model: response.data || model });
        else smokeLog(`new_session model restore failed: ${(response && response.error) || "unknown error"}`);
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`new_session model restore failed: ${error && error.message ? error.message : error}`);
      }
    }
    if (settings && typeof settings.thinkingLevel === "string" && settings.thinkingLevel) {
      try {
        assertTarget();
        const response = await channel.client.sendCommand({ type: "set_thinking_level", level: settings.thinkingLevel });
        assertTarget();
        if (response && response.success) remember(channel, { thinkingLevel: settings.thinkingLevel });
        else smokeLog(`new_session thinking restore failed: ${(response && response.error) || "unknown error"}`);
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`new_session thinking restore failed: ${error && error.message ? error.message : error}`);
      }
    }
  }

  function rememberedModelSelection(kernel) {
    const remembered = typeof getLastSelectedModel === "function" ? getLastSelectedModel(kernel) : null;
    if (!remembered || typeof remembered !== "object") return null;
    const provider = typeof remembered.provider === "string" ? remembered.provider : "";
    const modelId = typeof remembered.modelId === "string" ? remembered.modelId : "";
    return provider && modelId ? { provider, id: modelId } : null;
  }

  async function applyRememberedModelIfEmpty(channel) {
    if (!channel || channel.dead || !channel.client.running) return false;
    const remembered = rememberedModelSelection(channel.kernel);
    if (!remembered) return false;
    const settings = channel.settings;
    if (!settings || (typeof settings.messageCount === "number" && settings.messageCount > 0)) return false;
    if (settings.model && settings.model.provider === remembered.provider && settings.model.id === remembered.id) return false;
    const response = await channel.client.sendCommand({ type: "set_model", provider: remembered.provider, modelId: remembered.id });
    if (!response || !response.success) {
      smokeLog(`remembered model apply failed: ${(response && response.error) || "unknown error"}`);
      return false;
    }
    remember(channel, { model: response.data || remembered });
    channel.bundleCache.invalidate();
    return true;
  }

  return {
    cloneSessionSettings,
    sessionSwitchCommand,
    rememberChannelSessionKernel: rememberSessionKernelForChannel,
    replaceSessionSettings: replace,
    rememberChannelSettings: remember,
    clearChannelSettings: clear,
    syncSessionSettings: sync,
    readChannelSettings: read,
    restoreChannelSettings: restore,
    applyRememberedModelIfEmpty,
  };
}

module.exports = { cloneSessionSettings, sessionSwitchCommand, createChannelSettings };
