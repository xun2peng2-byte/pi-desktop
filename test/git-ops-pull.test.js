"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const { pull } = require("../src/main/git-ops");

function commit(cwd, file, content, subject) {
  fs.writeFileSync(path.join(cwd, file), content);
  execFileSync("git", ["add", file], { cwd });
  execFileSync("git", ["commit", "-m", subject], { cwd });
}

// 复现「fatal: Need to specify how to reconcile divergent branches」场景：
// 本地与远端分叉且未配置 pull.rebase 时，pull 必须像 PyCharm 一样默认 merge 成功。
test("pull merges divergent branches without pull.rebase config (git>=2.27)", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-git-pull-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const identity = (repo) => {
    git(repo, "config", "user.name", "PI Test");
    git(repo, "config", "user.email", "test@example.invalid");
  };

  const origin = path.join(base, "origin.git");
  fs.mkdirSync(origin);
  git(origin, "init", "--bare", "-b", "main");

  const seed = path.join(base, "seed");
  git(base, "init", "-b", "main", seed);
  identity(seed);
  commit(seed, "a.txt", "base\n", "base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-u", "origin", "main");

  const repoA = path.join(base, "a");
  const repoB = path.join(base, "b");
  git(base, "clone", origin, repoA);
  git(base, "clone", origin, repoB);
  identity(repoA);
  identity(repoB);

  commit(repoA, "a.txt", "from A\n", "change A");
  git(repoA, "push");
  commit(repoB, "b.txt", "from B\n", "change B"); // 与远端分叉，复现用户报错

  const r = await pull(repoB);
  assert.equal(r.ok, true, JSON.stringify(r));
  const log = execFileSync("git", ["log", "--format=%s"], { cwd: repoB, encoding: "utf8" });
  assert.match(log, /change A/);
  assert.match(log, /change B/);
});
