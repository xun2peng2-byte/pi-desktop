"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createRestartRecoveryStore } = require("../src/main/restart-recovery");

test("重启恢复记录以原子文件保存并只消费一次", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-recovery-"));
  const file = path.join(dir, "recovery.json");
  const sessionsDir = path.join(dir, "sessions");
  const store = createRestartRecoveryStore({ fs, path, file, sessionsRoot: sessionsDir });
  const sessions = [{ cwd: "C:/project", file: path.join(sessionsDir, "a.jsonl") }];

  store.save(sessions);
  assert.deepEqual(store.take(), [
    { cwd: path.resolve("C:/project"), file: path.join(sessionsDir, "a.jsonl") },
  ]);
  assert.deepEqual(store.take(), []);
  assert.equal(fs.existsSync(file), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
