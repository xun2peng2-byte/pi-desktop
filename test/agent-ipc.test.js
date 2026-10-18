"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { registerAgentIpc } = require("../src/main/agent-ipc");

function createIpc() {
  const handlers = new Map();
  return { handlers, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
}

function createChannel(events) {
  return {
    dead: false,
    sessionFile: "/sessions/active.jsonl",
    client: {
      running: true,
      sendCommand: async (command) => {
        events.push(`command:${command.type}`);
        if (command.type === "get_commands") {
          return { success: true, data: { commands: [{ source: "skill", name: "skill:test", description: "Test" }] } };
        }
        return { success: true, data: {} };
      },
      stop: () => events.push("stop"),
    },
    bundleCache: { invalidate: () => events.push("invalidate") },
    extrasPromise: {},
  };
}

function createManager(channel, events) {
  const pool = new Map([[channel.sessionFile, channel]]);
  const manager = {
    pool,
    historyStore: {
      invalidate: (file) => events.push(`invalidate-history:${file}`),
      readOlderPage: async () => ({ older: true }),
      readInitialPage: async () => ({ initial: true }),
      prepare: async () => ({ prepared: true }),
      readMessage: async () => ({ entry: true }),
      readToolExchange: async () => ({ exchange: true }),
    },
    usageStore: { query: async (filters) => ({ filters }) },
    activeChannel: () => channel,
    connectProject: async (cwd) => ({ cwd }),
    prepareProject: async (cwd) => ({ cwd, prepared: true }),
    cancelPrepareProject: (cwd) => ({ cwd, cancelled: true }),
    switchToSession: async (file) => ({ file }),
    newSession: async () => ({ bundle: true }),
    forkFromUserMessage: async () => ({ sourceFile: channel.sessionFile, targetFile: "/sessions/fork.jsonl" }),
    resetAutoContinue: () => events.push("reset"),
    markPromptPending: () => events.push("mark"),
    clearPromptPending: () => events.push("clear"),
    pushPoolStatus: () => events.push("pool-status"),
    reapPool: () => events.push("reap"),
    poolStatus: () => ({ active: 1 }),
  };
  manager.sendCommand = async (command) => {
    const active = manager.activeChannel();
    if (!active || active.dead || !active.client.running) {
      return { type: "response", success: false, error: "pi 进程未运行" };
    }
    if (command.type === "prompt") {
      manager.resetAutoContinue(active);
      manager.markPromptPending(active);
      manager.pushPoolStatus();
    }
    const response = await active.client.sendCommand(command);
    if (response.success && command.type === "set_model") active.extrasPromise = null;
    if (response.success && ["prompt", "set_model"].includes(command.type)) active.bundleCache.invalidate();
    return response;
  };
  return manager;
}

function registerFixture(workspaceCheckpoints) {
  const { handlers, ipcMain } = createIpc();
  const events = [];
  const channel = createChannel(events);
  const channelManager = createManager(channel, events);
  const deleted = [];
  registerAgentIpc({
    ipcMain,
    fs: { existsSync: () => true },
    shell: { trashItem: async (file) => deleted.push(file) },
    configStore: { setPinned: (file, pinned) => events.push(`pin:${file}:${pinned}`) },
    getAgentBridgesReady: async () => events.push("bridges-ready"),
    channelManager,
    listSessions: async () => [{ file: channel.sessionFile }],
    getPinned: () => [channel.sessionFile],
    getProjects: () => ["/project"],
    getSessionsRoot: () => "/sessions",
    sessionHasMessages: async () => false,
    buildChatReferenceContext: async (_references, options) => ({ skills: await options.listSkills() }),
    workspaceCheckpoints,
  });
  return { handlers, events, channel, channelManager, deleted };
}

test("文件修改 IPC 按指定会话和当前分支查询，不依赖全局活动会话", async () => {
  const { handlers, channelManager, channel } = registerFixture();
  const calls = [];
  channel.leafId = "current-leaf";
  channelManager.historyStore.readFileChanges = async (file, options) => {
    calls.push([file, options.leafId]);
    return [{ toolCallId: "edit", files: [{ path: `${path.basename(file)}.js` }] }];
  };
  const request = handlers.get("sessions:fileChanges");
  const first = await request(null, channel.sessionFile);
  const second = await request(null, "/sessions/second.jsonl");
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notDeepEqual(first.records, second.records);
  assert.deepEqual(calls, [[path.resolve(channel.sessionFile), "current-leaf"], [path.resolve("/sessions/second.jsonl"), undefined]]);
  assert.equal((await request(null, "/outside/private.jsonl")).ok, false);
});

test("外部内核修改统计读取目标频道，拒绝读取期间已被切换的频道", async () => {
  const { handlers, channelManager } = registerFixture();
  const target = "dsh-file-changes-fixture";
  let switchDuringRead = false;
  const channel = {
    sessionFile: target,
    client: { running: true, async sendCommand() {
      if (switchDuringRead) channel.sessionFile = "dsh-other";
      return { success: true, data: { messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "write", name: "write", arguments: { path: "result.js", content: "next" } }] },
        { role: "toolResult", toolCallId: "write", content: [] },
      ] } };
    } },
  };
  channelManager.pool.set(target, channel);
  const read = handlers.get("sessions:fileChanges");
  assert.equal((await read(null, target)).records[0].files[0].path, "result.js");
  switchDuringRead = true;
  assert.equal((await read(null, target)).ok, false);
});

