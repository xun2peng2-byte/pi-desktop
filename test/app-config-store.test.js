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
  const store = new AppConfigStore(file, dir, { excludedProjects: [dir] });
  return { dir, file, store, readFile: () => JSON.parse(fs.readFileSync(file, "utf8")) };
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
  assert.ok(store.pruneLegacyKernelState());
  assert.equal(store.load().sessionKernels, undefined);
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

test("switching to a native kernel preserves the Pi model and its cached catalog", t => {
  const { store } = fixture(t);
  assert.equal(store.getLastSelectedModel(), null);
  const pi = { provider: "api", modelId: "m" };
  store.rememberLastSelectedModel(pi.provider, pi.modelId, "pi");
  store.rememberLastSelectedModel("codex-app-server", "native", "codex");
  assert.deepEqual(store.getLastPiSelectedModel(), pi);
  assert.equal(store.getLastSelectedModel().modelId, "native");
  assert.equal(store.getKernelMode(), "codex");
  store.rememberLastSelectedThinkingLevel("high");
  store.setLastThinkingLevels(["low", "low", "", "high"]);
  assert.deepEqual(store.getLastThinkingLevels(), ["low", "high"]);
  assert.equal(store.getLastSelectedThinkingLevel(), "high");
  store.setPiModelsCache([{ provider: "api", id: "m", reasoning: true, input: ["text"], api: "test", contextWindow: 20 },
    { provider: "api", id: "m" }, { provider: "codex-app-server", id: "native" }, null]);
  assert.deepEqual(store.getPiModelsCache().map(m => m.id), ["m"]);
  assert.equal(store.getAntigravityAcpMode(), "inherit");
  store.setAntigravityAcpMode("plan");
  assert.equal(store.getAntigravityAcpMode(), "plan");
  store.setAntigravityAcpCache({ version: "1", connected: true, models: [{ id: "a" }, {}], modes: [{ id: "plan" }] });
  assert.deepEqual(store.getAntigravityAcpCache().models, [{ id: "a" }]);
  store.setAntigravityAcpUsageCache({ groups: [], description: "  q  ", fetchedAt: 42 });
  assert.deepEqual(store.getAntigravityAcpUsageCache(), { groups: [], description: "q", fetchedAt: 42 });
  store.setAntigravityAcpUsageCache(null);
  assert.equal(store.getAntigravityAcpUsageCache(), null);
});

test("project order and pinned, archived and auto-pin state survive restart", t => {
  const { store, file, dir } = fixture(t);
  const a = path.join(dir, "a"), b = path.join(dir, "b");
  fs.mkdirSync(a); fs.mkdirSync(b);
  store.addProject(a);
  store.addProject(b);
  store.setProjectPinned(a, true);
  assert.equal(store.getProjects()[0], a);
  store.setProjectPinned(a, false);
  store.reorderProjects([b, a]);
  store.rememberCwd(b);
  store.setAutoPin(true);
  assert.equal(store.getAutoPin(), true);
  store.ensurePinned("test.jsonl");
  assert.ok(store.getPinned().includes("test.jsonl"));
  store.setArchived("test.jsonl", true);
  assert.ok(store.getArchived().includes("test.jsonl"));
  store.unarchiveIfNeeded("test.jsonl");
  assert.deepEqual(store.getArchived(), []);
  store.removeProject(a);
  assert.deepEqual(new AppConfigStore(file, dir, { excludedProjects: [dir] }).getProjects(), [b]);
});
