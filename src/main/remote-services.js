// 连接桌面服务与远程控制，按操作注入所需的查询和命令。
"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { errorText } = require("./error-text");
const { forkUserMessage, sendCommand: sendAgentCommand } = require("./agent-ipc");
const { ExternalMcpServer } = require("./external-mcp");
const { RemoteControlManager } = require("./remote-control");
const { saveFullAccess } = require("./general-settings");
const { createRemoteFileReader } = require("./remote-files");
const { RemoteHosts } = require("./remote-hosts");
const { RemotePc } = require("./remote-pc");

function createRemoteServices({ app, ipcMain, configStore, credentialCodec, channelManager, emptyProjectCwd, sendToRenderer, dbManager, sshManager, browserManager, memoryService, visionBridge, imageGenerationBridge, piWorkerManager, nativeImage, powerMonitor, powerSaveBlocker, getProjects, listSessions, listedSession, shell, workspaceCheckpoints, getWindow, planModeStore }) {
  const externalMcp = new ExternalMcpServer({
    configStore,
    codec: credentialCodec,
    homeDir: app.getPath("home"),
    version: app.getVersion(),
    getDefaultCwd: () => channelManager.getCurrentCwd() || emptyProjectCwd,
    sendToRenderer,
    dbManager,
    sshManager,
    browserManager,
    memoryService,
    visionBridge,
    imageGenerationBridge,
    piWorkerManager,
  });
  externalMcp.registerIpc(ipcMain);
  const remoteFileReader = createRemoteFileReader({ fs, path, nativeImage });
  const remoteControl = new RemoteControlManager({
    configStore,
    attachmentRoot: path.join(app.getPath("userData"), "remote-attachments"),
    powerMonitor, powerSaveBlocker,
    codec: credentialCodec,
    sendToRenderer,
    getSnapshot: () => channelManager.getActiveBundle(),
    queryUsage: filters => channelManager.usageStore.query(filters),
    getNavigation: async () => ({
      projects: getProjects(),
      sessions: await listSessions(),
      pinned: typeof configStore.getPinned === "function" ? configStore.getPinned() : [],
      archived: typeof configStore.getArchived === "function" ? configStore.getArchived() : [],
    }),
    navCacheTtlMs: 30000,
    listedSession,
    getPendingUi: () => channelManager.getActivePendingUi(),
    sendCommand: (command) => sendAgentCommand(channelManager, command),
    switchProject: (cwd) => channelManager.connectProject(cwd),
    switchSession: (file) => channelManager.switchToSession(file),
    newSession: (cwd) => channelManager.newSession(cwd),
    getProjects,
    composerDefaults: (preferred) => {
      const defaults = channelManager.composerDefaults(preferred);
      const acpCache = configStore.getAntigravityAcpCache?.() || null;
      const acpModes = defaults.acpModes || (Array.isArray(acpCache?.modes) && acpCache.modes.length
        ? acpCache.modes.map(m => ({ id: m.id, name: m.name }))
        : undefined);
      const acpMode = defaults.acpMode || configStore.getAntigravityAcpMode?.() || acpCache?.acpMode;
      const levels = defaults.levels ?? (defaults.model?.provider === "antigravity-acp" ? acpCache?.thinkingLevels : null) ?? configStore.getLastThinkingLevels();
      const kernels = defaults.kernels || channelManager.kernels?.describe?.();
      return {
        ...defaults,
        levels,
        ...(Array.isArray(levels) && levels.length ? { thinkingLevels: levels } : {}),
        ...(acpMode ? { acpMode } : {}),
        ...(acpModes ? { acpModes } : {}),
        ...(kernels ? { kernels } : {}),
      };
    },
    prepareRemoteSession: channelManager.prepareRemoteSession,
    createRemoteSession: (cwd, model, thinkingLevel) => channelManager.createRemoteSession(cwd, model, thinkingLevel),
    changeRemoteSetting: (...args) => channelManager.changeRemoteSetting(...args),
    setFullAccess: (enabled, confirmed) => saveFullAccess({ configStore, sendToRenderer }, { fullAccess: enabled, confirmed }),
    composerTools: (file, refresh) => require("./remote-composer").readComposerTools(channelManager.pool, file, refresh),
    readInitialPage: (file) => channelManager.historyStore.readInitialPage(file),
    readSessionHeader: (file) => require("./sessions").readSessionHeader(file),
    isSessionPooled: (file) => {
      const ch = channelManager.pool.get(file);
      return !!(ch && !ch.dead && ch.client.running);
    },
    isPlanMode: (file) => !!planModeStore?.isOn?.(file),
    getKernels: () => channelManager.kernels?.describe?.() || null,
    getAcpCache: () => configStore.getAntigravityAcpCache?.() || null,
    readOlderPage: (file, cursor) => channelManager.historyStore.readOlderPage(file, cursor),
    hostName: require("node:os").hostname(),
    readProjectFile: ({ cwd, path: target }) => remoteFileReader.read({ cwd, target }),
    readProjectFileChunk: ({ cwd, path: target, offset, expectedSize, expectedMtime }) =>
      remoteFileReader.readChunk({ cwd, target, offset, expectedSize, expectedMtime }),
    editMessage: async ({ selector, message }) => {
      const result = await forkUserMessage(channelManager, fs, shell, configStore, { ...selector, discardSource: true }, workspaceCheckpoints);
      if (!result.ok) throw new Error(result.error || "编辑消息失败");
      remoteControl.notifySessionsChanged({
        deletedFiles: result.sourceDiscarded && result.sourceFile ? [result.sourceFile] : [],
      });
      const response = await sendAgentCommand(channelManager, { type: "prompt", message });
      if (!response || response.success === false) throw new Error(response && response.error || "重新发送消息失败");
      return response;
    },
    isActiveSession: (file) => {
      const active = channelManager.activeChannel();
      return !!active && active.sessionFile === file;
    },
    // 手机可以打开任意会话：后台无头挂载，桌面当前显示的会话不受影响。
    mountSession: (file) => channelManager.mountSessionHeadless(file, { remote: true }),
    getSessionBundle: (file) => channelManager.getSessionBundle(file, { remote: true }),
    getSessionPendingUi: (file) => channelManager.getSessionPendingUi(file),
    channelStates: () => channelManager.channelStates(),
    pendingUiByFile: () => channelManager.pendingUiByFile(),
    isDesktopFocused: () => !!getWindow()?.isFocused(),
    defaultRelayUrl: process.env.PI_DESKTOP_REMOTE_RELAY_URL || require("./site-endpoints").relayUrl,
    defaultLanRelayUrl: process.env.PI_DESKTOP_REMOTE_LAN_RELAY_URL || "",
    defaultWebUrl: process.env.PI_DESKTOP_REMOTE_WEB_URL || require("./site-endpoints").webUrl,
  });
  remoteControl.registerIpc(ipcMain);
  remoteControl.resume().catch((error) => console.warn("[remote-control] resume failed:", errorText(error)));
  const remoteHosts = new RemoteHosts({ configStore, codec: credentialCodec, hostName: require("node:os").hostname() });
  remoteHosts.registerIpc(ipcMain);
  const remotePc = new RemotePc({ hosts: remoteHosts, askSession: channelManager.askSession,
    isPlan: file => planModeStore.isOn(file), isFullAccess: () => configStore.getFullAccess() });
  // 只供应用内会话使用。外部终端 MCP 的工具清单不包含它。
  externalMcp.services.remotePc = remotePc;
  return { externalMcp, remoteControl, remotePc };
}

module.exports = { createRemoteServices };
