"use strict";

function createStartupState() {
  return {
    agentBridgesReady: Promise.resolve(),
    startupRecoveryReady: Promise.resolve(),
    startupRecoveryResult: { restored: [], failed: [] },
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
    restartRecoveryStore, channelManager, resolvePiCli, applyPiRuntimePatches, reportPatchFailures,
    listMessagelessSessions, shell, smokeLog, prepareProject, piMaintenance, checkForUpdatesAndNotify,
    startAgentBridges, silentTest, appRoot, loadConfig, emptyProjectCwd, configureSystemProxy,
  } = options;
  configureMacApp({ app, nativeImage, path, processRef, silentTest, appRoot });
  if (typeof configureSystemProxy === "function") await configureSystemProxy();
  createWindow();
  const pendingRestartRecovery = restartRecoveryStore.take();
  if (devReloader) devReloader.start();
  if (processRef.platform === "darwin" && silentTest) app.hide();
  startup.agentBridgesReady = startAgentBridges();

  const startupCli = resolvePiCli();
  if (startupCli) {
    reportPatchFailures(applyPiRuntimePatches(path.dirname(path.dirname(startupCli))), smokeLog);
    removeMessagelessSessions({ channelManager, listMessagelessSessions, shell, smokeLog })
      .catch((error) => smokeLog(`empty-session cleanup failed: ${error && error.message}`));
  }
  startup.startupRecoveryReady = startup.agentBridgesReady
    .then(() => channelManager.resumeInterruptedSessions(pendingRestartRecovery))
    .then((result) => {
      startup.startupRecoveryResult = result;
      return result;
    });
  const startupCwd = loadConfig().lastCwd || emptyProjectCwd;
  const startupWarmup = startupCli
    ? startup.startupRecoveryReady.then(() => prepareProject(startupCwd))
      .catch((error) => smokeLog(`startup prewarm failed: ${error && error.message}`))
    : Promise.resolve();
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
  const { app, processRef = process, devReloader, piMaintenance, frontendPackager, frontendPublisher, sitePublisher, dbManager, visionBridge, browserManager, imageGenerationBridge, sshManager, remoteControl, channelManager } = options;
  app.on("window-all-closed", () => {
    if (processRef.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => {
    if (devReloader) devReloader.stop();
    piMaintenance.shutdown();
    frontendPackager.shutdown();
    frontendPublisher.shutdown();
    sitePublisher.shutdown();
    dbManager.shutdown();
    visionBridge.shutdown().catch(() => {});
    browserManager.close().catch(() => {});
    imageGenerationBridge.shutdown().catch(() => {});
    sshManager.shutdown().catch(() => {});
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
