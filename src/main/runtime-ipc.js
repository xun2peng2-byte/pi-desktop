"use strict";

const fs = require("fs");
const path = require("path");
const { registerResultHandler } = require("./ipc-result");
const { PROVIDER: CHATGPT_PROVIDER } = require("./chatgpt-account");
const { CODEX } = require("./chat-kernels");
const { filterConfiguredModels, readChannelModels } = require("./channel-bundle");
const { OPENCODE_GO, checkOpenCodeGoKey } = require("./provider-automation");
const { describeImages } = require("./vision-describe");
const { SUPPORTED_PI_VERSION, compatibilityStatus } = require("../../tools/pi-compatibility");
const { piPackageRoot } = require("./pi-path");

function piCliVersion(cliPath) {
  try {
    const packageJson = path.join(piPackageRoot(cliPath) || path.join(path.dirname(cliPath), ".."), "package.json");
    return JSON.parse(fs.readFileSync(packageJson, "utf8")).version || null;
  } catch {
    return null;
  }
}

function piSourceLabel(cliPath) {
  if (!cliPath) return null;
  return /\/(?:vendor|runtime)\/pi\//.test(cliPath.replace(/\\/g, "/")) ? "内置" : "自定义";
}

function registerRuntimeIpc({
  ipcMain,
  app,
  resolvePiCli,
  modelsStore,
  providerAutomation,
  resourceReloader,
  piMaintenance,
  sendToRenderer,
  channelManager,
  chatGPTAccount,
  codexKernel,
  antigravityAcp,
  piServices,
}) {
  const notifyUsagePricingChanged = () => {
    if (typeof sendToRenderer === "function") {
      sendToRenderer("pi:event", { type: "__usage_updated__", reason: "model_pricing" });
    }
  };
  const configuredModels = (models) => filterConfiguredModels(models, modelsStore.read().providers);
  const syncPiModelsCache = async () => {
    if (!piServices || typeof piServices.availableModels !== "function") return;
    if (!channelManager || typeof channelManager.setCachedPiModels !== "function") return;
    try {
      const models = configuredModels(await piServices.availableModels());
      channelManager.setCachedPiModels(models);
      return models;
    } catch {
      /* 同步 Pi 模型缓存失败不阻断账号登录/登出 */
    }
  };

  ipcMain.handle("app:versionInfo", () => {
    const cliPath = resolvePiCli();
    return {
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
      pi: cliPath
        ? { version: piCliVersion(cliPath), source: piSourceLabel(cliPath), cliPath, supportedVersion: SUPPORTED_PI_VERSION,
          compatibility: compatibilityStatus(piPackageRoot(cliPath) || path.dirname(path.dirname(cliPath))) }
        : null,
    };
  });

  registerResultHandler(ipcMain, "pi:checkUpdate", async () => {
    const latest = await piMaintenance.latestVersion();
    const cliPath = resolvePiCli();
    const current = cliPath ? piCliVersion(cliPath) : null;
    return { latest, current, supportedVersion: SUPPORTED_PI_VERSION, canInstall: current !== SUPPORTED_PI_VERSION,
      hasUpdate: Boolean(latest && current && latest !== current) };
  });

  registerResultHandler(ipcMain, "pi:update", async () => {
    return resourceReloader.installPi(piMaintenance);
  });

  registerResultHandler(ipcMain, "modelsConfig:read", () => modelsStore.read());

  if (piServices) {
    registerResultHandler(ipcMain, "pi:branchPage", (_event, file, cursor) => channelManager.branchPage(file, cursor));
    registerResultHandler(ipcMain, "pi:navigateBranch", async (_event, file, id) => ({ bundle: await channelManager.navigateBranch(file, id) }));
    registerResultHandler(ipcMain, "pi:configureBuiltin", async (_event, value) => ({ integration: await piServices.configureBuiltin(value || {}), ...(await resourceReloader.restartIdleChannels()) }));
    registerResultHandler(ipcMain, "pi:trust", async (_event, decision) => ({ trust: await piServices.setTrust(decision), ...(await resourceReloader.restartIdleChannels()) }));
    registerResultHandler(ipcMain, "pi:mcpRead", (_event, scope) => piServices.mcpRead(scope));
    registerResultHandler(ipcMain, "pi:mcpSave", async (_event, value) => {
      const result = await piServices.mcpSave(value || {});
      return { ...result, ...(result.applied ? await resourceReloader.restartIdleChannels() : {}) };
    });
    registerResultHandler(ipcMain, "pi:mcpRun", async (_event, value) => {
      const result = await piServices.mcpRun(value || {});
      if (result.reconnect) {
        const channel = channelManager.activeChannel();
        if (!channel) throw new Error("请先打开会话");
        const response = await channelManager.sendCommand({ type: "prompt", message: `/mcp reconnect ${result.reconnect}`, __sessionFile: channel.sessionFile });
        if (!response.success) throw new Error(response.error);
      }
      return result;
    });
    registerResultHandler(ipcMain, "pi:modelCatalog", () => piServices.catalog());
    registerResultHandler(ipcMain, "pi:loginOAuth", async (_event, providerId) => {
      const result = await piServices.loginOAuth(providerId);
      await syncPiModelsCache();
      return { ...result, ...(await resourceReloader.restartIdleChannels()) };
    });
    registerResultHandler(ipcMain, "pi:cancelLogin", () => { piServices.loginController?.abort(); return {}; });
    registerResultHandler(ipcMain, "pi:logoutOAuth", async (_event, providerId) => {
      await piServices.logoutOAuth(providerId);
      await syncPiModelsCache();
      return resourceReloader.restartIdleChannels();
    });
    registerResultHandler(ipcMain, "pi:experimentalStatus", () => piServices.experimentalStatus());
  }

  function publishCodexStatus(status) {
    channelManager.invalidateAllBundles();
    sendToRenderer?.("pi:event", {
      type: "__models_updated__", providerId: CODEX, models: status.models, kernels: channelManager.kernels.describe(),
    });
    return status;
  }
  registerResultHandler(ipcMain, "codexKernel:status", async (_event, refresh) => {
    const status = await codexKernel.status({ refresh: refresh === true });
    return refresh ? publishCodexStatus(status) : status;
  });
  registerResultHandler(ipcMain, "codexKernel:login", async () => publishCodexStatus(await codexKernel.login()));
  registerResultHandler(ipcMain, "codexKernel:cancel", () => codexKernel.cancelLogin());
  registerResultHandler(ipcMain, "chatgpt:status", () => chatGPTAccount.status());
  registerResultHandler(ipcMain, "chatgpt:fast", (_event, enabled) => chatGPTAccount.setFastMode(enabled === true));
  registerResultHandler(ipcMain, "chatgpt:cancel", () => chatGPTAccount.cancelLogin());
  registerResultHandler(ipcMain, "chatgpt:models", async (_event, sessionFile) => {
    const status = chatGPTAccount.status();
    if (!status.connected) return { models: [] };
    const channel = sessionFile && channelManager.pool.get(sessionFile);
    const list = channel && (!channel.backend || channel.backend === "pi")
      ? await readChannelModels(channel) : await piServices.availableModels(CHATGPT_PROVIDER);
    const allowed = new Set(status.models.map(m => m.id));
    return { models: list.filter(m => m.provider === CHATGPT_PROVIDER && allowed.has(m.id)) };
  });
  async function updateChatGPT(result, refresh) {
    let catalogWarning;
    if (refresh) {
      try { await chatGPTAccount.refreshModels(); }
      catch (e) {
        catalogWarning = "订阅模型目录更新失败，请检查网络或重新授权。" + (e.message || "");
      }
    }
    const models = await syncPiModelsCache();
    if (codexKernel) publishCodexStatus(await codexKernel.status({ refresh: true }));
    sendToRenderer?.("pi:event", {
      type: "__models_updated__", providerId: CHATGPT_PROVIDER,
      models: (models || []).filter(m => m.provider === CHATGPT_PROVIDER),
    });
    if (result.revoked === false) catalogWarning = "本机已退出，未确认远程撤销。请在 ChatGPT 设置中断开此应用。";
    try { return { ...result, catalogWarning, ...(await resourceReloader.restartIdleChannels()) }; }
    catch { return { ...result, catalogWarning: catalogWarning || "账号状态已更新，请重新打开会话以加载模型。" }; }
  }
  registerResultHandler(ipcMain, "chatgpt:login", async (_event, id) =>
    updateChatGPT(await chatGPTAccount.login(id), true));
  registerResultHandler(ipcMain, "chatgpt:logout", async () =>
    updateChatGPT(await chatGPTAccount.logout(), false));
  registerResultHandler(ipcMain, "chatgpt:refresh", async () => {
    if (!chatGPTAccount.status().connected) throw new Error("请先登录 ChatGPT。");
    return updateChatGPT({}, true);
  });

  const requireAntigravityAcp = () => {
    if (!antigravityAcp) throw new Error("Antigravity ACP 服务不可用");
    return antigravityAcp;
  };
  const refreshActiveBundle = async () => {
    if (channelManager && typeof channelManager.invalidateAllBundles === "function") {
      channelManager.invalidateAllBundles();
    }
    try {
      const bundle = channelManager && typeof channelManager.getActiveBundle === "function"
        ? await channelManager.getActiveBundle()
        : null;
      return bundle ? { bundle } : {};
    } catch {
      return {};
    }
  };
  registerResultHandler(ipcMain, "antigravityAcp:status", async (_event, options) => {
    const status = await requireAntigravityAcp().status({
      refresh: !!(options && options.refresh),
      allowStale: !!(options && options.allowStale),
    });
    if (options && options.refresh) {
      sendToRenderer("pi:event", { type: "__usage_updated__", reason: "antigravity_acp_status" });
      return { ...status, ...(await refreshActiveBundle()) };
    }
    return status;
  });
  registerResultHandler(ipcMain, "antigravityAcp:usage", (_event, options) => requireAntigravityAcp().usage({
    refresh: !!(options && options.refresh),
    allowStale: !!(options && options.allowStale),
  }));
  registerResultHandler(ipcMain, "antigravityAcp:login", async () => {
    const status = await requireAntigravityAcp().login();
    sendToRenderer("pi:event", { type: "__usage_updated__", reason: "antigravity_acp_status" });
    return { ...status, ...(await refreshActiveBundle()) };
  });
  registerResultHandler(ipcMain, "antigravityAcp:cancelLogin", () => requireAntigravityAcp().cancelLogin());
  registerResultHandler(ipcMain, "antigravityAcp:logout", async () => {
    const status = await requireAntigravityAcp().logout();
    sendToRenderer("pi:event", { type: "__usage_updated__", reason: "antigravity_acp_status" });
    return { ...status, ...(await refreshActiveBundle()) };
  });
  registerResultHandler(ipcMain, "antigravityAcp:setMode", async (_event, mode) => {
    const result = requireAntigravityAcp().setPermissionMode(mode);
    if (channelManager && typeof channelManager.applyAntigravityMode === "function") {
      await channelManager.applyAntigravityMode(result.permissionMode);
    }
    return result;
  });

  // 识图回退：所选模型无视觉能力时，用配置的识图模型描述图片（见 vision-describe.js）
  registerResultHandler(ipcMain, "vision:describe", (_event, { text, images, file, sessionId } = {}) => {
    const config = modelsStore.read();
    return describeImages(text, Array.isArray(images) ? images : [], {
      providers: config.providers,
      visionModel: config.visionModel,
      fetch: providerAutomation.fetch,
      sessionId,
      sessionKey: file,
    });
  });
  // 流式识图：立即返回 requestId，识别增量通过 pi:event 的 __vision_stream__ 推送。
  // 识别期间把所属频道标记 visionPending：防止被当作空闲频道复用/回收，
  // 保证切换会话后原会话的频道与消息仍然真实存在。
  registerResultHandler(ipcMain, "vision:stream", (_event, { text, images, file, sessionId, requestId } = {}) => {
    if (typeof requestId !== "string" || !requestId) throw new TypeError("缺少识图请求 ID");
    const config = modelsStore.read();
    const channel = channelManager && file ? channelManager.pool.get(file) : null;
    const push = (payload) => sendToRenderer("pi:event", { type: "__vision_stream__", requestId, ...payload });
    if (channel && !channel.dead) {
      channel.visionPending = true;
      channelManager.pushPoolStatus();
    }
    describeImages(String(text || ""), Array.isArray(images) ? images : [], {
      providers: config.providers,
      visionModel: config.visionModel,
      fetch: providerAutomation.fetch,
      sessionId,
      sessionKey: file,
      onDelta: (delta) => push({ delta }),
    })
      .then((result) => push(result))
      .catch((error) => push({ ok: false, error: String((error && error.message) || error) }))
      .finally(() => {
        if (channel && !channel.dead) {
          channel.visionPending = false;
          channelManager.pushPoolStatus();
        }
      });
    return { requestId };
  });
  registerResultHandler(ipcMain, "modelsConfig:setVisionModel", (_event, visionModel) => {
    modelsStore.saveVisionModel(visionModel && visionModel.provider && visionModel.model ? visionModel : null);
    notifyUsagePricingChanged();
    return { ok: true, visionModel: modelsStore.read().visionModel };
  });
  registerResultHandler(ipcMain, "modelsConfig:setImageModel", (_event, imageModel) => {
    modelsStore.saveImageModel(imageModel && imageModel.provider && imageModel.model ? imageModel : null);
    notifyUsagePricingChanged();
    return { ok: true, imageModel: modelsStore.read().imageModel };
  });
  registerResultHandler(ipcMain, "modelsConfig:discover", (_event, config) =>
    providerAutomation.discoverModels(config || {})
  );
  registerResultHandler(ipcMain, "modelsConfig:enrich", (_event, config, models, options) =>
    providerAutomation.enrichModels(config || {}, Array.isArray(models) ? models : [], options || {})
  );
  registerResultHandler(ipcMain, "modelsConfig:detect", (_event, config) =>
    providerAutomation.detectProvider(config || {})
  );
  registerResultHandler(ipcMain, "modelsConfig:probe", (_event, config) =>
    providerAutomation.probeProvider(config || {})
  );
  registerResultHandler(ipcMain, "modelsConfig:scanCcSwitch", () => providerAutomation.scanCcSwitch());
  registerResultHandler(ipcMain, "modelsConfig:loginOpenCodeGo", async (_event, apiKey) => {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("请粘贴 OpenCode Go API Key");
    const check = await checkOpenCodeGoKey(key, { fetch: providerAutomation.fetch });
    if (check.valid === false && !check.unreachable) {
      const detail = check.detail ? `：${check.detail}` : "";
      const message =
        check.status === 401 || check.status === 403
          ? `API Key 无效，请重新到官网复制${detail}`
          : `OpenCode 拒绝了该 Key（HTTP ${check.status}）${detail}`;
      throw new Error(message);
    }
    modelsStore.saveProvider(OPENCODE_GO.providerId, null, { name: OPENCODE_GO.name, apiKey: key });
    notifyUsagePricingChanged();
    const restarted = await resourceReloader.restartIdleChannels();
    return {
      ...restarted,
      warning: check.unreachable
        ? "无法连接 opencode.ai 校验 API Key（网络不可达），已保存配置，首次对话时将验证"
        : undefined,
    };
  });
  registerResultHandler(ipcMain, "modelsConfig:importCcSwitch", async (_event, selectedIds) => {
    const result = await providerAutomation.importCcSwitch(modelsStore, selectedIds);
    if (!result.imported) return result;
    notifyUsagePricingChanged();
    return { ...result, ...(await resourceReloader.restartIdleChannels()) };
  });
  registerResultHandler(ipcMain, "modelsConfig:saveProvider", async (_event, id, previousId, config) => {
    modelsStore.saveProvider(id, previousId, config);
    notifyUsagePricingChanged();
    return resourceReloader.restartIdleChannels();
  });
  registerResultHandler(ipcMain, "modelsConfig:saveProviderFamily", async (_event, familyId, members) => {
    modelsStore.saveProviderFamily(familyId, members);
    notifyUsagePricingChanged();
    return resourceReloader.restartIdleChannels();
  });
  registerResultHandler(ipcMain, "modelsConfig:deleteProvider", async (_event, id) => {
    modelsStore.deleteProvider(id);
    notifyUsagePricingChanged();
    return resourceReloader.restartIdleChannels();
  });
}

module.exports = { piCliVersion, piSourceLabel, registerRuntimeIpc };
