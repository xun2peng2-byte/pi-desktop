"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

function loadPickSessionAfterDelete() {
  const sidebar = read("src/renderer/workspace-sidebar.js");
  const start = sidebar.indexOf("function pickSessionAfterDelete");
  assert.ok(start >= 0, "pickSessionAfterDelete is defined");
  const end = sidebar.indexOf("\n}", start) + 2;
  return vm.runInNewContext(`${sidebar.slice(start, end)}; pickSessionAfterDelete`);
}

test("current session can be deleted and replaced", () => {
  const sidebar = read("src/renderer/workspace-sidebar.js");
  const tabs = read("src/renderer/tabs.js");
  assert.doesNotMatch(sidebar, /不能删除当前正在进行的会话/);
  assert.match(sidebar, /const isCurrent = state\.activeFile === file/);
  assert.match(sidebar, /activateNext:\s*!isCurrent/);
  assert.match(sidebar, /force:\s*true/);
  assert.match(sidebar, /await beginNewSession\(\)/);
  assert.match(tabs, /activateNext = true/);
  assert.match(tabs, /force = false/);
  assert.match(tabs, /删除会话/);
});

test("pickSessionAfterDelete prefers the same project", () => {
  const pick = loadPickSessionAfterDelete();
  const current = { file: "a.jsonl", cwd: "/p" };
  const otherProject = { file: "b.jsonl", cwd: "/q" };
  const sameProject = { file: "c.jsonl", cwd: "/p" };
  assert.equal(pick([current, otherProject, sameProject], "a.jsonl", "/p"), sameProject);
  assert.equal(pick([current, otherProject], "a.jsonl", "/p"), otherProject);
  assert.equal(pick([current], "a.jsonl", "/p"), null);
});

function loadSnapshotActiveSession() {
  const sidebar = read("src/renderer/workspace-sidebar.js");
  const start = sidebar.indexOf("function snapshotActiveSession");
  assert.ok(start >= 0, "snapshotActiveSession is defined");
  const end = sidebar.indexOf("\n}", start) + 2;
  const context = vm.createContext({});
  const drafts = read("src/renderer/composer-drafts.js");
  const helperStart = drafts.indexOf("function composerHasPendingContent");
  const helperEnd = drafts.indexOf("\n}", helperStart) + 2;
  vm.runInContext(drafts.slice(helperStart, helperEnd), context);
  vm.runInContext(`${sidebar.slice(start, end)}; snapshotActiveSession`, context);
  const snap = context.snapshotActiveSession;
  return {
    snap,
    withState: (extra) => {
      context.state = { isStreaming: false, activeMsgCount: 0, pendingAttachments: [], runningSessions: new Set(), ...extra };
      context.els = { input: { value: extra.draft || "" } };
      context.composerOwner = { pending: extra.pendingLoads || 0 };
      return snap();
    },
  };
}

test("vision-pending session is not cleaned up as empty", () => {
  const { withState } = loadSnapshotActiveSession();
  // 纯空会话：离开时可清理
  assert.equal(withState({ activeFile: "a.jsonl" }).empty, true);
  // 识图等待中（消息尚未发出）：切走不算空会话，会话和队列消息得以保留
  assert.equal(
    withState({ activeFile: "a.jsonl", pendingVisionBlocks: [{ kind: "user", visionPending: true }] }).empty,
    false
  );
  // 流式/运行中/已有消息：均不可清理
  assert.equal(withState({ activeFile: "a.jsonl", isStreaming: true }).empty, false);
  assert.equal(withState({ activeFile: "a.jsonl", runningSessions: new Set(["a.jsonl"]) }).empty, false);
  assert.equal(withState({ activeFile: "a.jsonl", activeMsgCount: 1 }).empty, false);
  assert.equal(withState({ activeFile: "a.jsonl", draft: "未发送草稿" }).empty, false);
  assert.equal(withState({ activeFile: "a.jsonl", pendingAttachments: [{ id: 1 }] }).empty, false);
  assert.equal(withState({ activeFile: "a.jsonl", pendingLoads: 1 }).empty, false);
});
