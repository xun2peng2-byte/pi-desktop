"use strict";

const path = require("path");
const fsp = require("fs/promises");
const { errorResult } = require("./ipc-result");
const { exportSessionArchive, importSessionArchive } = require("./session-archive");
const { sessionToMarkdown } = require("./sessions");
const { requestSessionMigration } = require("./session-storage");
const { kernelForVirtualSession } = require("./agent-kernels");
const { createFileChangeCollector } = require("../renderer/turn-summary");

function errorMessage(error) {
  return String(error && error.message ? error.message : error);
}

function registerConnectionIpc({ ipcMain, getAgentBridgesReady, channelManager }) {
  ipcMain.handle("pi:connect", async (_event, cwd, forkFrom) => {
    try {
      await getAgentBridgesReady();
      return { ok: true, data: await channelManager.connectProject(cwd, forkFrom) };
    } catch (error) {
      return errorResult(error);
    }
  });
  ipcMain.handle("pi:prepareProject", async (_event, cwd) => {
    try {
      await getAgentBridgesReady();
      return { ok: true, ...(await channelManager.prepareProject(cwd)) };
    } catch (error) {
      return errorResult(error);
    }
  });
  ipcMain.handle("pi:cancelPrepareProject", (_event, cwd) => ({
    ok: true,
    ...channelManager.cancelPrepareProject(cwd),
  }));
}

function registerNavigationIpc({ ipcMain, channelManager }) {
  ipcMain.handle("pi:switchSession", async (_event, file) => {
    try {
      return { ok: true, data: await channelManager.switchToSession(file) };
    } catch (error) {
      return errorResult(error);
    }
  });
  ipcMain.handle("pi:newSession", async () => {
    try {
      return { ok: true, ...(await channelManager.newSession()) };
    } catch (error) {
      return errorResult(error);
    }
  });
}

async function checkpointMessage(channelManager, sourceFile, selector) {
  if (sourceFile && selector && selector.entryId && !isExternalSessionFile(sourceFile)) {
    try {
      return await channelManager.historyStore.readMessage(sourceFile, selector.entryId);
    } catch {
      // The fork path can still resolve by raw text; checkpoint lookup will do the same.
    }
  }
  return {
    role: "user",
    content: String((selector && selector.rawText) || ""),
    timestamp: selector && selector.timestamp,
  };
}

