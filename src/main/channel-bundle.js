"use strict";

// 会话首屏数据（bundle）：历史首页、模型 / 思考级别 / 命令列表、会话统计与供应商显示信息。
// 只读取频道与配置，不改动进程池状态；缓存与并发合并由 channel-manager 的 bundleCache 负责。

const BUILTIN_PROVIDER_NAMES = Object.freeze({
  "pi-chatgpt": "ChatGPT · 订阅",
  "codex-app-server": "ChatGPT · Codex",
  "google-ai-ultra": "Google AI Ultra",
});

// Pi 在 RPC 启动后异步刷新目录。查询与 set_model 相同的实时快照，并更新频道的首屏缓存。
async function readChannelModels(channel) {
  const previous = channel.staticExtrasPromise;
  const response = await channel.client.sendCommand({ type: "get_available_models" }, { timeoutMs: 5000 });
  const models = response?.data?.models;
  if (!response?.success || !Array.isArray(models) || channel.dead) throw new Error("无法读取当前会话的模型");
  if (previous) {
    const extras = await previous;
    if (channel.staticExtrasPromise === previous && JSON.stringify(extras.models) !== JSON.stringify(models)) {
      channel.staticExtrasPromise = Promise.resolve({ ...extras, models });
      channel.extrasPromise = null;
      channel.bundleCache.invalidate();
    }
  }
  return models;
}

function applyBuiltinProviderNames(providerNames, models) {
  if (!providerNames || !Array.isArray(models)) return providerNames;
  for (const model of models) {
    const provider = model && model.provider;
    if (provider && BUILTIN_PROVIDER_NAMES[provider] && !providerNames[provider]) {
      providerNames[provider] = BUILTIN_PROVIDER_NAMES[provider];
    }
  }
  return providerNames;
}

/**
 * 供应商在 models.json 中显式配置了 models 数组时，模型选择器只显示这些模型；
 * 未配置 models 的供应商（仅 apiKey/baseUrl 的内置供应商）保持 Pi 返回的全部模型。
 * Pi 的合并语义是「内置模型保留 + 自定义模型按 id 追加/覆盖」，
 * 同名内置供应商（如 opencode）会因此带出几十个未配置的内置模型。
 */
