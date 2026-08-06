"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseApplyPatchChanges, collectChangedFiles } = require("../src/renderer/turn-summary");

test("parseApplyPatchChanges extracts add, update, delete, and move targets", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: src/new.js",
    "+new",
    "*** Update File: src/old.js",
    "*** Move to: src/moved.js",
    "@@",
    "-old",
    "+moved",
    "*** Delete File: src/deleted.js",
    "*** End Patch",
  ].join("\n");

  assert.deepEqual(parseApplyPatchChanges(patch), [
    { path: "src/new.js", status: "added" },
    { path: "src/moved.js", status: "renamed", fromPath: "src/old.js" },
    { path: "src/deleted.js", status: "deleted" },
  ]);
});

test("collectChangedFiles keeps successful structured writes and de-duplicates paths", () => {
  const activity = {
    kind: "activity",
    items: [
      { kind: "tool", name: "edit", status: "done", args: { path: "src/app.js" } },
      { kind: "tool", name: "write", status: "done", args: { path: "src/app.js", content: "next" } },
      { kind: "tool", name: "edit", status: "error", args: { path: "src/failed.js" } },
      { kind: "tool", name: "bash", status: "done", args: { command: "touch src/unknown.js" } },
      {
        kind: "tool",
        name: "apply_patch",
        status: "done",
        args: { patch: "*** Begin Patch\n*** Add File: src/new.js\n+x\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch" },
      },
    ],
  };

  assert.deepEqual(collectChangedFiles([activity]), [
    { path: "src/app.js", status: "modified" },
    { path: "src/new.js", status: "added" },
  ]);
});

test("collectChangedFiles handles Windows paths case-insensitively", () => {
  assert.deepEqual(collectChangedFiles([
    { kind: "tool", name: "write", status: "done", args: { path: "C:\\Work\\Result.txt" } },
    { kind: "tool", name: "edit", status: "done", args: { path: "c:/work/result.txt" } },
  ]), [
    { path: "c:/work/result.txt", status: "modified" },
  ]);
});