function sameSessionFile(left, right) {
  if (isExternalSessionFile(left) || isExternalSessionFile(right)) return left === right;
  const canonical = (value) => {
    const resolved = path.resolve(String(value || ""));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return canonical(left) === canonical(right);
}

function assertForkSource(sourceFile, selector) {
  if (!selector || !selector.sessionFile || sameSessionFile(sourceFile, selector.sessionFile)) return;
  const error = new Error("会话已切换，请重试");
  error.stale = true;
  throw error;
}

async function forkUserMessage(channelManager, fs, shell, configStore, selector, workspaceCheckpoints) {
  const request = selector || {};
  const sourceChannel = channelManager.activeChannel();
  const sourceFile = sourceChannel && sourceChannel.sessionFile;
  assertForkSource(sourceFile, request);
  const message = await checkpointMessage(channelManager, sourceFile, request);
  let restoredToken = null;
  if (request.restoreWorkspace === true) {
    if (!workspaceCheckpoints || !sourceChannel) throw new Error("当前会话没有可用的工作区检查点");
    restoredToken = await workspaceCheckpoints.restoreBeforeMessage({ sessionFile: sourceFile, message });
  }

  let result;
  try {
    result = await channelManager.forkFromUserMessage(request);
  } catch (error) {
    if (restoredToken) {
      try {
        await workspaceCheckpoints.undoRestore(restoredToken);
      } catch (undoError) {
        error.message = `${errorMessage(error)}；工作区自动还原失败：${errorMessage(undoError)}`;
      }
    }
    throw error;
  }
  let warning = "";
  let sourceDiscarded = false;
  if (workspaceCheckpoints && result.sourceFile && result.targetFile) {
    try {
      await workspaceCheckpoints.forkSession({
        sourceFile: result.sourceFile,
        targetFile: result.targetFile,
        message,
        restoredToken,
      });
    } catch (error) {
      warning = `会话已分支，但工作区检查点未能继续跟踪：${errorMessage(error)}`;
    }
  }
  if (request.discardSource === true && result.sourceFile) {
    try {
      if (fs.existsSync(result.sourceFile)) await shell.trashItem(result.sourceFile);
      configStore.setPinned(result.sourceFile, false);
      channelManager.historyStore.invalidate(result.sourceFile);
      sourceDiscarded = true;
    } catch (error) {
      warning = [warning, `已切换到新的会话分支，但原会话移入回收站失败：${errorMessage(error)}`].filter(Boolean).join("；");
    }
  }
  return { ok: true, ...result, warning, sourceDiscarded, workspaceRestored: !!restoredToken };
}

function registerForkIpc({ ipcMain, channelManager, fs, shell, configStore, workspaceCheckpoints }) {
  ipcMain.handle("pi:workspaceRollbackPreview", async (_event, selector) => {
    try {
      const channel = channelManager.activeChannel();
      if (!channel || !workspaceCheckpoints) return { ok: true, available: false, reason: "当前会话没有可用的工作区检查点" };
      assertForkSource(channel.sessionFile, selector);
      const message = await checkpointMessage(channelManager, channel.sessionFile, selector || {});
      return { ok: true, ...(await workspaceCheckpoints.preview({ sessionFile: channel.sessionFile, message })) };
    } catch (error) {
      return { ok: false, error: errorMessage(error), available: false };
    }
  });
  ipcMain.handle("pi:forkUserMessage", async (_event, selector) => {
    try {
      return await forkUserMessage(channelManager, fs, shell, configStore, selector, workspaceCheckpoints);
    } catch (error) {
      return errorResult(error);
    }
  });
  ipcMain.handle("pi:rollbackWorkspaceTurn", async (_event, selector) => {
    try {
      const channel = channelManager.activeChannel();
      if (!channel || !workspaceCheckpoints) throw new Error("当前会话没有可用的工作区检查点");
      assertForkSource(channel.sessionFile, selector);
      const message = await checkpointMessage(channelManager, channel.sessionFile, selector || {});
      return { ok: true, ...(await workspaceCheckpoints.restoreTurn({ sessionFile: channel.sessionFile, message })) };
    } catch (error) {
      return errorResult(error);
    }
  });
}

function sendCommand(channelManager, command) {
  return channelManager.sendCommand(command);
}

function registerCommandIpc({ ipcMain, channelManager }) {
  ipcMain.handle("pi:cmd", (_event, command) => sendCommand(channelManager, command));
}

function listSkills(channelManager) {
  const channel = channelManager.activeChannel();
  if (!channel || channel.dead || !channel.client.running) return Promise.resolve([]);
  return channel.client.sendCommand({ type: "get_commands" }, { timeoutMs: 10000 }).then((response) => {
    if (!response.success) return [];
    return (response.data.commands || [])
      .filter((command) => command && command.source === "skill" && command.name)
      .map((command) => ({
        target: command.name,
        label: command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name,
        description: command.description || "",
        path: command.sourceInfo && command.sourceInfo.path || "",
      }));
  });
}

function registerReferenceIpc({ ipcMain, channelManager, buildChatReferenceContext, listSessions, getProjects }) {
  ipcMain.handle("references:buildChatContext", async (_event, references) => {
    try {
      return {
        ok: true,
        ...(await buildChatReferenceContext(references, {
          listSessions,
          getProjects,
          getCurrentCwd: () => channelManager.getCurrentCwd(),
          listSkills: () => listSkills(channelManager),
          historyStore: channelManager.historyStore,
        })),
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error), references: [], context: "" };
    }
  });
}

