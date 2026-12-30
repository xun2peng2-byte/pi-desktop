"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { ShellSession } = require("../src/main/ssh-shell");
const { runExec } = require("../src/main/ssh-exec");
const { PiWorkerManager } = require("../src/main/pi-worker-manager");
const { ToolReviewer, assess } = require("../src/main/tool-review");
const { createDatabaseAgentService } = require("../src/main/db/agent-tools");
const { AntigravityAcpAdapter } = require("../src/main/antigravity-acp-client");
const { isInstallationProject } = require("../src/main/app-ipc");

function mockShell() {
  const stream = new EventEmitter();
  const writes = [];
  const pending = new Map();
  let now = 0;
  stream.write = d => writes.push(d);
  const timers = {
    setTimeout(fn, delay) { const id = { fn }; pending.set(id, now + delay); return id; },
    clearTimeout(fn) { pending.delete(fn); },
  };
  const step = t => {
    for (;;) {
      const next = [...pending].sort((a, b) => a[1] - b[1])[0];
      if (!next || next[1] > t) break;
      pending.delete(next[0]);
      now = next[1];
      next[0].fn();
    }
    now = t;
  };
  const shell = new ShellSession({ id: "test", connection: {}, opened: { client: new EventEmitter(), close() {} }, stream, timers });
  shell.becomeReady({ skipIntegration: true });
  return { shell, writes, step, stream };
}

for (const at of [950, 1050]) {
  test("SSH 首个中断原因生效且不影响下一条命令 " + at, async () => {
    const { shell, writes, step } = mockShell();
    const c = new AbortController();
    const first = shell.runCommand("A", { timeoutMs: 1000, signal: c.signal });
    step(at);
    c.abort();
    step(1501);
    const result = await first;
    assert.equal(result.cancelled, at < 1000);
    assert.equal(result.timedOut, at > 1000);
    assert.equal(writes.filter(w => w === "\x03").length, 1);
    step(3800);
    const second = shell.runCommand("B", { timeoutMs: 8000 });
    step(4100);
    assert.ok(shell.command);
    step(5301);
    assert.equal((await second).reason, "completed");
  });
}

test("SSH 区分启动失败、掉线和已取消请求", async () => {
  const { shell, stream } = mockShell();
  assert.equal((await shell.runCommand("never", { signal: AbortSignal.abort() })).reason, "cancelled");
  const write = stream.write;
  stream.write = () => { throw new Error("closed"); };
  assert.equal((await shell.runCommand("A")).reason, "start-failed");
  stream.write = write;
  const second = shell.runCommand("B");
  stream.emit("close");
  assert.equal((await second).reason, "disconnected");
});

test("非交互式 SSH 在等待通道时取消，不再写入命令", async () => {
  const c = new AbortController();
  const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close() { this.emit("close"); }, signal() {},
    end() { assert.fail("unexpected command"); } });
  let start;
  const pending = runExec({ exec(_, ready) { start = ready; } }, "test", { signal: c.signal });
  c.abort();
  assert.equal((await pending).reason, "cancelled");
  start(null, stream);
});

test("模型限制覆盖指定供应商、父会话、默认模型及切换", async () => {
  const state = {};
  const manager = new PiWorkerManager({
    configStore: { load: () => state, update: fn => fn(state) },
    getParentModel: file => file === "parent" ? { provider: "p", id: "one" } : null,
    getPiModels: () => [{ provider: "p", id: "one" }, { provider: "p", id: "two" }, { provider: "q", id: "three" }],
  });
  manager.configure({ enabled: true, allowedProviders: ["p"], provider: "p", modelId: "two", allowParentModel: false });
  assert.deepEqual(manager.permittedModels("parent").map(m => m.id), ["two"]);
  assert.throws(() => manager._resolveTargetModel({ model: "p/one", parentSessionFile: "parent" }), /受限/);
  assert.throws(() => manager._resolveTargetModel({ provider: "q", modelId: "three" }), /受限/);
  assert.throws(() => manager._resolveTargetModel({ parentSessionFile: "gone" }), /受限/);
  manager.configure({ lockModel: true, allowParentModel: true });
  assert.equal(manager._resolveTargetModel().id, "two");
  assert.throws(() => manager._resolveTargetModel({ model: "one" }), /受限/);
  assert.throws(() => manager.configure({ allowedProviders: ["q"] }), /锁定/);
  manager.workers.set("id", { id: "id", status: "running" });
  await assert.rejects(manager.control("id", { action: "switch-model", model: "p/one" }), /可用模型/);
});

