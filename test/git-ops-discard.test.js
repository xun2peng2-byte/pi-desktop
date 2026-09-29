"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const { discard } = require("../src/main/git-ops");

test("discard restores tracked files and removes untracked files in one mixed selection", async (t) => {
  const cwd = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-git-discard-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init");
  git("config", "user.name", "PI Desktop Test");
  git("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(cwd, "tracked file.txt"), "original\n");
  git("add", "tracked file.txt");
  git("commit", "-m", "initial");
  fs.writeFileSync(path.join(cwd, "tracked file.txt"), "changed\n");
  fs.writeFileSync(path.join(cwd, "untracked file.txt"), "temporary\n");

  const result = await discard(cwd, ["tracked file.txt", "untracked file.txt"]);
  assert.equal(result.ok, true);
  assert.match(result.backup, /^[0-9a-f]{40,64}$/);
  assert.equal(fs.readFileSync(path.join(cwd, "tracked file.txt"), "utf8").replace(/\r\n/g, "\n"), "original\n");
  assert.equal(fs.existsSync(path.join(cwd, "untracked file.txt")), false);
  const { restoreDiscard } = require("../src/main/git-ops");
  assert.deepEqual(await restoreDiscard(cwd, result.backup), { ok: true });
  assert.equal(fs.readFileSync(path.join(cwd, "tracked file.txt"), "utf8").replace(/\r\n/g, "\n"), "changed\n");
  assert.equal(fs.readFileSync(path.join(cwd, "untracked file.txt"), "utf8").replace(/\r\n/g, "\n"), "temporary\n");
});
