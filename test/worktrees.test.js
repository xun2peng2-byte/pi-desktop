"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const git = require("../src/main/git");
const { WorktreeStore, createWorktreeService, defaultName, registerWorktreeIpc, slugify } = require("../src/main/worktrees");

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 临时仓库：<tmp>/repo（含 src 子目录、一次提交），返回仓库根与服务。 */
function setup(t, options = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktrees-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "core.autocrlf", "false");
  sh(root, "config", "user.name", "Test");
  sh(root, "config", "user.email", "test@example.com");
  sh(root, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, "README.md"), "# demo\n");
  fs.writeFileSync(path.join(root, "src", "app.js"), "console.log(1);\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "init");
  const store = new WorktreeStore({ file: path.join(base, "data", "worktrees.json") });
  const changes = [];
  const trusted = [];
  const service = createWorktreeService({
    git,
    store,
    now: () => new Date(2026, 9, 4, 15, 30).getTime(),
    isCwdBusy: options.isCwdBusy || (() => false),
    releaseCwd: options.releaseCwd || (() => ({ ok: true })),
    copyTrust: async (from, to) => trusted.push([from, to]),
    onChange: (change) => changes.push(change),
  });
  return { base, root, store, service, changes, trusted };
}

test("worktree names are slugged and default to a dated task name", () => {
  assert.equal(slugify("  Fix Login Bug!  "), "fix-login-bug");
  assert.equal(slugify("中文/名字"), "");
  assert.equal(defaultName(new Date(2026, 9, 4, 9, 5).getTime()), "task-1004-0905");
});

test("creating a worktree opens an isolated branch beside the repo and keeps the project subdirectory", async (t) => {
  const { base, root, store, service, changes, trusted } = setup(t);
  fs.writeFileSync(path.join(root, "dirty.txt"), "x");
  const info = await service.inspect(path.join(root, "src"));
  assert.equal(info.root, root);
  assert.equal(info.branch, "main");
  assert.equal(info.dirty, 1);
  assert.equal(info.suggestedName, "task-1004-1530");
  fs.rmSync(path.join(root, "dirty.txt"));

  const record = await service.create({ project: path.join(root, "src"), name: "Fix Login" });
  assert.equal(record.branch, "pi/fix-login");
  assert.equal(record.dir, path.join(base, "repo.worktrees", "fix-login"));
  assert.equal(record.cwd, path.join(record.dir, "src"), "项目是仓库子目录时，会话开在工作树里对应的子目录");
  assert.equal(record.base, "main");
  assert.equal(sh(record.dir, "rev-parse", "--abbrev-ref", "HEAD"), "pi/fix-login");
  assert.equal(fs.readFileSync(path.join(record.cwd, "app.js"), "utf8"), "console.log(1);\n");
  assert.equal(sh(root, "status", "--porcelain"), "", "工作树不在仓库里，主工作区保持干净");
  assert.deepEqual(store.get(record.cwd).branch, "pi/fix-login");
  assert.deepEqual(trusted, [[path.join(root, "src"), record.cwd]]);
  assert.deepEqual(changes, [{ action: "create", cwd: record.cwd }]);

  await assert.rejects(service.create({ project: root, name: "fix-login" }), /已存在/);
  await assert.rejects(service.create({ project: root, name: "!!!" }), /名字只能包含/);
  const second = await service.create({ project: root });
  assert.equal(second.name, "task-1004-1530");
  assert.equal(second.cwd, second.dir);
  assert.equal((await service.inspect(root)).suggestedName, "task-1004-1530-2", "名字被占用时自动加序号");
});

test("worktree creation refuses folders that are not repositories or have no commits", async (t) => {
  const { base, service } = setup(t);
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  await assert.rejects(service.inspect(plain), /不是 Git 仓库/);
  const empty = path.join(base, "empty");
  fs.mkdirSync(empty);
  sh(empty, "init", "-q");
  await assert.rejects(service.inspect(empty), /还没有任何提交/);
});

test("worktree status counts committed and uncommitted changes since the fork point", async (t) => {
  const { root, service } = setup(t);
  const record = await service.create({ project: root, name: "stats" });
  let status = await service.status(record.cwd);
  assert.deepEqual([status.files, status.additions, status.deletions, status.commits, status.target], [0, 0, 0, 0, "main"]);

  fs.writeFileSync(path.join(record.dir, "src", "app.js"), "console.log(2);\nconsole.log(3);\n");
  sh(record.dir, "commit", "-q", "-am", "edit app");
  fs.writeFileSync(path.join(record.dir, "README.md"), "# demo\nmore\n");
  fs.writeFileSync(path.join(record.dir, "new.txt"), "new\n");
  status = await service.status(record.cwd);
  assert.equal(status.files, 3);
  assert.equal(status.additions, 4, "新建未跟踪的文件也计入增加的行数");
  assert.equal(status.deletions, 1);
  assert.equal(status.commits, 1);
  assert.equal(status.uncommitted, 2);
  assert.equal(await service.status("/nope"), null);
});

