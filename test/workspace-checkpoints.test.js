"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const git = require("../src/main/git");
const { WorkspaceCheckpoints } = require("../src/main/workspace-checkpoints");

async function command(root, args) {
  const result = await git.runGit(args, root);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return result.stdout;
}

async function repository() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-"));
  await command(root, ["init"]);
  await command(root, ["config", "user.name", "PI Test"]);
  await command(root, ["config", "user.email", "pi-test@example.com"]);
  await command(root, ["config", "core.autocrlf", "false"]);
  await fs.promises.writeFile(path.join(root, "app.txt"), "base\n");
  await fs.promises.writeFile(path.join(root, "other.txt"), "other\n");
  await command(root, ["add", "."]);
  await command(root, ["commit", "-m", "initial"]);
  return root;
}

test("workspace checkpoints restore worktree without changing the real index", async (t) => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-data-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const sessionFile = path.join(root, "session.jsonl");
  const firstMessage = { role: "user", content: "first", timestamp: 1000, __historyEntryId: "u1" };
  const secondMessage = { role: "user", content: "second", timestamp: 2000, __historyEntryId: "u2" };

  const first = await checkpoints.beginTurn({ sessionFile, cwd: root, message: firstMessage });
  await fs.promises.writeFile(path.join(root, "app.txt"), "agent one\n");
  await fs.promises.writeFile(path.join(root, "added.txt"), "added\n");
  await checkpoints.finishTurn(first, () => sessionFile);

  const second = await checkpoints.beginTurn({ sessionFile, cwd: root, message: secondMessage });
  await fs.promises.writeFile(path.join(root, "app.txt"), "agent two\n");
  await checkpoints.finishTurn(second, () => sessionFile);

  await fs.promises.writeFile(path.join(root, "other.txt"), "staged change\n");
  await command(root, ["add", "other.txt"]);
  const stagedBefore = await command(root, ["diff", "--cached", "--", "other.txt"]);

  const preview = await checkpoints.preview({ sessionFile, message: firstMessage });
  assert.equal(preview.available, true);
  assert.equal(preview.conflictCount, 0);
  assert.deepEqual(new Set(preview.files), new Set(["added.txt", "app.txt"]));

  const token = await checkpoints.restoreBeforeMessage({ sessionFile, message: firstMessage });
  assert.equal(await fs.promises.readFile(path.join(root, "app.txt"), "utf8"), "base\n");
  assert.equal(fs.existsSync(path.join(root, "added.txt")), false);
  assert.equal(await command(root, ["diff", "--cached", "--", "other.txt"]), stagedBefore);

  await checkpoints.undoRestore(token);
  assert.equal(await fs.promises.readFile(path.join(root, "app.txt"), "utf8"), "agent two\n");
  assert.equal(await fs.promises.readFile(path.join(root, "added.txt"), "utf8"), "added\n");
  assert.equal(await command(root, ["diff", "--cached", "--", "other.txt"]), stagedBefore);
});

test("workspace checkpoints refuse to overwrite later edits", async (t) => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-data-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const sessionFile = path.join(root, "session.jsonl");
  const message = { role: "user", content: "change app", timestamp: 3000 };

  const turn = await checkpoints.beginTurn({ sessionFile, cwd: root, message });
  await fs.promises.writeFile(path.join(root, "app.txt"), "agent\n");
  await checkpoints.finishTurn(turn, () => sessionFile);
  await fs.promises.writeFile(path.join(root, "app.txt"), "manual\n");

  const preview = await checkpoints.preview({ sessionFile, message });
  assert.equal(preview.available, true);
  assert.equal(preview.conflictCount, 1);
  await assert.rejects(checkpoints.restoreTurn({ sessionFile, message }), /又被修改/);
  await assert.rejects(
    checkpoints.restoreBeforeMessage({ sessionFile, message }),
    /又被修改/
  );
  assert.equal(await fs.promises.readFile(path.join(root, "app.txt"), "utf8"), "manual\n");
});

test("workspace checkpoints detect manual edits made between agent turns", async (t) => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-data-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const sessionFile = path.join(root, "session.jsonl");
  const firstMessage = { role: "user", content: "first", timestamp: 4000 };

  const first = await checkpoints.beginTurn({ sessionFile, cwd: root, message: firstMessage });
  await fs.promises.writeFile(path.join(root, "app.txt"), "agent one\n");
  await checkpoints.finishTurn(first, () => sessionFile);

  await fs.promises.writeFile(path.join(root, "app.txt"), "manual between turns\n");
  const second = await checkpoints.beginTurn({ sessionFile, cwd: root, message: { role: "user", content: "second", timestamp: 5000 } });
  await fs.promises.writeFile(path.join(root, "other.txt"), "agent two\n");
  await checkpoints.finishTurn(second, () => sessionFile);

  const preview = await checkpoints.preview({ sessionFile, message: firstMessage });
  assert.equal(preview.available, true);
  assert.deepEqual(preview.conflicts, ["app.txt"]);
  await assert.rejects(checkpoints.restoreBeforeMessage({ sessionFile, message: firstMessage }), /又被修改/);
  assert.equal(await fs.promises.readFile(path.join(root, "app.txt"), "utf8"), "manual between turns\n");
});

