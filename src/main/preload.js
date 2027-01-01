// 可信窗口的 Electron API 桥，仅暴露明确登记的操作与订阅。
"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

// DEV_WORKBENCH_BEGIN
if (process.argv.includes("--pi-dev-workbench")) {
  contextBridge.exposeInMainWorld("piDevtools", {
    open: () => ipcRenderer.invoke("devworkbench:open"),
  });
}
// DEV_WORKBENCH_END

contextBridge.exposeInMainWorld("piDesktop", {
  // app / connection
  init: () => ipcRenderer.invoke("app:init"),
  sideChatAsk: (request) => ipcRenderer.invoke("sideChat:ask", request),
  sideChatStop: (id) => ipcRenderer.invoke("sideChat:stop", id),
  onSideChatDelta: (callback) => {
    const listener = (_event, part) => callback(part);
    ipcRenderer.on("sideChat:delta", listener);
    return () => ipcRenderer.removeListener("sideChat:delta", listener);
  },
  setSystemProxy: (enabled) => ipcRenderer.invoke("systemProxy:set", enabled === true),
  // DEV_WORKBENCH_BEGIN
  getPurge: () => ipcRenderer.invoke("purge:get"),
  setPurge: (patch) => ipcRenderer.invoke("purge:set", patch || {}),
  getMetis: () => ipcRenderer.invoke("metis:get"),
  setMetis: (patch) => ipcRenderer.invoke("metis:set", patch || {}),
  chooseMetisRoot: () => ipcRenderer.invoke("metis:choose"),
  installMetis: () => ipcRenderer.invoke("metis:install"),
  getSeepAgent: () => ipcRenderer.invoke("seepAgent:get"),
  setSeepAgent: (patch) => ipcRenderer.invoke("seepAgent:set", patch || {}),
  // DEV_WORKBENCH_END
  syncStatus: () => ipcRenderer.invoke("sync:status"),
  syncAction: (request) => ipcRenderer.invoke("sync:action", request),
  /** 订阅不含设备凭据的同步状态，返回取消订阅函数。 */
  onSyncStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("sync:status", listener);
    return () => ipcRenderer.removeListener("sync:status", listener);
  },
  getGeneralSettings: () => ipcRenderer.invoke("generalSettings:get"),
  saveGeneralSettings: (settings) => ipcRenderer.invoke("generalSettings:save", settings),
  pickEmptyProjectDirectory: () => ipcRenderer.invoke("generalSettings:pickDirectory"),
  pickDefaultApplication: () => ipcRenderer.invoke("generalSettings:pickApplication"),
  memoryRequest: (payload) => ipcRenderer.invoke("memory:request", payload),
  onMemoryChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("memory:changed", listener);
    return () => ipcRenderer.removeListener("memory:changed", listener);
  },

  // 外部终端 MCP 服务（Streamable HTTP）
  externalMcpStatus: (options) => ipcRenderer.invoke("externalMcp:status", options || {}),
  externalMcpConfigure: (patch) => ipcRenderer.invoke("externalMcp:configure", patch || {}),
  externalMcpRotateToken: () => ipcRenderer.invoke("externalMcp:rotateToken"),
  externalMcpSyncAntigravity: () => ipcRenderer.invoke("externalMcp:syncAntigravity"),
  externalMcpRemoveAntigravity: () => ipcRenderer.invoke("externalMcp:removeAntigravity"),
  externalMcpSyncClaudeCode: () => ipcRenderer.invoke("externalMcp:syncClaudeCode"),
  externalMcpRemoveClaudeCode: () => ipcRenderer.invoke("externalMcp:removeClaudeCode"),
  onExternalMcpStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("externalMcp:status", listener);
    return () => ipcRenderer.removeListener("externalMcp:status", listener);
  },

  // 自动化与跨内核协作
  automation: (request) => ipcRenderer.invoke("automation:request", request),
  agentRequest: (request) => ipcRenderer.invoke("agents:request", request),
  piWorkerStatus: () => ipcRenderer.invoke("piWorker:status"),
  piWorkerModels: (refresh = false) => ipcRenderer.invoke("piWorker:models", { refresh }),
  piWorkerConfigure: (patch) => ipcRenderer.invoke("piWorker:configure", patch || {}),
  piWorkerList: () => ipcRenderer.invoke("piWorker:list"),
  piWorkerGet: (workerId) => ipcRenderer.invoke("piWorker:get", { workerId }),
  piWorkerAbort: (workerId, remove = false) => ipcRenderer.invoke("piWorker:abort", { workerId, remove: remove === true }),
  onPiWorkerEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("pi-worker:event", listener);
    return () => ipcRenderer.removeListener("pi-worker:event", listener);
  },
  onPiWorkerStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("pi-worker:status", listener);
    return () => ipcRenderer.removeListener("pi-worker:status", listener);
  },
  connect: (cwd, forkFrom) => ipcRenderer.invoke("pi:connect", cwd, forkFrom),
  prepareProject: (cwd) => ipcRenderer.invoke("pi:prepareProject", cwd),
  cancelPrepareProject: (cwd) => ipcRenderer.invoke("pi:cancelPrepareProject", cwd),
  switchSession: (file) => ipcRenderer.invoke("pi:switchSession", file),
  newSession: (cwd) => ipcRenderer.invoke("pi:newSession", cwd),
  forkUserMessage: (selector) => ipcRenderer.invoke("pi:forkUserMessage", selector),
  previewWorkspaceRollback: (selector) => ipcRenderer.invoke("pi:workspaceRollbackPreview", selector),
  checkpoint: (request) => ipcRenderer.invoke("pi:checkpoint", request),
  rollbackWorkspaceTurn: (selector) => ipcRenderer.invoke("pi:rollbackWorkspaceTurn", selector),
  command: (cmd) => ipcRenderer.invoke("pi:cmd", cmd),
  onEvent: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("pi:event", listener);
    return () => ipcRenderer.removeListener("pi:event", listener);
  },

  // 手机远程控制
  codexRemoteStatus: () => ipcRenderer.invoke("codexRemote:status"),
  codexRemoteEnable: () => ipcRenderer.invoke("codexRemote:enable"),
  codexRemoteDisable: () => ipcRenderer.invoke("codexRemote:disable"),
  codexRemotePair: () => ipcRenderer.invoke("codexRemote:pair"),
  codexRemotePoll: () => ipcRenderer.invoke("codexRemote:poll"),
  codexRemoteDismiss: () => ipcRenderer.invoke("codexRemote:dismiss"),
  codexRemoteKeepAwake: value => ipcRenderer.invoke("codexRemote:keepAwake", value === true),
  codexRemoteRevoke: id => ipcRenderer.invoke("codexRemote:revoke", id),
  codexRemoteSettings: page => ipcRenderer.invoke("codexRemote:settings", page),
  codexProjectThreads: () => ipcRenderer.invoke("codexRemote:projectThreads"),
  openCodexThread: id => ipcRenderer.invoke("codexRemote:openThread", id),
  onCodexRemoteChanged: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("codexRemote:changed", listener);
    return () => ipcRenderer.removeListener("codexRemote:changed", listener);
  },
  remoteHosts: (request) => ipcRenderer.invoke("remoteHosts:request", request),
  remoteControlStatus: () => ipcRenderer.invoke("remoteControl:status"),
  remoteControlConfigure: (config) => ipcRenderer.invoke("remoteControl:configure", config),
  remoteControlStart: () => ipcRenderer.invoke("remoteControl:start"),
  remoteControlStop: () => ipcRenderer.invoke("remoteControl:stop"),
  remoteControlRevokeDevice: (id) => ipcRenderer.invoke("remoteControl:revokeDevice", id),
  remoteControlRestoreDevice: (id) => ipcRenderer.invoke("remoteControl:restoreDevice", id),
  remoteControlRemoveDevice: (id) => ipcRenderer.invoke("remoteControl:removeDevice", id),
  remoteControlSetMute: (value) => ipcRenderer.invoke("remoteControl:setMute", value),
  remoteControlKeepAwake: (value) => ipcRenderer.invoke("remoteControl:keepAwake", value),
  onRemoteControlStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("remote-control:status", listener);
    return () => ipcRenderer.removeListener("remote-control:status", listener);
  },

  // 内嵌终端（PTY）
  terminalCreate: (options) => ipcRenderer.invoke("terminal:create", options || {}),
  terminalProfiles: () => ipcRenderer.invoke("terminal:profiles"),
  terminalWrite: (id, data) => ipcRenderer.send("terminal:write", id, data),
  terminalAck: (id, bytes) => ipcRenderer.send("terminal:ack", id, bytes),
  terminalResize: (id, cols, rows) => ipcRenderer.invoke("terminal:resize", id, cols, rows),
  terminalKill: (id) => ipcRenderer.invoke("terminal:kill", id),
  terminalStatus: (id) => ipcRenderer.invoke("terminal:status", id),
  terminalComplete: (id, request) => ipcRenderer.invoke("terminal:complete", id, request || {}),
  terminalValidate: (id, request) => ipcRenderer.invoke("terminal:validate", id, request || {}),
  terminalResolveDirectory: (id, request) => ipcRenderer.invoke("terminal:resolveDirectory", id, request || {}),
  terminalRemember: (id, command) => ipcRenderer.invoke("terminal:remember", id, command),
  terminalHistory: (id, options) => ipcRenderer.invoke("terminal:history", id, options || {}),
  terminalAiCommand: (id, request) => ipcRenderer.invoke("terminal:ai", id, request || {}),
  terminalAiTitle: (id, request) => ipcRenderer.invoke("terminal:aiTitle", id, request),
  terminalAiDiagnose: (id, request) => ipcRenderer.invoke("terminal:aiDiagnose", id, request || {}),
  terminalAiCancel: (id) => ipcRenderer.invoke("terminal:aiCancel", id),
  terminalWorkflowsList: (cwd) => ipcRenderer.invoke("terminal:workflowsList", cwd || ""),
  terminalWorkflowsSave: (workflow) => ipcRenderer.invoke("terminal:workflowsSave", workflow || {}),
  terminalWorkflowsDelete: (id) => ipcRenderer.invoke("terminal:workflowsDelete", id),
  terminalWorkflowsImportYaml: (yamlText) => ipcRenderer.invoke("terminal:workflowsImportYaml", yamlText || ""),
  onTerminalData: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("terminal:data", listener);
    return () => ipcRenderer.removeListener("terminal:data", listener);
  },
  onTerminalExit: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("terminal:exit", listener);
    return () => ipcRenderer.removeListener("terminal:exit", listener);
  },

  // 终端 Antigravity 蜂群模式（Swarm）
  terminalSwarmGetEnvironment: (options) => ipcRenderer.invoke("terminalSwarm:getEnvironment", options || {}),
  terminalSwarmList: () => ipcRenderer.invoke("terminalSwarm:list"),
  terminalSwarmGetSnapshot: (swarmId) => ipcRenderer.invoke(
    "terminalSwarm:getSnapshot",
    typeof swarmId === "string" ? { swarmId } : (swarmId || {})
  ),
  terminalSwarmGetTranscript: (payload) => ipcRenderer.invoke("terminalSwarm:getTranscript", payload || {}),
  terminalSwarmWatch: (payload) => ipcRenderer.invoke("terminalSwarm:watch", payload || {}),
  terminalSwarmUnwatch: () => ipcRenderer.invoke("terminalSwarm:unwatch"),
  terminalSwarmBuildLaunchCommand: (payload) => ipcRenderer.invoke("terminalSwarm:buildLaunchCommand", payload || {}),
  terminalSwarmBuildResumeCommand: (payload) => ipcRenderer.invoke("terminalSwarm:buildResumeCommand", payload || {}),
  terminalSwarmCleanupSwarm: (payload) => ipcRenderer.invoke("terminalSwarm:cleanupSwarm", payload || {}),
  terminalSwarmCleanupStale: (payload) => ipcRenderer.invoke("terminalSwarm:cleanupStale", payload || {}),
  terminalSwarmMemberAction: (payload) => ipcRenderer.invoke("terminalSwarm:memberAction", payload || {}),
  terminalSwarmStopSwarm: (payload) => ipcRenderer.invoke("terminalSwarm:stopSwarm", payload || {}),
  onTerminalSwarmUpdate: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("terminalSwarm:update", listener);
    return () => ipcRenderer.removeListener("terminalSwarm:update", listener);
  },

  // 桌面主题与背景
  getAppearance: () => ipcRenderer.invoke("appearance:get"),
  saveAppearance: (preferences) => ipcRenderer.invoke("appearance:save", preferences),
  importAppearanceThemeData: (payload) => ipcRenderer.invoke("appearance:importThemeData", payload),
  deleteAppearanceTheme: (id) => ipcRenderer.invoke("appearance:deleteTheme", id),
  importBackgroundImage: () => ipcRenderer.invoke("appearance:importBackground"),
  importBackgroundImageData: (payload) => ipcRenderer.invoke("appearance:importBackgroundData", payload),
  clearBackgroundImage: () => ipcRenderer.invoke("appearance:clearBackground"),

  // projects & sessions
  listProjects: () => ipcRenderer.invoke("projects:list"),
  getProjectState: () => ipcRenderer.invoke("projects:state"),
  addProject: (p) => ipcRenderer.invoke("projects:add", p),
  removeProject: (p) => ipcRenderer.invoke("projects:remove", p),
  setProjectPinned: (p, pinned) => ipcRenderer.invoke("projects:setPinned", p, pinned),
  reorderProjects: (projects) => ipcRenderer.invoke("projects:reorder", projects),
  pickFolder: () => ipcRenderer.invoke("folder:pick"),
  // 项目右键菜单：已检测到的 IDE/终端列表 + 用其打开项目目录
  listProjectOpeners: (force) => ipcRenderer.invoke("projects:listOpeners", { force: !!force }),
  openProjectWith: (id, dir) => ipcRenderer.invoke("projects:openWith", { id, dir }),
  writeClipboardText: (text) => ipcRenderer.invoke("clipboard:writeText", text),
  writeClipboardMessage: (message) => ipcRenderer.invoke("clipboard:writeMessage", message),
  readClipboardText: () => ipcRenderer.invoke("clipboard:readText"),
  copyImage: (dataUrl) => ipcRenderer.invoke("image:copy", dataUrl),
  saveImage: (dataUrl) => ipcRenderer.invoke("image:save", dataUrl),
  showImageContextMenu: () => ipcRenderer.invoke("image:contextMenu"),
  gitSetContext: (cwd) => ipcRenderer.invoke("gitproj:setContext", cwd),
  listSessions: () => ipcRenderer.invoke("sessions:list"),
  searchSessions: (query) => ipcRenderer.invoke("sessions:search", query),
  exportSessionMarkdown: (file) => ipcRenderer.invoke("sessions:exportMarkdown", file),
  buildChatReferenceContext: (references) => ipcRenderer.invoke("references:buildChatContext", references),
  loadInitialHistory: (file) => ipcRenderer.invoke("sessions:initialHistory", file),
  loadEarlierHistory: (file, cursor) => ipcRenderer.invoke("sessions:historyPage", file, cursor),
  sessionFileChanges: (file) => ipcRenderer.invoke("sessions:fileChanges", file),
  prepareSessionHistory: (file) => ipcRenderer.invoke("sessions:prepareHistory", file),
  loadHistoryMessage: (file, entryId) => ipcRenderer.invoke("sessions:historyMessage", file, entryId),
  loadSubagent: (file, toolCallId) => ipcRenderer.invoke("sessions:subagent", file, toolCallId),
  deleteSession: (file) => ipcRenderer.invoke("sessions:delete", file),
  deleteSessionIfEmpty: (file, allowActive) => ipcRenderer.invoke("sessions:deleteIfEmpty", file, allowActive),
  setSessionPinned: (file, pinned) => ipcRenderer.invoke("sessions:setPinned", file, pinned),
  setSessionArchived: (file, archived) => ipcRenderer.invoke("sessions:setArchived", file, archived === true),
  setAutoPin: (enabled) => ipcRenderer.invoke("sessions:setAutoPin", enabled === true),
  getSessionManagerData: () => ipcRenderer.invoke("sessions:managerData"),
  revealSessionRoot: () => ipcRenderer.invoke("sessions:revealRoot"),
  migrateSessions: () => ipcRenderer.invoke("sessions:migrate"),
  exportSessions: () => ipcRenderer.invoke("sessions:export"),
  importSessions: () => ipcRenderer.invoke("sessions:import"),
  clearSessions: () => ipcRenderer.invoke("sessions:clear"),
  poolStatus: () => ipcRenderer.invoke("pool:status"),
  usageQuery: (filters) => ipcRenderer.invoke("usage:query", filters || {}),

  // 自定义供应商与模型（models.json）
  readModelsConfig: () => ipcRenderer.invoke("modelsConfig:read"),
  getChatGPTStatus: () => ipcRenderer.invoke("chatgpt:status"),
  getCodexKernelStatus: (refresh = false) => ipcRenderer.invoke("codexKernel:status", refresh === true),
  loginCodexKernel: () => ipcRenderer.invoke("codexKernel:login"),
  cancelCodexKernelLogin: () => ipcRenderer.invoke("codexKernel:cancel"),
  getChatGPTModels: (sessionFile) => ipcRenderer.invoke("chatgpt:models", sessionFile),
  refreshChatGPTModels: () => ipcRenderer.invoke("chatgpt:refresh"),
  loginChatGPT: (accountId) => ipcRenderer.invoke("chatgpt:login", accountId),
  logoutChatGPT: () => ipcRenderer.invoke("chatgpt:logout"),
  cancelChatGPTLogin: () => ipcRenderer.invoke("chatgpt:cancel"),
  setChatGPTFastMode: (enabled) => ipcRenderer.invoke("chatgpt:fast", enabled === true),
  getAntigravityAcpStatus: (options) => ipcRenderer.invoke("antigravityAcp:status", options || {}),
  getAntigravityAcpUsage: (options) => ipcRenderer.invoke("antigravityAcp:usage", options || {}),
  loginAntigravityAcp: () => ipcRenderer.invoke("antigravityAcp:login"),
  cancelAntigravityAcpLogin: () => ipcRenderer.invoke("antigravityAcp:cancelLogin"),
  logoutAntigravityAcp: () => ipcRenderer.invoke("antigravityAcp:logout"),
  setAntigravityAcpMode: (mode) => ipcRenderer.invoke("antigravityAcp:setMode", mode),
  describeImages: (text, images) => ipcRenderer.invoke("vision:describe", { text, images }),
  visionStream: (text, images, file, requestId) => ipcRenderer.invoke("vision:stream", { text, images, file, requestId }),
  discoverProviderModels: (cfg) => ipcRenderer.invoke("modelsConfig:discover", cfg),
  detectProvider: (cfg) => ipcRenderer.invoke("modelsConfig:detect", cfg),
  probeProvider: (cfg) => ipcRenderer.invoke("modelsConfig:probe", cfg),
  enrichProviderModels: (cfg, models, options) => ipcRenderer.invoke("modelsConfig:enrich", cfg, models, options),
  scanCcSwitchProviders: () => ipcRenderer.invoke("modelsConfig:scanCcSwitch"),
  importCcSwitchProviders: (ids) => ipcRenderer.invoke("modelsConfig:importCcSwitch", ids),
  loginOpenCodeGo: (apiKey) => ipcRenderer.invoke("modelsConfig:loginOpenCodeGo", apiKey),
  saveProvider: (id, prevId, cfg) => ipcRenderer.invoke("modelsConfig:saveProvider", id, prevId, cfg),
  saveProviderFamily: (familyId, members) => ipcRenderer.invoke("modelsConfig:saveProviderFamily", familyId, members),
  deleteProvider: (id) => ipcRenderer.invoke("modelsConfig:deleteProvider", id),
  setVisionModel: (visionModel) => ipcRenderer.invoke("modelsConfig:setVisionModel", visionModel),
  setImageModel: (imageModel) => ipcRenderer.invoke("modelsConfig:setImageModel", imageModel),

  // SSH 连接管理与对话引用
  sshList: () => ipcRenderer.invoke("ssh:list"),
  sshSave: (connection, previousId) => ipcRenderer.invoke("ssh:save", connection, previousId),
  sshDelete: (id) => ipcRenderer.invoke("ssh:delete", id),
  sshTest: (id) => ipcRenderer.invoke("ssh:test", id),
  sshDiscover: (chooseDirectory) => ipcRenderer.invoke("ssh:discover", { chooseDirectory: !!chooseDirectory }),
  sshImport: (discoveryId, candidateIds) => ipcRenderer.invoke("ssh:import", discoveryId, candidateIds),
  sshPickKey: () => ipcRenderer.invoke("ssh:pickKey"),
  onSshChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:changed", listener);
    return () => ipcRenderer.removeListener("ssh:changed", listener);
  },
  // 认证提示（主机指纹 / 私钥口令 / 验证码）与无打扰的指纹通知
  sshPromptRespond: (id, answer) => ipcRenderer.invoke("ssh:promptRespond", id, answer),
  sshPendingPrompts: () => ipcRenderer.invoke("ssh:pendingPrompts"),
  onSshPrompt: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:prompt", listener);
    return () => ipcRenderer.removeListener("ssh:prompt", listener);
  },
  onSshPromptDone: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:promptDone", listener);
    return () => ipcRenderer.removeListener("ssh:promptDone", listener);
  },
  onSshHostKeyNotice: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:hostKeyNotice", listener);
    return () => ipcRenderer.removeListener("ssh:hostKeyNotice", listener);
  },
  // 端口转发
  sshForwardSave: (forward, previousId) => ipcRenderer.invoke("ssh:forwardSave", forward, previousId),
  sshForwardDelete: (id) => ipcRenderer.invoke("ssh:forwardDelete", id),
  sshForwardStart: (id) => ipcRenderer.invoke("ssh:forwardStart", id),
  sshForwardStop: (id) => ipcRenderer.invoke("ssh:forwardStop", id),
  sshForwardStates: () => ipcRenderer.invoke("ssh:forwardStates"),
  onSshForwardState: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:forwardState", listener);
    return () => ipcRenderer.removeListener("ssh:forwardState", listener);
  },
  // SFTP 文件浏览
  sshSftpOpen: (connectionId) => ipcRenderer.invoke("ssh:sftpOpen", connectionId),
  sshSftpList: (sessionId, directory) => ipcRenderer.invoke("ssh:sftpList", sessionId, directory),
  sshSftpMkdir: (sessionId, target) => ipcRenderer.invoke("ssh:sftpMkdir", sessionId, target),
  sshSftpRename: (sessionId, from, to) => ipcRenderer.invoke("ssh:sftpRename", sessionId, from, to),
  sshSftpRemove: (sessionId, targets) => ipcRenderer.invoke("ssh:sftpRemove", sessionId, targets),
  sshSftpUpload: (sessionId, remoteDir, localPaths) => ipcRenderer.invoke("ssh:sftpUpload", sessionId, remoteDir, localPaths || null),
  sshSftpDownload: (sessionId, remotePaths) => ipcRenderer.invoke("ssh:sftpDownload", sessionId, remotePaths),
  sshSftpCancel: (transferId) => ipcRenderer.invoke("ssh:sftpCancel", transferId),
  sshSftpClose: (sessionId) => ipcRenderer.invoke("ssh:sftpClose", sessionId),
  onSshSftpTransfer: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:sftpTransfer", listener);
    return () => ipcRenderer.removeListener("ssh:sftpTransfer", listener);
  },
  // SSH 工作区终端
  sshShellOpen: async (connectionId, size, onAuthenticated) => {
    if (typeof onAuthenticated !== "function") return ipcRenderer.invoke("ssh:shellOpen", connectionId, size || {});
    const requestId = crypto.randomUUID();
    const listener = (_event, id) => {
      if (id === requestId) onAuthenticated();
    };
    ipcRenderer.on("ssh:shellAuthenticated", listener);
    try {
      return await ipcRenderer.invoke("ssh:shellOpen", connectionId, { ...size, requestId });
    } finally {
      ipcRenderer.removeListener("ssh:shellAuthenticated", listener);
    }
  },
  sshShellWrite: (id, data) => ipcRenderer.send("ssh:shellWrite", id, data),
  sshShellResize: (id, cols, rows) => ipcRenderer.invoke("ssh:shellResize", id, cols, rows),
  sshShellClose: (id) => ipcRenderer.invoke("ssh:shellClose", id),
  sshShellInfo: (id) => ipcRenderer.invoke("ssh:shellInfo", id),
  onSshShellData: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:shellData", listener);
    return () => ipcRenderer.removeListener("ssh:shellData", listener);
  },
  onSshShellExit: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:shellExit", listener);
    return () => ipcRenderer.removeListener("ssh:shellExit", listener);
  },
  onSshShellCwd: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:shellCwd", listener);
    return () => ipcRenderer.removeListener("ssh:shellCwd", listener);
  },
  onSshShellState: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:shellState", listener);
    return () => ipcRenderer.removeListener("ssh:shellState", listener);
  },
  // 终端 AI 助手（按终端隔离的对话、权限模式与命令审批）
  sshAiSend: (shellId, text, options) => ipcRenderer.invoke("ssh:aiSend", shellId, text, options || {}),
  sshAiAbort: (shellId) => ipcRenderer.invoke("ssh:aiAbort", shellId),
  sshAiReset: (shellId) => ipcRenderer.invoke("ssh:aiReset", shellId),
  sshAiSetMode: (shellId, mode) => ipcRenderer.invoke("ssh:aiSetMode", shellId, mode),
  sshAiRemoveRule: (shellId, key) => ipcRenderer.invoke("ssh:aiRemoveRule", shellId, key),
  sshAiState: (shellId) => ipcRenderer.invoke("ssh:aiState", shellId),
  sshAiHistory: (connectionId) => ipcRenderer.invoke("ssh:aiHistory", connectionId),
  sshAiDecide: (shellId, approvalId, decision) => ipcRenderer.invoke("ssh:aiDecide", shellId, approvalId, decision),
  onSshAiEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:aiEvent", listener);
    return () => ipcRenderer.removeListener("ssh:aiEvent", listener);
  },
  onSshAiApproval: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:aiApproval", listener);
    return () => ipcRenderer.removeListener("ssh:aiApproval", listener);
  },
  onSshAiApprovalDone: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:aiApprovalDone", listener);
    return () => ipcRenderer.removeListener("ssh:aiApprovalDone", listener);
  },
  // 服务器性能监控（CPU / 内存 / 磁盘 / 网络 / Top 进程）
  sshMonitorStart: (connectionId, options) => ipcRenderer.invoke("ssh:monitorStart", connectionId, options || {}),
  sshMonitorStop: (connectionId) => ipcRenderer.invoke("ssh:monitorStop", connectionId),
  sshMonitorSample: (connectionId) => ipcRenderer.invoke("ssh:monitorSample", connectionId),
  onSshMonitorData: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ssh:monitorData", listener);
    return () => ipcRenderer.removeListener("ssh:monitorData", listener);
  },

  // 扩展与插件管理（extensions / skills / prompts / themes / packages）
  extScan: () => ipcRenderer.invoke("ext:scan"),
  extSetEnabled: (type, filePath, enabled) => ipcRenderer.invoke("ext:setEnabled", type, filePath, enabled),
  extDelete: (deletePath) => ipcRenderer.invoke("ext:delete", deletePath),
  extCreate: (name) => ipcRenderer.invoke("ext:create", name),
  extCreatePrompt: (name, payload) => ipcRenderer.invoke("ext:createPrompt", name, payload),
  extSaveContext: (name, content) => ipcRenderer.invoke("ext:saveContext", name, content),
  extImportCodex: (type, options) => ipcRenderer.invoke("ext:importCodex", type, options || {}),
  extDiagnose: () => ipcRenderer.invoke("ext:diagnose"),
  extReveal: (p) => ipcRenderer.invoke("ext:reveal", p),
  extOpenDir: (p) => ipcRenderer.invoke("ext:openDir", p),
  pkgRun: (action, source, opId) => ipcRenderer.invoke("pkg:run", action, source, opId),
  pkgConfig: (id) => ipcRenderer.invoke("pkg:config", id),
  pkgSaveConfig: (id, config) => ipcRenderer.invoke("pkg:saveConfig", id, config || {}),
  onPkgOutput: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("ext:pkgOutput", listener);
    return () => ipcRenderer.removeListener("ext:pkgOutput", listener);
  },

  // 关于窗口：版本信息 + pi 更新
  versionInfo: () => ipcRenderer.invoke("app:versionInfo"),
  feedbackContext: () => ipcRenderer.invoke("feedback:context"),
  feedbackSubmit: (payload) => ipcRenderer.invoke("feedback:submit", payload || {}),
  feedbackList: () => ipcRenderer.invoke("feedback:list"),
  feedbackPickImages: (options) => ipcRenderer.invoke("feedback:pickImages", options || {}),
  piCheckUpdate: () => ipcRenderer.invoke("pi:checkUpdate"),
  piUpdate: () => ipcRenderer.invoke("pi:update"),
  piConfigureBuiltin: (value) => ipcRenderer.invoke("pi:configureBuiltin", value),
  piSetTrust: (decision) => ipcRenderer.invoke("pi:trust", decision),
  piMcpRead: (scope) => ipcRenderer.invoke("pi:mcpRead", scope),
  piMcpSave: (value) => ipcRenderer.invoke("pi:mcpSave", value),
  piMcpRun: (value) => ipcRenderer.invoke("pi:mcpRun", value),
  piModelCatalog: () => ipcRenderer.invoke("pi:modelCatalog"),
  piLoginOAuth: (providerId) => ipcRenderer.invoke("pi:loginOAuth", providerId),
  piCancelLogin: () => ipcRenderer.invoke("pi:cancelLogin"),
  piLogoutOAuth: (providerId) => ipcRenderer.invoke("pi:logoutOAuth", providerId),
  piExperimentalStatus: () => ipcRenderer.invoke("pi:experimentalStatus"),
  piBranchPage: (file, cursor) => ipcRenderer.invoke("pi:branchPage", file, cursor),
  piNavigateBranch: (file, id) => ipcRenderer.invoke("pi:navigateBranch", file, id),

  // 项目 git 管理（当前项目仓库）
  gitInspect: request => ipcRenderer.invoke("gitproj:inspect", request),
  gitProjStatus: () => ipcRenderer.invoke("gitproj:status"),
  gitProjBranches: () => ipcRenderer.invoke("gitproj:branches"),
  gitProjLog: (opts) => ipcRenderer.invoke("gitproj:log", opts),
  gitProjCommitDetail: (hash) => ipcRenderer.invoke("gitproj:commitDetail", hash),
  gitProjDiff: (opts) => ipcRenderer.invoke("gitproj:diff", opts),
  gitWorkspaceChanges: (cwd) => ipcRenderer.invoke("gitproj:workspaceChanges", cwd),
  gitInit: (cwd) => ipcRenderer.invoke("gitproj:init", cwd),
  gitWorkspaceDiff: (cwd, opts) => ipcRenderer.invoke("gitproj:workspaceDiff", cwd, opts),
  gitProjStage: (files) => ipcRenderer.invoke("gitproj:stage", files),
  gitProjUnstage: (files) => ipcRenderer.invoke("gitproj:unstage", files),
  gitProjDiscard: (files) => ipcRenderer.invoke("gitproj:discard", files),
  gitProjRestoreDiscard: (backup) => ipcRenderer.invoke("gitproj:restoreDiscard", backup),
  gitProjRollback: (files) => ipcRenderer.invoke("gitproj:rollback", files),
  gitProjDeleteFiles: (files) => ipcRenderer.invoke("gitproj:deleteFiles", files),
  gitProjAddToGitignore: (file) => ipcRenderer.invoke("gitproj:addToGitignore", file),
  gitProjCommit: (payload, cwd) => ipcRenderer.invoke("gitproj:commit", payload, cwd),
  gitProjConflictData: (payload, cwd) => ipcRenderer.invoke("gitproj:conflictData", payload, cwd),
  gitProjResolveConflict: (payload, cwd) => ipcRenderer.invoke("gitproj:resolveConflict", payload, cwd),
  gitProjFinishOperation: (payload, cwd) => ipcRenderer.invoke("gitproj:finishOperation", payload, cwd),
  gitProjCheckout: (name) => ipcRenderer.invoke("gitproj:checkout", name),
  gitProjCheckoutWithStash: (name) => ipcRenderer.invoke("gitproj:checkoutWithStash", name),
  gitProjCheckoutRemote: (name) => ipcRenderer.invoke("gitproj:checkoutRemote", name),
  gitProjCreateBranch: (payload) => ipcRenderer.invoke("gitproj:createBranch", payload),
  gitProjRenameBranch: (payload) => ipcRenderer.invoke("gitproj:renameBranch", payload),
  gitProjCreateTag: (payload) => ipcRenderer.invoke("gitproj:createTag", payload),
  gitProjPushTag: (name) => ipcRenderer.invoke("gitproj:pushTag", name),
  gitProjDeleteBranch: (payload) => ipcRenderer.invoke("gitproj:deleteBranch", payload),
  gitProjUpdateBranch: (name) => ipcRenderer.invoke("gitproj:updateBranch", name),
  gitProjPushBranch: (name) => ipcRenderer.invoke("gitproj:pushBranch", name),
  gitProjMerge: (name) => ipcRenderer.invoke("gitproj:merge", name),
  gitProjFetch: () => ipcRenderer.invoke("gitproj:fetch"),
  gitProjPull: (options, cwd) => ipcRenderer.invoke("gitproj:pull", options, cwd),
  gitProjPush: (options, cwd) => ipcRenderer.invoke("gitproj:push", options, cwd),
  gitProjApplyLines: (payload, cwd) => ipcRenderer.invoke("gitproj:applyLines", payload, cwd),
  gitProjRestoreLines: (backup, cwd) => ipcRenderer.invoke("gitproj:restoreLines", backup, cwd),
  gitProjCherryPick: (payload, cwd) => ipcRenderer.invoke("gitproj:cherryPick", payload, cwd),
  gitProjRevert: (payload, cwd) => ipcRenderer.invoke("gitproj:revert", payload, cwd),
  gitProjReset: (payload, cwd) => ipcRenderer.invoke("gitproj:reset", payload, cwd),
  gitProjCheckoutRevision: (payload, cwd) => ipcRenderer.invoke("gitproj:checkoutRevision", payload, cwd),
  gitProjUndo: (payload, cwd) => ipcRenderer.invoke("gitproj:undo", payload, cwd),
  gitProjUndoPeek: (cwd) => ipcRenderer.invoke("gitproj:undoPeek", cwd),
  gitProjGenCommitMsg: (opts) => ipcRenderer.invoke("gitproj:genCommitMsg", opts),
  gitProjCloneDefaults: (hintCwd) => ipcRenderer.invoke("gitproj:cloneDefaults", hintCwd),
  gitProjCloneInspect: (target) => ipcRenderer.invoke("gitproj:cloneInspect", target),
  gitProjClone: (payload) => ipcRenderer.invoke("gitproj:clone", payload),
  gitProjCloneCancel: (id) => ipcRenderer.invoke("gitproj:cloneCancel", id),
  gitProjPickCloneDir: (defaultPath) => ipcRenderer.invoke("gitproj:pickCloneDir", defaultPath),
  onGitCloneEvent: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("git:cloneEvent", listener);
    return () => ipcRenderer.removeListener("git:cloneEvent", listener);
  },
  gitProjAiDefaults: () => ipcRenderer.invoke("gitproj:aiDefaults"),
  gitFrontendPackStatus: () => ipcRenderer.invoke("gitproj:frontendPackStatus"),
  gitFrontendPackStart: () => ipcRenderer.invoke("gitproj:frontendPackStart"),
  gitFrontendPackCancel: (id) => ipcRenderer.invoke("gitproj:frontendPackCancel", id),
  onGitFrontendPackEvent: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("git:frontendPackEvent", listener);
    return () => ipcRenderer.removeListener("git:frontendPackEvent", listener);
  },
  gitSitePublishStatus: () => ipcRenderer.invoke("gitproj:sitePublishStatus"),
  gitSitePublishConfigure: (payload) => ipcRenderer.invoke("gitproj:sitePublishConfigure", payload || {}),
  gitSitePublishStart: (payload) => ipcRenderer.invoke("gitproj:sitePublishStart", payload || {}),
  gitSitePublishCancel: (id) => ipcRenderer.invoke("gitproj:sitePublishCancel", id),
  onGitSitePublishEvent: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("git:sitePublishEvent", listener);
    return () => ipcRenderer.removeListener("git:sitePublishEvent", listener);
  },

  // 应用自更新（git main 分支）
  gitCheckUpdates: () => ipcRenderer.invoke("git:checkUpdates"),
  gitGetStatus: () => ipcRenderer.invoke("git:getStatus"),
  gitUpdate: () => ipcRenderer.invoke("git:update"),
  onUpdateProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("git:updateProgress", listener);
    return () => ipcRenderer.removeListener("git:updateProgress", listener);
  },
  onGitStatus: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("git:updateStatus", listener);
    return () => ipcRenderer.removeListener("git:updateStatus", listener);
  },
  onGitUpdateToast: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("git:updateToast", listener);
    return () => ipcRenderer.removeListener("git:updateToast", listener);
  },

  // 系统通知：窗口不在前台时弹 macOS/Windows 原生通知，点击后唤起窗口并回跳会话
  notifySystem: (payload) => ipcRenderer.invoke("notification:system", payload || {}),
  setNotificationBadge: (count) => ipcRenderer.invoke("notification:badge", count),
  onNotificationClick: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("notification:click", listener);
    return () => ipcRenderer.removeListener("notification:click", listener);
  },

  // shell
  openExternal: (url) => ipcRenderer.invoke("shell:openExternal", url),
  showItem: (p) => ipcRenderer.invoke("shell:showItem", p),
  // Chat file references: context helps resolve a displayed basename against an explicit directory in the message.
  openPath: (p, cwd, context) => ipcRenderer.invoke("files:openPath", { path: p, cwd, context }),
  getDefaultOpener: (p, cwd, context) => ipcRenderer.invoke("files:defaultOpener", { path: p, cwd, context }),
  revealPath: (p) => ipcRenderer.invoke("files:revealPath", { path: p }),
  copyPath: (p) => ipcRenderer.invoke("files:copyPath", { path: p }),
  copyFile: (p) => ipcRenderer.invoke("files:copyFile", { path: p }),
  openPathWith: (p) => ipcRenderer.invoke("files:openWith", { path: p }),
  wincStatus: (force) => ipcRenderer.invoke("winc:status", { force: !!force }),
  wincChoose: () => ipcRenderer.invoke("winc:choose"),
  wincOpen: (payload) => ipcRenderer.invoke("winc:open", payload || {}),
  wincDiff: (payload) => ipcRenderer.invoke("winc:diff", payload || {}),
  previewFile: (p, cwd, context) => ipcRenderer.invoke("files:preview", { path: p, cwd, context }),
  previewChatImage: (p, cwd) => ipcRenderer.invoke("files:previewChatImage", { path: p, cwd }),
  previewRead: (token) => ipcRenderer.invoke("files:previewRead", token),
  previewStat: (token) => ipcRenderer.invoke("files:previewStat", token),
  previewRelease: (token) => ipcRenderer.invoke("files:previewRelease", token),
  previewWrite: (token, text, mtimeMs) => ipcRenderer.invoke("files:previewWrite", { token, text, mtimeMs }),
  previewBase: (token) => ipcRenderer.invoke("files:previewBase", token),
  listDir: (dir) => ipcRenderer.invoke("files:listDir", dir),
  createFile: (payload) => ipcRenderer.invoke("files:createFile", payload || {}),
  createDir: (payload) => ipcRenderer.invoke("files:createDir", payload || {}),
  renamePath: (payload) => ipcRenderer.invoke("files:renamePath", payload || {}),
  deletePath: (payload) => ipcRenderer.invoke("files:deletePath", payload || {}),
  resolvePaths: (paths, cwd) => ipcRenderer.invoke("files:resolvePaths", { paths, cwd }),
  projectFiles: request => ipcRenderer.invoke("files:project", request),
  searchWorkspaceEntries: (cwd, query, kind) => ipcRenderer.invoke("files:searchWorkspace", { cwd, query, kind }),

  // Artifacts：模型产出的独立页面 / 文档 / 图，正文由 pi-artifact:// 协议在沙箱 iframe 中加载
  artifactsList: () => ipcRenderer.invoke("artifacts:list"),
  artifactsGet: (id) => ipcRenderer.invoke("artifacts:get", { id }),
  artifactsRead: (id, version) => ipcRenderer.invoke("artifacts:read", { id, version }),
  artifactsDelete: (id) => ipcRenderer.invoke("artifacts:delete", { id }),
  artifactsEditBlock: (payload) => ipcRenderer.invoke("artifacts:editBlock", payload),
  artifactsSave: (id, baseVersion, content) => ipcRenderer.invoke("artifacts:save", { id, baseVersion, content }),
  artifactsReveal: (id, version) => ipcRenderer.invoke("artifacts:reveal", { id, version }),
  artifactsOpenDefault: (id, version) => ipcRenderer.invoke("artifacts:openDefault", { id, version }),
  artifactsExport: (id, version, format) => ipcRenderer.invoke("artifacts:export", { id, version, format }),
  // 智能界面（DIL）：编译 ```dil 源码；读写界面状态（重新打开时恢复，下一轮交给模型）
  genuiCompile: (source) => ipcRenderer.invoke("genui:compile", { source }),
  genuiStateList: (sessionFile) => ipcRenderer.invoke("genui:state:list", { sessionFile }),
  genuiStateSave: (payload) => ipcRenderer.invoke("genui:state:save", payload),
  genuiProblemsReport: (payload) => ipcRenderer.invoke("genui:problems:report", payload),
  genuiValidateResult: (payload) => ipcRenderer.invoke("genui:validate:result", payload),
  onGenuiValidate: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on("genui:validate", listener);
    return () => ipcRenderer.removeListener("genui:validate", listener);
  },
  onGenuiAutofix: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("genui:autofix", listener);
    return () => ipcRenderer.removeListener("genui:autofix", listener);
  },
  worktreesList: () => ipcRenderer.invoke("worktrees:list"),
  worktreesInspect: (project) => ipcRenderer.invoke("worktrees:inspect", { project }),
  worktreesCreate: (project, name) => ipcRenderer.invoke("worktrees:create", { project, name }),
  worktreesStatus: (cwd) => ipcRenderer.invoke("worktrees:status", { cwd }),
  worktreesMerge: (cwd, message) => ipcRenderer.invoke("worktrees:merge", { cwd, message }),
  worktreesRemove: (cwd, discard) => ipcRenderer.invoke("worktrees:remove", { cwd, discard }),
  onWorktreesChanged: (cb) => {
    const listener = (_event, payload) => cb(payload || {});
    ipcRenderer.on("worktrees:changed", listener);
    return () => ipcRenderer.removeListener("worktrees:changed", listener);
  },
  getPlanMode: (sessionFile) => ipcRenderer.invoke("planMode:get", { sessionFile }),
  setPlanMode: (sessionFile, on) => ipcRenderer.invoke("planMode:set", { sessionFile, on }),
  onPlanModeChanged: (cb) => {
    const listener = (_event, payload) => cb(payload || {});
    ipcRenderer.on("planMode:changed", listener);
    return () => ipcRenderer.removeListener("planMode:changed", listener);
  },
  onArtifactsChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("artifacts:changed", listener);
    return () => ipcRenderer.removeListener("artifacts:changed", listener);
  },

  // 附件：剪贴板文件 / 文件读取 / 文件选择 / 拖拽路径解析
  readClipboardFiles: () => ipcRenderer.invoke("clipboard:readFiles"),
  readClipboardHtml: () => ipcRenderer.invoke("clipboard:readHtml"),
  readClipboardImage: () => ipcRenderer.invoke("clipboard:readImage"),
  hasClipboardImage: () => ipcRenderer.invoke("clipboard:hasImage"),
  saveClipboardImageTemp: () => ipcRenderer.invoke("clipboard:saveImageTemp"),
  saveClipboardFileTemp: (payload) => ipcRenderer.invoke("clipboard:saveFileTemp", payload),
  readFileBase64: (p) => ipcRenderer.invoke("files:readBase64", p),
  fileStat: (p) => ipcRenderer.invoke("files:stat", p),
  pickFiles: () => ipcRenderer.invoke("files:pick"),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },

  // 数据库管理（数据源 / 驱动 / 查询 / 编辑 / AI SQL）
  dbListSources: () => ipcRenderer.invoke("db:listSources"),
  dbDiscover: (roots) => ipcRenderer.invoke("db:discover", roots),
  dbSaveSource: (source, prevId) => ipcRenderer.invoke("db:saveSource", source, prevId),
  dbDeleteSource: (id) => ipcRenderer.invoke("db:deleteSource", id),
  dbSetActiveGroups: (id, groups) => ipcRenderer.invoke("db:setActiveGroups", id, groups),
  dbDriverStatus: () => ipcRenderer.invoke("db:driverStatus"),
  dbInstallDriver: (id, opId) => ipcRenderer.invoke("db:installDriver", id, opId),
  dbTestConnection: (source) => ipcRenderer.invoke("db:testConnection", source),
  dbConnect: (id) => ipcRenderer.invoke("db:connect", id),
  dbDisconnect: (id) => ipcRenderer.invoke("db:disconnect", id),
  dbListDatabases: (id) => ipcRenderer.invoke("db:listDatabases", id),
  dbListTables: (id, db, schema) => ipcRenderer.invoke("db:listTables", id, db, schema),
  dbListColumns: (id, db, schema, table) => ipcRenderer.invoke("db:listColumns", id, db, schema, table),
  dbIndexes: (id, db, schema, table) => ipcRenderer.invoke("db:indexes", id, db, schema, table),
  dbBuildChatContext: (refs) => ipcRenderer.invoke("db:buildChatContext", refs),
  dbOpenTable: (id, req) => ipcRenderer.invoke("db:openTable", id, req),
  dbQuery: (id, sql, db, schema, maxRows, options) => ipcRenderer.invoke("db:query", id, sql, db, schema, maxRows, options || {}),
  dbBeginTransaction: (id, db, schema) => ipcRenderer.invoke("db:beginTransaction", id, db, schema),
  dbCommitTransaction: (id, transactionId) => ipcRenderer.invoke("db:commitTransaction", id, transactionId),
  dbRollbackTransaction: (id, transactionId) => ipcRenderer.invoke("db:rollbackTransaction", id, transactionId),
  dbCancelQuery: (queryId) => ipcRenderer.invoke("db:cancelQuery", queryId),
  dbExplain: (id, sql, db, schema) => ipcRenderer.invoke("db:explain", id, sql, db, schema),
  dbUpdateCell: (id, req) => ipcRenderer.invoke("db:updateCell", id, req),
  dbInsertRow: (id, req) => ipcRenderer.invoke("db:insertRow", id, req),
  dbApplyChanges: (id, req) => ipcRenderer.invoke("db:applyChanges", id, req),
  dbForeignKeys: (id, db, schema, table) => ipcRenderer.invoke("db:foreignKeys", id, db, schema, table),
  dbExportTable: (id, req) => ipcRenderer.invoke("db:exportTable", id, req),
  dbImportFile: (id, req) => ipcRenderer.invoke("db:importFile", id, req),
  dbPickImportFile: (id) => ipcRenderer.invoke("db:pickImportFile", id),
  dbPreviewImportFile: (id, token, opts) => ipcRenderer.invoke("db:previewImportFile", id, token, opts),
  dbSchemaObjects: (id, request) => ipcRenderer.invoke("db:schemaObjects", id, request),
  dbDdl: (id, req) => ipcRenderer.invoke("db:ddl", id, req),
  dbAiSql: (req) => ipcRenderer.invoke("db:aiSql", req),
  dbSaveExport: (payload) => ipcRenderer.invoke("db:saveExport", payload),
  onDbDriverProgress: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("db:driverProgress", listener);
    return () => ipcRenderer.removeListener("db:driverProgress", listener);
  },
  dbAgentPermissions: () => ipcRenderer.invoke("db:agentPermissions"),
  dbSetAgentPermission: (target, mode) => ipcRenderer.invoke("db:setAgentPermission", target, mode),
  dbAgentApprovalsPending: () => ipcRenderer.invoke("db:agentApprovalsPending"),
  dbAgentApprovalRespond: (id, approved) => ipcRenderer.invoke("db:agentApprovalRespond", id, approved),
  onDbAgentApproval: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("db:agentApproval", listener);
    return () => ipcRenderer.removeListener("db:agentApproval", listener);
  },
  onDbAgentApprovalDone: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("db:agentApprovalDone", listener);
    return () => ipcRenderer.removeListener("db:agentApprovalDone", listener);
  },
  onDbAgentPermissionsChanged: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("db:agentPermissionsChanged", listener);
    return () => ipcRenderer.removeListener("db:agentPermissionsChanged", listener);
  },

  // window controls (custom titlebar)
  relaunch: () => ipcRenderer.invoke("app:relaunch"),
  minimize: () => ipcRenderer.invoke("window:minimize"),
  maximize: () => ipcRenderer.invoke("window:maximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  onFullscreenChange: (callback) => {
    const listener = (_event, fullscreen) => callback(!!fullscreen);
    ipcRenderer.on("window:fullscreen", listener);
    return () => ipcRenderer.removeListener("window:fullscreen", listener);
  },
  flashFrame: () => ipcRenderer.invoke("window:flash"),
  zoomUi: (action) => ipcRenderer.invoke("window:zoom", action),
  // 标签页拆分到小窗：payload { nonce, x?, y? }，标签快照见 tabs.js，经 localStorage 传递
  detachTab: (payload) => ipcRenderer.invoke("window:detachTab", payload || {}),
});
