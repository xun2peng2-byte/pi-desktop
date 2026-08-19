"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const renderer = (name) => fs.readFileSync(path.join(__dirname, "..", "src", "renderer", name), "utf8");

test("renderer hot paths keep bounded polling and streaming refresh rates", () => {
  assert.match(renderer("session-inspector.js"), /SESSION_INSPECTOR_POLL_MS = 5000/);
  assert.match(renderer("chat-history.js"), /}, 120\);[\s\S]*function flushScheduledRender/);
  assert.match(renderer("chat-events.js"), /flushScheduledRender\(block\)/);
  assert.match(renderer("workspace-sidebar.js"), /const latestRuns = new Map\(\)/);
  assert.doesNotMatch(renderer("workspace-sidebar.js"), /state\.runDetails\.values\(\)\]\s*\.filter/);
});
