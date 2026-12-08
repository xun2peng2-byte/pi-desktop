"use strict";

const { errorText } = require("./error-text");

function createStartupState() {
  return {
    agentBridgesReady: Promise.resolve(),
    startupRecoveryReady: Promise.resolve(),
    startupRecoveryResult: { restored: [], failed: [], pending: true },
    // 启动阶段无法弹出提示（窗口还没加载完）的告警，交给 app:init 带给渲染层。
    startupWarnings: [],
  };
}

function configureMacApp({ app, nativeImage, path, processRef, silentTest, appRoot }) {
  if (processRef.platform !== "darwin") return;
  if (silentTest) {
    app.setActivationPolicy("accessory");
    return;
  }
  const dockIcon = nativeImage.createFromPath(path.join(appRoot, "assets", "icon.png"));
  if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
}

async function removeMessagelessSessions({ channelManager, listMessagelessSessions, shell, smokeLog }) {
  const files = await listMessagelessSessions();
  await Promise.all(files.map(async (file) => {
    const channel = channelManager.pool.get(file);
    if (channel) {
      channelManager.pool.delete(file);
      channel.client.stop();
    }
    await shell.trashItem(file);
  }));
  if (files.length) smokeLog(`cleaned ${files.length} message-less session files`);
}

function schedulePiMaintenance({ startupWarmup, piMaintenance, smokeLog }) {
  startupWarmup.then(() => setTimeout(() => {
    piMaintenance.ensureAndUpdate().then(({ health, update }) => {
      if (health.action && health.action !== "none") smokeLog(`vendored pi ${health.action}: v${health.version || "?"}`);
      if (update && update.updated) smokeLog(`pi background-updated to v${update.version}`);
    }).catch((error) => smokeLog(`pi bootstrap failed: ${error && error.message}`));
  }, 3000));
}

function scheduleUpdateChecks(checkForUpdatesAndNotify) {
  setTimeout(() => checkForUpdatesAndNotify(), 8000);
  setInterval(() => checkForUpdatesAndNotify(), 10 * 60 * 1000);
}

