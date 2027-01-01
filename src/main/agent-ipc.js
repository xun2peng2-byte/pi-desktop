"use strict";

const path = require("path");
const fsp = require("fs/promises");
const { errorResult } = require("./ipc-result");
const { exportSessionArchive, importSessionArchive } = require("./session-archive");
const { sessionToMarkdown } = require("./sessions");
const { requestSessionMigration } = require("./session-storage");
const { errorText } = require("./error-text");
const { isChannelIdle } = require("./channel-state");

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

function registerNavigationIpc({ ipcMain, getAgentBridgesReady, channelManager }) {
  ipcMain.handle("pi:switchSession", async (_event, file) => {
    try {
      return { ok: true, data: await channelManager.switchToSession(file) };
    } catch (error) {
      const result = errorResult(error);
      // The renderer may have already shown the history preview. Only the
      // main process knows which channel actually survived the failed switch.
      if (!result.stale) {
        try { result.current = await channelManager.getActiveBundle(); }
        catch (recoveryError) { console.warn("[pi-desktop] active session unavailable:", errorText(recoveryError)); }
      }
      return result;
    }
  });
  ipcMain.handle("pi:newSession", async (_event, cwd = null) => {
    try {
      const targetCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
      if (targetCwd && typeof getAgentBridgesReady === "function") await getAgentBridgesReady();
      return { ok: true, ...(await channelManager.newSession(targetCwd)) };
    } catch (error) {
      return errorResult(error);
    }
  });
}