function filterConfiguredModels(models, configuredProviders) {
  models = models.filter((model) => model.provider !== "openai-codex");
  const configuredIds = new Map();
  for (const [id, config] of Object.entries(configuredProviders || {})) {
    const list = Array.isArray(config && config.models) ? config.models : [];
    if (list.length) {
      configuredIds.set(
        id,
        new Set(list.map((m) => String((m && m.id) || "").trim().replace(/^models\//, "")))
      );
    }
  }
  if (!configuredIds.size) return models;
  return models.filter((model) => {
    const ids = configuredIds.get(model.provider);
    return model.api === "pi-virtual" || !ids || ids.has(String(model.id).trim().replace(/^models\//, ""));
  });
}

function mergeExtraModels(baseModels, extraModels) {
  const merged = [];
  const seen = new Set();
  for (const model of [...(Array.isArray(baseModels) ? baseModels : []), ...(Array.isArray(extraModels) ? extraModels : [])]) {
    if (!model || !model.provider || !model.id) continue;
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(model);
  }
  return merged;
}

async function flushClientTranscript(client) {
  if (!client) return;
  const pending = [];
  if (typeof client.transcript?.flush === "function") {
    pending.push(Promise.resolve().then(() => client.transcript.flush()).catch(() => { /* ignore flush error */ }));
  }
  if (client.session?.writes && typeof client.session.writes.then === "function") {
    pending.push(Promise.resolve(client.session.writes).catch(() => { /* ignore write queue error */ }));
  }
  if (pending.length) await Promise.all(pending);
}

function createChannelBundleBuilder({ fs, historyStore, readModelsConfig, getExtraModels = null, onThinkingLevels = null }) {
  async function initialChannelHistory(channel) {
    await flushClientTranscript(channel.client);
    const file = channel.sessionFile;
    if (file && file.endsWith(".jsonl") && fs.existsSync(file)) {
      return historyStore.readInitialPage(file, { leafId: channel.leafId });
    }
    const response = await channel.client.sendCommand({ type: "get_messages" }, { timeoutMs: 30000 });
    if (!response.success) throw new Error(response.error || "读取会话消息失败");
    const messages = response.data.messages || [];
    return { messages, cursor: 0, hasMore: false, total: messages.length, remaining: 0 };
  }

  /** 实际拉取一个会话的首屏界面数据。remote=true 时跳过 get_commands 与 get_session_stats。 */
  async function buildChannelBundle(channel, stateResponse, { remote = false } = {}) {
    const c = channel.client;
    const bundleSessionFile = channel.sessionFile;
    if (!channel.thinkingLevelsPromise) {
      channel.thinkingLevelsPromise = c.sendCommand({ type: "get_available_thinking_levels" }, { timeoutMs: 30000 })
        .then((levelsRes) => (levelsRes.success && Array.isArray(levelsRes.data?.levels) ? levelsRes.data.levels : ["off"]))
        .catch(() => {
          channel.thinkingLevelsPromise = null;
          return ["off"];
        });
    }
    let modelsPromise;
    let commandsPromise;
    if (remote) {
      if (channel.staticExtrasPromise) {
        modelsPromise = channel.staticExtrasPromise.then((e) => e.models);
      } else if (Array.isArray(c.acpState?.models) && c.acpState.models.length) {
        modelsPromise = Promise.resolve(c.acpState.models);
      } else {
        modelsPromise = c.sendCommand({ type: "get_available_models" }, { timeoutMs: 30000 })
          .then((res) => (res?.success && Array.isArray(res.data?.models) ? res.data.models : []))
          .catch(() => []);
      }
      commandsPromise = Promise.resolve([]);
    } else {
      // 模型列表与斜杠命令按频道缓存，打开选择器时可通过 readChannelModels 更新目录。
      // 切换模型只需重读思考级别（thinkingLevelsPromise），避免重复拉取模型目录和命令。
      if (!channel.staticExtrasPromise) {
        channel.staticExtrasPromise = Promise.all([
          c.sendCommand({ type: "get_available_models" }, { timeoutMs: 30000 }),
          c.sendCommand({ type: "get_commands" }, { timeoutMs: 30000 }),
        ])
          .then(([modelsRes, commandsRes]) => ({
            models: modelsRes.success ? modelsRes.data.models : [],
            commands: commandsRes.success ? commandsRes.data.commands : [],
          }))
          .catch(() => {
            channel.staticExtrasPromise = null; // 失败下次重试
            return { models: [], commands: [] };
          });
      }
      if (!channel.extrasPromise) {
        channel.extrasPromise = Promise.all([channel.staticExtrasPromise, channel.thinkingLevelsPromise])
          .then(([staticExtras, thinkingLevels]) => ({
            models: staticExtras.models,
            commands: staticExtras.commands,
            thinkingLevels,
          }));
      }
      modelsPromise = channel.extrasPromise.then((e) => e.models);
      commandsPromise = channel.extrasPromise.then((e) => e.commands);
    }
    const revBefore = channel.bundleCache?.revision;
    const histRevBefore = channel.historyRevision || 0;
    let [stateRes, history, statsRes, rawModels, commands, thinkingLevels] = await Promise.all([
      Promise.resolve(stateResponse),
      initialChannelHistory(channel),
      remote ? Promise.resolve(null) : c.sendCommand({ type: "get_session_stats" }, { timeoutMs: 30000 }),
      modelsPromise,
      commandsPromise,
      channel.thinkingLevelsPromise,
    ]);
    if (typeof onThinkingLevels === "function" && Array.isArray(thinkingLevels) && thinkingLevels.length) {
      try { onThinkingLevels(channel, thinkingLevels); } catch { /* 持久化失败不阻断 */ }
    }
    const stateFile = stateRes && stateRes.success && stateRes.data && stateRes.data.sessionFile;
    if (channel.sessionFile !== bundleSessionFile || (stateFile && stateFile !== bundleSessionFile)) {
      const error = new Error("会话状态在加载期间发生变化");
      error.stale = true;
      throw error;
    }
    const configuredProviders = readModelsConfig().providers || {};
    const providerNames = {};
    const providerMeta = {};
    for (const [id, config] of Object.entries(configuredProviders)) {
      const name = config && typeof config.name === "string" ? config.name.trim() : "";
      const keyLabel = config && typeof config.keyLabel === "string" ? config.keyLabel.trim() : "";
      const family = config && typeof config.family === "string" ? config.family.trim() : "";
      if (name) providerNames[id] = name;
      providerMeta[id] = { family: family || id, keyLabel };
    }
    const models = filterConfiguredModels(rawModels, configuredProviders);
    const extra = typeof getExtraModels === "function" ? getExtraModels(channel, models) : null;
    if (extra && extra.providerNames && typeof extra.providerNames === "object") {
      Object.assign(providerNames, extra.providerNames);
    }
    if (extra && extra.providerMeta && typeof extra.providerMeta === "object") {
      Object.assign(providerMeta, extra.providerMeta);
    }
    const combinedModels = extra && Array.isArray(extra.models) && extra.models.length
      ? mergeExtraModels(models, filterConfiguredModels(extra.models, configuredProviders))
      : models;
    applyBuiltinProviderNames(providerNames, combinedModels);
    const isStreaming = !!(channel.streaming || c.streaming || (stateRes && stateRes.success && stateRes.data && stateRes.data.isStreaming));
    const liveOnlyChange = (channel.historyRevision || 0) === histRevBefore
      && channel.liveOnlyRevision === channel.bundleCache?.revision;
    if (isStreaming && channel.bundleCache && channel.bundleCache.revision !== revBefore && !liveOnlyChange) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const revCheck = channel.bundleCache.revision;
        const histCheck = channel.historyRevision || 0;
        history = await initialChannelHistory(channel);
        if (channel.sessionFile !== bundleSessionFile) {
          const error = new Error("会话状态在加载期间发生变化");
          error.stale = true;
          throw error;
        }
        const retryLiveOnly = (channel.historyRevision || 0) === histCheck
          && channel.liveOnlyRevision === channel.bundleCache.revision;
        if (channel.bundleCache.revision === revCheck || retryLiveOnly) break;
      }
    }
    let liveTurn = null;
    if (isStreaming && typeof c.getLiveTurnSnapshot === "function") {
      const snapshot = c.getLiveTurnSnapshot();
      if (snapshot && typeof snapshot === "object") {
        liveTurn = {
          phase: typeof snapshot.phase === "string" && snapshot.phase ? snapshot.phase : (channel.runPhase || "thinking"),
          assistantMessage: snapshot.assistantMessage || null,
          activeTools: Array.isArray(snapshot.activeTools) ? snapshot.activeTools : [],
        };
      }
    }
    return {
      cwd: channel.cwd,
      integration: channel.integration || null,
      state: stateRes && stateRes.success ? stateRes.data : null,
      messages: history.messages,
      history: {
        revision: history.revision,
        cursor: history.cursor,
        hasMore: history.hasMore,
        total: history.total,
        remaining: history.remaining,
        partialStart: history.partialStart,
        partialEnd: history.partialEnd,
      },
      liveTurn,
      models: combinedModels,
      providerNames,
      providerMeta,
      thinkingLevels,
      commands,
      stats: statsRes && statsRes.success ? statsRes.data : null,
      errors: [stateRes]
        .filter((r) => !r || !r.success)
        .map((r) => (r && r.error) || "unknown error"),
    };
  }

  return { buildChannelBundle };
}

module.exports = {
  BUILTIN_PROVIDER_NAMES,
  applyBuiltinProviderNames,
  createChannelBundleBuilder,
  filterConfiguredModels,
  readChannelModels,
};
