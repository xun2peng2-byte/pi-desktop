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