async function initializeStartup(options) {
  const {
    app, BrowserWindow, nativeImage, path, processRef = process, startup, createWindow, devReloader,
    restartRecoveryStore, channelManager, resolvePiCli, applyPiRuntimePatches, reportPatchFailures, prepareMcpAuth,
    listMessagelessSessions, shell, smokeLog, prepareProject, piMaintenance, checkForUpdatesAndNotify,
    startAgentBridges, sendToRenderer, silentTest, appRoot, configureSystemProxy, resolveStartupCwd, preparePiRuntime,
  } = options;
  configureMacApp({ app, nativeImage, path, processRef, silentTest, appRoot });
  // 先开窗再配置代理：代理探测（scutil 三秒超时 + 多端口探测）不应阻塞首帧。
  createWindow();
  // 代理探测与本机准备并行：只有可能联网的运行时修复和频道启动（继承代理环境）需要等它。
  // 探测失败只降级为直连并提示，不能让后续桥接、恢复与预热全部停摆。
  const proxyReady = Promise.resolve().then(configureSystemProxy).catch((error) => {
    const message = `系统代理配置失败，本次使用直连：${errorText(error)}`;
    startup.startupWarnings.push(message);
    smokeLog(message);
  });
  const pendingRestartRecovery = restartRecoveryStore.take();
  if (devReloader) devReloader.start();
  if (processRef.platform === "darwin" && silentTest) app.hide();
  // 打包程序直接从 exe 启动，不经过 tools/start.js；必须在任何频道启动前完成恢复。
  startup.agentBridgesReady = (async () => {
    try {
      if (typeof preparePiRuntime === "function") {
        // 运行时损坏时会联网重装 Pi，必须走已确定的代理。
        await proxyReady;
        const health = await preparePiRuntime();
        smokeLog(`startup Pi runtime ready: ${health.action || "none"} / ${health.version || "verified"}`);
      }
      const startupCli = resolvePiCli();
      if (startupCli) {
        reportPatchFailures(applyPiRuntimePatches(path.dirname(path.dirname(startupCli))), (message) => {
          smokeLog(message);
          startup.startupWarnings.push(`Pi 运行时补丁未生效：${message}；相关增强本次未启用，通常是 Pi 版本更新导致，请更新 PI Desktop。`);
        });
        if (typeof prepareMcpAuth === "function") prepareMcpAuth(path.dirname(path.dirname(startupCli)));
        removeMessagelessSessions({ channelManager, listMessagelessSessions, shell, smokeLog })
          .catch((error) => smokeLog(`empty-session cleanup failed: ${error && error.message}`));
      }
      // 频道的 RPC 环境在桥接就绪后生成，代理结果必须先落定。
      await proxyReady;
      await startAgentBridges();
    } catch (error) {
      const message = `内置 Pi 运行时准备失败：${error.message}`;
      startup.startupWarnings.push(message);
      smokeLog(message);
      throw new Error(message, { cause: error });
    }
  })();
  startup.startupRecoveryReady = startup.agentBridgesReady
    .then(() => channelManager.resumeInterruptedSessions(pendingRestartRecovery))
    .catch((error) => ({ restored: [], failed: [{ reason: error.message }] }))
    .then((result) => {
      startup.startupRecoveryResult = { ...result, pending: false };
      // app:init 已不再等待恢复：完成后用事件把结果补给渲染层。
      if (typeof sendToRenderer === "function") {
        sendToRenderer("pi:event", { type: "__restart_recovery__", ...result });
      }
      return result;
    });
  const startupCwd = resolveStartupCwd();
  // 预热只需桥接就绪就能拿到 RPC 环境，不必等中断会话全部恢复。
  const startupWarmup = startup.agentBridgesReady
    .then(() => resolvePiCli() ? prepareProject(startupCwd) : undefined)
    .catch((error) => smokeLog(`startup prewarm failed: ${error && error.message}`));
  if (!silentTest) {
    schedulePiMaintenance({ startupWarmup, piMaintenance, smokeLog });
    scheduleUpdateChecks(checkForUpdatesAndNotify);
  }
  scheduleSmokeActions(options);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

function registerShutdown(options) {
  const { app, processRef = process, devReloader, piMaintenance, frontendPackager, sitePublisher, dbManager, visionBridge, browserManager, imageGenerationBridge, artifactBridge, memoryService, sshManager, externalMcp, piWorkerBridge, piWorkerManager, remoteControl, channelManager, confirmExit } = options;
  app.on("window-all-closed", () => {
    if (processRef.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    if (typeof confirmExit === "function" && !confirmExit()) {
      event.preventDefault();
      return;
    }
    if (devReloader) devReloader.stop();
    piMaintenance.shutdown();
    frontendPackager.shutdown();
    if (sitePublisher) sitePublisher.shutdown();
    dbManager.shutdown();
    visionBridge.shutdown().catch(() => {});
    browserManager.close().catch(() => {});
    imageGenerationBridge.shutdown().catch(() => {});
    if (artifactBridge) artifactBridge.shutdown().catch(() => {});
    if (memoryService) memoryService.shutdown().catch(() => {});
    sshManager.shutdown().catch(() => {});
    if (externalMcp) externalMcp.shutdown().catch(() => {});
    if (piWorkerBridge) piWorkerBridge.shutdown().catch(() => {});
    if (piWorkerManager) piWorkerManager.shutdown();
    if (remoteControl) remoteControl.shutdown();
    channelManager.killAllChannels();
  });
}

function startAppLifecycle(options) {
  options.app.whenReady().then(() => initializeStartup(options));
  registerShutdown(options);
}

function scheduleSmokeActions({ processRef = process, getWindow, smokeLog, app, fs }) {
  const quitMs = Number(processRef.env.PI_DESKTOP_SMOKE_QUIT_MS || 0);
  const shotPath = processRef.env.PI_DESKTOP_SMOKE_SHOT;
  if (quitMs > 0 && shotPath) {
    setTimeout(() => {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      win.webContents.capturePage().then((image) => {
        try {
          fs.writeFileSync(shotPath, image.toPNG());
          smokeLog(`screenshot saved ${shotPath}`);
        } catch (error) {
          smokeLog(`screenshot failed ${error}`);
        }
      });
    }, Math.max(quitMs - 6000, 5000));
  }
  const evaluateAt = (name, delay, expression) => {
    const value = processRef.env[name];
    if (quitMs <= 0 || !value) return;
    setTimeout(() => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.executeJavaScript(expression(value));
    }, Math.max(quitMs - delay, delay));
  };
  evaluateAt("PI_DESKTOP_SMOKE_SWITCH", 55000, (file) => `window.__piSmoke && window.__piSmoke.switchTo(${JSON.stringify(file)})`);
  evaluateAt("PI_DESKTOP_SMOKE_PROJECT", 30000, (cwd) => `window.__piSmoke && window.__piSmoke.connectTo(${JSON.stringify(cwd)})`);
  evaluateAt("PI_DESKTOP_SMOKE_JS", 15000, (script) => script);
  if (quitMs > 0) setTimeout(() => {
    smokeLog("smoke quit");
    app.quit();
  }, quitMs);
}

module.exports = { createStartupState, startAppLifecycle };
