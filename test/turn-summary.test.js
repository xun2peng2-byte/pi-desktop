"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseApplyPatchChanges, parseApplyPatchFileChanges, collectChangedFiles, collectLatestTurnFiles, collectChangedProjects } = require("../src/renderer/turn-summary");
const { mergeChangedFiles, collectFileChangeRecords, createFileChangeCollector } = require("../src/renderer/turn-summary");

test("会话修改按规范路径合并，嵌套工具按调用 ID 去重，失败或取消不计入", () => {
  const nested = { kind: "tool", toolCallId: "child", name: "edit", status: "done", args: { path: "C:/Work/src/a.js", oldText: "old", newText: "new\nnext" } };
  const records = collectFileChangeRecords([
    { kind: "tool", name: "subagent", status: "done", nestedTools: [nested] },
    nested,
    { ...nested, status: "error", toolCallId: "failed" },
    { ...nested, cancelled: true, toolCallId: "cancelled" },
    { kind: "tool", name: "write", toolCallId: "second", status: "done", args: { path: "src/./a.js", content: "third" } },
  ]);
  assert.equal(records.length, 2);
  const files = mergeChangedFiles(records.flatMap((record) => record.files), "c:/work");
  assert.equal(files.length, 1);
  assert.equal(files[0].add, 3);
  assert.equal(files[0].del, 1);
});

test("会话修改支持 Codex 多文件 unified diff 和逐文件 changes", () => {
  const files = collectChangedFiles([{
    kind: "tool", name: "apply_patch", status: "done", args: { patch:
      "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n-old\n+new\n+next\n" +
      "diff --git a/b.js b/b.js\n--- /dev/null\n+++ b/b.js\n@@ -0,0 +1 @@\n+created" },
  }, {
    kind: "tool", name: "edit", status: "done", args: { changes: [{ path: "c.js", kind: { type: "delete" }, diff: "@@ -1 +0,0 @@\n-removed" }] },
  }]);
  assert.deepEqual(files.map(({ path, status, add, del }) => ({ path, status, add, del })), [
    { path: "a.js", status: "modified", add: 2, del: 1 },
    { path: "b.js", status: "added", add: 1, del: 0 },
    { path: "c.js", status: "deleted", add: 0, del: 1 },
  ]);
});

test("历史修改收集器只统计成功且有配对调用的操作", () => {
  const collector = createFileChangeCollector();
  collector.accept({ role: "assistant", content: ["ok", "bad", "pending"].map((id) => ({ type: "toolCall", id, name: "write", arguments: { path: `${id}.txt`, content: "one\ntwo" } })) });
  assert.equal(collector.needsResult("ok"), true);
  collector.accept({ role: "toolResult", toolCallId: "ok" });
  collector.accept({ role: "toolResult", toolCallId: "bad", isError: true });
  collector.accept({ role: "toolResult", toolCallId: "orphan", toolName: "write" });
  collector.accept({ role: "toolResult", toolCallId: "ok" });
  assert.equal(collector.records().length, 1);
  assert.equal(collector.records()[0].files[0].add, 2);
});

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
      {
        kind: "tool",
        name: "edit",
        status: "done",
        args: { path: "src/app.js" },
        details: { patch: "--- src/app.js\n+++ src/app.js\n@@\n-old\n+next" },
      },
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
    {
      path: "src/app.js",
      status: "modified",
      add: 3,
      del: 2,
      diffs: [
        "--- src/app.js\n+++ src/app.js\n@@\n-old\n+next",
        "--- src/app.js\n+++ src/app.js\n@@ new file @@\n+next",
        "--- src/app.js\n+++ src/app.js\n@@\n-a\n+b",
      ],
    },
    {
      path: "src/new.js",
      status: "added",
      add: 1,
      del: 0,
      diffs: ["--- /dev/null\n+++ src/new.js\n+x"],
    },
  ]);
});

test("collectChangedFiles handles Windows paths case-insensitively", () => {
  assert.deepEqual(collectChangedFiles([
    { kind: "tool", name: "write", status: "done", args: { path: "C:\\Work\\Result.txt", content: "next" } },
    { kind: "tool", name: "edit", status: "done", args: { path: "c:/work/result.txt" } },
  ]), [
    {
      path: "c:/work/result.txt",
      status: "modified",
      add: 1,
      del: 0,
      diffs: ["--- C:\\Work\\Result.txt\n+++ C:\\Work\\Result.txt\n@@ new file @@\n+next"],
    },
  ]);
});

test("collectChangedProjects de-duplicates projects and prefers the nearest nested project", () => {
  const files = [
    { path: "src/app.js" },
    { path: "C:\\Work\\api\\src\\server.js" },
    { path: "c:/work/web/src/page.js" },
    { path: "C:/WORK/API/test/server.test.js" },
    { path: "C:/outside/ignored.js" },
  ];

  assert.deepEqual(collectChangedProjects(files, "C:/Work/web", ["C:/Work", "C:/Work/api", "C:/Work/web"]), [
    "C:/Work/web",
    "C:/Work/api",
  ]);
});

test("collectLatestTurnFiles reports completed edits before the turn settles", () => {
  assert.deepEqual(collectLatestTurnFiles([
    { kind: "user", text: "old turn" },
    { kind: "turnFiles", files: [{ path: "src/old.js", status: "modified" }] },
    { kind: "user", text: "current turn" },
    {
      kind: "activity",
      items: [{
        kind: "tool",
        name: "apply_patch",
        status: "done",
        args: { patch: "*** Begin Patch\n*** Update File: src/current.js\n@@\n-old\n+new\n*** End Patch" },
      }],
    },
  ]), [{
    path: "src/current.js",
    status: "modified",
    add: 1,
    del: 1,
    diffs: ["--- src/current.js\n+++ src/current.js\n@@\n-old\n+new"],
  }]);
});

test("parseApplyPatchFileChanges returns per-file stats and expandable diffs", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/app.js",
    "@@",
    "-old",
    "+new",
    "+extra",
    "*** Add File: src/new.js",
    "+first",
    "+second",
    "*** End Patch",
  ].join("\n");

  assert.deepEqual(parseApplyPatchFileChanges(patch), [
    {
      path: "src/app.js",
      status: "modified",
      add: 2,
      del: 1,
      diff: "--- src/app.js\n+++ src/app.js\n@@\n-old\n+new\n+extra",
    },
    {
      path: "src/new.js",
      status: "added",
      add: 2,
      del: 0,
      diff: "--- /dev/null\n+++ src/new.js\n+first\n+second",
    },
  ]);
});
