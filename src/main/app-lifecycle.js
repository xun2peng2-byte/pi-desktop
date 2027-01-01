"use strict";

const { errorText } = require("./error-text");
const { mapConcurrent } = require("./session-files");
const { piPackageRoot } = require("./pi-path");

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

async function removeMessagelessSessions({ channelManager, listMessagelessSessions, sessionHasMessages, shell, smokeLog }) {
  const files = await listMessagelessSessions();
  let removed = 0;
  await mapConcurrent(files, async (file) => {
    // 扫描期间频道可能已恢复或写入首条消息，启动清理不接管已挂载的会话。
    if (await sessionHasMessages(file) || channelManager.pool.has(file)) return;
    await shell.trashItem(file);
    removed++;
  });
  if (removed) smokeLog(`cleaned ${removed} message-less session files`);
}

function schedulePiMaintenance({ startupWarmup, piMaintenance, smokeLog }) {
  let stopped = false;
  let timer;
  startupWarmup.then(() => {
    if (stopped) return;
    timer = setTimeout(() => {
      piMaintenance.ensureAndUpdate().then(({ health, update }) => {
        if (health.action && health.action !== "none") smokeLog(`vendored pi ${health.action}: v${health.version || "?"}`);
        if (update && update.updated) smokeLog(`pi background-updated to v${update.version}`);
      }).catch((error) => smokeLog(`pi bootstrap failed: ${error && error.message}`));
    }, 3000);
    timer.unref?.();
  });
  return () => { stopped = true; clearTimeout(timer); };
}

// GitHub 列表接口启用 ETag/If-None-Match（304 不计入每小时 60 次限额），可缩短为 30 秒。
const UPDATE_CHECK_INTERVAL_MS = 30 * 1000;
const UPDATE_INITIAL_DELAY_MS = 3000;
const UPDATE_FOCUS_COOLDOWN_MS = 15 * 1000;

function scheduleUpdateChecks(checkForUpdatesAndNotify, options = {}) {
  const {
    app,
    getWindow,
    initialDelayMs = UPDATE_INITIAL_DELAY_MS,
    intervalMs = UPDATE_CHECK_INTERVAL_MS,
    focusCooldownMs = UPDATE_FOCUS_COOLDOWN_MS,
    now = () => Date.now(),
  } = options;
  let lastCheckAt = now();
  const check = () => {
    lastCheckAt = now();
    return Promise.resolve().then(checkForUpdatesAndNotify).catch(error => console.warn(errorText(error)));
  };
  const initial = setTimeout(check, initialDelayMs);
  const recurring = setInterval(check, intervalMs);
  initial.unref?.();
  recurring.unref?.();
  const onFocus = (_event, focusedWindow) => {
    const mainWin = typeof getWindow === "function" ? getWindow() : null;
    if (mainWin && focusedWindow && focusedWindow !== mainWin) return;
    if (mainWin && typeof mainWin.isDestroyed === "function" && mainWin.isDestroyed()) return;
    if (now() - lastCheckAt < focusCooldownMs) return;
    check();
  };
  if (app && typeof app.on === "function") app.on("browser-window-focus", onFocus);
  return () => {
    clearTimeout(initial);
    clearInterval(recurring);
    if (app && typeof app.removeListener === "function") app.removeListener("browser-window-focus", onFocus);
    else if (app && typeof app.off === "function") app.off("browser-window-focus", onFocus);
  };
}

async function initializeStartup(rawOptions) {
  const { app, BrowserWindow, nativeImage, path, processRef = process, createWindow, silentTest, appRoot } = rawOptions;
  configureMacApp({ app, nativeImage, path, processRef, silentTest, appRoot });
  // 先开窗再配置代理：代理探测（scutil 三秒超时 + 多端口探测）不应阻塞首帧。
  createWindow();
  const options = typeof rawOptions.initServices === "function"
    ? { ...rawOptions, ...(rawOptions.initServices() || {}) }
    : rawOptions;
  const {
    startup, devReloader,
    restartRecoveryStore, channelManager, resolvePiCli, applyPiRuntimePatches, reportPatchFailures, prepareMcpAuth,
    smokeLog, prepareProject, piMaintenance, checkForUpdatesAndNotify,
    startAgentBridges, sendToRenderer, configureSystemProxy, resolveStartupCwd, preparePiRuntime,
  } = options;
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
        smokeLog(`startup Pi runtime ready: ${health.action || "none"} / ${health.cached ? "cached" : health.version || "verified"}`);
      }
      const startupCli = resolvePiCli();
      if (startupCli) {
        // 既支持 dist/cli.js，也支持包声明的 dist/bundle/cli.js。
        const piRoot = piPackageRoot(startupCli) || path.dirname(path.dirname(startupCli));
        reportPatchFailures(applyPiRuntimePatches(piRoot), (message) => {
          smokeLog(message);
          startup.startupWarnings.push(`Pi 运行时补丁未生效：${message}；相关增强本次未启用，通常是 Pi 版本更新导致，请更新 PI Desktop。`);
        });
        if (typeof prepareMcpAuth === "function") prepareMcpAuth(piRoot);
        removeMessagelessSessions(options)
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
    .catch((error) => ({
      restored: [],
      failed: pendingRestartRecovery.map(({ file, cwd }) => ({ file, cwd, error: errorText(error) })),
    }))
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
    startup.stopMaintenance = schedulePiMaintenance({ startupWarmup, piMaintenance, smokeLog });
    startup.stopUpdates = scheduleUpdateChecks(checkForUpdatesAndNotify, { app, getWindow: rawOptions.getWindow });
  }
  scheduleSmokeActions(options);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

