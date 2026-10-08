"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const vm = require("node:vm");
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
  assert.ok(changes.branch);
  assert.deepEqual(changes.unstaged, [{ path: "tracked.txt", status: "M" }]);
  assert.deepEqual(changes.files, [
    { path: "tracked.txt", status: "modified", untracked: false, add: 2, del: 1, statsKnown: true },
    { path: "untracked.txt", status: "untracked", untracked: true, add: 0, del: 0, statsKnown: false },
  ]);

  const diff = await git.diff(cwd, { file: "tracked.txt", head: true });
  assert.equal(diff.ok, true);
  assert.match(diff.diff, /-one/);
  assert.match(diff.diff, /\+changed/);
});

test("Git changes view shows aggregate added and deleted lines", () => {
  const context = { window: {}, escapeHtml: String, renderDiff() {}, diffStats() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/git-panel-views.js"), "utf8"), context);
  const html = context.window.GitViews.changesHtml({
    staged: [{ path: "src/a.js", status: "M" }],
    unstaged: [{ path: "src/b.js", status: "M" }],
    untracked: ["notes.txt"],
    files: [{ add: 12, del: 3 }, { add: 5, del: 7 }, { add: 0, del: 0 }],
    checkedKeys: new Set(),
  });
  assert.match(html, /gp-change-totals[^>]*>[\s\S]*\+17[\s\S]*−10/);
});

test("Git branch views expose update, push, and merge for non-current branches", () => {
  const context = { window: {}, escapeHtml: String, renderDiff() {}, diffStats() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/git-panel-views.js"), "utf8"), context);
  const branches = {
    local: [
      { name: "main", upstream: "origin/main", subject: "main" },
      { name: "feature/api", upstream: "team/review/api", subject: "feature" },
      { name: "draft", upstream: "", subject: "draft" },
    ],
    remote: [],
    tags: [],
  };
  const page = context.window.GitViews.branchesHtml({ ...branches, current: "main" });
  const popup = context.window.GitViews.branchPopBodyHtml({
    current: "main",
    branches,
    query: "",
    collapsed: new Set(),
    form: null,
    expandedName: "feature/api",
  });

  for (const html of [page, popup]) {
    assert.match(html, /data-bact="update-branch" data-name="feature\/api"/);
    assert.match(html, /data-bact="push-branch" data-name="feature\/api"/);
    assert.match(html, /data-bact="merge" data-name="feature\/api"/);
  }
  assert.doesNotMatch(page, /data-bact="update-branch" data-name="draft"/);
  assert.match(page, /data-bact="push-branch" data-name="draft"/);
});

test("init creates a repository once and refuses to nest inside an existing one", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-git-init-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal((await git.workspaceChanges(dir)).notRepo, true);

  const created = await git.init(dir);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(fs.realpathSync.native(created.root), fs.realpathSync.native(dir));
  assert.equal((await git.workspaceChanges(dir)).ok, true);

  const nested = path.join(dir, "sub");
  fs.mkdirSync(nested);
  const again = await git.init(nested);
  assert.equal(again.ok, false);
  assert.match(again.error, /已在 git 仓库中/);
  assert.equal(fs.existsSync(path.join(nested, ".git")), false);
});