function validSessionFile(file, getSessionsRoot) {
  const root = path.resolve(getSessionsRoot());
  const target = typeof file === "string" ? path.resolve(file) : "";
  if (!target || (target !== root && !target.startsWith(`${root}${path.sep}`))) {
    throw new TypeError("会话历史路径无效");
  }
  return target;
}

// 外部内核（Codex / DeepSeek Harness）的会话用虚拟文件名，历史由适配器提供。
function isExternalSessionFile(file) {
  return !!kernelForVirtualSession(file);
}

function registerHistoryIpc({ ipcMain, channelManager, getSessionsRoot, listSessions }) {
  ipcMain.handle("sessions:fileChanges", async (_event, file) => {
    try {
      const channel = channelManager.pool.get(file);
      if (isExternalSessionFile(file)) {
        if (!channel || channel.dead || !channel.client.running) throw new Error("会话尚未就绪");
        const response = await channel.client.sendCommand({ type: "get_messages" }, { timeoutMs: 30000 });
        if (channel.sessionFile !== file) throw new Error("会话已切换");
        if (!response.success) throw new Error(response.error || "读取会话修改记录失败");
        const collector = createFileChangeCollector();
        for (const message of response.data.messages || []) collector.accept(message);
        return { ok: true, records: collector.records() };
      }
      const target = validSessionFile(file, getSessionsRoot);
      return { ok: true, records: await channelManager.historyStore.readFileChanges(target, { leafId: channel && channel.leafId }) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  // 多窗口：各窗口展示不同会话，历史分页不再要求「目标 = 全局活动频道」，调用方按 activeFile 自行过滤迟到响应。
  ipcMain.handle("sessions:historyPage", async (_event, file, cursor) => {
    if (isExternalSessionFile(file)) return { ok: true, page: { messages: [], cursor: 0, hasMore: false, total: 0, remaining: 0 } };
    try {
      return { ok: true, page: await channelManager.historyStore.readOlderPage(file, cursor) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:initialHistory", async (_event, file) => {
    try {
      if (isExternalSessionFile(file)) return { ok: true, page: { messages: [], cursor: 0, hasMore: false, total: 0, remaining: 0 } };
      const target = validSessionFile(file, getSessionsRoot);
      const leafId = channelManager.pool?.get(target)?.leafId;
      return { ok: true, page: await channelManager.historyStore.readInitialPage(target, { leafId }) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:prepareHistory", async (_event, file) => {
    try {
      if (isExternalSessionFile(file)) return { ok: true, prepared: true };
      validSessionFile(file, getSessionsRoot);
      return { ok: true, ...(await channelManager.historyStore.prepare(file)) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:historyMessage", async (_event, file, entryId) => {
    if (isExternalSessionFile(file)) return { ok: false, error: "外部内核会话的历史由内核适配器提供" };
    try {
      return { ok: true, message: await channelManager.historyStore.readMessage(file, entryId) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:subagent", (_event, file, toolCallId) => readSubagent(channelManager, listSessions, file, toolCallId));
}

async function readSubagent(channelManager, listSessions, file, toolCallId) {
  try {
    if (typeof file !== "string" || typeof toolCallId !== "string") throw new TypeError("子代理请求无效");
    const known = await listSessions();
    const normalized = path.resolve(file);
    if (!known.some((session) => path.resolve(session.file) === normalized)) throw new Error("子代理所属会话不存在");
    return { ok: true, exchange: await channelManager.historyStore.readToolExchange(file, toolCallId) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function registerSessionIpc({ ipcMain, channelManager, listSessions, searchSessionContents, getPinned, getProjects, buildChatReferenceContext, getSessionsRoot, fs, shell, configStore, sessionHasMessages, dialog, BrowserWindow }) {
  ipcMain.handle("sessions:list", async () => {
    try {
      return { ok: true, sessions: await listSessions(), pinned: getPinned() };
    } catch (error) {
      return { ok: false, error: errorMessage(error), sessions: [], pinned: [] };
    }
  });
  ipcMain.handle("sessions:search", async (_event, query) => {
    try {
      if (typeof searchSessionContents !== "function") return { ok: true, matches: [] };
      return { ok: true, matches: await searchSessionContents(query) };
    } catch (error) {
      return { ok: false, error: errorMessage(error), matches: [] };
    }
  });
  registerReferenceIpc({ ipcMain, channelManager, buildChatReferenceContext, listSessions, getProjects });
  registerHistoryIpc({ ipcMain, channelManager, getSessionsRoot, listSessions });
  registerSessionDeletionIpc({ ipcMain, channelManager, fs, shell, configStore, sessionHasMessages, getSessionsRoot, listSessions });
  registerSessionArchiveIpc({ ipcMain, channelManager, listSessions, getSessionsRoot, fs, shell, configStore, dialog, BrowserWindow });
}

function dialogParent(event, BrowserWindow) {
  return BrowserWindow && typeof BrowserWindow.fromWebContents === "function"
    ? BrowserWindow.fromWebContents(event.sender)
    : undefined;
}

function registerSessionArchiveIpc({ ipcMain, channelManager, listSessions, getSessionsRoot, fs, shell, configStore, dialog, BrowserWindow }) {
  ipcMain.handle("sessions:managerData", async () => ({ root: getSessionsRoot(), sessions: await listSessions() }));
  ipcMain.handle("sessions:revealRoot", () => shell.openPath(getSessionsRoot()));
  ipcMain.handle("sessions:migrate", async (event) => {
    try {
      return await requestSessionMigration({
        dialog, parent: dialogParent(event, BrowserWindow), source: getSessionsRoot(), configStore,
      });
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:export", async (event) => {
    try {
      const result = await dialog.showSaveDialog(dialogParent(event, BrowserWindow), {
        title: "导出会话包",
        defaultPath: path.join(process.env.USERPROFILE || process.env.HOME || getSessionsRoot(), "pi-sessions.zip"),
        filters: [{ name: "ZIP 会话包", extensions: ["zip"] }],
      });
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      return { ok: true, ...(await exportSessionArchive(getSessionsRoot(), result.filePath)) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:exportMarkdown", async (event, file) => {
    try {
      const target = await requireKnownSession(channelManager, listSessions, getSessionsRoot, file);
      if (isExternalSessionFile(target)) return { ok: false, error: "外部内核会话暂不支持 Markdown 导出" };
      const sessions = await listSessions();
      const meta = sessions.find((s) => s.file === target || path.resolve(s.file) === target);
      const md = await sessionToMarkdown(target, { title: meta && meta.title });
      const safeName = ((meta && (meta.name || meta.title)) || "session").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
      const result = await dialog.showSaveDialog(dialogParent(event, BrowserWindow), {
        title: "导出 Markdown 会话",
        defaultPath: `${safeName}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      await fsp.writeFile(result.filePath, md, "utf8");
      return { ok: true, path: result.filePath };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:import", async (event) => {
    try {
      const result = await dialog.showOpenDialog(dialogParent(event, BrowserWindow), {
        title: "导入会话包",
        properties: ["openFile"],
        filters: [{ name: "ZIP 会话包", extensions: ["zip"] }],
      });
      if (result.canceled || !result.filePaths[0]) return { ok: true, canceled: true };
      return { ok: true, ...(await importSessionArchive(result.filePaths[0], getSessionsRoot())) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  ipcMain.handle("sessions:clear", async () => {
    try {
      const sessions = await listSessions();
      const deleted = [];
      for (const session of sessions) {
        const result = await deleteSession(channelManager, fs, shell, getSessionsRoot, listSessions, session.file);
        if (!result.ok) throw new Error(result.error);
        deleted.push(session.file);
      }
      return { ok: true, deleted };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
}

function registerSessionDeletionIpc({ ipcMain, channelManager, fs, shell, configStore, sessionHasMessages, getSessionsRoot, listSessions }) {
  ipcMain.handle("sessions:setPinned", (_event, file, pinned) => configStore.setPinned(file, pinned));
  ipcMain.handle("sessions:delete", (_event, file) => deleteSession(channelManager, fs, shell, getSessionsRoot, listSessions, file));
  ipcMain.handle("sessions:deleteIfEmpty", (_event, file) => deleteEmptySession(channelManager, fs, shell, sessionHasMessages, getSessionsRoot, listSessions, file));
}

async function requireKnownSession(channelManager, listSessions, getSessionsRoot, file) {
  const target = isExternalSessionFile(file) ? file : validSessionFile(file, getSessionsRoot);
  const sessions = await listSessions();
  const known = [...sessions.map((session) => session.file), ...channelManager.pool.keys()];
  if (isExternalSessionFile(target)) {
    if (!known.includes(target)) throw new Error("外部内核会话不存在");
    return target;
  }
  if (!known.some((item) => path.resolve(item) === target)) throw new Error("会话历史不存在");
  return target;
}

function channelEntry(pool, target) {
  if (isExternalSessionFile(target)) return { key: target, channel: pool.get(target) || null };
  const key = [...pool.keys()].find((item) => path.resolve(item) === target);
  return key ? { key, channel: pool.get(key) } : { key: target, channel: null };
}

async function deleteSession(channelManager, fs, shell, getSessionsRoot, listSessions, file) {
  try {
    const target = await requireKnownSession(channelManager, listSessions, getSessionsRoot, file);
    const { key, channel } = channelEntry(channelManager.pool, target);
    if (channel) {
      if (isExternalSessionFile(target)) await channel.client.sendCommand({ type: "delete_session" });
      channelManager.pool.delete(key);
      channel.client.stop();
    }
    if (isExternalSessionFile(target)) {
      if (typeof channelManager.forgetExternalSession === "function") channelManager.forgetExternalSession(target);
      return { ok: true };
    }
    if (fs.existsSync(target)) await shell.trashItem(target);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

async function deleteEmptySession(channelManager, fs, shell, sessionHasMessages, getSessionsRoot, listSessions, file) {
  try {
    const target = await requireKnownSession(channelManager, listSessions, getSessionsRoot, file);
    if (isExternalSessionFile(target)) {
      const entry = (await listSessions()).find((session) => session.file === target);
      if (!entry || entry.title !== "(empty session)") return { ok: true, deleted: false };
      const { key, channel } = channelEntry(channelManager.pool, target);
      if (channel) {
        await channel.client.sendCommand({ type: "delete_session" });
        channelManager.pool.delete(key);
        channel.client.stop();
      }
      if (typeof channelManager.forgetExternalSession === "function") channelManager.forgetExternalSession(target);
      return { ok: true, deleted: true };
    }
    if (!fs.existsSync(target)) return { ok: true, deleted: false };
    if (await sessionHasMessages(target)) return { ok: true, deleted: false };
    const { key, channel } = channelEntry(channelManager.pool, target);
    if (channel) {
      channelManager.pool.delete(key);
      channel.client.stop();
    }
    await shell.trashItem(target);
    return { ok: true, deleted: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function registerAgentIpc(deps) {
  registerConnectionIpc(deps);
  registerNavigationIpc(deps);
  registerForkIpc(deps);
  registerCommandIpc(deps);
  registerSessionIpc(deps);
  deps.ipcMain.handle("pool:status", () => deps.channelManager.poolStatus());
  deps.ipcMain.handle("usage:query", async (_event, filters) => {
    try {
      return { ok: true, data: await deps.channelManager.usageStore.query(filters || {}) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
}

module.exports = { forkUserMessage, registerAgentIpc, sendCommand };
