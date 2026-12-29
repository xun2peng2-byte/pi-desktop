"use strict";

// git 模式自更新（src/main/updater.pullAndUpdate）：
//  - 落后远端 → 直接快进
//  - 本地有远端没有的提交（分叉）→ 退化为一次合并提交（PyCharm 拉取行为），不再直接报错
//  - 合并冲突 → 中止合并、清理工作区并带回明确错误

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const updater = require("../src/main/updater");

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} 失败：${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function write(dir, file, text) {
  fs.writeFileSync(path.join(dir, file), text);
}

// Windows 检出会把换行改成 CRLF（core.autocrlf），比较前统一
function read(dir, file) {
  return fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
}

/** 本地工作仓库 work 跟踪 bare remote 的 main */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-updater-git-"));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "config", "user.name", "tester");
  git(work, "config", "user.email", "tester@example.com");
  git(work, "remote", "add", "origin", remote);
  write(work, "a.txt", "base\n");
  write(work, "b.txt", "base\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  // 另一个检出，用来造出“只有远端有”的提交
  git(root, "clone", "-q", remote, other);
  git(other, "config", "user.name", "tester");
  git(other, "config", "user.email", "tester@example.com");
  return { root, remote, work, other };
}

function remoteCommit(f, file, text) {
  write(f.other, file, text);
  git(f.other, "commit", "-qam", `remote ${file}`);
  git(f.other, "push", "-q", "origin", "main");
}

function localCommit(f, file, text) {
  write(f.work, file, text);
  git(f.work, "commit", "-qam", `local ${file}`);
}

test("落后远端时快进更新", async () => {
  const f = makeFixture();
  remoteCommit(f, "a.txt", "base\nremote\n");

  const result = await updater.pullAndUpdate(f.work);

  assert.equal(result.ok, true, result.error);
  assert.match(result.steps.join("；"), /已拉取最新代码/);
  assert.equal(read(f.work, "a.txt"), "base\nremote\n");
  assert.equal(git(f.work, "rev-parse", "HEAD"), git(f.work, "rev-parse", "origin/main"));
});

test("本地有提交（分叉）时合并远端，而不是拒绝更新", async () => {
  const f = makeFixture();
  localCommit(f, "b.txt", "base\nlocal\n");
  remoteCommit(f, "a.txt", "base\nremote\n");

  const result = await updater.pullAndUpdate(f.work);

  assert.equal(result.ok, true, result.error);
  assert.match(result.steps.join("；"), /已合并远端更新/);
  assert.equal(read(f.work, "a.txt"), "base\nremote\n");
  assert.equal(read(f.work, "b.txt"), "base\nlocal\n");
  assert.equal(git(f.work, "log", "--merges", "--oneline").split("\n").length, 1, "应生成一个合并提交");
  assert.equal(git(f.work, "status", "--porcelain"), "");
});

test("合并冲突时中止合并、保持工作区干净并报错", async () => {
  const f = makeFixture();
  localCommit(f, "a.txt", "base\nlocal\n");
  remoteCommit(f, "a.txt", "base\nremote\n");

  const result = await updater.pullAndUpdate(f.work);

  assert.equal(result.ok, false);
  assert.match(result.error, /冲突/);
  assert.equal(git(f.work, "status", "--porcelain"), "", "冲突后不应留下半合并状态");
  assert.equal(read(f.work, "a.txt"), "base\nlocal\n", "本地改动应保留");
});
