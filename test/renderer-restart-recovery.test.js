"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function load() {
  const toasts = [];
  const context = vm.createContext({
    toast: (...args) => toasts.push(args),
    state: { runStarts: new Map(), activeFile: null },
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-events.js"), "utf8");
  vm.runInContext(source, context, { filename: "chat-events.js" });
  return { context, toasts };
}

test("app:init 结果与 __restart_recovery__ 事件重复到达只提示一次", () => {
  const { context, toasts } = load();

  vm.runInContext("applyRestartRecovery({ pending: true })", context);
  assert.deepEqual(toasts, [], "恢复进行中不提示");

  vm.runInContext("applyRestartRecovery({ restored: [{ file: '/a.jsonl' }], failed: [] })", context);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0], "重启后已自动继续 1 个会话");

  vm.runInContext("handleEvent({ type: '__restart_recovery__', restored: [{ file: '/a.jsonl' }], failed: [] })", context);
  assert.equal(toasts.length, 1, "事件重复送达不再提示");

  vm.runInContext("applyRestartRecovery(null)", context);
  assert.equal(toasts.length, 1);
});

test("恢复失败时给出警告提示", () => {
  const { context, toasts } = load();

  vm.runInContext("handleEvent({ type: '__restart_recovery__', restored: [], failed: [{ file: '/b.jsonl' }] })", context);

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0], "1 个会话未能自动继续，请检查会话状态");
  assert.equal(toasts[0][1], "warning");
});
