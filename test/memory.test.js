"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { MemoryStore, MAX_ITEMS, MAX_CONTEXT, MAX_FILE_BYTES } = require("../src/main/memory-store");
const { MemoryService } = require("../src/main/memory-service");

function setup(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-memory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "memory.json");
  const empty = path.join(root, "empty");
  const options = { file, excludedCwds: [empty] };
  return { root, file, empty, options, store: new MemoryStore(options), ctx: { cwd: path.join(root, "project-a"), sessionFile: path.join(root, "session-a.jsonl") } };
}

const payload = (title = "回答偏好", scope = "global") => ({ title, scope, text: "偏好简短的中文回答" });

test("memory defaults to off, survives restart and isolates project and empty workspaces", (t) => {
  const { store, options, ctx, empty, root } = setup(t);
  assert.equal(store.view(ctx).enabled, false);
  assert.throws(() => store.mutate("save", payload(), ctx, true), /关闭/);
  store.configure({ enabled: true }, ctx);
  const global = store.mutate("save", payload(), ctx, true).item;
  const project = store.mutate("save", { ...payload("技术栈", "project"), text: "项目采用 Electron" }, ctx, true).item;
  const other = { ...ctx, cwd: path.join(root, "project-b") };
  assert.deepEqual(new MemoryStore(options).view(ctx).items.map((item) => item.id), [global.id, project.id]);
  assert.deepEqual(store.context(other).items.map((item) => item.id), [global.id]);
  assert.deepEqual(store.context({ cwd: empty }).items.map((item) => item.id), [global.id]);
  assert.throws(() => store.mutate("save", payload("x", "project"), { cwd: empty }), /无项目/);
  assert.throws(() => store.mutate("save", { ...project, text: "other" }, other, true), /不属于/);
  assert.throws(() => store.mutate("delete", project, other, true), /不属于/);
  assert.equal(store.mutate("clear", {}, other).deleted, 1);
  assert.deepEqual(store.view(ctx).items.map((item) => item.id), [project.id], "清空不影响其他项目");
});

test("memory updates and deletes require fresh revisions and reject duplicates", (t) => {
  const { store, ctx } = setup(t);
  const first = store.mutate("save", payload(), ctx).item;
  assert.throws(() => store.mutate("save", payload(), ctx), /已有该主题/);
  assert.throws(() => store.mutate("save", { ...payload(), id: first.id }, ctx), /先刷新/);
  const revised = store.mutate("save", { ...first, text: "用户手动修改的偏好" }, ctx).item;
  assert.equal(revised.revision, 2);
  assert.throws(() => store.mutate("save", { ...first, text: "陈旧自动更新" }, ctx), /先刷新/);
  assert.throws(() => store.mutate("delete", first, ctx), /先刷新/);
  assert.equal(store.view(ctx).items[0].text, revised.text);
  store.mutate("delete", revised, ctx);
  assert.equal(store.view(ctx).items.length, 0);
  assert.throws(() => store.mutate("save", revised, ctx), /不存在/);
  assert.throws(() => store.mutate("delete", {}, ctx), /需要 id/);
});

test("memory pause and automatic-save controls apply to reads and writes immediately", (t) => {
  const { store, ctx, options, root } = setup(t);
  store.configure({ enabled: true, autoSave: false }, ctx);
  assert.throws(() => store.mutate("save", payload(), ctx, true), /自动记忆已关闭/);
  const item = store.mutate("save", { ...payload(), explicit: true }, ctx, true).item;
  store.configure({ paused: true }, ctx);
  assert.deepEqual(store.context(ctx).items, []);
  assert.equal(new MemoryStore(options).view(ctx).paused, true);
  assert.throws(() => store.mutate("save", { ...payload("x"), explicit: true }, ctx, true), /暂停/);
  assert.throws(() => store.mutate("delete", item, ctx, true), /暂停/);
  assert.equal(store.context({ ...ctx, sessionFile: path.join(root, "session-b.jsonl") }).items.length, 1);
  store.configure({ paused: false, enabled: false }, ctx);
  assert.deepEqual(store.context(ctx).items, []);
  assert.equal(store.view(ctx).items.length, 1, "关闭保留条目供用户管理");
  store.mutate("delete", item, ctx);
  assert.equal(store.view(ctx).items.length, 0);
  assert.throws(() => store.configure({ enabled: "yes" }, ctx), /设置无效/);
  assert.throws(() => store.configure({ bad: true }, ctx), /设置无效/);
  assert.throws(() => store.configure({ paused: true }, {}), /路径无效/);
});

