"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  DEFAULT_NATIVE_MIN_BYTES,
  UsageStore,
  nativeSessionToParsed,
  parseSessionFile,
} = require("../src/main/usage");
const {
  binaryName,
  nativeUsageParserDir,
  nativeUsageParserMetadataPath,
  nativeUsageParserPath,
  parseSessionFilesNative,
  resolveNativeUsageParser,
  sha256,
  verifyNativeUsageParserBundle,
} = require("../src/main/usage-native");
const { installBinary } = require("../tools/build-native-usage");

function tempDir(t, prefix = "pi-usage-native-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function usage(input, output) {
  return {
    input,
    output,
    cacheRead: 3,
    cacheWrite: 1,
    totalTokens: input + output + 4,
    cost: { input: 1, output: 2, cacheRead: 0.3, cacheWrite: 0.1, total: 3.4 },
  };
}

function writeFixture(root) {
  const file = path.join(root, "fixture.jsonl");
  const t0 = Date.parse("2026-07-23T09:00:00.000Z");
  const message = (id, parentId, value, persistedAt) => ({
    type: "message",
    id,
    parentId,
    timestamp: new Date(persistedAt).toISOString(),
    message: value,
  });
  const entries = [
    { type: "session", id: "s1", cwd: root, timestamp: new Date(t0).toISOString() },
    { type: "session_info", name: "Native fixture" },
    { type: "model_change", timestamp: new Date(t0 + 100).toISOString(), provider: "p1", modelId: "m1" },
    { type: "thinking_level_change", timestamp: new Date(t0 + 500).toISOString(), thinkingLevel: "high" },
    message("u1", "s1", { role: "user", timestamp: t0 + 1000, content: [{ type: "text", text: "hello" }] }, t0 + 1000),
    message("a1", "u1", {
      role: "assistant", timestamp: t0 + 1000, provider: "p1", model: "m1",
      usage: { ...usage(10, 5), serviceTier: "priority" }, stopReason: "stop", content: [],
    }, t0 + 2000),
    message("tool1", "a1", {
      role: "toolResult", timestamp: t0 + 3000, provider: "p1", model: "m1",
      usage: usage(4, 0), isError: false, content: [],
    }, t0 + 4000),
    { type: "model_change", timestamp: new Date(t0 + 5000).toISOString(), provider: "p2", modelId: "m2" },
    message("a2", "tool1", {
      role: "assistant", timestamp: t0 + 6000,
      usage: usage(20, 8), stopReason: "stop", content: [],
    }, t0 + 7000),
    {
      type: "compaction", id: "c1", timestamp: new Date(t0 + 8000).toISOString(),
      summary: "compact me", tokensBefore: 900, usage: usage(30, 2),
    },
    {
      type: "branch_summary", id: "b1", timestamp: new Date(t0 + 9000).toISOString(),
      summary: "branch me", usage: usage(40, 3),
    },
    "{this is a bad JSON line",
    '{"type":"message","message":',
  ];
  fs.writeFileSync(file, entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

function pricing(provider, model) {
  const values = {
    "p1/m1": { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 1 },
    "p2/m2": { input: 7, output: 30, cacheRead: 0.7, cacheWrite: 2 },
  };
  return values[`${provider}/${model}`] || null;
}

function store(root, options = {}) {
  return new UsageStore({
    getRoot: () => root,
    getProviderName: (provider) => `name:${provider}`,
    getModelPricing: pricing,
    ...options,
  });
}

function withoutGeneratedAt(result) {
  const { generatedAt, ...rest } = result;
  return rest;
}

test("JavaScript parser tolerates malformed and truncated JSONL lines", async (t) => {
  const root = tempDir(t);
  const file = writeFixture(root);
  const parsed = await parseSessionFile(file);

  assert.equal(parsed.cwd, root);
  assert.equal(parsed.sessionName, "Native fixture");
  assert.equal(parsed.records.length, 5);
  assert.deepEqual(parsed.records.map((record) => record.sourceType), [
    "assistant", "tool", "assistant", "compaction", "branchSummary",
  ]);
  assert.equal(parsed.records[2].provider, "p2");
  assert.equal(parsed.records[2].model, "m2");
});

test("native parser install writes a verifiable target artifact", (t) => {
  const root = tempDir(t);
  const source = path.join(root, "source-binary");
  fs.writeFileSync(source, "native-test-binary");

  const installed = installBinary(source, { root });
  assert.equal(installed, nativeUsageParserPath(root));
  assert.equal(fs.readFileSync(installed, "utf8"), "native-test-binary");
  assert.equal(JSON.parse(fs.readFileSync(nativeUsageParserMetadataPath(root), "utf8")).sha256, sha256(installed));
  assert.equal(verifyNativeUsageParserBundle({ appRoot: root }).available, true);
});

test("native parser verification allows a missing worker but rejects tampering", (t) => {
  const root = tempDir(t);
  assert.deepEqual(verifyNativeUsageParserBundle({ appRoot: root }), { available: false, missing: true });

  const dir = nativeUsageParserDir(root);
  fs.mkdirSync(path.join(root, "runtime", "native", "usage-parser"), { recursive: true });
  assert.throws(() => verifyNativeUsageParserBundle({ appRoot: root }), /缺少目标平台二进制/);
  fs.mkdirSync(dir, { recursive: true });
  const binary = nativeUsageParserPath(root);
  fs.writeFileSync(binary, "binary");
  assert.throws(() => verifyNativeUsageParserBundle({ appRoot: root }), /SOURCE\.json/);

  fs.writeFileSync(nativeUsageParserMetadataPath(root), JSON.stringify({
    schema: 1,
    component: "usage-parser",
    platform: process.platform,
    arch: process.arch,
    binary: binaryName(),
    sha256: sha256(binary),
  }));
  assert.equal(verifyNativeUsageParserBundle({ appRoot: root }).available, true);
  fs.writeFileSync(nativeUsageParserMetadataPath(root), JSON.stringify({
    schema: 1,
    component: "usage-parser",
    platform: process.platform,
    arch: "wrong-arch",
    binary: binaryName(),
    sha256: sha256(binary),
  }));
  assert.throws(() => verifyNativeUsageParserBundle({ appRoot: root }), /平台信息不匹配/);
  fs.writeFileSync(nativeUsageParserMetadataPath(root), JSON.stringify({
    schema: 1,
    component: "usage-parser",
    platform: process.platform,
    arch: process.arch,
    binary: binaryName(),
    sha256: sha256(binary),
  }));
  fs.appendFileSync(binary, "tampered");
  assert.throws(() => verifyNativeUsageParserBundle({ appRoot: root }), /SHA-256/);
  assert.equal(resolveNativeUsageParser({ appRoot: root }), null);
});

test("invalid native records fall back per file without partial cache writes", async (t) => {
  const root = tempDir(t);
  const file = writeFixture(root);
  const expected = await store(root, { nativeParser: null }).query({ includeRequests: true });
  let nativeCalls = 0;
  const actualStore = store(root, {
    nativeParser: async (files) => {
      nativeCalls += 1;
      return new Map([[files[0], {
        file: files[0],
        records: [{ sourceType: "assistant", timestamp: 1, usage: { input: 999 }, success: true }],
      }]]);
    },
  });

  const actual = await actualStore.query({ includeRequests: true });
  assert.deepEqual(withoutGeneratedAt(actual), withoutGeneratedAt(expected));
  assert.equal(nativeCalls, 1);
  assert.equal(actualStore.cache.get(file).data.records.length, 5);
  await actualStore.query({ includeRequests: true });
  assert.equal(nativeCalls, 1, "回退后的 JS 结果应进入正常 mtime/size 缓存");
});

test("small cache misses stay on JavaScript until the native byte threshold", async (t) => {
  const root = tempDir(t);
  const file = writeFixture(root);
  let nativeCalls = 0;
  const actualStore = store(root, {
    nativeParser: async () => {
      nativeCalls += 1;
      return new Map();
    },
    nativeMinBytes: DEFAULT_NATIVE_MIN_BYTES,
  });
  await actualStore.query({ includeRequests: true });
  assert.equal(nativeCalls, 0);
  assert.equal(actualStore.cache.get(file).data.records.length, 5);
});

test("native worker missing, malformed, nonzero and timeout failures reject cleanly", async (t) => {
  const root = tempDir(t);
  const file = path.join(root, "session.jsonl");
  fs.writeFileSync(file, "\n");
  const missing = path.join(root, "missing-worker");
  await assert.rejects(parseSessionFilesNative([file], { executable: missing }), /ENOENT|spawn/i);

  const makeWorker = (name, source) => {
    const worker = path.join(root, name);
    fs.writeFileSync(worker, source);
    return worker;
  };
  const malformed = makeWorker("malformed.js", "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{'));\n");
  await assert.rejects(
    parseSessionFilesNative([file], { executable: process.execPath, args: [malformed] }),
    /无效 JSON/,
  );

  const failed = makeWorker("failed.js", "process.stdin.resume(); process.stdin.on('end', () => process.exit(7));\n");
  await assert.rejects(
    parseSessionFilesNative([file], { executable: process.execPath, args: [failed] }),
    /退出失败/,
  );

  const hanging = makeWorker("hanging.js", "process.stdin.resume(); setTimeout(() => {}, 10000);\n");
  await assert.rejects(
    parseSessionFilesNative([file], {
      executable: process.execPath,
      args: [hanging],
      timeoutMs: 1000,
    }),
    /超时/,
  );
});

const nativeExecutable = resolveNativeUsageParser();
test("Rust and JavaScript parsers produce identical usage records and repriced queries", {
  skip: !nativeExecutable,
}, async (t) => {
  const root = tempDir(t);
  const file = writeFixture(root);
  const nativeSessions = await parseSessionFilesNative([file], { executable: nativeExecutable });
  const native = nativeSessionToParsed(nativeSessions.get(file), file);
  const javascript = await parseSessionFile(file);
  assert.ok(native, "Rust must return a complete session for the fixture");
  assert.deepEqual(native, javascript);
  assert.equal(
    native.records.find((record) => record.sourceType === "compaction").timestamp,
    Date.parse("2026-07-23T09:00:08.000Z"),
  );

  const nativeResult = await store(root, { nativeParser: () => nativeSessions }).query({ includeRequests: true });
  const javascriptResult = await store(root, { nativeParser: null }).query({ includeRequests: true });
  assert.deepEqual(withoutGeneratedAt(nativeResult), withoutGeneratedAt(javascriptResult));
});

test("Rust rejects timestamp formats it cannot reproduce so the file falls back to JavaScript", {
  skip: !nativeExecutable,
}, async (t) => {
  const root = tempDir(t);
  const file = path.join(root, "non-rfc3339.jsonl");
  const timestamp = "July 23, 2026 09:00:00 UTC";
  fs.writeFileSync(file, [
    JSON.stringify({ type: "session", cwd: root }),
    JSON.stringify({ type: "model_change", timestamp, provider: "p", modelId: "m" }),
    JSON.stringify({
      type: "message",
      id: "a1",
      timestamp,
      message: { role: "assistant", timestamp, usage: usage(1, 2), stopReason: "stop" },
    }),
  ].join("\n") + "\n");
  const nativeSessions = await parseSessionFilesNative([file], { executable: nativeExecutable });
  assert.equal(nativeSessions.has(file), false);
  const nativeResult = await store(root, { nativeParser: () => nativeSessions }).query({ includeRequests: true });
  const javascriptResult = await store(root, { nativeParser: null }).query({ includeRequests: true });
  assert.deepEqual(withoutGeneratedAt(nativeResult), withoutGeneratedAt(javascriptResult));
});

test("Rust rejects missing timestamps on timeline and usage records", {
  skip: !nativeExecutable,
}, async (t) => {
  const root = tempDir(t);
  const fixtures = {
    "missing-model-change.jsonl": [
      { type: "model_change", provider: "p", modelId: "m" },
    ],
    "missing-assistant-time.jsonl": [
      { type: "message", id: "a1", message: { role: "assistant", usage: usage(1, 2), stopReason: "stop" } },
    ],
    "missing-compaction-time.jsonl": [
      { type: "compaction", id: "c1", usage: usage(3, 4), summary: "summary" },
    ],
  };
  const files = [];
  for (const [name, entries] of Object.entries(fixtures)) {
    const file = path.join(root, name);
    fs.writeFileSync(file, [
      JSON.stringify({ type: "session", cwd: root }),
      ...entries.map((entry) => JSON.stringify(entry)),
    ].join("\n") + "\n");
    files.push(file);
  }
  const nativeSessions = await parseSessionFilesNative(files, { executable: nativeExecutable });
  for (const file of files) assert.equal(nativeSessions.has(file), false);
  const nativeResult = await store(root, { nativeParser: () => nativeSessions }).query({ includeRequests: true });
  const javascriptResult = await store(root, { nativeParser: null }).query({ includeRequests: true });
  assert.deepEqual(withoutGeneratedAt(nativeResult), withoutGeneratedAt(javascriptResult));
});
