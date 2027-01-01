"use strict";

function createBridgeStartup({ automation, sshManager, dbManager, visionBridge, browserManager, imageGenerationBridge, artifactBridge, memoryService, remotePc, startup, externalMcp, configStore, antigravityAcp, channelManager, sendToRenderer, smokeLog }) {
  function startAgentBridges() {
    const bridges = [
      ["ssh", () => sshManager.startBridge()],
      ["database", () => dbManager.startAgentBridge()],
      ["vision", () => visionBridge.startBridge()],
      ["browser", () => browserManager.startBridge()],
      ["image generation", () => imageGenerationBridge.startBridge()],
      ["artifact", () => artifactBridge.startBridge()],
      ["memory", () => memoryService.startBridge(), (error) => startup.startupWarnings.push(`跨会话记忆服务启动失败：${error.message}`)],
      ["remote pc", () => remotePc.startBridge(), (error) => startup.startupWarnings.push(`其他电脑服务启动失败：${error.message}`)],
      ["external mcp", () => externalMcp.startIfEnabled(), (error) => startup.startupWarnings.push(`终端 MCP 服务启动失败：${error.message}`)],
    ];
    // Antigravity ACP 探测会拉起外部 CLI 子进程，放后台异步刷新，绝不阻塞首屏频道启动。
    // 若首选后端已是 ACP 且有磁盘缓存，稍作错峰让首屏 ACP 频道直接回写快照，避免同时起两个 agy acp 进程。
    const preferAcp = configStore.getLastSelectedModel()?.provider === antigravityAcp.providerId && antigravityAcp.isAvailable();
    const runAntigravityWarmup = () => {
      const beforeSig = JSON.stringify(antigravityAcp.cachedModels());
      antigravityAcp.warmStatus().then((snapshot) => {
        const nextModels = antigravityAcp.cachedModels();
        const changed = JSON.stringify(nextModels) !== beforeSig;
        if (changed) channelManager.invalidateAllBundles();
        sendToRenderer("pi:event", { type: "__usage_updated__", reason: "antigravity_acp_status" });
        if (snapshot && changed) {
          sendToRenderer("pi:event", {
            type: "__models_updated__",
            providerId: antigravityAcp.providerId,
            models: nextModels,
            providerNames: { [antigravityAcp.providerId]: antigravityAcp.providerName },
            providerMeta: { [antigravityAcp.providerId]: { family: antigravityAcp.providerId, keyLabel: "官方 ACP" } },
          });
        }
        // 仅首选 ACP 后端时在启动后预热额度；非 ACP 用户在打开供应商/用量页时按需拉取，避免启动瞬间额外拉起 180MB agy usage 子进程。
        if (snapshot && snapshot.connected && preferAcp) {
          antigravityAcp.warmUsage().catch(() => null);
        }
      }).catch((error) => {
        smokeLog(`antigravity acp warmup failed: ${error && error.message}`);
      });
    };
    if (configStore.getKernelMode() !== "pi" && antigravityAcp.canBootstrap()) {
      const scheduleDeferredWarmup = (delayMs, retriesLeft) => {
        const timer = setTimeout(() => {
          if (preferAcp && retriesLeft > 0 && channelManager && typeof channelManager.hasStartingAntigravityChannel === "function"
            && channelManager.hasStartingAntigravityChannel()) {
            scheduleDeferredWarmup(2000, retriesLeft - 1);
            return;
          }
          runAntigravityWarmup();
        }, delayMs);
        if (typeof timer.unref === "function") timer.unref();
      };
      scheduleDeferredWarmup(5000, preferAcp ? 3 : 0);
    }
    // 单个桥接失败只让对应工具不可用，不影响其它桥接与频道启动。
    return Promise.all(bridges.map(([name, start, onError]) => start().catch((error) => {
      smokeLog(`${name} bridge failed: ${error && error.message}`);
      if (onError) onError(error);
      else console.error(`[${name} bridge]`, error);
    }))).then(() => automation.start().catch(error => {
      startup.startupWarnings.push("自动化服务启动失败 " + error.message);
    }));
  }
  return { startAgentBridges };
}

module.exports = { createBridgeStartup };
