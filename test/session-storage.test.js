"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { AppConfigStore } = require("../src/main/app-config-store");
const { applyPendingSessionMigration } = require("../src/main/session-storage");

test("重启时迁移会话文件并更新配置路径", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-storage-")));
  const source = path.join(root, "old");
  const target = path.join(root, "new");
  fs.mkdirSync(path.join(source, "project"), { recursive: true });
  fs.mkdirSync(target);
  const file = path.join(source, "project", "one.jsonl");
  fs.writeFileSync(file, "{\"type\":\"session\",\"cwd\":\"/project\"}\n");
  const store = new AppConfigStore(path.join(root, "config.json"), root);
  store.write({ pendingSessionMigration: { source, target }, pinned: [file] });

  const result = applyPendingSessionMigration(store);
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(target, "project", "one.jsonl")), true);
  assert.equal(store.getSessionStorageDir(), path.resolve(target));
  assert.deepEqual(store.getPinned(), [path.join(path.resolve(target), "project", "one.jsonl")]);
});
