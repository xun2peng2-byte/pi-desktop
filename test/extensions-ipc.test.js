"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { registerExtensionsIpc } = require("../src/main/extensions-ipc");

function harness(overrides = {}) {
  const handlers = new Map();
  const calls = [];
  const ipcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  };
  const extensions = {
    scanAll: () => ({}),
    setResourceEnabled: () => {},
    deleteResource: async () => {},
    createExtension: () => "extension.ts",
    createPrompt: () => "prompt.md",
    saveContextFile: () => "AGENTS.md",
    importCodexResources: (type, options) => {
      calls.push({ type, options });
      return { type, imported: 2, skipped: 0, overwritten: 1 };
    },
    diagnoseExtensions: () => ({ errors: [] }),
    runPackageCommand: async () => {},
    ...overrides,
  };
  let reloadCount = 0;
  registerExtensionsIpc({
    ipcMain,
    shell: { showItemInFolder() {}, openPath() {} },
    extensions,
    reloadResources: async () => {
      reloadCount++;
      return { bundle: { cwd: "workspace" } };
    },
    sendToRenderer() {},
  });
  return { handlers, calls, get reloadCount() { return reloadCount; } };
}

test("Codex import IPC constrains options and reloads pi resources", async () => {
  const app = harness();
  const result = await app.handlers.get("ext:importCodex")({}, "skills", {
    overwrite: true,
    codexHome: "untrusted-renderer-path",
  });

  assert.deepEqual(app.calls, [{ type: "skills", options: { overwrite: true } }]);
  assert.equal(app.reloadCount, 1);
  assert.deepEqual(result, {
    ok: true,
    type: "skills",
    imported: 2,
    skipped: 0,
    overwritten: 1,
    bundle: { cwd: "workspace" },
  });
});

test("Codex import IPC does not reload resources after an import failure", async () => {
  const app = harness({
    importCodexResources() {
      throw new Error("missing Codex context");
    },
  });
  const result = await app.handlers.get("ext:importCodex")({}, "context", {});

  assert.deepEqual(result, { ok: false, error: "missing Codex context" });
  assert.equal(app.reloadCount, 0);
});
