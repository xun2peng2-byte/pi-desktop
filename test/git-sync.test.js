"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { git, commit, repository } = require("./helpers/git-repository");
const ops = require("../src/main/git-ops");
const query = require("../src/main/git");

const options = { timeout: 60000 };

test("unrelated branch rebase config does not break default divergent pull", options, async (t) => {
  const { local, peer } = repository(t);
  git(local, "config", "branch.other.rebase", "true");
  commit(peer, "remote.txt", "remote\n");
  git(peer, "push");
  commit(local, "local.txt", "local\n");
  const result = await ops.pull(local);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ").length, 2);
});

test("resolved merge commits the whole index instead of illegal pathspec commit", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "file.txt", "remote\n");
  git(peer, "push");
  commit(local, "file.txt", "local\n");
  assert.equal((await ops.pull(local)).conflict, true);
  fs.writeFileSync(path.join(local, "file.txt"), "resolved\n");
  git(local, "add", "file.txt");
  const result = await ops.commit(local, { message: "resolve merge", files: ["file.txt"] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ").length, 2);
});

test("current branch push uses custom upstream name even with push.default=simple", options, async (t) => {
  const { local, remote } = repository(t);
  git(local, "remote", "rename", "origin", "team");
  git(local, "push", "-u", "team", "main:review/main");
  git(local, "config", "push.default", "simple");
  const head = commit(local, "file.txt", "updated\n");
  const result = await ops.push(local);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(remote, "rev-parse", "refs/heads/review/main"), head);
});

test("push rejection identifies the exact destination without changing local history", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "remote.txt", "remote\n");
  git(peer, "push");
  const before = commit(local, "local.txt", "local\n");
  const result = await ops.push(local);
  assert.equal(result.ok, false);
  assert.equal(result.nonFastForward, true);
  assert.deepEqual(result.target, { branch: "main", remote: "origin", remoteRef: "refs/heads/main" });
  assert.equal(git(local, "rev-parse", "HEAD"), before);
});

test("status separates add/add conflicts from staged files", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "new.txt", "remote\n");
  git(peer, "push");
  commit(local, "new.txt", "local\n");
  await ops.pull(local);
  const status = await query.workspaceChanges(local);
  assert.deepEqual(status.conflicts, [{ path: "new.txt", status: "AA" }]);
  assert.equal(status.operation, "merge");
  assert.equal(status.staged.length, 0);
  assert.equal(status.unstaged.length, 0);
});

test("explicit merge overrides ff-only while configured pull still respects it", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "remote.txt", "remote\n");
  git(peer, "push");
  commit(local, "local.txt", "local\n");
  git(local, "config", "pull.ff", "only");
  assert.equal((await ops.pull(local)).ok, false);
  assert.equal((await ops.pull(local, { strategy: "merge" })).ok, true);
  assert.equal(git(local, "config", "pull.ff"), "only");
});

test("autostash restoration conflicts are reported even when git pull exits successfully", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "file.txt", "remote\n");
  git(peer, "push");
  fs.writeFileSync(path.join(local, "file.txt"), "dirty\n");
  fs.writeFileSync(path.join(local, "untracked.txt"), "keep me\n");
  const result = await ops.pull(local, { strategy: "merge", autostash: true });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal((await query.status(local)).operation, null);
  assert.match(git(local, "stash", "list"), /autostash/);
  assert.equal(fs.readFileSync(path.join(local, "untracked.txt"), "utf8"), "keep me\n");
});

test("retry updates push destination rather than a different fetch upstream", options, async (t) => {
  const { root, local, peer } = repository(t);
  const publish = path.join(root, "publish.git");
  git(root, "init", "--bare", publish);
  git(local, "remote", "add", "publish", publish);
  git(local, "push", "publish", "main");
  git(local, "config", "branch.main.pushRemote", "publish");
  commit(peer, "publish.txt", "publish\n");
  git(peer, "push", publish, "main");
  commit(local, "local.txt", "local\n");
  const rejected = await ops.push(local);
  assert.equal(rejected.nonFastForward, true);
  assert.equal(rejected.target.remote, "publish");
  assert.equal((await ops.pull(local, { strategy: "merge", target: rejected.target })).ok, true);
  assert.equal((await ops.push(local, { target: rejected.target })).ok, true);
  assert.equal(git(publish, "rev-parse", "main"), git(local, "rev-parse", "HEAD"));
  assert.equal(git(local, "config", "branch.main.remote"), "origin");
});

test("message-only amend preserves unrelated staged content", options, async (t) => {
  const { local } = repository(t);
  fs.writeFileSync(path.join(local, "unrelated.txt"), "keep staged\n");
  git(local, "add", "unrelated.txt");
  assert.equal((await ops.commit(local, { message: "new message", files: [], amend: true })).ok, true);
  assert.equal(git(local, "diff", "--cached", "--name-only"), "unrelated.txt");
});

test("Git output keeps UTF-8 characters intact across pipe chunks", options, async (t) => {
  const { local } = repository(t);
  const content = "合并冲突\n".repeat(16000);
  commit(local, "unicode.txt", content);
  const r = await query.runGit(["show", "HEAD:unicode.txt"], local);
  assert.equal(r.stdout, content);
  assert.equal(r.truncated, false);
});

test("commit hook failures retain both output streams and never bypass the hook", options, async (t) => {
  const { local } = repository(t);
  const before = git(local, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(local, ".git/hooks/pre-commit"), "#!/bin/sh\nprintf 'check output\\n'\nprintf 'check failed\\n' >&2\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(local, "file.txt"), "edit\n");
  const result = await ops.commit(local, { message: "must fail", files: ["file.txt"] });
  assert.equal(result.ok, false);
  assert.match(result.detail, /check output/);
  assert.match(result.detail, /check failed/);
  assert.equal(git(local, "rev-parse", "HEAD"), before);
});