test("merging commits the worktree changes, merges them into the main branch and cleans up", async (t) => {
  const { base, root, store, service, changes } = setup(t);
  const record = await service.create({ project: root, name: "feature" });
  fs.writeFileSync(path.join(record.dir, "feature.txt"), "done\n");

  await assert.rejects(service.remove({ cwd: record.cwd }), /未提交的改动/);
  const merged = await service.merge({ cwd: record.cwd, message: "加上功能" });
  assert.deepEqual(merged, { ok: true, merged: true, target: "main", committed: true });
  assert.equal(fs.readFileSync(path.join(root, "feature.txt"), "utf8"), "done\n");
  assert.match(sh(root, "log", "-1", "--format=%s"), /^合并工作树 pi\/feature：加上功能$/);
  assert.equal(sh(root, "log", "-1", "--format=%s", "pi/feature"), "加上功能");

  const removed = await service.remove({ cwd: record.cwd });
  assert.equal(removed.branchDeleted, true);
  assert.equal(fs.existsSync(record.dir), false);
  assert.equal(fs.existsSync(path.join(base, "repo.worktrees")), false, "最后一个工作树清理后删掉空目录");
  assert.equal(sh(root, "branch", "--list", "pi/feature"), "");
  assert.equal(store.get(record.cwd), null);
  assert.deepEqual(changes.map((change) => change.action), ["create", "merge", "remove"]);
});

test("merging with nothing new still allows cleanup; unmerged work needs discard", async (t) => {
  const { root, service } = setup(t);
  const empty = await service.create({ project: root, name: "empty" });
  assert.deepEqual(await service.merge({ cwd: empty.cwd }), { ok: true, merged: false, nothing: true, target: "main", committed: false });
  assert.equal((await service.remove({ cwd: empty.cwd })).ok, true);

  const work = await service.create({ project: root, name: "work" });
  fs.writeFileSync(path.join(work.dir, "a.txt"), "a\n");
  sh(work.dir, "add", "-A");
  sh(work.dir, "commit", "-q", "-m", "a");
  await assert.rejects(service.remove({ cwd: work.cwd }), /还没有合并到 main/);
  const discarded = await service.remove({ cwd: work.cwd, discard: true });
  assert.equal(discarded.branchDeleted, true);
  assert.equal(sh(root, "branch", "--list", "pi/work"), "");
  assert.equal(fs.existsSync(path.join(root, "a.txt")), false, "丢弃不会把改动带进主工作区");
});

test("merge conflicts stop in the merging state for the Git panel and keep the worktree", async (t) => {
  const { root, service } = setup(t);
  const record = await service.create({ project: root, name: "clash" });
  fs.writeFileSync(path.join(record.dir, "README.md"), "# from worktree\n");
  fs.writeFileSync(path.join(root, "README.md"), "# from main\n");
  sh(root, "commit", "-q", "-am", "main edit");

  const result = await service.merge({ cwd: record.cwd });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(result.project, root);
  assert.match(sh(root, "status", "--porcelain"), /^UU README\.md/m);
  assert.equal(fs.existsSync(record.dir), true);
  await assert.rejects(service.merge({ cwd: record.cwd }), /未完成的合并/);

  // 用户在 Git 面板里解决冲突并提交后，再点「合并」：没有新的改动，直接清理
  fs.writeFileSync(path.join(root, "README.md"), "# resolved\n");
  sh(root, "add", "README.md");
  sh(root, "-c", "core.editor=true", "commit", "-q", "--no-edit");
  assert.equal((await service.merge({ cwd: record.cwd })).nothing, true);
  assert.equal((await service.remove({ cwd: record.cwd })).ok, true);
});

test("worktree operations refuse while a session there is running or still shown", async (t) => {
  let busy = true;
  let release = { ok: false, active: true };
  const { root, service } = setup(t, { isCwdBusy: () => busy, releaseCwd: () => release });
  const record = await service.create({ project: root, name: "live" });
  await assert.rejects(service.merge({ cwd: record.cwd }), /正在运行/);
  await assert.rejects(service.remove({ cwd: record.cwd, discard: true }), /正在运行/);
  busy = false;
  await assert.rejects(service.remove({ cwd: record.cwd, discard: true }), /先切换到其他会话/);
  release = { ok: true };
  assert.equal((await service.remove({ cwd: record.cwd, discard: true })).ok, true);
  await assert.rejects(service.merge({ cwd: record.cwd }), /不是由应用创建的工作树/);
});

test("a worktree whose folder was deleted can still be cleaned up", async (t) => {
  const { root, service } = setup(t);
  const record = await service.create({ project: root, name: "gone" });
  fs.rmSync(record.dir, { recursive: true, force: true });
  assert.equal((await service.status(record.cwd)).missing, true);
  await assert.rejects(service.merge({ cwd: record.cwd }), /只能清理/);
  assert.equal((await service.remove({ cwd: record.cwd, discard: true })).ok, true);
  assert.equal(sh(root, "worktree", "list").split("\n").length, 1);
});

test("worktree IPC wraps the service and the registry survives a restart", async (t) => {
  const { base, root, service, store } = setup(t);
  const handlers = new Map();
  registerWorktreeIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, service, store });
  const call = (name, payload) => handlers.get(name)({}, payload);
  assert.equal((await call("worktrees:inspect", { project: root })).info.branch, "main");
  const created = await call("worktrees:create", { project: root, name: "ipc" });
  assert.equal(created.ok, true);
  assert.deepEqual((await call("worktrees:list")).items.map((item) => item.name), ["ipc"]);
  assert.equal((await call("worktrees:status", { cwd: created.worktree.cwd })).status.branch, "pi/ipc");
  assert.equal((await call("worktrees:create", { project: path.join(base, "nowhere") })).ok, false);
  assert.deepEqual(new WorktreeStore({ file: path.join(base, "data", "worktrees.json") }).list().map((item) => item.cwd), [created.worktree.cwd]);
  const removed = await call("worktrees:remove", { cwd: created.worktree.cwd, discard: true });
  assert.equal(removed.ok, true);
});