const SHUTDOWN_TIMEOUT_MS = 2500;

function shutdownAppServices(s, { startup = null, timeoutMs = SHUTDOWN_TIMEOUT_MS } = {}) {
  if (startup) {
    startup.quitting = true;
    startup.stopMaintenance?.();
    startup.stopUpdates?.();
  }
  const actions = [
    () => s.devReloader?.stop(), () => s.piMaintenance?.shutdown(),
    () => s.frontendPackager?.shutdown(), () => s.sitePublisher?.shutdown(),
    () => s.automation?.shutdown(), () => s.piWorkerManager?.shutdown(),
    () => s.remoteControl?.shutdown(), () => s.remotePc?.shutdown(), () => s.terminalSwarm?.shutdown(),
    () => (typeof s.terminalManager?.shutdown === "function" ? s.terminalManager.shutdown() : s.terminalManager?.killAll()),
    () => s.channelManager?.killAllChannels(),
    () => s.dbManager?.shutdown(), () => s.visionBridge?.shutdown(),
    () => s.browserManager?.close(), () => s.imageGenerationBridge?.shutdown(),
    () => s.artifactBridge?.shutdown(), () => s.memoryService?.shutdown(),
    () => s.sshManager?.shutdown(), () => s.externalMcp?.shutdown(),
    () => s.codexRemote?.dispose(), () => s.codexKernel?.dispose(),
    () => s.antigravityAcp?.dispose(), () => s.chatGPTAccount?.cancelLogin(),
    () => s.stopSideChats?.(),
    () => s.flushMetadataCache?.(), () => s.workspaceCheckpoints?.flush(),
  ];
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(resolve, Math.max(100, Number(timeoutMs) || SHUTDOWN_TIMEOUT_MS));
  });
  const cleanup = Promise.allSettled(actions.map(action => Promise.resolve().then(action)));
  return Promise.race([cleanup, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

function registerShutdown(options) {
  const {
    app, processRef = process, confirmExit, shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
  } = options;
  let shutdownStarted = false;
  let shutdownCompleted = false;

  app.on("will-quit", () => options.smokeLog?.("will quit"));
  app.on("quit", (_event, exitCode) => options.smokeLog?.("quit code=" + exitCode));
  app.on("window-all-closed", () => {
    options.smokeLog?.("all windows closed");
    if (processRef.platform !== "darwin" || Number(processRef.env?.PI_DESKTOP_SMOKE_QUIT_MS || 0) > 0) app.quit();
  });
  const state = options.startup || {};
  app.on("before-quit", (event) => {
    options.smokeLog?.("before quit completed=" + shutdownCompleted);
    if (shutdownCompleted) return;
    event.preventDefault();
    if (shutdownStarted || state.confirming) return;
    shutdownStarted = true;
    Promise.resolve().then(() => confirmExit?.() ?? true).then(confirmed => {
      if (!confirmed) { shutdownStarted = false; return; }
      const s = { ...options, ...options.getServices?.() };
      return shutdownAppServices(s, { startup: state, timeoutMs: shutdownTimeoutMs }).finally(() => {
        shutdownCompleted = true;
        options.smokeLog?.("services stopped");
        setImmediate(() => app.quit());
      });
    }).catch(error => { shutdownStarted = false; console.error("退出失败", error); });
  });
}

function startAppLifecycle(options) {
  options.app.whenReady().then(() => initializeStartup(options));
  registerShutdown(options);
}

function scheduleSmokeActions({ processRef = process, getWindow, smokeLog, app, fs }) {
  const quitMs = Number(processRef.env.PI_DESKTOP_SMOKE_QUIT_MS || 0);
  const shotPath = !app.isPackaged && processRef.env.PI_DESKTOP_SMOKE_SHOT;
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
    if (app.isPackaged || !(quitMs > 0) || !value) return;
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

module.exports = {
  createStartupState,
  startAppLifecycle,
  registerShutdown,
  shutdownAppServices,
  scheduleSmokeActions,
  scheduleUpdateChecks,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_INITIAL_DELAY_MS,
  UPDATE_FOCUS_COOLDOWN_MS,
};