async function checkpointMessage(channelManager, sourceFile, selector) {
  if (sourceFile && selector && selector.entryId) {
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

async function forkUserMessage(channelManager, fs, shell, configStore, selector, workspaceCheckpoints, sendToRenderer) {
  const request = selector || {};
  const sourceChannel = channelManager.activeChannel();
  const sourceFile = sourceChannel && sourceChannel.sessionFile;
  assertForkSource(sourceFile, request);
  const message = await checkpointMessage(channelManager, sourceFile, request);
  let restoredToken = null;
  if (request.restoreWorkspace === true) {
    if (!workspaceCheckpoints || !sourceChannel) throw new Error("当前会话没有可用的工作区检查点");
    if (!isChannelIdle(sourceChannel)) throw new Error("请等当前会话空闲再恢复文件");
    restoredToken = await workspaceCheckpoints.restoreBeforeMessage({ sessionFile: sourceFile, message, selection: request.restoreFiles });
  }

  let result;
  try {
    result = await channelManager.forkFromUserMessage(request);
  } catch (error) {
    if (restoredToken) {
      try {
        await workspaceCheckpoints.undoRestore(restoredToken);
      } catch (undoError) {
        error.message = `${errorText(error)}；工作区自动还原失败：${errorText(undoError)}`;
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
      warning = `会话已分支，但工作区检查点未能继续跟踪：${errorText(error)}`;
    }
  }
  if (request.discardSource === true && result.sourceFile) {
    try {
      if (await fs.promises.access(result.sourceFile).then(() => true, () => false)) await shell.trashItem(result.sourceFile);
      const pinned = configStore.setPinned(result.sourceFile, false);
      const archived = typeof configStore.setArchived === "function"
        ? configStore.setArchived(result.sourceFile, false).archived
        : undefined;
      if (typeof sendToRenderer === "function") {
        sendToRenderer("pi:event", {
          type: "__pin_state__",
          pinned,
          ...(Array.isArray(archived) ? { archived } : {}),
        });
      }
      channelManager.historyStore.invalidate(result.sourceFile);
      sourceDiscarded = true;
    } catch (error) {
      warning = [warning, `已切换到新的会话分支，但原会话移入回收站失败：${errorText(error)}`].filter(Boolean).join("；");
    }
  }
  return { ok: true, ...result, warning, sourceDiscarded, workspaceRestored: !!restoredToken };
}

function registerForkIpc({ ipcMain, channelManager, fs, shell, configStore, workspaceCheckpoints, sendToRenderer, onSessionsChanged = null }) {
  const restoring = new Set();
  ipcMain.handle("pi:checkpoint", async (_event, request = {}) => {
    try {
      const channel = channelManager.activeChannel();
      if (!channel?.sessionFile || !workspaceCheckpoints) throw new Error("请先打开一个会话");
      const file = channel.sessionFile;
      assertForkSource(file, request);
      if (request.action === "list") {
        const message = request.selector ? await checkpointMessage(channelManager, file, request.selector) : null;
        return { ok: true, ...await workspaceCheckpoints.timeline(file, message) };
      }
      if (!request.sessionFile) throw new Error("缺少会话标识");
      if (request.action === "diff") return { ok: true, ...await workspaceCheckpoints.diff(file, request.id, request.file, request.throughHead === true) };
      if (require("./channel-state").isChannelBusy(channel) || restoring.has(channel.cwd)) throw new Error("会话正在运行或恢复，请稍后再试");
      restoring.add(channel.cwd);
      try {
        if (request.action === "undo") return { ok: true, ...await workspaceCheckpoints.undoTurn(file) };
        if (request.action !== "restore" || !request.id || !request.selection?.length) throw new Error("无效的检查点操作");
        return { ok: true, ...await workspaceCheckpoints.restoreTurn({ sessionFile: file, id: request.id, selection: request.selection }) };
      } finally { restoring.delete(channel.cwd); }
    } catch (error) { return errorResult(error); }
  });
  ipcMain.handle("pi:workspaceRollbackPreview", async (_event, selector) => {
    try {
      const channel = channelManager.activeChannel();
      if (!channel || !workspaceCheckpoints) return { ok: true, available: false, reason: "当前会话没有可用的工作区检查点" };
      assertForkSource(channel.sessionFile, selector);
      const message = await checkpointMessage(channelManager, channel.sessionFile, selector || {});
      return { ok: true, ...(await workspaceCheckpoints.preview({ sessionFile: channel.sessionFile, message })) };
    } catch (error) {
      return { ok: false, error: errorText(error), available: false };
    }
  });
  ipcMain.handle("pi:forkUserMessage", async (_event, selector) => {
    try {
      const result = await forkUserMessage(channelManager, fs, shell, configStore, selector, workspaceCheckpoints, sendToRenderer);
      if (result?.ok && typeof onSessionsChanged === "function") {
        onSessionsChanged({ deletedFiles: result.sourceDiscarded && result.sourceFile ? [result.sourceFile] : [] });
      }
      return result;
    } catch (error) {
      return errorResult(error);
    }
  });
  ipcMain.handle("pi:rollbackWorkspaceTurn", async (_event, selector) => {
    try {
      const channel = channelManager.activeChannel();
      if (!channel || !workspaceCheckpoints) throw new Error("当前会话没有可用的工作区检查点");
      assertForkSource(channel.sessionFile, selector);
      if (!isChannelIdle(channel)) throw new Error("请等当前会话空闲再恢复文件");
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
      return { ok: false, error: errorText(error), references: [], context: "" };
    }
  });
}

function validSessionFile(file, getSessionsRoot) {
  const root = path.resolve(getSessionsRoot());
  const target = typeof file === "string" ? path.resolve(file) : "";
  const relative = path.relative(root, target);
  if (!target.endsWith(".jsonl") || !relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TypeError("会话历史路径无效");
  }
  return target;
}

function registerHistoryIpc({ ipcMain, channelManager, getSessionsRoot, listedSession }) {
  ipcMain.handle("sessions:fileChanges", async (_event, file) => {
    try {
      const channel = channelManager.pool.get(file);
      const target = validSessionFile(file, getSessionsRoot);
      return { ok: true, records: await channelManager.historyStore.readFileChanges(target, { leafId: channel && channel.leafId }) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  // 多窗口：各窗口展示不同会话，历史分页不再要求「目标 = 全局活动频道」，调用方按 activeFile 自行过滤迟到响应。
  ipcMain.handle("sessions:historyPage", async (_event, file, cursor) => {
    try {
      const target = validSessionFile(file, getSessionsRoot);
      return { ok: true, page: await channelManager.historyStore.readOlderPage(target, cursor) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle("sessions:initialHistory", async (_event, file) => {
    try {
      const target = validSessionFile(file, getSessionsRoot);
      const leafId = channelManager.pool?.get(target)?.leafId;
      return { ok: true, page: await channelManager.historyStore.readInitialPage(target, { leafId }) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle("sessions:prepareHistory", async (_event, file) => {
    try {
      const target = validSessionFile(file, getSessionsRoot);
      return { ok: true, ...(await channelManager.historyStore.prepare(target)) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle("sessions:historyMessage", async (_event, file, entryId) => {
    try {
      const target = validSessionFile(file, getSessionsRoot);
      return { ok: true, message: await channelManager.historyStore.readMessage(target, entryId) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle("sessions:subagent", (_event, file, toolCallId) => readSubagent(channelManager, listedSession, file, toolCallId));
}

async function readSubagent(channelManager, listedSession, file, toolCallId) {
  try {
    if (typeof file !== "string" || typeof toolCallId !== "string") throw new TypeError("子代理请求无效");
    const session = await listedSession(path.resolve(file));
    if (!session) throw new Error("子代理所属会话不存在");
    return { ok: true, exchange: await channelManager.historyStore.readToolExchange(session.file, toolCallId) };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function isGenericSessionTitle(title) {
  const text = typeof title === "string" ? title.trim() : "";
  return !text || text === "(empty session)";
}

function canonicalSessionKey(file) {
  if (typeof file !== "string" || !file) return "";
  if (file.startsWith("ephemeral-")) return file;
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 合并内存池中已启动（含正在运行或已发送消息但尚未落盘）的会话，同时排除未触碰的 prepared 草稿。 */
function mergeLivePoolSessions(diskSessions, channelManager, now = Date.now) {
  const list = Array.isArray(diskSessions) ? diskSessions : [];
  if (!channelManager) return list;
  const channelStates = typeof channelManager.channelStates === "function" ? (channelManager.channelStates() || []) : [];
  const runningList = typeof channelManager.poolStatus === "function" ? (channelManager.poolStatus() || []) : [];
  if (!channelStates.length && !runningList.length) return list;

  const poolByKey = new Map();
  if (channelManager.pool instanceof Map) {
    for (const [key, ch] of channelManager.pool.entries()) {
      const canonical = canonicalSessionKey(ch?.sessionFile || key);
      if (canonical && !canonical.startsWith("ephemeral-")) poolByKey.set(canonical, ch);
    }
  }
  const runningByKey = new Map();
  for (const run of runningList) {
    if (run && typeof run.file === "string" && run.file && !run.file.startsWith("ephemeral-")) {
      runningByKey.set(canonicalSessionKey(run.file), run);
    }
  }
  const stateByKey = new Map();
  for (const chState of channelStates) {
    if (chState && typeof chState.file === "string" && chState.file && !chState.file.startsWith("ephemeral-") && !chState.dead) {
      stateByKey.set(canonicalSessionKey(chState.file), chState);
    }
  }

  const byFile = new Map();
  for (const session of list) {
    if (session && typeof session.file === "string" && session.file) {
      byFile.set(canonicalSessionKey(session.file), session);
    }
  }

  const candidateKeys = new Set([...stateByKey.keys(), ...runningByKey.keys()]);
  let changed = false;

  for (const fileKey of candidateKeys) {
    const chState = stateByKey.get(fileKey) || null;
    const run = runningByKey.get(fileKey) || null;
    const channel = poolByKey.get(fileKey) || null;
    if (channel?.dead) continue;

    const file = firstNonEmptyString(run?.file, chState?.file, channel?.sessionFile);
    if (!file || file.startsWith("ephemeral-")) continue;

    const isBusy = !!(run || chState?.busy || chState?.pendingUi || channel?.streaming || channel?.promptPending);
    const matchesMetaFile = !channel?.metaSessionFile || canonicalSessionKey(channel.metaSessionFile) === fileKey;
    const liveSessionName = firstNonEmptyString(
      matchesMetaFile ? channel?.sessionTitle : null,
      channel?.client?.sessionName,
      channel?.client?.sessionTitle,
      channel?.client?.session?.name,
    );
    const liveTitle = firstNonEmptyString(
      run?.title,
      liveSessionName,
      matchesMetaFile ? channel?.lastPromptSnippet : null,
    );
    const hasRecordedContent = !!(
      (matchesMetaFile && (channel?.hasUserMessage || channel?.lastPromptSnippet || channel?.sessionTitle))
      || channel?.client?.sessionName
      || channel?.client?.sessionTitle
      || channel?.client?.session?.name
      || (channel?.settings && channel.settings.messageCount > 0)
      || (Array.isArray(channel?.client?.messages) && channel.client.messages.length > 0)
    );

    // 未发消息的手机预备草稿（prepared）与全新空闲空白频道不进入会话列表（即使内核已写出头信息到磁盘）。
    if (chState?.prepared && !isBusy && !hasRecordedContent) {
      if (byFile.delete(fileKey)) changed = true;
      continue;
    }

    const existing = byFile.get(fileKey);
    if (existing) {
      const nextMtime = isBusy
        ? Math.max(Number(existing.mtime) || 0, Number(run?.startedAt) || 0)
        : (Number(existing.mtime) || 0);
      const fillTitle = isGenericSessionTitle(existing.title) && liveTitle ? liveTitle : null;
      const fillName = !existing.name && liveSessionName ? liveSessionName : null;
      if (nextMtime !== existing.mtime || fillTitle || fillName) {
        byFile.set(fileKey, {
          ...existing,
          mtime: nextMtime,
          ...(fillName ? { name: fillName } : {}),
          ...(fillTitle ? { title: fillTitle } : {}),
        });
        changed = true;
      }
      continue;
    }

    if (!isBusy && !hasRecordedContent) continue;
    const cwd = firstNonEmptyString(run?.cwd, chState?.cwd, channel?.cwd);
    if (!cwd) continue;
    const mtime = (Number(run?.startedAt) || 0)
      || (Number(channel?.runStartedAt) || 0)
      || (Number(channel?.lastActive) || 0)
      || now();
    const backend = firstNonEmptyString(run?.backend, chState?.backend, channel?.backend, channel?.client?.backend) || "pi";
    byFile.set(fileKey, {
      file,
      id: channel?.sessionId || channel?.client?.sessionId || null,
      cwd,
      timestamp: new Date(mtime).toISOString(),
      backend,
      name: liveSessionName || null,
      title: liveTitle || "(empty session)",
      mtime,
      size: 0,
    });
    changed = true;
  }

  if (!changed) return list;
  return [...byFile.values()].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
}

function registerSessionIpc(deps) {
  const { ipcMain, listSessions, searchSessionContents, getPinned, configStore, channelManager } = deps;
  const getAutoPin = () => !!(configStore && typeof configStore.getAutoPin === "function" && configStore.getAutoPin());
  const getArchived = () => (configStore && typeof configStore.getArchived === "function" ? configStore.getArchived() : []);
  ipcMain.handle("sessions:list", async () => {
    try {
      const sessions = mergeLivePoolSessions(await listSessions(), channelManager);
      return { ok: true, sessions, pinned: getPinned(), archived: getArchived(), autoPin: getAutoPin() };
    } catch (error) {
      return { ok: false, error: errorText(error), sessions: [], pinned: [], archived: getArchived(), autoPin: getAutoPin() };
    }
  });
  // 多窗口分别取消过期搜索，不能让一个窗口的输入打断另一个窗口。
  const searches = new WeakMap();
  ipcMain.handle("sessions:search", async ({ sender }, query) => {
    searches.get(sender)?.abort();
    if (!query || typeof searchSessionContents !== "function") return { ok: true, matches: [] };
    const controller = new AbortController();
    searches.set(sender, controller);
    try {
      return { ok: true, matches: await searchSessionContents(query, { signal: controller.signal }) };
    } catch (error) {
      return { ok: false, error: errorText(error), matches: [] };
    } finally {
      if (searches.get(sender) === controller) searches.delete(sender);
    }
  });
  registerReferenceIpc(deps);
  registerHistoryIpc(deps);
  registerSessionDeletionIpc(deps);
  registerSessionArchiveIpc(deps);
}

function dialogParent(event, BrowserWindow) {
  return BrowserWindow && typeof BrowserWindow.fromWebContents === "function"
    ? BrowserWindow.fromWebContents(event.sender)
    : undefined;
}

function registerSessionArchiveIpc(deps) {
  const { ipcMain, listSessions, getSessionsRoot, shell, configStore, dialog, BrowserWindow, onSessionsChanged = null } = deps;
  ipcMain.handle("sessions:managerData", async () => ({ root: getSessionsRoot(), sessions: await listSessions() }));
  ipcMain.handle("sessions:revealRoot", () => shell.openPath(getSessionsRoot()));
  ipcMain.handle("sessions:migrate", async (event) => {
    try {
      return await requestSessionMigration({
        dialog, parent: dialogParent(event, BrowserWindow), source: getSessionsRoot(), configStore,
      });
    } catch (error) {
      return { ok: false, error: errorText(error) };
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
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle("sessions:exportMarkdown", async (event, file) => {
    try {
      const target = validSessionFile(file, getSessionsRoot);
      const meta = await requireKnownSession(deps, target);
      const safeName = ((meta && (meta.name || meta.title)) || "session").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
      const result = await dialog.showSaveDialog(dialogParent(event, BrowserWindow), {
        title: "导出 Markdown 会话",
        defaultPath: `${safeName}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      await sessionToMarkdown(target, { title: meta?.title, destination: result.filePath });
      return { ok: true, path: result.filePath };
    } catch (error) {
      return { ok: false, error: errorText(error) };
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
      const imported = await importSessionArchive(result.filePaths[0], getSessionsRoot());
      if (typeof onSessionsChanged === "function") onSessionsChanged();
      return { ok: true, ...imported };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
}

function registerSessionDeletionIpc(deps) {
  const { ipcMain, configStore, getSessionsRoot, listSessions, sendToRenderer, onSessionsChanged = null } = deps;
  ipcMain.handle("sessions:setPinned", (_event, file, pinned) => {
    const list = configStore.setPinned(file, pinned);
    const archived = typeof configStore.getArchived === "function" ? configStore.getArchived() : undefined;
    if (typeof sendToRenderer === "function") {
      sendToRenderer("pi:event", {
        type: "__pin_state__",
        pinned: list,
        ...(Array.isArray(archived) ? { archived } : {}),
      });
    }
    if (typeof onSessionsChanged === "function") onSessionsChanged();
    return list;
  });
  ipcMain.handle("sessions:setArchived", (_event, file, archived) => {
    const result = configStore.setArchived(file, archived === true);
    if (typeof sendToRenderer === "function") {
      sendToRenderer("pi:event", { type: "__pin_state__", pinned: result.pinned, archived: result.archived });
    }
    if (typeof onSessionsChanged === "function") onSessionsChanged();
    return result;
  });
  ipcMain.handle("sessions:setAutoPin", (_event, enabled) => {
    const autoPin = configStore.setAutoPin(enabled === true);
    if (typeof sendToRenderer === "function") sendToRenderer("pi:event", { type: "__pin_state__", autoPin });
    return autoPin;
  });
  ipcMain.handle("sessions:delete", (_event, file) => deleteSession(deps, file));
  ipcMain.handle("sessions:deleteIfEmpty", (_event, file, allowActive) => deleteSession(deps, file, { onlyEmpty: true, allowActive: allowActive === true }));
  ipcMain.handle("sessions:clear", async () => {
    const deleted = [];
    try {
      const sessions = await listSessions();
      for (const session of sessions) {
        // 仅处理本次扫描得到的文件，仍逐项校验目录，不为每一项重新扫描整个会话库。
        const target = validSessionFile(session.file, getSessionsRoot);
        if (!(await sessionUnchanged(target, session.size, session.mtime))) {
          throw new Error(`会话已变更，请刷新后重试：${target}`);
        }
        await trashSession(deps, target);
        deleted.push(session.file);
      }
      return { ok: true, deleted };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    } finally {
      if (deleted.length && typeof onSessionsChanged === "function") {
        onSessionsChanged({ deletedFiles: deleted });
      }
    }
  });
}

async function requireKnownSession({ channelManager, listSessions }, target) {
  const sessions = await listSessions();
  const meta = sessions.find((item) => item.file === target || path.resolve(item.file) === target);
  if (!meta && !channelEntry(channelManager.pool, target).channel) throw new Error("会话历史不存在");
  return meta;
}

function channelEntry(pool, target) {
  if (pool.has(target)) return { key: target, channel: pool.get(target) };
  for (const [key, channel] of pool) {
    if (path.resolve(key) === target) return { key, channel };
  }
  return { key: target, channel: null };
}

async function sessionFileStat(target) {
  try {
    const stat = await fsp.lstat(target);
    if (!stat.isFile()) throw new Error("会话历史路径无效");
    return stat;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function sessionUnchanged(target, size, mtime) {
  const current = await sessionFileStat(target);
  return current && current.size === size && current.mtimeMs === mtime;
}

async function trashSession({ channelManager, shell, workspaceCheckpoints }, target, exists = true) {
  const { key, channel } = channelEntry(channelManager.pool, target);
  if (channel) {
    channelManager.pool.delete(key);
    channel.client.stop();
  }
  if (exists) await shell.trashItem(target);
  channelManager.historyStore.invalidate(target);
  await workspaceCheckpoints?.deleteSession?.(target).catch(error => console.warn("会话检查点清理失败", error));
}

function canCleanChannel(manager, target, allowActive) {
  const { channel } = channelEntry(manager.pool, target);
  if (!channel) return true;
  return isChannelIdle(channel) && !channel.pendingUi?.size && (allowActive || manager.activeChannel() !== channel);
}

async function deleteSession(deps, file, { onlyEmpty = false, allowActive = false } = {}) {
  const { channelManager, getSessionsRoot, sessionHasMessages } = deps;
  try {
    const target = validSessionFile(file, getSessionsRoot);
    // 新会话首条回复前通常没有文件，不必为它扫描整个会话目录。
    const stat = await sessionFileStat(target);
    if (onlyEmpty && !stat) return { ok: true, deleted: false, missing: true };
    if (!channelEntry(channelManager.pool, target).channel) await requireKnownSession(deps, target);
    if (onlyEmpty && (await sessionHasMessages(target) || !(await sessionUnchanged(target, stat.size, stat.mtimeMs))
      || !canCleanChannel(channelManager, target, allowActive))) {
      return { ok: true, deleted: false };
    }
    await trashSession(deps, target, !!stat);
    if (typeof deps.onSessionsChanged === "function") deps.onSessionsChanged({ deletedFiles: [target] });
    return onlyEmpty ? { ok: true, deleted: true } : { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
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
      return { ok: false, error: errorText(error) };
    }
  });
}

module.exports = { forkUserMessage, mergeLivePoolSessions, registerAgentIpc, sendCommand };
