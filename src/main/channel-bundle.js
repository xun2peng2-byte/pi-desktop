"use strict";

// 会话首屏数据（bundle）：历史首页、模型 / 思考级别 / 命令列表、会话统计与供应商显示信息。
// 只读取频道与配置，不改动进程池状态；缓存与并发合并由 channel-manager 的 bundleCache 负责。

/**
 * 供应商在 models.json 中显式配置了 models 数组时，模型选择器只显示这些模型；
 * 未配置 models 的供应商（仅 apiKey/baseUrl 的内置供应商）保持 Pi 返回的全部模型。
 * Pi 的合并语义是「内置模型保留 + 自定义模型按 id 追加/覆盖」，
 * 同名内置供应商（如 opencode）会因此带出几十个未配置的内置模型。
 */
function filterConfiguredModels(models, configuredProviders) {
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

function createChannelBundleBuilder({ fs, historyStore, readModelsConfig }) {
  async function initialChannelHistory(channel) {
    const file = channel.sessionFile;
    if (file && file.endsWith(".jsonl") && fs.existsSync(file)) {
      return historyStore.readInitialPage(file, { leafId: channel.leafId });
    }
    const response = await channel.client.sendCommand({ type: "get_messages" }, { timeoutMs: 30000 });
    if (!response.success) throw new Error(response.error || "读取会话消息失败");
    const messages = response.data.messages || [];
    return { messages, cursor: 0, hasMore: false, total: messages.length, remaining: 0 };
  }

  /** 实际拉取一个会话的首屏界面数据。 */
  async function buildChannelBundle(channel, stateResponse) {
    const c = channel.client;
    const bundleSessionFile = channel.sessionFile;
    // 模型列表 / 思考级别 / 斜杠命令对同一进程是常量，按频道缓存：
    // 重挂会话时省掉 3 条 RPC 往返（切换明显更快）
    if (!channel.extrasPromise) {
      channel.extrasPromise = Promise.all([
        c.sendCommand({ type: "get_available_models" }, { timeoutMs: 30000 }),
        c.sendCommand({ type: "get_available_thinking_levels" }, { timeoutMs: 30000 }),
        c.sendCommand({ type: "get_commands" }, { timeoutMs: 30000 }),
      ])
        .then(([modelsRes, levelsRes, commandsRes]) => ({
          models: modelsRes.success ? modelsRes.data.models : [],
          thinkingLevels: levelsRes.success ? levelsRes.data.levels : ["off"],
          commands: commandsRes.success ? commandsRes.data.commands : [],
        }))
        .catch(() => {
          channel.extrasPromise = null; // 失败下次重试
          return { models: [], thinkingLevels: ["off"], commands: [] };
        });
    }
    const [stateRes, history, statsRes, extras] = await Promise.all([
      Promise.resolve(stateResponse),
      initialChannelHistory(channel),
      c.sendCommand({ type: "get_session_stats" }, { timeoutMs: 30000 }),
      channel.extrasPromise,
    ]);
    const stateFile = stateRes && stateRes.success && stateRes.data && stateRes.data.sessionFile;
    if (channel.sessionFile !== bundleSessionFile || (stateFile && stateFile !== bundleSessionFile)) {
      const error = new Error("会话状态在加载期间发生变化");
      error.stale = true;
      throw error;
    }
    const configuredProviders = channel.kernel === "pi" ? readModelsConfig().providers || {} : {};
    const providerNames = {};
    const providerMeta = {};
    for (const [id, config] of Object.entries(configuredProviders)) {
      const name = config && typeof config.name === "string" ? config.name.trim() : "";
      const keyLabel = config && typeof config.keyLabel === "string" ? config.keyLabel.trim() : "";
      const family = config && typeof config.family === "string" ? config.family.trim() : "";
      if (name) providerNames[id] = name;
      providerMeta[id] = { family: family || id, keyLabel };
    }
    const models = filterConfiguredModels(extras.models, configuredProviders);
    // 外部内核（dsh）的供应商分组名来自内核自己，不在 models.json 里。
    for (const model of models) {
      if (model && model.providerName && model.provider && !providerNames[model.provider]) {
        providerNames[model.provider] = model.providerName;
      }
    }
    return {
      cwd: channel.cwd,
      kernel: channel.kernel,
      integration: channel.integration || null,
      state: stateRes && stateRes.success ? stateRes.data : null,
      messages: history.messages,
      history: {
        cursor: history.cursor,
        hasMore: history.hasMore,
        total: history.total,
        remaining: history.remaining,
        partialStart: history.partialStart,
        partialEnd: history.partialEnd,
      },
      models,
      providerNames,
      providerMeta,
      thinkingLevels: extras.thinkingLevels,
      commands: extras.commands,
      stats: statsRes && statsRes.success ? statsRes.data : null,
      errors: [stateRes]
        .filter((r) => !r || !r.success)
        .map((r) => (r && r.error) || "unknown error"),
    };
  }

  return { buildChannelBundle };
}

module.exports = { createChannelBundleBuilder, filterConfiguredModels };
