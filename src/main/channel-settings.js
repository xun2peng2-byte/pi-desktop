"use strict";

const { errorText } = require("./error-text");

const { providerBackend } = require("./chat-kernels");

function channelBackend(channel) {
  return (channel && channel.backend) || "pi";
}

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

function createChannelSettings({ sessionSettings, getLastSelectedModel, getLastSelectedThinkingLevel = null, smokeLog, assertCurrentNavigation, rekeyChannel, stopUnusableChannel }) {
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
      if (reportedFile !== channel.sessionFile) rekeyChannel(channel, reportedFile, response.data.sessionId);
      channel.sessionId = response.data.sessionId;
      const settings = replace(channel, response.data);
      if (invalidateBundle) channel.bundleCache.invalidate();
      return { ok: true, settings, stateResponse: response, sessionFile: channel.sessionFile };
    } catch (error) {
      if (token === channel.settingsSyncToken && clearOnFailure && expectedSessionFile) clear(channel, expectedSessionFile);
      smokeLog(`session settings sync failed: ${errorText(error)}`);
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
    if (!channel) return { changed: false };
    const expectedFile = sessionFile || channel.sessionFile;
    const assertTarget = () => {
      if (requestSeq != null) assertCurrentNavigation(requestSeq, "新会话恢复请求已过期");
      if (channel.sessionFile === expectedFile) return;
      const error = new Error("新会话恢复目标已改变");
      error.stale = true;
      throw error;
    };
    const remembered = rememberedModelSelection();
    const backend = channelBackend(channel);
    const compatibleRemembered = remembered && providerBackend(remembered.provider) === backend ? remembered : null;
    const settingsModel = settings && settings.model && providerBackend(settings.model.provider) === backend ? settings.model : null;
    const model = compatibleRemembered || settingsModel;
    let changed = false;
    const currentModel = channel.settings && channel.settings.model;
    const modelAlreadyMatches = !!(
      model && currentModel && currentModel.id === model.id
      && (!model.provider || currentModel.provider === model.provider)
    );
    if (model && typeof model.id === "string" && model.id && !modelAlreadyMatches) {
      try {
        assertTarget();
        const response = await channel.client.sendCommand({ type: "set_model", ...(typeof model.provider === "string" && model.provider ? { provider: model.provider } : {}), modelId: model.id });
        assertTarget();
        if (response && response.success) {
          remember(channel, { model: response.data || model });
          channel.thinkingLevelsPromise = null;
          channel.extrasPromise = null;
          changed = true;
        } else {
          smokeLog(`new_session model restore failed: ${(response && response.error) || "unknown error"}`);
        }
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`new_session model restore failed: ${errorText(error)}`);
      }
    }
    const rememberedThinking = typeof getLastSelectedThinkingLevel === "function" ? getLastSelectedThinkingLevel() : null;
    const previousThinking = settings && typeof settings.thinkingLevel === "string" && settings.thinkingLevel
      ? settings.thinkingLevel
      : null;
    const sameModelAsPrevious = !!(
      model && settings && settings.model
      && settings.model.id === model.id
      && (!model.provider || settings.model.provider === model.provider)
    );
    const desiredThinking = sameModelAsPrevious
      ? (previousThinking || (typeof rememberedThinking === "string" && rememberedThinking ? rememberedThinking : null))
      : ((typeof rememberedThinking === "string" && rememberedThinking ? rememberedThinking : null) || previousThinking);
    const currentThinking = channel.settings && typeof channel.settings.thinkingLevel === "string"
      ? channel.settings.thinkingLevel
      : null;
    if (desiredThinking && desiredThinking !== currentThinking) {
      try {
        assertTarget();
        const response = await channel.client.sendCommand({ type: "set_thinking_level", level: desiredThinking });
        assertTarget();
        if (response && response.success) {
          remember(channel, { thinkingLevel: response.data?.level || desiredThinking });
          changed = true;
        } else {
          smokeLog(`new_session thinking restore failed: ${(response && response.error) || "unknown error"}`);
        }
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`new_session thinking restore failed: ${errorText(error)}`);
      }
    }
    if (changed) channel.bundleCache.invalidate();
    return { changed };
  }

  function rememberedModelSelection() {
    const remembered = getLastSelectedModel();
    if (!remembered || typeof remembered !== "object") return null;
    const provider = typeof remembered.provider === "string" ? remembered.provider : "";
    const modelId = typeof remembered.modelId === "string" ? remembered.modelId : "";
    return provider && modelId ? { provider, id: modelId } : null;
  }

  async function applyRememberedModelIfEmpty(channel) {
    if (!channel || channel.dead || !channel.client.running) return false;
    const remembered = rememberedModelSelection();
    if (!remembered || providerBackend(remembered.provider) !== channelBackend(channel)) return false;
    const settings = channel.settings;
    if (!settings || (typeof settings.messageCount === "number" && settings.messageCount > 0)) return false;
    let changed = false;
    if (!settings.model || settings.model.provider !== remembered.provider || settings.model.id !== remembered.id) {
      const response = await channel.client.sendCommand({ type: "set_model", provider: remembered.provider, modelId: remembered.id });
      if (!response || !response.success) {
        smokeLog(`remembered model apply failed: ${(response && response.error) || "unknown error"}`);
        return false;
      }
      remember(channel, { model: response.data || remembered });
      channel.thinkingLevelsPromise = null;
      channel.extrasPromise = null;
      changed = true;
    }
    const rememberedThinking = typeof getLastSelectedThinkingLevel === "function" ? getLastSelectedThinkingLevel() : null;
    const currentThinking = channel.settings && typeof channel.settings.thinkingLevel === "string"
      ? channel.settings.thinkingLevel
      : null;
    if (rememberedThinking && rememberedThinking !== currentThinking) {
      const thinkingRes = await channel.client.sendCommand({ type: "set_thinking_level", level: rememberedThinking }).catch(() => null);
      if (thinkingRes && thinkingRes.success) {
        remember(channel, { thinkingLevel: thinkingRes.data?.level || rememberedThinking });
        changed = true;
      }
    }
    if (changed) channel.bundleCache.invalidate();
    return changed;
  }

  return {
    cloneSessionSettings,
    replaceSessionSettings: replace,
    rememberChannelSettings: remember,
    clearChannelSettings: clear,
    syncSessionSettings: sync,
    readChannelSettings: read,
    restoreChannelSettings: restore,
    applyRememberedModelIfEmpty,
  };
}

module.exports = { cloneSessionSettings, createChannelSettings };
