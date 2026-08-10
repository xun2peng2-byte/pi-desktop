"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("status bar strips extension ANSI colors", () => {
  const statusText = { textContent: "" };
  const context = vm.createContext({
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
