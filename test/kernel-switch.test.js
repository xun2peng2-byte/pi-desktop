"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

function fixture() {
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/session-controls.js"), "utf8");
  const rpc = Promise.withResolvers();
  const noop = () => {};
  const applied = [],
    commands = [];
  const ctx = vm.createContext({
    state: { activeFile: "a", cwd: "project", session: { backend: "pi" }, models: [], blocks: [] },
    els: { modelPicker: { setAttribute: noop, removeAttribute: noop } },
    api: {
      command: (cmd) => {
        commands.push(cmd);
        return rpc.promise;
      },
    },
    setStatusEntry: noop,
    updateSendEnabled: noop,
    closeAllPopovers: noop,
    toast: noop,
    rebuildModelPicker: noop,
    ensureConversationReady: async () => true,
    applyConnectData: (data) => applied.push(data),
  });
  vm.runInContext(
    source.slice(source.indexOf("const CHAT_KERNEL_LABELS"), source.indexOf("function kernelPickerHtml")) +
      source.slice(
        source.indexOf("async function chooseModel("),
        source.indexOf("async function chooseThinkingLevel("),
      ),
    ctx,
  );
  const select = () => ctx.chooseModel("codex-app-server", "fixture", { kernelMode: "codex" });
  return { ctx, rpc, applied, commands, select };
}
const success = {
  success: true,
  switchedBackend: true,
  bundle: { state: { sessionFile: "b" } },
  kernels: { mode: "codex" },
};

test("切换时禁用模型按钮，收到回执后只应用一次新频道", async () => {
  const { ctx, rpc, applied, commands, select } = fixture();
  const switching = select();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.els.modelPicker.disabled, true);
  assert.equal(ctx.state.session.backend, "pi");
  await select();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].__sessionFile, "a");
  rpc.resolve(success);
  await switching;
  assert.deepEqual(applied, [success.bundle]);
  assert.equal(ctx.els.modelPicker.disabled, false);
});

test("固定 Pi 内核时不混入原生模型", () => {
  const { ctx } = fixture();
  ctx.state.models = ["codex-app-server", "antigravity-acp", "fixture"].map((provider) => ({ provider, id: "same" }));
  assert.deepEqual(
    ctx.kernelModels("pi").map((m) => m.provider),
    ["fixture"],
  );
});

test("切换取消后保持原会话，允许再次切换", async () => {
  const { ctx, rpc, applied, commands, select } = fixture();
  rpc.resolve({ success: false, cancelled: true });
  await select();
  await select();
  assert.equal(commands.length, 2);
  assert.equal(ctx.state.activeFile, "a");
  assert.equal(applied.length, 0);
});

test("后续导航取代切换时不覆盖新视图", async () => {
  const { ctx, rpc, applied, select } = fixture();
  const switching = select();
  await new Promise((resolve) => setImmediate(resolve));
  ctx.state.activeFile = "other";
  rpc.resolve(success);
  await switching;
  assert.equal(applied.length, 0);
  assert.equal(ctx.els.modelPicker.disabled, false);
});
