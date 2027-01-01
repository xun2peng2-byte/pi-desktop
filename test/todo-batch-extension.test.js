"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const core = require("../src/main/extensions/todo-batch-core");
const { AGENT_GUIDANCE } = require("../src/main/agent-guidance");
const { DESKTOP_EXTENSION_PATHS, buildRpcArgs } = require("../src/main/rpc-client");

const ROOT = path.join(__dirname, "..");
const TODO_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "todo-batch.ts");
const DESKTOP_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "desktop-tools.ts");
const APPLY_PATCH_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "apply-patch.ts");
const SSH_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "ssh-tools.ts");
const DATABASE_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "database-tools.ts");
const VISION_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "vision-tools.ts");
const TEST_RUNNER_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "test-runner.ts");
const BROWSER_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "browser-tools.ts");
const IMAGE_TOOLS_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "image-tools.ts");
const CONTEXT_METER_EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "context-meter.ts");

test("todo batch applies ordered mixed mutations in one atomic request", () => {
  const seeded = core.applyTodoRequest(core.initialState(), {
    action: "create",
    subject: "old task",
  }).state;

  const result = core.applyTodoRequest(seeded, {
    action: "batch",
    operations: [
      { action: "clear" },
      { action: "create", subject: "inspect", description: "Inspect the current implementation", status: "in_progress", activeForm: "inspecting" },
      { action: "create", subject: "implement", blockedBy: [1] },
      { action: "create", subject: "verify", blockedBy: [2] },
    ],
  });

  assert.equal(result.error, undefined);
  assert.deepEqual(result.createdIds, [1, 2, 3]);
  assert.equal(result.state.nextId, 4);
  assert.deepEqual(
    result.state.tasks.map(({ id, subject, status, blockedBy }) => ({ id, subject, status, blockedBy })),
    [
      { id: 1, subject: "inspect", status: "in_progress", blockedBy: undefined },
      { id: 2, subject: "implement", status: "pending", blockedBy: [1] },
      { id: 3, subject: "verify", status: "pending", blockedBy: [2] },
    ],
  );
  assert.equal(result.state.tasks[0].description, "Inspect the current implementation");
  assert.match(result.text, /Applied 4 task operations/);
});

