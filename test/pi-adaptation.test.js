"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { SUPPORTED_PI_VERSION, nodeVersionSupported, compatibilityStatus } = require("../tools/pi-compatibility");
const { parseSessionLines, UsageStore } = require("../src/main/usage");
const { ResourceReloader } = require("../src/main/resource-reloader");
const { resolvePiSdk } = require("../src/main/pi-path");

test("Pi 基线与 Node 精确最低版本", () => {
  assert.equal(SUPPORTED_PI_VERSION, "0.99.1");
  for (const version of ["20.19.0", "22.18.9", "garbage"]) assert.equal(nodeVersionSupported(version), false);
  for (const version of ["22.19.0", "v22.20.0", "24.11.0"]) assert.equal(nodeVersionSupported(version), true);
  assert.equal(compatibilityStatus("missing").verified, false);
  assert.equal(resolvePiSdk(path.resolve("vendor/pi/dist/bundle/cli.js")), path.resolve("vendor/pi/dist/index.js"));
});

test("附加用量使用实际模型、未知 kind 保留，实时与持久解析同口径", () => {
  const usage = { input: 10, output: 0, cacheRead: 100, cacheWrite: 0, totalTokens: 110, cost: { total: 0.02 } };
  const entry = { type: "usage", id: "warm", timestamp: "2026-09-30T00:00:00Z", provider: "actual", model: "small", kind: "future-kind", usage };
  const parsed = parseSessionLines([JSON.stringify(entry)], "a.jsonl");
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].provider, "actual");
  assert.equal(parsed.records[0].sourceType, "usage");
  const store = new UsageStore();
  store.observeEvent("a.jsonl", { type: "entry_appended", entry });
  assert.equal(store.live.get("a.jsonl").size, 1);
  assert.equal([...store.live.get("a.jsonl").values()][0].id, parsed.records[0].id);
});

test("运行中会话阻止更新；失败释放维护锁", async () => {
  let installs = 0;
  let busy = true;
  let maintenance = false;
  const channels = { allChannelsIdle: () => !busy, setMaintenanceActive: (value) => { maintenance = value; },
    activeChannel: () => null, stopStartingChannels() {}, pool: new Map() };
  const reloader = new ResourceReloader(channels, () => false);
  const runner = { install: async ({ beforeStart }) => { beforeStart(); installs++; throw new Error("candidate failed"); } };
  await assert.rejects(reloader.installPi(runner), /所有会话结束/);
  assert.equal(installs, 0);
  busy = false;
  await assert.rejects(reloader.installPi(runner), /candidate failed/);
  assert.equal(maintenance, false);
});

test("候选最后启动验证失败回滚完整目录", (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-swap-"));
  const previous = process.env.PI_DESKTOP_RUNTIME_ROOT;
  process.env.PI_DESKTOP_RUNTIME_ROOT = root;
  const modulePath = require.resolve("../tools/pi-runtime");
  delete require.cache[modulePath];
  const { swapPiDir, PI_DIR } = require(modulePath);
  t.after(() => { if (previous == null) delete process.env.PI_DESKTOP_RUNTIME_ROOT; else process.env.PI_DESKTOP_RUNTIME_ROOT = previous;
    delete require.cache[modulePath]; fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(PI_DIR, { recursive: true }); fs.writeFileSync(path.join(PI_DIR, "old"), "old");
  const staging = path.join(root, "candidate"); fs.mkdirSync(staging); fs.writeFileSync(path.join(staging, "new"), "new");
  let checks = 0;
  assert.throws(() => swapPiDir(staging, { validate: () => { if (++checks === 2) throw new Error("post-swap failure"); } }), /post-swap failure/);
  assert.equal(fs.readFileSync(path.join(PI_DIR, "old"), "utf8"), "old");
  assert.equal(fs.existsSync(path.join(PI_DIR, "new")), false);
});
