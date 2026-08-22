"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const panel = fs.readFileSync(
  path.join(__dirname, "..", "pycharm-plugin", "src", "main", "kotlin", "com", "pi", "desktop", "review", "PiReviewPanel.kt"),
  "utf8",
);

test("PyCharm panel drains each delta before the next terminal event", () => {
  const start = panel.indexOf("private fun queueDelta");
  const end = panel.indexOf("private fun matches", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const queue = panel.slice(start, end);
  assert.match(queue, /pendingDelta\.append\(text\)\s*flushDelta\(\)/s);
  assert.doesNotMatch(queue, /invokeLater/);
});

test("PyCharm panel serializes stream events through the EDT", () => {
  assert.match(panel, /private fun handleEvent\(event: JsonObject\) \{\s*SwingUtilities\.invokeLater \{ handleEventOnEdt\(event\) \}/s);
  assert.match(panel, /"review\.delta" -> if \(matches\(event\)\)/);
  assert.doesNotMatch(panel, /SwingUtilities\.invokeLater \{ flushDelta\(\) \}/);
});

test("PyCharm panel keeps context and file changes interactive", () => {
  assert.match(panel, /pendingContext = context/);
  assert.match(panel, /contextClear\.addActionListener \{ clearContext\(\) \}/);
  assert.match(panel, /changesScroll\.isVisible = true/);
  assert.match(panel, /showDiff\(path, diff\)/);
  assert.match(panel, /resetChanges\(\)/);
});

test("PyCharm panel uses the session sidebar instead of quick prompts", () => {
  assert.doesNotMatch(panel, /快速提问|quickPromptButton|selectPrompt/);
  assert.match(panel, /private val sessionSearch = JTextField\(\)/);
  assert.match(panel, /client\.listSessions/);
  assert.match(panel, /client\.loadHistory/);
  assert.match(panel, /client\.newSession/);
  assert.match(panel, /client\.switchSession/);
  assert.match(panel, /sessionFile = activeSessionFile/);
});

test("PyCharm panel keeps session actions locked until history is loaded", () => {
  const start = panel.indexOf("private fun loadHistory");
  const end = panel.indexOf("private fun submitPrompt", start);
  const history = panel.slice(start, end);
  assert.match(history, /if \(file != activeSessionFile\) return@invokeLater\s*sessionBusy = false\s*updateActions\(\)/s);
});

