"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { AppConfigStore } = require("../src/main/app-config-store");

// 独立 DSH 已移除，现有用户升级时应安全迁移旧内核配置。
for (const [name, selected, fallback, expected] of [
  ["选回 Pi 配置", { kernel: "dsh", provider: "other", modelId: "external" }, { provider: "local", modelId: "a" }, "a"],
  ["无 Pi 配置时清除失效选择", { kernel: "dsh" }, null, undefined],
  ["保留原 Pi 模型", { kernel: "pi", provider: "local", modelId: "b" }, null, "b"],
  ["不改新版原生模型", { provider: "codex-app-server", modelId: "c" }, null, "c"],
]) {
  test("DSH 旧配置迁移 · " + name, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-migration-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        dshPath: "old",
        dshSessions: { old: true },
        wslDshPath: "old",
        sessionKernels: {},
        projects: [root],
        lastSelectedModel: selected,
        lastSelectedModels: { pi: fallback },
      }),
    );
    const config = new AppConfigStore(file, root);
    assert.equal(config.pruneLegacyKernelState(), true);
    const saved = JSON.parse(fs.readFileSync(file));
    for (const key of ["dshPath", "wslDshPath", "dshSessions", "sessionKernels", "lastSelectedModels"])
      assert.ok(!(key in saved));
    assert.deepEqual(saved.projects, [root]);
    assert.equal(saved.lastSelectedModel?.modelId, expected);
    assert.equal(saved.lastSelectedModel?.kernel, undefined);
    assert.equal(config.pruneLegacyKernelState(), false);
  });
}