test("todo batch rolls back every mutation when a later operation fails", () => {
  const before = core.applyTodoRequest(core.initialState(), {
    action: "batch",
    operations: [
      { action: "create", subject: "one", status: "in_progress" },
      { action: "create", subject: "two" },
    ],
  }).state;

  const result = core.applyTodoRequest(before, {
    action: "batch",
    operations: [
      { action: "update", id: 1, status: "completed" },
      { action: "update", id: 999, status: "completed" },
      { action: "delete", id: 2 },
    ],
  });

  assert.match(result.error, /operation 2.*#999 not found.*no changes applied/);
  assert.deepEqual(result.state, before);
  assert.equal(before.tasks[0].status, "in_progress");
  assert.equal(before.tasks[1].status, "pending");
});

test("todo batch rolls back status and dependency graph violations", () => {
  const before = core.applyTodoRequest(core.initialState(), {
    action: "batch",
    operations: [
      { action: "create", subject: "foundation", description: "Must remain intact", status: "in_progress" },
      { action: "create", subject: "dependent", blockedBy: [1] },
      { action: "create", subject: "retired" },
      { action: "delete", id: 3 },
    ],
  }).state;

  const illegalTransition = core.applyTodoRequest(before, {
    action: "batch",
    operations: [
      { action: "update", id: 1, status: "completed" },
      { action: "update", id: 1, status: "pending" },
    ],
  });
  assert.match(illegalTransition.error, /operation 2.*illegal transition completed -> pending.*no changes applied/);
  assert.deepEqual(illegalTransition.state, before);

  const cycle = core.applyTodoRequest(before, {
    action: "batch",
    operations: [
      { action: "update", id: 1, subject: "renamed" },
      { action: "update", id: 1, addBlockedBy: [2] },
    ],
  });
  assert.match(cycle.error, /operation 2.*would create a cycle.*no changes applied/);
  assert.deepEqual(cycle.state, before);

  const dangling = core.applyTodoRequest(before, {
    action: "batch",
    operations: [
      { action: "clear" },
      { action: "create", subject: "invalid", blockedBy: [999] },
    ],
  });
  assert.match(dangling.error, /operation 2.*#999 not found.*no changes applied/);
  assert.deepEqual(dangling.state, before);

  const invalidDependencyOperations = [
    [{ action: "create", subject: "self", blockedBy: [4] }, /cannot block #4 on itself/],
    [{ action: "create", subject: "deleted dependency", blockedBy: [3] }, /blockedBy: #3 is deleted/],
    [{ action: "update", id: 1, addBlockedBy: [1] }, /cannot block #1 on itself/],
    [{ action: "update", id: 1, blockedBy: [2] }, /blockedBy is create-only/],
    [{ action: "create", subject: "wrong add field", addBlockedBy: [2] }, /addBlockedBy\/removeBlockedBy are update-only/],
    [{ action: "create", subject: "wrong remove field", removeBlockedBy: [1] }, /addBlockedBy\/removeBlockedBy are update-only/],
  ];
  for (const [operation, expectedError] of invalidDependencyOperations) {
    const result = core.applyTodoRequest(before, {
      action: "batch",
      operations: [
        { action: "update", id: 1, subject: "must roll back" },
        operation,
      ],
    });
    assert.match(result.error, expectedError);
    assert.match(result.error, /operation 2.*no changes applied/);
    assert.deepEqual(result.state, before);
  }
});

test("todo replay and later mutations preserve legacy descriptions", () => {
  const entries = [
    { type: "message", message: { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, subject: "first", description: "legacy long-form context", status: "pending" }], nextId: 2 } } },
    { type: "message", message: { role: "toolResult", toolName: "bash", details: {} } },
    { type: "message", message: { role: "toolResult", toolName: "todo_batch", details: { action: "batch", tasks: [{ id: 1, subject: "first", description: "legacy long-form context", status: "completed" }], nextId: 2 } } },
  ];
  const replayed = core.replayState(entries);
  assert.deepEqual(replayed, {
    tasks: [{ id: 1, subject: "first", description: "legacy long-form context", status: "completed", activeForm: undefined, blockedBy: undefined, owner: undefined, metadata: undefined }],
    nextId: 2,
  });
  const updated = core.applyTodoRequest(replayed, { action: "update", id: 1, subject: "first updated" });
  assert.equal(updated.error, undefined);
  assert.equal(updated.state.tasks[0].description, "legacy long-form context");
  const fetched = core.applyTodoRequest(updated.state, { action: "get", id: 1 });
  assert.match(fetched.text, /description: legacy long-form context/);
});

test("desktop RPC loads bundled extensions and excludes only legacy todo", () => {
  const bundle = path.join(ROOT, "src", "main", "extensions", "desktop.ts");
  assert.deepEqual(DESKTOP_EXTENSION_PATHS, [path.join(path.dirname(bundle), "chatgpt.ts"), bundle]);
  const source = fs.readFileSync(bundle, "utf8");
  for (const extension of [
    path.join(ROOT, "src", "main", "extensions", "codex-remote-compaction.ts"),
    TODO_EXTENSION_PATH,
    DESKTOP_TOOLS_EXTENSION_PATH,
    BROWSER_TOOLS_EXTENSION_PATH,
    IMAGE_TOOLS_EXTENSION_PATH,
    path.join(ROOT, "src", "main", "extensions", "artifact-tools.ts"),
    path.join(ROOT, "src", "main", "extensions", "genui-state.ts"),
    path.join(ROOT, "src", "main", "extensions", "plan-mode.ts"),
    path.join(ROOT, "src", "main", "extensions", "memory-tools.ts"),
    APPLY_PATCH_EXTENSION_PATH,
    SSH_TOOLS_EXTENSION_PATH,
    path.join(ROOT, "src", "main", "extensions", "remote-pc-tools.ts"),
    DATABASE_TOOLS_EXTENSION_PATH,
    VISION_TOOLS_EXTENSION_PATH,
    TEST_RUNNER_EXTENSION_PATH,
    CONTEXT_METER_EXTENSION_PATH,
    path.join(ROOT, "src", "main", "extensions", "desktop-integration.ts"),
  ]) assert.ok(source.includes(path.basename(extension)), extension);
  const args = buildRpcArgs("C:/pi/cli.js");
  for (const extensionPath of DESKTOP_EXTENSION_PATHS) {
    assert.equal(fs.existsSync(extensionPath), true);
    const extensionIndex = args.indexOf(extensionPath);
    assert.ok(extensionIndex > 0);
    assert.equal(args[extensionIndex - 1], "--extension");
  }
  const guidanceIndex = args.indexOf("--append-system-prompt");
  assert.ok(guidanceIndex > args.indexOf(bundle));
  const guidanceText = AGENT_GUIDANCE.join("\n");
  assert.match(guidanceText, /todo_batch action=batch/);
  assert.match(guidanceText, /启用协作.*pi_worker_/);
  assert.match(guidanceText, /子任务不得再次委派/);
  assert.match(guidanceText, /允许用户已安装并配置的 Shadow Mind 扩展/);
  assert.match(guidanceText, /优先调用 `test_run`/);
  assert.match(guidanceText, /不要过度防御性编程/);
  assert.match(guidanceText, /最小验证即可/);
  assert.match(guidanceText, /不要默认跑全量测试/);
  assert.match(guidanceText, /`ui=false`/);
  assert.match(guidanceText, /`headless: true`/);
  assert.match(guidanceText, /不弹窗口、不抢焦点/);
  assert.equal(args.filter((arg) => arg === "--append-system-prompt").length, AGENT_GUIDANCE.length);
  for (const guidance of AGENT_GUIDANCE) {
    const index = args.indexOf(guidance);
    assert.ok(index > 0);
    assert.equal(args[index - 1], "--append-system-prompt");
  }
  const excludeIndex = args.indexOf("--exclude-tools");
  assert.ok(excludeIndex > args.indexOf(bundle));
  assert.equal(args[excludeIndex + 1], "todo");
});

test("bundled extension loads through pi and exposes executable batch schema", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([TODO_EXTENSION_PATH], ROOT);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const registered = loaded.extensions[0].tools.get("todo_batch");
  assert.ok(registered);
  const definition = registered.definition;
  assert.match(JSON.stringify(definition.parameters), /batch/);
  assert.match(JSON.stringify(definition.parameters), /description/);
  assert.match(JSON.stringify(definition.parameters), /includeDeleted/);
  assert.ok(definition.promptGuidelines.some((line) => /action=batch.*two or more/.test(line)));

  const created = await definition.execute("batch-1", {
    action: "batch",
    operations: [
      { action: "create", subject: "alpha", status: "in_progress", activeForm: "working alpha" },
      { action: "create", subject: "beta", blockedBy: [1] },
    ],
  });
  assert.equal(created.details.action, "batch");
  assert.equal(created.details.tasks.length, 2);
  assert.equal(created.details.tasks[0].status, "in_progress");

  const failed = await definition.execute("batch-2", {
    action: "batch",
    operations: [
      { action: "update", id: 1, status: "completed" },
      { action: "update", id: 999, status: "completed" },
    ],
  });
  assert.match(failed.details.error, /no changes applied/);
  assert.equal(failed.details.tasks[0].status, "in_progress");
});
