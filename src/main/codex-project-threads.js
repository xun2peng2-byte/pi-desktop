"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { realpathSync } = require("node:fs");
const { CodexSession } = require("./codex-session");
const { restoreTurn } = require("./codex-turn");
const { registerResultHandler } = require("./ipc-result");

function sameProject(a, b) {
  if (!a || !b || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  if (!path.relative(path.toNamespacedPath(a), path.toNamespacedPath(b))) return true;
  // Codex expands short Windows paths (ADMINI~1) and symlinks in thread metadata.
  try { return !path.relative(realpathSync.native(a), realpathSync.native(b)); }
  catch { return false; }
}

// The native remote client may have created a chat while PI Desktop was
// closed. List metadata on demand, and mirror only the selected conversation.
function createProjectThreads({ kernel, getCwd, getSessionsRoot, listSessions }) {
  const opening = new Map();
  async function withAccount(task) {
    const cwd = getCwd();
    if (!cwd) throw new Error("请先打开本机项目。");
    const connection = kernel.serverFor();
    try {
      await connection.start();
      const status = await kernel.status();
      if (!status.connected) throw new Error(status.error || "请先登录 Codex。");
      const key = kernel.accountKey();
      await kernel.verify(connection, key);
      return await task({ cwd, connection, status, key });
    } finally { connection.stop(); }
  }

  async function inspect({ cwd, connection }, id) {
    const page = await connection.request("thread/list", {
      currentAccountOnly: true, cwd, archived: false, modelProviders: ["openai"],
      sourceKinds: ["cli", "vscode", "appServer"], sortKey: "updated_at", limit: 30,
      useStateDbOnly: true, ...(id ? { includedThreadIds: [id] } : {}),
    });
    return page.data.filter(thread => sameProject(thread.cwd, cwd) && thread.modelProvider === "openai"
      && thread.id && !thread.ephemeral && !thread.parentThreadId && (!id || thread.id === id));
  }

  function list() {
    return withAccount(async context => {
      const rows = await inspect(context);
      return { project: path.basename(context.cwd) || context.cwd, threads: rows.map(thread => ({
        id: thread.id, title: String(thread.name || thread.preview || "未命名会话").replace(/\s+/g, " ").slice(0, 100),
        updatedAt: (thread.updatedAt || 0) * 1000, running: thread.status?.type === "active",
      })) };
    });
  }

  async function mirror(context, id) {
    const { connection, cwd, status, key } = context;
    const [thread] = await inspect(context, id);
    if (!thread) throw new Error("未找到当前项目和账号下的这条 Codex 对话。");
    const existing = (await listSessions()).find(item => item.codexThreadId === id && sameProject(item.cwd, cwd));
    if (existing) return { file: existing.file };
    if (thread.status?.type === "active") throw new Error("请等待当前任务完成，再首次打开这条对话。");
    const session = new CodexSession(getSessionsRoot(), cwd);
    const destination = session.file;
    session.file += ".partial";
    session.threadId = id;
    session.accountKey = key;
    session.linked = false;
    session.name = thread.name || null;
    session.modelId = thread.model || status.models[0].id;
    session.thinkingLevel = status.models.find(m => m.id === session.modelId)?.defaultEffort || "medium";
    const cursors = new Set();
    let cursor;
    try {
      do {
        const page = await connection.request("thread/turns/list", {
          threadId: id, sortDirection: "asc", limit: 16, itemsView: "full", cursor,
        });
        for (const turn of page.data) {
          if (turn.status === "inProgress") throw new Error("当前对话还有任务在运行，请稍后重试。");
          await restoreTurn(session, turn);
          if (session.writeError) throw session.writeError;
        }
        cursor = page.nextCursor;
        if (!cursor) break;
        if (cursors.has(cursor)) throw new Error("Codex 会话分页异常。");
        cursors.add(cursor);
      } while (true);
      if (!session.userMessages) throw new Error("这条对话还没有用户消息。");
      if (!sameProject(cwd, getCwd())) throw new Error("项目已切换，请重新选择对话。");
      await kernel.verify(connection, key);
      await fs.rename(session.file, destination);
      return { file: destination };
    } finally {
      await session.writes;
      await fs.rm(session.file, { force: true });
    }
  }

  async function open(id) {
    if (typeof id !== "string" || !/^[\w-]{8,100}$/.test(id)) throw new Error("无效的 Codex 对话。");
    if (!opening.has(id)) opening.set(id, withAccount(context => mirror(context, id)).finally(() => opening.delete(id)));
    return opening.get(id);
  }

  function register(ipcMain) {
    registerResultHandler(ipcMain, "codexRemote:projectThreads", list);
    registerResultHandler(ipcMain, "codexRemote:openThread", (_event, id) => open(id));
  }

  return { register, list, open };
}

module.exports = { createProjectThreads };
