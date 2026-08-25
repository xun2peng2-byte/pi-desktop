"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  configureSessionMetadataCache,
  configureExternalSessionResolver,
  listSessions,
} = require("../src/main/sessions");

test("会话列表元数据跨进程生命周期写入独立缓存", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-sessions-cache-"));
  const sessionsDir = path.join(dir, "sessions");
  const projectDir = path.join(sessionsDir, "project");
  const cacheFile = path.join(dir, "cache", "metadata.json");
  await fs.mkdir(projectDir, { recursive: true });
  const sessionFile = path.join(projectDir, "session.jsonl");
  const entries = [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/project" },
    { type: "message", id: "user", parentId: null, message: { role: "user", content: "cached title" } },
  ];
  await fs.writeFile(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot;
    configureSessionMetadataCache(null);
  });

  configureSessionMetadataCache(cacheFile);
  const cold = await listSessions();
  const stored = JSON.parse(await fs.readFile(cacheFile, "utf8"));
  configureSessionMetadataCache(cacheFile);
  const restored = await listSessions();

  assert.equal(cold.length, 1);
  assert.equal(cold[0].title, "cached title");
  assert.equal(cold[0].kernel, "pi");
  assert.equal(stored.version, 1);
  assert.equal(stored.entries.length, 1);
  assert.deepEqual(restored, cold);

  await fs.appendFile(sessionFile, `${JSON.stringify({ type: "session_info", name: "renamed session" })}\n`);
  const invalidated = await listSessions();
  assert.equal(invalidated[0].title, "renamed session");
});

test("session listing merges persisted external Codex sessions", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-sessions-external-"));
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(dir, "sessions");
  await fs.mkdir(process.env.PI_CODING_AGENT_SESSION_DIR, { recursive: true });
  configureExternalSessionResolver(() => [{
    file: "codex-thread-1",
    id: "thread-1",
    cwd: dir,
    title: "Codex session",
    mtime: Date.now(),
    kernel: "codex",
  }]);
  t.after(() => {
    configureExternalSessionResolver(null);
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot;
  });

  const sessions = await listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].file, "codex-thread-1");
  assert.equal(sessions[0].kernel, "codex");
  assert.equal(sessions[0].title, "Codex session");
});