test("agent IPC previews and explicitly restores workspace checkpoints before forking", async () => {
  const calls = [];
  const workspaceCheckpoints = {
    async preview({ sessionFile }) {
      calls.push(`preview:${sessionFile}`);
      return { available: true, count: 2, files: ["a.js", "b.js"], conflicts: [], conflictCount: 0 };
    },
    async restoreBeforeMessage({ sessionFile }) {
      calls.push(`restore:${sessionFile}`);
      return { recordId: "checkpoint", from: {}, to: {}, files: [] };
    },
    async restoreTurn({ sessionFile }) {
      calls.push(`restore-turn:${sessionFile}`);
      return { count: 2, files: ["a.js", "b.js"] };
    },
    async forkSession({ sourceFile, targetFile, restoredToken }) {
      calls.push(`fork:${sourceFile}:${targetFile}:${restoredToken.recordId}`);
    },
  };
  const { handlers } = registerFixture(workspaceCheckpoints);

  const preview = await handlers.get("pi:workspaceRollbackPreview")(null, { entryId: "u1" });
  assert.equal(preview.available, true);
  const rollback = await handlers.get("pi:rollbackWorkspaceTurn")(null, { entryId: "u1" });
  assert.equal(rollback.count, 2);
  const fork = await handlers.get("pi:forkUserMessage")(null, { entryId: "u1", restoreWorkspace: true });
  assert.equal(fork.workspaceRestored, true);
  assert.deepEqual(calls, [
    "preview:/sessions/active.jsonl",
    "restore-turn:/sessions/active.jsonl",
    "restore:/sessions/active.jsonl",
    "fork:/sessions/active.jsonl:/sessions/fork.jsonl:checkpoint",
  ]);
});

