"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { git, commit, repository } = require("./helpers/git-repository");
const conflicts = require("../src/main/git-conflicts");
const ops = require("../src/main/git-ops");
const query = require("../src/main/git");
const options = { timeout: 60000 };

async function diverge(t, strategy = "merge") {
  const repos = repository(t);
  commit(repos.peer, "file.txt", "remote\n");
  git(repos.peer, "push");
  const before = commit(repos.local, "file.txt", "local\n");
  const result = await ops.pull(repos.local, { strategy });
  assert.equal(result.conflict, true, JSON.stringify(result));
  return { ...repos, before };
}

test("three-way merge preserves versions, saves a result and finishes with two parents", options, async (t) => {
  const { local, before } = await diverge(t);
  const data = await conflicts.read(local, { file: "file.txt" });
  assert.equal(data.base.content, "base\n");
  assert.equal(data.ours.content, "local\n");
  assert.equal(data.theirs.content, "remote\n");
  assert.equal(data.editable, true);
  assert.match(data.result, /<<<<<<< HEAD/);
  assert.equal((await ops.commit(local, { message: "unsafe", files: ["file.txt"] })).conflict, true);
  await conflicts.resolve(local, { ...data, choice: "edited", content: "local and remote\n" });
  assert.equal((await query.status(local)).conflicts.length, 0);
  assert.equal((await conflicts.finish(local, { operation: "merge" })).ok, true);
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ")[0], before);
  assert.equal((await query.status(local)).operation, null);
  assert.equal(fs.readFileSync(path.join(local, "file.txt"), "utf8"), "local and remote\n");
});

test("stale editor and unresolved marker saves fail without overwriting user edits", options, async (t) => {
  const { local } = await diverge(t);
  const data = await conflicts.read(local, { file: "file.txt" });
  await assert.rejects(conflicts.resolve(local, { ...data, choice: "edited", content: data.result }), /冲突标记/);
  fs.writeFileSync(path.join(local, "file.txt"), "outside editor\n");
  await assert.rejects(conflicts.resolve(local, { ...data, choice: "ours" }), /状态已变化/);
  assert.equal(fs.readFileSync(path.join(local, "file.txt"), "utf8"), "outside editor\n");
  const updated = await conflicts.read(local, { file: "file.txt" });
  await conflicts.resolve(local, { ...updated, choice: "working" });
  assert.equal((await query.status(local)).conflicts.length, 0);
  await assert.rejects(conflicts.read(local, { file: "../outside" }), /仓库内/);
});

test("choosing deletion resolves modify/delete without re-adding a nonexistent path", options, async (t) => {
  const { local, peer } = repository(t);
  git(peer, "rm", "file.txt");
  git(peer, "commit", "-m", "delete");
  git(peer, "push");
  commit(local, "file.txt", "local\n");
  assert.equal((await ops.pull(local)).conflict, true);
  const data = await conflicts.read(local, { file: "file.txt" });
  assert.equal(data.theirs.exists, false);
  assert.equal((await conflicts.resolve(local, { ...data, choice: "theirs" })).ok, true);
  assert.equal(fs.existsSync(path.join(local, "file.txt")), false);
  assert.equal((await conflicts.finish(local, { operation: "merge" })).ok, true);
});

test("rebase labels reflect swapped sides and continue follows the rebase state", options, async (t) => {
  const { local } = await diverge(t, "rebase");
  const data = await conflicts.read(local, { file: "file.txt" });
  assert.equal(data.operation, "rebase");
  assert.equal(data.ours.content, "remote\n");
  assert.equal(data.theirs.content, "local\n");
  await conflicts.resolve(local, { ...data, choice: "edited", content: "combined\n" });
  assert.equal((await ops.commit(local, { message: "wrong", files: ["file.txt"] })).operation, "rebase");
  const r = await conflicts.finish(local, { operation: "rebase" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ").length, 1);
  assert.equal((await query.status(local)).operation, null);
});

test("abort restores the pre-operation head for merge and rebase", options, async (t) => {
  for (const strategy of ["merge", "rebase"]) {
    const { local, before } = await diverge(t, strategy);
    assert.equal((await conflicts.finish(local, { operation: strategy, abort: true })).ok, true);
    assert.equal(git(local, "rev-parse", "HEAD"), before);
    assert.equal(fs.readFileSync(path.join(local, "file.txt"), "utf8"), "local\n");
  }
});

test("binary conflicts cannot be saved as text but can adopt a whole version", options, async (t) => {
  const { local, peer } = repository(t);
  commit(peer, "file.txt", Buffer.from([0, 1, 2]));
  git(peer, "push");
  commit(local, "file.txt", Buffer.from([0, 3, 4]));
  await ops.pull(local);
  const data = await conflicts.read(local, { file: "file.txt" });
  assert.equal(data.editable, false);
  await assert.rejects(conflicts.resolve(local, { ...data, choice: "edited", content: "wrong" }), /不能作为文本保存/);
  await conflicts.resolve(local, { ...data, choice: "theirs" });
  assert.deepEqual(fs.readFileSync(path.join(local, "file.txt")), Buffer.from([0, 1, 2]));
});

test("linked worktrees report merge state from the correct Git directory", options, async (t) => {
  const { local, peer, root } = repository(t);
  const linked = path.join(root, "linked");
  git(local, "worktree", "add", "-b", "linked", linked);
  commit(peer, "file.txt", "remote\n");
  git(peer, "push");
  commit(linked, "file.txt", "linked\n");
  git(linked, "fetch");
  assert.equal((await ops.merge(linked, "origin/main")).conflict, true);
  assert.equal((await query.status(linked)).operation, "merge");
  assert.equal((await query.status(local)).operation, null);
});

test("edited conflict results preserve CRLF working tree line endings", options, async (t) => {
  const { local } = await diverge(t);
  const file = path.join(local, "file.txt");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
  const data = await conflicts.read(local, { file: "file.txt" });
  await conflicts.resolve(local, { ...data, choice: "edited", content: "\nresolved\n" });
  assert.equal(fs.readFileSync(file, "utf8"), "\r\nresolved\r\n");
});
