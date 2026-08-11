"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const git = require("../src/main/git");

test("parseNumstat handles regular, binary, and renamed files", () => {
  const output = [
    "2\t1\tsrc/app.js",
    "-\t-\tassets/logo.png",
    "0\t0\t",
    "src/old.js",
    "src/new.js",
    "",
  ].join("\0");
  assert.deepEqual(git.parseNumstat(output), [
    { path: "src/app.js", add: 2, del: 1 },
    { path: "assets/logo.png", add: 0, del: 0 },
    { path: "src/new.js", add: 0, del: 0 },
  ]);
});

test("buildWorkspaceFiles de-duplicates staged and unstaged paths", () => {
  const files = git.buildWorkspaceFiles({
    staged: [{ path: "src/app.js", status: "A" }],
    unstaged: [{ path: "src/app.js", status: "M" }, { path: "src/old.js", status: "D" }],
    untracked: ["notes.txt"],
  }, [
    { path: "src/app.js", add: 3, del: 1 },
    { path: "src/old.js", add: 0, del: 2 },
  ]);
  assert.deepEqual(files, [
    { path: "src/app.js", status: "added", untracked: false, add: 3, del: 1, statsKnown: true },
    { path: "src/old.js", status: "deleted", untracked: false, add: 0, del: 2, statsKnown: true },
    { path: "notes.txt", status: "untracked", untracked: true, add: 0, del: 0, statsKnown: false },
  ]);
});

test("workspaceChanges and HEAD diff reflect the current worktree", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-git-review-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  run("init");
  run("config", "user.name", "PI Desktop Test");
  run("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "one\ntwo\n");
  run("add", "tracked.txt");
  run("commit", "-m", "initial");

  fs.writeFileSync(path.join(cwd, "tracked.txt"), "changed\ntwo\nthree\n");
  fs.writeFileSync(path.join(cwd, "untracked.txt"), "new\n");

  const changes = await git.workspaceChanges(cwd);
  assert.equal(changes.ok, true);
  assert.deepEqual(changes.files, [
    { path: "tracked.txt", status: "modified", untracked: false, add: 2, del: 1, statsKnown: true },
    { path: "untracked.txt", status: "untracked", untracked: true, add: 0, del: 0, statsKnown: false },
  ]);

  const diff = await git.diff(cwd, { file: "tracked.txt", head: true });
  assert.equal(diff.ok, true);
  assert.match(diff.diff, /-one/);
  assert.match(diff.diff, /\+changed/);
});
