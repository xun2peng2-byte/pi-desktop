"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const pluginRoot = path.join(__dirname, "..", "pycharm-plugin", "src", "main", "kotlin", "com", "pi", "desktop", "review");
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), "utf8");
const panel = read("PiReviewPanel.kt");
const rpc = read("PiRpcClient.kt");
const events = read("PiEventAssembler.kt");

test("Pi RPC reads delta-only assistant events", () => {
  assert.match(events, /assistantMessageEvent/);
  assert.match(events, /contentIndex/);
  assert.match(events, /TreeMap<Int, StringBuilder>/);
  assert.match(events, /text_delta.*?delta/s);
  assert.match(events, /thinking_delta.*?delta/s);
  assert.match(rpc, /onEvent\(value\)/);
  assert.match(read("PiJsonlFramer.kt"), /append\(chunk\)/);
});

test("Pi RPC process keeps project resources explicit and supports Windows commands", () => {
  const settings = read("PiSettings.kt");
  assert.match(settings, /--approve/);
  assert.match(settings, /--no-approve/);
  assert.match(settings, /cmd\.exe/);
});

test("Pi RPC binds requests by id and fails non-success responses", () => {
  assert.match(rpc, /pending\[id\] = future/);
  assert.match(rpc, /pending\.remove\(id\)\?\.complete\(value\)/);
  assert.match(read("PiRpcProtocol.kt"), /internal fun JsonObject\.requireSuccess/);
});

test("panel serializes event rendering through the Swing EDT", () => {
  assert.match(panel, /SwingUtilities\.invokeLater\s*\{/);
  assert.match(panel, /else -> assembler\.accept\(event\)/);
  assert.match(panel, /service\.subscribe\(::receive\)/);
});

test("panel keeps native context, session recovery, and file diffs interactive", () => {
  assert.match(panel, /PiContextReader\.read/);
  assert.match(panel, /PiSessionCatalog\.list/);
  assert.match(panel, /service\.switchSession/);
  assert.match(panel, /changed\.showDiff/);
  assert.match(read("PiChangeTracker.kt"), /refreshAndFindFileByPath/);
});

test("standalone plugin has no Desktop Bridge client or quick-prompt path", () => {
  const files = fs.readdirSync(pluginRoot).filter((name) => name.endsWith(".kt"));
  assert.equal(files.includes("IdeBridgeClient.kt"), false);
  assert.doesNotMatch(panel, /quickPrompt|IdeBridge|ide-bridge|\.ide-service/);
  assert.match(read("PiReviewProjectService.kt"), /PiRpcClient/);
});

test("reading mode stays read-only and token-cheap", () => {
  const settings = read("PiSettings.kt");
  assert.match(settings, /--exclude-tools/);
  assert.match(settings, /edit,write/);
  assert.match(settings, /--append-system-prompt/);
  assert.match(settings, /getBoolean\(READONLY_KEY, true\)/);
  assert.match(read("PiRpcClient.kt"), /readOnly = PiSettings\.isReadOnly\(project\)/);
  assert.match(read("PiContext.kt"), /MAX_CONTEXT_CHARS = 8000/);
  assert.match(read("PiPresetAction.kt"), /只做只读分析/);
});

test("reading presets cover explain, trace, stack, and summarize", () => {
  const preset = read("PiPresetAction.kt");
  assert.match(preset, /Pi\.Summarize/);
  assert.match(preset, /Pi\.Trace/);
  assert.match(preset, /Pi\.Stack/);
  assert.match(preset, /Pi\.Explain/);
  assert.doesNotMatch(preset, /Pi\.Fix|Pi\.Tests|Pi\.Doc/);
});

test("assistant file references become clickable editor jumps", () => {
  assert.match(read("PiFileRefs.kt"), /MAX_REFS = 6/);
  assert.match(panel, /PiFileRefs\.extract\(lastAssistantText\)/);
  assert.match(panel, /conversation\.showReferences/);
  assert.match(panel, /OpenFileDescriptor/);
  assert.match(read("PiConversationView.kt"), /fun showReferences/);
});

