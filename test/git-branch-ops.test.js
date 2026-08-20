"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const gitQuery = require("../src/main/git");
const { updateBranch, pushBranch } = require("../src/main/git-ops");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd, text, message) {
  fs.writeFileSync(path.join(cwd, "file.txt"), `${text}\n`);
  git(cwd, "add", "file.txt");
  git(cwd, "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-git-branches-"));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(work);
  git(root, "init", "--bare", remote);
  git(work, "init");
  git(work, "config", "user.name", "PI Desktop Test");
  git(work, "config", "user.email", "test@example.invalid");
  commit(work, "initial", "initial");
  git(work, "branch", "-M", "main");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-u", "origin", "main");
  return { root, remote, work };
}

function cloneBranch(root, remote, branch) {
  const peer = path.join(root, `peer-${branch.replaceAll("/", "-")}`);
  git(root, "clone", "--branch", branch, remote, peer);
  git(peer, "config", "user.name", "PI Desktop Test Peer");
  git(peer, "config", "user.email", "peer@example.invalid");
  return peer;
}

test("update and push a non-current branch through its custom upstream refspec", async (t) => {
  const { root, remote, work } = setup(t);
  git(work, "remote", "rename", "origin", "team");
  git(work, "checkout", "-b", "feature");
  commit(work, "feature-1", "feature");
  git(work, "push", "-u", "team", "feature:review/feature");
  git(work, "checkout", "main");

  const peer = cloneBranch(root, remote, "review/feature");
  const remoteHash = commit(peer, "feature-2", "remote update");
  git(peer, "push");

  assert.equal((await updateBranch(work, "feature")).ok, true);
  assert.equal(git(work, "branch", "--show-current"), "main");
  assert.equal(git(work, "rev-parse", "feature"), remoteHash);
  assert.equal(git(work, "rev-parse", "team/review/feature"), remoteHash);

  const listed = await gitQuery.branches(work);
  const feature = listed.local.find((branch) => branch.name === "feature");
  assert.equal(feature.remote, "team");
  assert.equal(feature.remoteRef, "refs/heads/review/feature");

  git(work, "checkout", "feature");
  const localHash = commit(work, "feature-3", "local update");
  git(work, "checkout", "main");
  assert.equal((await pushBranch(work, "feature")).ok, true);
  assert.equal(git(work, "branch", "--show-current"), "main");
  assert.equal(git(work, "ls-remote", "team", "refs/heads/review/feature").split(/\s/)[0], localHash);
});

test("first push publishes a non-current branch and update reports invalid upstream states", async (t) => {
  const { work } = setup(t);
  git(work, "checkout", "-b", "draft");
  const draftHash = commit(work, "draft", "draft");
  git(work, "checkout", "main");

  assert.equal((await pushBranch(work, "draft")).ok, true);
  assert.equal(git(work, "branch", "--show-current"), "main");
  assert.equal(git(work, "rev-parse", "origin/draft"), draftHash);
  assert.equal(git(work, "for-each-ref", "--format=%(upstream:short)", "refs/heads/draft"), "origin/draft");

  git(work, "branch", "unpublished", "main");
  assert.equal((await updateBranch(work, "unpublished")).noUpstream, true);
  git(work, "branch", "nested/only", "main");
  const prefixCollision = await pushBranch(work, "nested");
  assert.equal(prefixCollision.ok, false);
  assert.match(prefixCollision.error, /本地分支不存在/);
  assert.equal(git(work, "ls-remote", "origin", "refs/heads/nested"), "");
  git(work, "branch", "local-tracking", "main");
  git(work, "config", "branch.local-tracking.remote", ".");
  git(work, "config", "branch.local-tracking.merge", "refs/heads/main");
  assert.equal((await updateBranch(work, "local-tracking")).localUpstream, true);
  assert.equal((await pushBranch(work, "local-tracking")).localUpstream, true);

  git(work, "checkout", "-b", "removed");
  commit(work, "removed", "removed");
  git(work, "push", "-u", "origin", "removed");
  git(work, "checkout", "main");
  git(work, "push", "origin", "--delete", "removed");
  assert.equal((await updateBranch(work, "removed")).upstreamGone, true);
});

test("non-current branch update rejects divergence atomically", async (t) => {
  const { root, remote, work } = setup(t);
  git(work, "checkout", "-b", "feature");
  commit(work, "feature", "feature");
  git(work, "push", "-u", "origin", "feature");
  git(work, "checkout", "main");
  const peer = cloneBranch(root, remote, "feature");
  commit(peer, "remote", "remote update");
  git(peer, "push");

  git(work, "checkout", "feature");
  commit(work, "local", "local update");
  git(work, "checkout", "main");
  const localBefore = git(work, "rev-parse", "feature");
  const trackingBefore = git(work, "rev-parse", "origin/feature");
  const result = await updateBranch(work, "feature");

  assert.equal(result.ok, false);
  assert.equal(result.nonFastForward, true);
  assert.equal(git(work, "branch", "--show-current"), "main");
  assert.equal(git(work, "rev-parse", "feature"), localBefore);
  assert.equal(git(work, "rev-parse", "origin/feature"), trackingBefore);
});

test("branch pushRemote overrides the fetch upstream remote", async (t) => {
  const { root, work } = setup(t);
  const publish = path.join(root, "publish.git");
  git(root, "init", "--bare", publish);
  git(work, "remote", "add", "publish", publish);
  git(work, "checkout", "-b", "feature");
  const originHash = commit(work, "origin", "origin feature");
  git(work, "push", "-u", "origin", "feature");
  const publishHash = commit(work, "publish", "publish feature");
  git(work, "config", "branch.feature.pushRemote", "publish");
  git(work, "checkout", "main");

  assert.equal((await pushBranch(work, "feature")).ok, true);
  assert.equal(git(work, "branch", "--show-current"), "main");
  assert.equal(git(work, "ls-remote", "origin", "refs/heads/feature").split(/\s/)[0], originHash);
  assert.equal(git(work, "ls-remote", "publish", "refs/heads/feature").split(/\s/)[0], publishHash);
});
