"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

function harness() {
  const state = { blocks: [{ kind: "user" }] };
  let nextId = 0;
  let onChange;
  class Viewer {
    constructor() { this.events = []; }
    open(id, options) { this.id = id; this.version = options.version; this.events.push("open"); }
    currentVersion() { return this.version; }
    showDraft() { this.events.push("draft"); }
    renderHeader() {}
    applyStream() { this.events.push("stream"); }
    endStream(_id, failed) { this.events.push(failed ? "failed" : "ended"); }
    refresh() { this.events.push("refresh"); }
    markDeleted() { this.events.push("deleted"); }
    destroy() { this.events.push("destroy"); }
  }
  const context = vm.createContext({
    window: {}, ArtifactViewer: { Viewer }, nextBlockId: () => `b${++nextId}`,
    artifactToolInfo: (tool) => ({ ...tool.args, ...tool.details }),
    appendBlock: (block) => { state.blocks.push(block); context.window.IntelligentUI.render({ setAttribute() {} }, block); },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer/intelligent-ui.js"), "utf8"), context);
  const ui = context.window.IntelligentUI;
  ui.init({ state, api: { onArtifactsChanged: (listener) => { onChange = listener; } } });
  return { state, ui, change: (change) => onChange(change) };
}

const id = "abcdefabcdef";
const completed = (call, action, version = 1, status = "done") => ({
  name: "artifact", toolCallId: call, status,
  args: { action, ...(action === "create" ? { type: "html", title: "Calculator" } : { id }) },
  details: status === "done" ? { action, id, title: "Calculator", type: "html", version } : null,
});

test("interactive answers stream inline, deduplicate updates, preserve controls and replay by turn", () => {
  const { state, ui, change } = harness();
  assert.equal(ui.route("a", { action: "create", type: "document" }), false);
  assert.equal(ui.route("a", { action: "create", type: "html", content: "<h1>" }), true);
  ui.route("a", { action: "create", type: "html", content: "<h1>Calculator</h1>" });
  assert.equal(state.blocks.length, 2);
  const entry = state.blocks[1];
  const viewer = entry.viewer;
  assert.equal(entry.pending, true);
  ui.complete(completed("a", "create"));
  assert.equal(entry.pending, false);
  assert.equal(viewer.version, 1);
  const opens = viewer.events.filter((event) => event === "open").length;
  ui.complete(completed("a", "create"));
  assert.equal(viewer.events.filter((event) => event === "open").length, opens, "unchanged version does not reset inputs");
  ui.route("b", { action: "update", id, old_str: "1", new_str: "2" });
  assert.equal(state.blocks.length, 2);
  ui.complete(completed("b", "update", 2));
  assert.equal(viewer.version, 2);
  assert.equal(ui.complete({ ...completed("read", "read"), args: { action: "read", id } }), false);
  change({ id, deleted: true });
  assert.equal(viewer.events.at(-1), "deleted");
  state.blocks.push({ kind: "user" });
  ui.route("c", { action: "rewrite", id, content: "<p>new</p>" });
  assert.equal(state.blocks.length, 4, "another question gets its own inline answer");
  ui.complete(completed("c", "rewrite", 3));
  assert.equal(entry.info.version, 2, "older answer keeps its snapshot");
  ui.reset();
  assert.equal(viewer.events.at(-1), "destroy");
  assert.equal(entry.viewer, null);

  const history = [{ kind: "user" }];
  ui.replay(history, completed("a", "create"));
  ui.replay(history, completed("b", "update", 2));
  assert.equal(history.length, 2);
  assert.equal(history[1].info.version, 2);
  ui.replay(history, completed("bad", "create", 3, "error"));
  assert.equal(history.length, 2);
  const newer = [history[1], { kind: "assistant" }, { kind: "user" }];
  const older = [{ kind: "user" }, { ...history[1], info: { ...history[1].info, version: 1 } }];
  ui.mergeEarlier(older, newer);
  assert.equal(older.length, 1, "pagination preserves the existing newer viewer instead of duplicating it");
});

test("failed and interrupted generation never enables the incomplete page", () => {
  const { state, ui } = harness();
  ui.route("a", { action: "create", type: "svg", content: "<svg>" });
  ui.finishPending();
  assert.equal(state.blocks[1].pending, false);
  assert.equal(state.blocks[1].viewer.events.at(-1), "failed");
  assert.equal(state.blocks[1].info, null);
  ui.complete(completed("bad", "create", 1, "error"));
  assert.equal(state.blocks.at(-1).viewer.events.at(-1), "failed");
});