test("workspace checkpoints support repositories without HEAD", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-empty-"));
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-data-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  await command(root, ["init"]);
  await command(root, ["config", "core.autocrlf", "false"]);
  await fs.promises.writeFile(path.join(root, "draft.txt"), "before\n");
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const message = { role: "user", content: "edit draft", timestamp: 6000 };

  const turn = await checkpoints.beginTurn({ sessionFile: "empty-session", cwd: root, message });
  await fs.promises.writeFile(path.join(root, "draft.txt"), "after\n");
  await checkpoints.finishTurn(turn, () => "empty-session");
  await checkpoints.restoreBeforeMessage({ sessionFile: "empty-session", message });

  assert.equal(await fs.promises.readFile(path.join(root, "draft.txt"), "utf8"), "before\n");
});

test("workspace checkpoints restore only the selected turn", async (t) => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-checkpoint-data-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const sessionFile = path.join(root, "session.jsonl");
  const firstMessage = { role: "user", content: "first", timestamp: 7000, __historyEntryId: "turn-1" };

  const first = await checkpoints.beginTurn({ sessionFile, cwd: root, message: firstMessage });
  await fs.promises.writeFile(path.join(root, "app.txt"), "first turn\n");
  await fs.promises.writeFile(path.join(root, "added.txt"), "new\n");
  await checkpoints.finishTurn(first, () => sessionFile);

  const second = await checkpoints.beginTurn({ sessionFile, cwd: root, message: { role: "user", content: "second", timestamp: 8000 } });
  await fs.promises.writeFile(path.join(root, "other.txt"), "second turn\n");
  await checkpoints.finishTurn(second, () => sessionFile);

  const result = await checkpoints.restoreTurn({ sessionFile, message: firstMessage });
  assert.equal(result.count, 2);
  assert.equal(await fs.promises.readFile(path.join(root, "app.txt"), "utf8"), "base\n");
  assert.equal(fs.existsSync(path.join(root, "added.txt")), false);
  assert.equal(await fs.promises.readFile(path.join(root, "other.txt"), "utf8"), "second turn\n");
  assert.equal((await checkpoints.restoreTurn({ sessionFile, message: firstMessage })).alreadyRestored, true);
});
test("超大变更跳过整个快照，未跟踪和修改过的文件均不写入 Git 对象库", async t => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "checkpoint-size-"));
  t.after(() => fs.promises.rm(root, { recursive:true, force:true }));
  t.after(() => fs.promises.rm(dataDir, { recursive:true, force:true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const before = await command(root, ["count-objects", "-v"]);
  for (const file of ["large.bin", "app.txt"]) {
    const target = path.join(root, file);
    fs.writeFileSync(target, "");
    fs.truncateSync(target, 300 * 1024 * 1024);
    assert.equal(await checkpoints.beginTurn({ cwd:root, sessionFile:"one", message:"one" }), null);
    assert.equal(await command(root, ["count-objects", "-v"]), before);
    fs.unlinkSync(target);
  }
});

test("删除会话释放独占引用，共享的分支检查点仍然可用", async t => {
  const root = await repository();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "checkpoint-refs-"));
  t.after(() => fs.promises.rm(root, { recursive:true, force:true }));
  t.after(() => fs.promises.rm(dataDir, { recursive:true, force:true }));
  const checkpoints = new WorkspaceCheckpoints({ dataDir, fs, path, git });
  const start = () => checkpoints.beginTurn({ cwd:root, sessionFile:"one", message:"one" });
  const refs = async () => (await command(root, ["for-each-ref", "--format=%(refname)", "refs/pi-desktop/checkpoints"])).split("\n").filter(Boolean);
  await checkpoints.finishTurn(await start());
  await checkpoints.forkSession({ sourceFile:"one", targetFile:"two" });
  await checkpoints.finishTurn(await start());
  assert.equal((await refs()).length, 4);
  await checkpoints.deleteSession("one");
  assert.equal((await refs()).length, 2);
  await checkpoints.deleteSession("two");
  assert.equal((await refs()).length, 0);
});