test("审查模型批量判断，不能覆盖高危限制，日志不写命令和用户数据", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reviewer = new ToolReviewer();
  let calls = 0;
  reviewer.configure({ directory: dir, model: () => "fixture/one", generate: async ({ prompt }) => {
    calls++;
    assert.doesNotMatch(prompt, /fixture-secret|private\.log/);
    return { ok: true, text: JSON.stringify(["match", "conflict"]) };
  } });
  const [high, conflict] = await Promise.all(["danger", "write"].map(level =>
    reviewer.review({ tool: "SSH", classification: { level }, command: "rm private.log", intent: "password=fixture-secret" })));
  assert.equal(calls, 1);
  assert.ok(high.ask && conflict.ask);
  assert.match(conflict.reason, /冲突/);
  reviewer.record(high, "rejected");
  const after = new ToolReviewer();
  after.configure({ directory: dir });
  assert.equal(after.history[0].decision, "rejected");
  assert.doesNotMatch(JSON.stringify(after.history), /private\.log|fixture-secret/);
  assert.ok((await reviewer.review({ tool: "SSH", classification: { level: "write" } })).ask);
  assert.equal(assess({ tool: "SSH", command: "ls -l", intent: "检查目录" }).risk, "low");
  assert.ok(assess({ tool: "SSH", command: "systemctl restart other", intent: "重启 nginx" }).ask);
  await assert.rejects(after.authorizeSsh("fixture", "rm -rf /"), /确认/);
});

test("数据库在允许修改模式下仍确认目标不符的写操作，并在批准后复核只读保护", async () => {
  let mode = "full", approvals = 0, writes = 0;
  const agent = createDatabaseAgentService({
    loadSources: () => ({ local: { id: "local", name: "fixture", type: "sqlite" } }),
    loadPermissions: () => ({ defaultMode: mode }),
    describe() {}, query() {},
    write() { writes++; return { affectedRows: 1 }; },
    requestApproval() { approvals++; mode = "readonly"; return { approved: true }; },
  });
  const action = { action: "execute", source: "fixture", sql: "UPDATE items SET flag = 1 WHERE id=7", userGoal: "只查询当前数据" };
  await assert.rejects(agent.execute(action), /权限已更改/);
  assert.equal(approvals, 1);
  assert.equal(writes, 0);
});

test("ACP 本机会话恢复专属权限，复制的历史不继承授权", async () => {
  const data = {};
  const client = new AntigravityAcpAdapter({ permissionMode: "default", permissionStore: { load: () => data, update: fn => fn(data) } });
  client.sessionFile = "session.jsonl";
  client.sessionId = "original";
  client.acpState = { currentMode: "default" };
  client._applyConfigOption = async (_, mode) => { client.acpState.currentMode = mode; };
  await client._savePermission("plan", "default");
  await client._restorePermission();
  assert.equal(client.acpState.currentMode, "plan");
  client.sessionFile = "copy.jsonl";
  await client._restorePermission();
  assert.equal(client.acpState.currentMode, "default");
  client.sessionFile = "session.jsonl";
  client._applyConfigOption = async () => {};
  await assert.rejects(client._restorePermission(), /权限未恢复/);
});

test("安装目录保护识别根目录、子目录和联接，排除同名前缀", () => {
  const root = path.resolve("application");
  const exe = path.join(root, "app.exe");
  assert.ok(isInstallationProject(root, exe));
  assert.ok(isInstallationProject(path.join(root, "bin"), exe));
  assert.ok(!isInstallationProject(root + "-data", exe));
  assert.ok(isInstallationProject(path.resolve("alias"), exe, p => p === root ? root : path.join(root, "real")));
});

test("SSH 已收到退出信号后的取消不能更改结果", async () => {
  const ac = new AbortController();
  const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), end() {}, signal: () => assert.fail("late interrupt") });
  const pending = runExec({ exec(_, cb) { cb(null, stream); } }, "test", { signal: ac.signal });
  stream.emit("exit", 0);
  ac.abort();
  stream.emit("close");
  assert.equal((await pending).reason, "completed");
});

test("辅助审查等待时取消，不出现迟到的审批或运行命令", async t => {
  const { DesktopTools } = require("../src/main/desktop-tools");
  const { reviewer } = require("../src/main/tool-review");
  let calls = 0;
  reviewer.configure({ model: () => "fixture/model", generate: async () => ({ ok: true, text: '["match"]' }) });
  t.after(() => reviewer.configure({}));
  const bridge = new DesktopTools({ services: { ssh: { executeReference: () => { calls++; } } },
    session: () => ({ cwd: "project", sessionFile: "test", backend: "codex", mode: "workspace-write", running: true, busy: true }) });
  bridge.emitUi = () => { calls++; };
  const pending = bridge.callTool("ssh_exec", { connection: "mock", command: "systemctl restart mock" });
  bridge.cancelQuestions();
  assert.equal((await pending).isError, true);
  assert.equal(calls, 0);
  await bridge.shutdown();
});