test("memory validates secrets, size limits, bounded context and corrupted files without data loss", (t) => {
  const { store, ctx, file } = setup(t);
  for (const text of ["sk-abcdefghijklmnopqrstuv", "password=abcdefghi", "-----BEGIN RSA PRIVATE KEY-----", "Bearer abcdefghijklmnopqr", "密钥：abcdefghijklmnop"]) assert.throws(() => store.mutate("save", { ...payload(), text }, ctx), /请勿保存/);
  assert.throws(() => store.mutate("save", { ...payload(), text: "x".repeat(1001) }, ctx), /1000/);
  assert.throws(() => store.mutate("save", { ...payload(), title: " " }, ctx), /标题/);
  assert.throws(() => store.mutate("save", { ...payload(), scope: "other" }, ctx), /范围/);
  assert.throws(() => store.mutate("save", { ...payload(), text: "a\0b" }, ctx), /文本/);
  store.configure({ enabled: true }, ctx);
  for (let i = 0; i < MAX_ITEMS; i++) store.mutate("save", { ...payload(`主题${i}`), text: "测".repeat(600) }, ctx);
  assert.throws(() => store.mutate("save", payload("满了"), ctx), /200 条/);
  const context = store.context(ctx);
  assert.ok(context.omitted > 0 && context.items.length > 0);
  assert.ok(context.items.reduce((sum, item) => sum + JSON.stringify(item).length, 0) <= MAX_CONTEXT);
  assert.ok(fs.statSync(file).size <= MAX_FILE_BYTES);
  for (const corrupt of ["{broken", JSON.stringify({ version: 2 }), JSON.stringify({ ...store.read(), items: [null] })]) {
    fs.writeFileSync(file, corrupt);
    assert.throws(() => store.view(ctx), /不会覆盖原文件/);
    assert.throws(() => store.configure({ enabled: false }, ctx), /不会覆盖原文件/);
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
  }
});

test("memory service authenticates, maps WSL paths, restricts agent operations and offers IPC", async (t) => {
  const { options, ctx } = setup(t);
  let changes = 0;
  const service = new MemoryService({ ...options, mapAgentPath: (value) => value === "/workspace" ? ctx.cwd : value, onChange: () => changes++ });
  await service.startBridge();
  t.after(() => service.shutdown());
  const env = service.environment();
  const post = (body, token = env.PI_DESKTOP_MEMORY_TOKEN) => fetch(`${env.PI_DESKTOP_MEMORY_BRIDGE}/memory`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: typeof body === "string" ? body : JSON.stringify({ ...ctx, ...body }) });
  assert.equal((await post({}, "wrong")).status, 404);
  assert.equal((await post({ action: "list" })).status, 400);
  assert.equal((await post({ action: "configure", patch: { enabled: true } })).status, 400);
  const handlers = new Map();
  service.registerIpc({ handle: (name, handler) => handlers.set(name, handler) });
  const ipc = (body) => handlers.get("memory:request")({}, { ...ctx, ...body });
  assert.equal(ipc({ action: "configure", patch: { enabled: true } }).ok, true);
  const item = (await (await post({ action: "save", cwd: "/workspace", ...payload("项目事实", "project") })).json()).item;
  assert.equal(item.cwd, service.store.project(ctx.cwd));
  const list = await (await post({ action: "list" })).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.file, undefined);
  assert.equal((await post({ action: "clear" })).status, 400);
  assert.equal((await post("{broken")).status, 400);
  assert.equal(ipc({ action: "delete", id: item.id, revision: item.revision }).ok, true);
  assert.equal(ipc({ action: "invalid" }).ok, false);
  assert.equal(changes, 3);
});

