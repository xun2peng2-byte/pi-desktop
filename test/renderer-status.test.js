"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("status bar strips extension ANSI colors", () => {
  const statusText = { textContent: "" };
  const context = vm.createContext({
    window: {}, // run-runtime 顶层注册流式识图 waiter（window.__visionWaiters）
    els: {
      btnSound: { addEventListener() {} },
      queueChips: { addEventListener() {} },
      statusText,
    },
    state: { statusEntries: new Map() },
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "run-runtime.js"), "utf8");
  vm.runInContext(source, context);

  vm.runInContext('setStatusEntry("ponytail", "\\x1b[38;2;102;102;102m●\\x1b[39m 🐴 \\x1b[38;2;128;128;128mponytail: \\x1b[39m\\x1b[38;2;212;212;212m⚡ FULL\\x1b[39m")', context);
  assert.equal(statusText.textContent, "● 🐴 ponytail: ⚡ FULL");

  vm.runInContext('setStatusEntry("agent", "运行中…")', context);
  assert.equal(statusText.textContent, "● 🐴 ponytail: ⚡ FULL  ·  运行中…");

  vm.runInContext('setStatusEntry("ponytail", null)', context);
  assert.equal(statusText.textContent, "运行中…");
});

test("run phase is visible and clears after settlement", () => {
  const statusText = { textContent: "" };
  const indicator = { classList: { toggle() {} }, innerHTML: "" };
  const context = vm.createContext({
    window: {}, // run-runtime 顶层注册流式识图 waiter（window.__visionWaiters）
    els: {
      btnSound: { addEventListener() {} },
      queueChips: { addEventListener() {} },
      statusText,
      streamingIndicator: indicator,
      btnStop: { classList: { add() {}, remove() {} } },
    },
    state: {
      statusEntries: new Map(),
      runStarts: new Map(),
      activeFile: "session.jsonl",
      runStartedAt: null,
      runPhase: null,
      isStreaming: false,
      sendPreparing: false,
    },
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "run-runtime.js"), "utf8");
  vm.runInContext(source, context);

  vm.runInContext('setRunPhase("tool")', context);
  assert.equal(statusText.textContent, "执行工具…");
  vm.runInContext('setRunPhase(null)', context);
  assert.equal(statusText.textContent, "");
});

test("streaming thought label follows the current run phase", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8");
  const start = source.indexOf("function streamingThoughtLabel()");
  const end = source.indexOf("\nfunction createTextEl()", start);
  const label = { textContent: "" };
  const context = vm.createContext({
    state: { runPhase: "tool", blocks: [{ phEl: { querySelector: () => label } }] },
    runPhaseLabel: (phase) => ({ tool: "执行工具", waiting: "等待操作" }[phase] || "运行中"),
  });
  vm.runInContext(`${source.slice(start, end)}; refreshStreamingThought()`, context);
  assert.equal(label.textContent, "执行工具");
  vm.runInContext('state.runPhase = "waiting"; refreshStreamingThought()', context);
  assert.equal(label.textContent, "等待操作");
});