test("agent IPC routes project, command, and fork operations through the channel manager", async () => {
  const { handlers, events, channel, deleted } = registerFixture();
  assert.deepEqual(await handlers.get("pi:connect")(null, "/project"), { ok: true, data: { cwd: "/project" } });
  assert.deepEqual(await handlers.get("pi:prepareProject")(null, "/project"), { ok: true, cwd: "/project", prepared: true });
  assert.deepEqual(await handlers.get("pi:cancelPrepareProject")(null, "/project"), { ok: true, cwd: "/project", cancelled: true });
  assert.deepEqual(await handlers.get("pi:switchSession")(null, "/sessions/other.jsonl"), { ok: true, data: { file: "/sessions/other.jsonl" } });
  assert.deepEqual(await handlers.get("pi:newSession")(), { ok: true, bundle: true });
  assert.equal((await handlers.get("pi:forkUserMessage")(null, { discardSource: true })).sourceDiscarded, true);
  assert.equal(await handlers.get("pi:cmd")(null, { type: "prompt" }).then((value) => value.success), true);
  assert.equal(await handlers.get("pi:cmd")(null, { type: "set_model" }).then((value) => value.success), true);
  assert.equal(channel.extrasPromise, null);
  assert.deepEqual(deleted, ["/sessions/active.jsonl"]);
  assert.deepEqual(events, [
    "bridges-ready",
    "bridges-ready",
    "pin:/sessions/active.jsonl:false",
    "invalidate-history:/sessions/active.jsonl",
    "reset",
    "mark",
    "pool-status",
    "command:prompt",
    "invalidate",
    "command:set_model",
    "invalidate",
  ]);
});

test("agent IPC validates history, references, storage, usage, and inactive commands", async () => {
  const { handlers, events, channel, channelManager, deleted } = registerFixture();
  assert.deepEqual(await handlers.get("sessions:list")(), { ok: true, sessions: [{ file: channel.sessionFile }], pinned: [channel.sessionFile] });
  assert.deepEqual(await handlers.get("references:buildChatContext")(null, []), {
    ok: true,
    skills: [{ target: "skill:test", label: "test", description: "Test", path: "" }],
  });
  assert.deepEqual(await handlers.get("sessions:historyPage")(null, channel.sessionFile, 0), { ok: true, page: { older: true } });
  assert.deepEqual(await handlers.get("sessions:initialHistory")(null, channel.sessionFile), { ok: true, page: { initial: true } });
  assert.deepEqual(await handlers.get("sessions:prepareHistory")(null, channel.sessionFile), { ok: true, prepared: true });
  assert.deepEqual(await handlers.get("sessions:historyMessage")(null, channel.sessionFile, "entry"), { ok: true, message: { entry: true } });
  assert.deepEqual(await handlers.get("sessions:subagent")(null, channel.sessionFile, "tool"), { ok: true, exchange: { exchange: true } });
  assert.deepEqual(await handlers.get("sessions:deleteIfEmpty")(null, channel.sessionFile), { ok: true, deleted: true });
  assert.deepEqual(await handlers.get("pool:status")(), { active: 1 });
  assert.deepEqual(await handlers.get("usage:query")(null, { range: "day" }), { ok: true, data: { filters: { range: "day" } } });
  channelManager.activeChannel = () => null;
  assert.deepEqual(await handlers.get("pi:cmd")(null, { type: "prompt" }), { type: "response", success: false, error: "pi 进程未运行" });
  // 多窗口：历史分页不再要求目标等于全局活动频道，各窗口按自己的 activeFile 过滤迟到响应。
  assert.deepEqual(await handlers.get("sessions:historyPage")(null, channel.sessionFile, 0), { ok: true, page: { older: true } });
  assert.deepEqual(await handlers.get("sessions:historyMessage")(null, channel.sessionFile, "entry"), { ok: true, message: { entry: true } });
  assert.deepEqual(deleted, [path.resolve(channel.sessionFile)]);
  assert.deepEqual(events, ["command:get_commands", "stop"]);
});

test("session deletion rejects files outside the session root", async () => {
  const { handlers, deleted } = registerFixture();
  const result = await handlers.get("sessions:delete")(null, "/outside/private.jsonl");
  assert.equal(result.ok, false);
  assert.match(result.error, /路径无效/);
  assert.deepEqual(deleted, []);
});

test("session deletion uses the canonical known path", async () => {
  const { handlers, events, channelManager, deleted } = registerFixture();
  const result = await handlers.get("sessions:delete")(null, "/sessions/nested/../active.jsonl");
  assert.equal(result.ok, true);
  assert.deepEqual(deleted, [path.resolve("/sessions/active.jsonl")]);
  assert.equal(channelManager.pool.has("/sessions/active.jsonl"), false);
  assert.deepEqual(events, ["stop"]);
});