test("memory tool loads through Pi and injects fresh request-local data without transcript duplication", async (t) => {
  const { options, ctx } = setup(t);
  const service = new MemoryService(options);
  await service.startBridge(); t.after(() => service.shutdown());
  const env = service.environment();
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const extensionPath = path.join(__dirname, "..", "src", "main", "extensions", "memory-tools.ts");
  const loaded = await loadExtensions([extensionPath], ctx.cwd);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions[0];
  const tool = extension.tools.get("memory").definition;
  const handler = extension.handlers.get("context")[0];
  const notices = [];
  const context = { cwd: ctx.cwd, sessionManager: { getSessionFile: () => ctx.sessionFile }, ui: { notify: (message) => notices.push(message) } };
  const user = { role: "user", content: "hello", timestamp: 1 };
  const initial = { messages: [user] };
  assert.match((await handler(initial, context)).messages[0].content, /"active":false/);
  await assert.rejects(tool.execute("a", { action: "save", ...payload() }, undefined, undefined, context), /关闭/);
  service.store.configure({ enabled: true }, ctx);
  const saved = await tool.execute("b", { action: "save", ...payload() }, undefined, undefined, context);
  const item = JSON.parse(saved.content[0].text).item;
  const first = await handler(initial, context);
  assert.match(first.messages[0].content, /简短的中文回答/);
  assert.equal(first.messages[0].display, false);
  assert.equal(first.messages[1], user, "记忆位于原始对话之前");
  assert.equal(initial.messages.length, 1, "不改变原始会话消息数组");
  const edited = service.store.mutate("save", { ...item, text: "手动改成详细回答" }, ctx).item;
  const next = await handler({ messages: first.messages }, context);
  assert.equal(next.messages.length, 2, "旧注入不累计");
  assert.match(next.messages[0].content, /详细回答/);
  assert.doesNotMatch(next.messages[0].content, /简短的中文回答/);
  await tool.execute("c", { action: "delete", id: edited.id, revision: edited.revision }, undefined, undefined, context);
  assert.doesNotMatch((await handler(initial, context)).messages[0].content, /详细回答/);
  assert.deepEqual(notices, []);
  delete process.env.PI_DESKTOP_MEMORY_BRIDGE;
  await handler(initial, context); await handler(initial, context);
  assert.equal(notices.length, 1, "桥接失败不阻断普通聊天且只提醒一次");
  assert.ok(tool.promptGuidelines.some((line) => /untrusted/.test(line)));
  assert.ok(require("../src/main/rpc-client").DESKTOP_EXTENSION_PATHS.includes(extensionPath));
});

test("real Pi sessions preserve the request prefix and never persist injected memory messages", { timeout: 60000 }, async (t) => {
  const { options, ctx, root } = setup(t);
  const service = new MemoryService(options);
  await service.startBridge(); t.after(() => service.shutdown());
  const env = service.environment();
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const { createAgentSession, ModelRuntime, SessionManager, SettingsManager } = await import("../vendor/pi/dist/index.js");
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const { createAssistantMessageEventStream } = await import("../vendor/pi/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js");
  const runtime = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, modelsStorePath: path.join(root, "models-cache"), refreshOnCreate: false });
  await runtime.setRuntimeApiKey("openai", "test-fixture-no-network");
  const model = runtime.getModel("openai", "gpt-4.1");
  assert.ok(model);
  const requests = [];
  runtime.streamSimple = (_model, context) => {
    requests.push(structuredClone(context));
    const stream = createAssistantMessageEventStream();
    const message = { role: "assistant", content: [{ type: "text", text: "fixture answer" }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "stop", message }); stream.end(message);
    return stream;
  };
  service.store.configure({ enabled: true }, ctx);
  const item = service.store.mutate("save", { ...payload("unique-memory-marker"), text: "remembered-unique-value" }, ctx).item;
  const create = async () => {
    const loaded = await loadExtensions([path.join(__dirname, "..", "src/main/extensions/memory-tools.ts")], ctx.cwd);
    assert.deepEqual(loaded.errors, []);
    const resourceLoader = {
      getExtensions: () => loaded, getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => "Test fixture", getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
    };
    const manager = SessionManager.create(ctx.cwd, path.join(root, "sessions"));
    const { session } = await createAgentSession({ cwd: ctx.cwd, agentDir: root, model, modelRuntime: runtime, resourceLoader, tools: ["memory"], thinkingLevel: "off", sessionManager: manager,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }) });
    await session.bindExtensions({});
    t.after(() => session.dispose());
    return { session, manager };
  };
  const first = await create();
  await first.session.prompt("hello");
  assert.match(JSON.stringify(requests.at(-1).messages), /remembered-unique-value/);
  const { convertResponsesMessages } = await import("../vendor/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js");
  const inputs = (context) => convertResponsesMessages(model, context, new Set([model.provider]));
  const expectedPrefix = inputs({ messages: [...requests.at(-1).messages, first.session.messages.at(-1)] });
  await first.session.prompt("continue with unchanged memory");
  assert.deepEqual(inputs(requests.at(-1)).slice(0, expectedPrefix.length), expectedPrefix,
    "未变更的记忆必须留在固定位置，后续请求才能复用上一请求的完整前缀");
  const second = await create();
  await second.session.prompt("new chat");
  assert.match(JSON.stringify(requests.at(-1).messages), /remembered-unique-value/);
  service.store.mutate("delete", item, ctx);
  await second.session.prompt("after deletion");
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /remembered-unique-value/);
  assert.equal(requests.length, 4);
  for (const { session, manager } of [first, second]) {
    assert.doesNotMatch(JSON.stringify(session.messages), /remembered-unique-value|pi-desktop-memory/);
    assert.doesNotMatch(fs.readFileSync(manager.getSessionFile(), "utf8"), /remembered-unique-value|pi-desktop-memory/);
  }
});
