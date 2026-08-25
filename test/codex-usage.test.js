"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const {
  findCodexSessionFiles,
  normalizeUsage,
  parseCodexSessionFile,
  parseCodexSessionLines,
  resolveCodexSessionsRoot,
} = require("../src/main/codex-usage");
const { UsageStore } = require("../src/main/usage");

const FIRST = Date.parse("2026-08-24T01:00:00.000Z");

function tokenCount(timestamp, usage) {
  return {
    timestamp: new Date(timestamp).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: usage,
        total_token_usage: usage,
      },
    },
  };
}

function sampleLines() {
  return [
    {
      timestamp: new Date(FIRST - 1000).toISOString(),
      type: "session_meta",
      payload: { session_id: "thread-1", cwd: "C:/proj", model_provider: "custom" },
    },
    {
      timestamp: new Date(FIRST - 500).toISOString(),
      type: "turn_context",
      payload: { model: "gpt-5.6-sol" },
    },
    tokenCount(FIRST, {
      input_tokens: 100,
      cached_input_tokens: 40,
      cache_write_input_tokens: 2,
      output_tokens: 10,
      total_tokens: 110,
    }),
    tokenCount(FIRST + 1000, {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    }),
  ];
}

test("normalizeUsage splits Codex cached input from billable input", () => {
  assert.deepEqual(normalizeUsage({
    input_tokens: 100,
    cached_input_tokens: 40,
    cache_write_input_tokens: 2,
    output_tokens: 10,
  }), {
    input: 60,
    output: 10,
    cacheRead: 40,
    cacheWrite: 2,
    totalTokens: 112,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.equal(normalizeUsage({ input_tokens: 0, output_tokens: 0 }), null);
});

test("parseCodexSessionLines reads token_count request usage and skips zero deltas", () => {
  const file = "C:/codex/sessions/2026/08/24/rollout-thread-1.jsonl";
  const session = parseCodexSessionLines(sampleLines().map((line) => JSON.stringify(line)), file);
  assert.equal(session.kernel, "codex");
  assert.equal(session.cwd, "C:/proj");
  assert.equal(session.records.length, 1);
  assert.equal(session.records[0].provider, "custom");
  assert.equal(session.records[0].model, "gpt-5.6-sol");
  assert.equal(session.records[0].usage.totalTokens, 112);
});

test("UsageStore includes Codex sessions and applies the kernel filter", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-usage-store-"));
  const sessions = path.join(root, "sessions", "2026", "08", "24");
  await fsp.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, "rollout-thread-1.jsonl");
  await fsp.writeFile(file, sampleLines().map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const store = new UsageStore({
    getRoot: () => path.join(root, "pi-sessions"),
    getCodexRoot: () => path.join(root, "sessions"),
  });
  const all = await store.query({ from: FIRST - 1, to: FIRST + 1 });
  assert.equal(all.summary.requests, 1);
  assert.equal(all.summary.total, 112);
  assert.equal(all.filters.kernels.some((kernel) => kernel.id === "codex"), true);
  assert.equal(all.requests[0].kernel, "codex");
  const codexOnly = await store.query({ from: FIRST - 1, to: FIRST + 1, kernel: "codex" });
  assert.equal(codexOnly.summary.requests, 1);
  const piOnly = await store.query({ from: FIRST - 1, to: FIRST + 1, kernel: "pi" });
  assert.equal(piOnly.summary.requests, 0);

  store.observeEvent("codex-thread-1", {
    type: "message_end",
    kernel: "codex",
    message: {
      role: "assistant",
      provider: "custom",
      model: "gpt-5.6-sol",
      timestamp: FIRST,
      usage: { input: 60, output: 10, cacheRead: 40, cacheWrite: 2, totalTokens: 112 },
      stopReason: "stop",
    },
  });
  const deduped = await store.query({ from: FIRST - 1, to: FIRST + 1 });
  assert.equal(deduped.summary.requests, 1);
});

test("Codex session discovery accepts either CODEX_HOME or its sessions directory", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-usage-discovery-"));
  const sessions = path.join(root, "sessions", "2026", "08", "24");
  await fsp.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, "rollout-thread-1.jsonl");
  await fsp.writeFile(file, "{}\n", "utf8");
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  assert.deepEqual(await findCodexSessionFiles(root), [file]);
  assert.deepEqual(await findCodexSessionFiles(path.join(root, "sessions")), [file]);
  assert.equal(resolveCodexSessionsRoot({ CODEX_HOME: root }, os.tmpdir()), path.join(root, "sessions"));
  assert.equal((await parseCodexSessionFile(file)).records.length, 0);
});
