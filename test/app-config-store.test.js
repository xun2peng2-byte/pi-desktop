"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { AppConfigStore } = require("../src/main/app-config-store");

function fixture(t, initial = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-config-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pi-desktop-config.json");
  fs.writeFileSync(file, JSON.stringify(initial));
  const store = new AppConfigStore(file, dir);
  return { dir, file, store, readFile: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

function countWrites(t) {
  const original = fs.writeFileSync;
  const calls = [];
  fs.writeFileSync = (...args) => {
    calls.push(args[0]);
    return original(...args);
  };
  t.after(() => { fs.writeFileSync = original; });
  return calls;
}

test("read-only accessors expose copies, not the live config", (t) => {
  const { store } = fixture(t, {
    pinned: ["/pinned.jsonl"],
    sessionKernels: { "/a.jsonl": "pi" },
    projects: ["/project"],
    pinnedProjects: ["/project"],
  });

  const pinned = store.getPinned();
  pinned.push("/injected.jsonl");
  const state = store.getProjectState();
  state.projects.push("/injected");
  state.pinnedProjects.length = 0;

  assert.deepEqual(store.getPinned(), ["/pinned.jsonl"]);
  assert.deepEqual(store.getProjectState(), { projects: ["/project"], pinnedProjects: ["/project"] });
  assert.equal(store.getSessionKernel("/a.jsonl"), "pi");
  assert.equal(store.getSessionKernel("/missing.jsonl"), null);
});

test("setSessionKernel skips the write when the value is unchanged", (t) => {
  const { store } = fixture(t, { sessionKernels: { "/a.jsonl": "pi" } });
  const writes = countWrites(t);

  assert.equal(store.setSessionKernel("/a.jsonl", "pi"), "pi");
  assert.deepEqual(writes, []);
  assert.equal(store.writeTimer, null);
});

test("setSessionKernel debounces a changed value and flush persists it", (t) => {
  const { store, readFile } = fixture(t, { sessionKernels: {} });

  assert.equal(store.setSessionKernel("/a.jsonl", "codex"), "codex");
  assert.equal(store.getSessionKernel("/a.jsonl"), "codex", "内存立即可读");
  assert.deepEqual(readFile().sessionKernels, {}, "200ms 防抖窗口内不落盘");

  store.flush();
  assert.deepEqual(readFile().sessionKernels, { "/a.jsonl": "codex" });
  assert.equal(store.writeTimer, null);
});

test("setSessionKernel coalesces repeated updates into one write", async (t) => {
  const { store } = fixture(t, { sessionKernels: {} });
  const writes = countWrites(t);

  store.setSessionKernel("/a.jsonl", "pi");
  store.setSessionKernel("/b.jsonl", "codex");
  store.setSessionKernel("/c.jsonl", "pi");
  await new Promise((resolve) => setTimeout(resolve, 320));

  assert.equal(writes.length, 1);
  assert.deepEqual(store.load().sessionKernels, { "/a.jsonl": "pi", "/b.jsonl": "codex", "/c.jsonl": "pi" });
});

test("pruneMissingSessionKernels drops vanished files and keeps codex entries", async (t) => {
  const { store, readFile } = fixture(t, {
    sessionKernels: {
      "/exists.jsonl": "pi",
      "/gone.jsonl": "pi",
      "/gone2.jsonl": "codex",
      "codex-1234": "codex",
    },
  });

  const removed = await store.pruneMissingSessionKernels({
    exists: async (file) => file === "/exists.jsonl",
  });

  assert.equal(removed, 2);
  assert.deepEqual(readFile().sessionKernels, { "/exists.jsonl": "pi", "codex-1234": "codex" });
  assert.equal(await store.pruneMissingSessionKernels({ exists: async (file) => file === "/exists.jsonl" }), 0);
});

test("写入后缓存的只读视图同步更新（读不再克隆旧快照）", (t) => {
  const { store } = fixture(t, {});
  store.update((config) => { config.pinned = ["/x.jsonl"]; });
  assert.deepEqual(store.getPinned(), ["/x.jsonl"]);
});

test("写盘失败时保留原文件并向调用方报错", (t) => {
  const { store, file, dir, readFile } = fixture(t, { pinned: ["/kept.jsonl"] });
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error("模拟 rename 失败"); };
  t.after(() => { fs.renameSync = originalRename; });

  assert.throws(() => store.update((config) => { config.pinned = ["/lost.jsonl"]; }), /模拟 rename 失败/);

  assert.deepEqual(readFile().pinned, ["/kept.jsonl"], "原配置不能被半截写入破坏");
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith(".tmp")), false, "临时文件要清掉");
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(store.read().pinned, ["/kept.jsonl"]);
});

test("损坏的配置被隔离备份，而不是当成空配置继续覆盖", (t) => {
  const { file, dir } = fixture(t, {});
  fs.writeFileSync(file, "{ not json");
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  t.after(() => { console.warn = originalWarn; });
  const store = new AppConfigStore(file, dir);

  assert.deepEqual(store.read(), {});
  const backup = fs.readdirSync(dir).find((name) => name.includes(".corrupt-"));
  assert.ok(backup, "损坏文件要留下备份");
  assert.equal(fs.readFileSync(path.join(dir, backup), "utf8"), "{ not json");
  assert.match(warnings.join("\n"), /配置文件无法解析/);
});

test("各内核分别记忆模型，切换不会覆盖另一内核的选择，并保留旧版记录", (t) => {
  const { store } = fixture(t, { lastSelectedModel: { provider: "pi-provider", modelId: "pi-model", kernel: "pi" } });
  store.rememberLastSelectedModel("dsh-provider", "dsh-model", "dsh");
  store.rememberLastSelectedModel("codex", "gpt", "codex");
  assert.equal(store.getLastSelectedModel("pi").modelId, "pi-model");
  assert.equal(store.getLastSelectedModel("dsh").modelId, "dsh-model");
  assert.equal(store.getLastSelectedModel("codex").modelId, "gpt");
  assert.equal(store.getLastSelectedModel().kernel, "codex");
});
