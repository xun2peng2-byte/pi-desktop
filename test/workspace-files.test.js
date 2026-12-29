"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createWorkspaceEntrySearch, fileEntries, isSearchableFile } = require("../src/main/workspace-files");

test("workspace file index derives directories and excludes secrets and binaries", () => {
  const entries = fileEntries(["src/main.js", "src/lib/helper.js", ".env.local", "assets/logo.png"]);
  assert.deepEqual(entries, [
    { kind: "file", path: "src/main.js" },
    { kind: "file", path: "src/lib/helper.js" },
    { kind: "directory", path: "src" },
    { kind: "directory", path: "src/lib" },
  ]);
  assert.equal(isSearchableFile(".env"), false);
  assert.equal(isSearchableFile("notes.md"), true);
});

test("workspace search returns absolute file and directory references", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-workspace-files-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const search = createWorkspaceEntrySearch({
    fs,
    path,
    git: { runGit: async () => ({ code: 0, stdout: "src/main.js\0src/lib/helper.js\0README.md\0" }) },
  });

  const entries = await search(root, "lib");
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.description]), [
    ["directory", "src/lib"],
    ["file", "src/lib/helper.js"],
  ]);
  assert.ok(entries.every((entry) => path.isAbsolute(entry.target) && entry.cwd === root));

  const filesOnly = await search(root, "lib", "file");
  assert.deepEqual(filesOnly.map((entry) => entry.description), ["src/lib/helper.js"]);
  const directoriesOnly = await search(root, "", "directory");
  assert.deepEqual(directoriesOnly.map((entry) => entry.description), ["src", "src/lib"]);
});
