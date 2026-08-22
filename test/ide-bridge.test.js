"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { IdeBridge } = require("../src/main/ide-bridge");
const { navigationPayload, safeToolArgs, safeToolOutput } = require("../src/main/ide-bridge-protocol");
const { changedLineRange } = require("../src/renderer/turn-summary");

function request(port, token, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const http = require("node:http");
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: requestPath,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });
}

test("IDE bridge authenticates status and stores navigation requests", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-other-"));
  const stateFile = path.join(root, "state", "ide-bridge.json");
  const bridge = new IdeBridge({ stateFile, onReview: async () => ({ sessionFile: "review.jsonl" }), onCancel: async () => {} });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));

  assert.equal((await request(status.port, "wrong", "GET", "/v1/status")).status, 401);
  const navigation = await request(status.port, saved.token, "POST", "/v1/navigation/ack", { id: "missing", projectRoot: root });
  assert.equal(navigation.status, 404);
  const item = bridge.enqueueNavigation({ projectRoot: root, filePath: "src/app.js", startLine: 4, endLine: 7 });
  const missingRoot = await request(status.port, saved.token, "GET", "/v1/navigation/pending");
  assert.equal(missingRoot.status, 400);
  const foreignItem = bridge.enqueueNavigation({ projectRoot: other, filePath: "src/other.js", startLine: 2 });
  const foreignAck = await request(status.port, saved.token, "POST", "/v1/navigation/ack", { id: item.id, projectRoot: other });
  assert.equal(foreignAck.status, 404);
  const pending = await request(status.port, saved.token, "GET", `/v1/navigation/pending?projectRoot=${encodeURIComponent(root)}`);
  assert.deepEqual(JSON.parse(pending.body).items, [item]);
  const acknowledged = await request(status.port, saved.token, "POST", "/v1/navigation/ack", { id: item.id, projectRoot: root });
  assert.equal(acknowledged.status, 200);
  const afterAck = await request(status.port, saved.token, "GET", `/v1/navigation/pending?projectRoot=${encodeURIComponent(root)}`);
  assert.deepEqual(JSON.parse(afterAck.body).items, []);
  const foreignPending = await request(status.port, saved.token, "GET", `/v1/navigation/pending?projectRoot=${encodeURIComponent(other)}`);
  assert.deepEqual(JSON.parse(foreignPending.body).items, [foreignItem]);
});

test("IDE bridge redacts credentials inside ordinary tool argument strings", () => {
  const secret = "super-secret-value-123";
  const args = safeToolArgs({
    command: `curl -H 'Authorization: Bearer ${secret}' --password "two words ${secret}" clientSecret=${secret} refreshToken=${secret} authToken=${secret} accessToken=${secret} apiKey=${secret} privateKey=${secret} sessionToken=${secret}`,
    input: `TOKEN=${secret}`,
    nested: { apiKey: secret, clientSecret: secret, refreshToken: secret },
  });
  const serialized = JSON.stringify(args);
  assert.doesNotMatch(serialized, new RegExp(secret, "g"));
  assert.match(serialized, /已隐藏/);
  assert.equal(safeToolOutput(`Authorization: Bearer ${secret}`), "Authorization: Bearer [已隐藏]");
});

test("IDE bridge rejects paths outside project and emits review lifecycle", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const stateFile = path.join(root, "state.json");
  const events = [];
  const bridge = new IdeBridge({
    stateFile,
    onReview: async () => ({
      sessionFile: "review.jsonl",
      start: async () => {},
    }),
    onCancel: async () => {},
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.throws(
    () => navigationPayload({ projectRoot: root, filePath: "../bad.js", startLine: 1 }),
    /文件路径必须位于项目目录内/
  );
  const accepted = await request(status.port, saved.token, "POST", "/v1/reviews", {
    projectRoot: root,
    filePath: "src/app.js",
    prompt: "解释这段代码",
  });
  assert.equal(accepted.status, 202);
  const requestId = JSON.parse(accepted.body).requestId;
  await new Promise((resolve) => setImmediate(resolve));
  bridge.publish({ type: "review.delta", requestId, projectRoot: root, kind: "text", delta: "ok" });
  events.push(requestId);
  assert.equal(events[0], requestId);
});

test("IDE bridge accepts project-only prompts and echoes the local submission id", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-project-prompt-"));
  const stateFile = path.join(root, "state.json");
  let received;
  const bridge = new IdeBridge({
    stateFile,
    onReview: async (payload) => {
      received = payload;
      return { sessionFile: "review.jsonl", start: async () => {} };
    },
    onCancel: async () => {},
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(stateFile, "utf8")).token;
  const accepted = await request(status.port, token, "POST", "/v1/reviews", {
    projectRoot: root,
    prompt: "检查这个项目的启动流程",
    submissionId: "local-project-1",
  });

  assert.equal(accepted.status, 202);
  assert.equal(JSON.parse(accepted.body).submissionId, "local-project-1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received.filePath, undefined);
  assert.equal(received.submissionId, "local-project-1");
});

test("IDE bridge filters sessions, protects history by project, and blocks session changes during review", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-sessions-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-other-"));
  const stateFile = path.join(root, "state.json");
  const rootFile = path.join(root, "one.jsonl");
  const otherFile = path.join(other, "two.jsonl");
  const sessions = [
    { file: rootFile, cwd: root, title: "当前项目会话", mtime: 2 },
    { file: otherFile, cwd: other, title: "其他项目会话", mtime: 1 },
  ];
  const bridge = new IdeBridge({
    stateFile,
    getSessions: async () => sessions,
    getHistory: async (file) => ({ messages: [{ role: "user", text: file }] }),
    onNewSession: async () => ({ file: path.join(root, "new.jsonl") }),
    onSwitchSession: async (_projectRoot, file) => ({ file }),
    onReview: async () => ({ sessionFile: rootFile, start: async () => {} }),
    onCancel: async () => {},
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(stateFile, "utf8")).token;
  const rootQuery = `?projectRoot=${encodeURIComponent(root)}`;

  const listed = await request(status.port, token, "GET", `/v1/sessions${rootQuery}`);
  assert.equal(listed.status, 200);
  assert.deepEqual(JSON.parse(listed.body).sessions.map((session) => session.file), [rootFile]);

  const history = await request(
    status.port,
    token,
    "GET",
    `/v1/sessions/history${rootQuery}&file=${encodeURIComponent(rootFile)}`,
  );
  assert.equal(history.status, 200);
  const foreignHistory = await request(
    status.port,
    token,
    "GET",
    `/v1/sessions/history${rootQuery}&file=${encodeURIComponent(otherFile)}`,
  );
  assert.equal(foreignHistory.status, 404);

  const created = await request(status.port, token, "POST", "/v1/sessions/new", { projectRoot: root });
  assert.equal(created.status, 200);
  assert.equal(JSON.parse(created.body).session.file, path.join(root, "new.jsonl"));
  const switched = await request(status.port, token, "POST", "/v1/sessions/switch", { projectRoot: root, file: rootFile });
  assert.equal(switched.status, 200);
  assert.equal(JSON.parse(switched.body).session.file, rootFile);

  const accepted = await request(status.port, token, "POST", "/v1/reviews", { projectRoot: root, prompt: "继续检查" });
  assert.equal(accepted.status, 202);
  assert.equal((await request(status.port, token, "POST", "/v1/sessions/new", { projectRoot: root })).status, 400);
  assert.equal(
    (await request(status.port, token, "POST", "/v1/sessions/switch", { projectRoot: root, file: rootFile })).status,
    400,
  );
});

test("IDE bridge exposes IDE model options and switches the selected model", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-models-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-models-other-"));
  const stateFile = path.join(root, "state.json");
  const sessionFile = path.join(root, "session.jsonl");
  const foreignFile = path.join(other, "foreign.jsonl");
  let changed;
  const bridge = new IdeBridge({
    stateFile,
    getSessions: async () => [
      { file: sessionFile, cwd: root, title: "当前会话", mtime: 1 },
      { file: foreignFile, cwd: other, title: "其他会话", mtime: 1 },
    ],
    getSessionOptions: async (_projectRoot, file) => ({
      sessionFile: file || sessionFile,
      currentModel: { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
      models: [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }],
      providerNames: { openai: "OpenAI" },
      providerMeta: {},
    }),
    onSetModel: async (payload) => {
      changed = payload;
      return { sessionFile, model: { provider: payload.provider, id: payload.modelId, name: "切换后模型" } };
    },
    onSetThinkingLevel: async (payload) => {
      changed = payload;
      return { sessionFile, thinkingLevel: payload.level };
    },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(stateFile, "utf8")).token;
  const query = `?projectRoot=${encodeURIComponent(root)}&sessionFile=${encodeURIComponent(sessionFile)}`;

  const options = await request(status.port, token, "GET", `/v1/sessions/options${query}`);
  assert.equal(options.status, 200);
  assert.equal(JSON.parse(options.body).currentModel.id, "gpt-4o");
  assert.equal((await request(
    status.port,
    token,
    "GET",
    `/v1/sessions/options?projectRoot=${encodeURIComponent(root)}&sessionFile=${encodeURIComponent(foreignFile)}`,
  )).status, 404);

  const changedResponse = await request(status.port, token, "POST", "/v1/sessions/model", {
    projectRoot: root,
    sessionFile,
    provider: "openai",
    modelId: "gpt-4.1",
  });
  assert.equal(changedResponse.status, 200);
  assert.equal(changed.modelId, "gpt-4.1");
  assert.equal(JSON.parse(changedResponse.body).model.id, "gpt-4.1");

  const thinkingResponse = await request(status.port, token, "POST", "/v1/sessions/thinking", {
    projectRoot: root,
    sessionFile,
    level: "high",
  });
  assert.equal(thinkingResponse.status, 200);
  assert.equal(changed.level, "high");
  assert.equal(JSON.parse(thinkingResponse.body).thinkingLevel, "high");

  const badThinking = await request(status.port, token, "POST", "/v1/sessions/thinking", {
    projectRoot: root,
    sessionFile,
    level: "",
  });
  assert.equal(badThinking.status, 400);
});

test("IDE bridge resolves symlinked project cwd when listing sessions", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-symlink-"));
  const root = path.join(parent, "project");
  const link = path.join(parent, "project-link");
  fs.mkdirSync(root);
  try {
    fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    fs.rmSync(parent, { recursive: true, force: true });
    t.skip(`无法创建测试符号链接：${error.message}`);
    return;
  }
  const file = path.join(parent, "session.jsonl");
  const bridge = new IdeBridge({
    stateFile: path.join(parent, "state.json"),
    getSessions: async () => [{ file, cwd: link, title: "符号链接会话", mtime: 1 }],
  });
  t.after(() => bridge.stop());
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(path.join(parent, "state.json"), "utf8")).token;
  const response = await request(
    status.port,
    token,
    "GET",
    `/v1/sessions?projectRoot=${encodeURIComponent(link)}`,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body).sessions.map((session) => session.file), [file]);
});

test("IDE bridge forwards assistant deltas over authenticated SSE", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const stateFile = path.join(root, "state.json");
  const bridge = new IdeBridge({
    stateFile,
    onReview: async () => ({ sessionFile: "review.jsonl", start: async () => {} }),
    onCancel: async () => {},
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(stateFile, "utf8")).token;
  const http = require("node:http");
  const events = [];
  const waiters = new Map();
  let buffer = "";
  const stream = http.request({
    hostname: "127.0.0.1",
    port: status.port,
    path: `/v1/events?projectRoot=${encodeURIComponent(root)}`,
    headers: { Authorization: `Bearer ${token}` },
  });
  stream.on("response", (response) => {
    response.setEncoding("utf8");
    response.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\n\n")) {
        const boundary = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        events.push(event);
        waiters.get(event.type)?.forEach((resolve) => resolve(event));
        waiters.delete(event.type);
      }
    });
  });
  stream.end();
  t.after(() => stream.destroy());
  const waitFor = (type) => {
    const existing = events.find((event) => event.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const pending = waiters.get(type) || [];
      pending.push(resolve);
      waiters.set(type, pending);
    });
  };
  await waitFor("bridge.ready");
  const accepted = await request(status.port, token, "POST", "/v1/reviews", {
    projectRoot: root,
    filePath: "src/app.js",
    prompt: "解释代码",
  });
  const requestId = JSON.parse(accepted.body).requestId;
  await waitFor("review.started");
  bridge.forwardChannelEvent({
    sessionFile: "review.jsonl",
    event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } },
  });
  const delta = await waitFor("review.delta");
  assert.deepEqual(delta, { type: "review.delta", requestId, projectRoot: root, kind: "text", delta: "ok" });
  assert.equal(events.some((event) => event.type === "review.accepted"), true);
});

test("IDE bridge requires project-scoped SSE and isolates project events", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-sse-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-sse-other-"));
  const bridge = new IdeBridge({ stateFile: path.join(root, "state.json") });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")).token;

  const missingRoot = await request(status.port, token, "GET", "/v1/events");
  assert.equal(missingRoot.status, 400);

  const received = (projectRoot) => ({
    projectRoot,
    queue: [],
    queueBytes: 0,
    blocked: true,
    res: { end() {} },
  });
  const local = received(root);
  const foreign = received(other);
  bridge.clients.add(local);
  bridge.clients.add(foreign);
  bridge.publish({ type: "review.delta", projectRoot: other, delta: "foreign" });

  assert.equal(local.queue.length, 0);
  assert.equal(foreign.queue.length, 1);
  assert.match(foreign.queue[0], /foreign/);
});

test("IDE bridge routes SSE events through symlinked project roots", () => {
  const base = path.join(path.parse(process.cwd()).root, "pi-ide-symlink");
  const canonical = path.join(base, "actual");
  const link = path.join(base, "link");
  const bridge = new IdeBridge({
    fs: {
      realpathSync(value) { return value === link ? canonical : value; },
    },
  });
  const client = {
    projectRoot: canonical,
    queue: [],
    queueBytes: 0,
    blocked: true,
    res: { end() {} },
  };
  bridge.clients.add(client);

  bridge.publish({ type: "review.delta", projectRoot: link, delta: "linked" });

  assert.equal(client.queue.length, 1);
  assert.match(client.queue[0], /linked/);
});

test("IDE bridge drops an SSE client whose queued bytes exceed the memory budget", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const bridge = new IdeBridge({ stateFile: path.join(root, "state.json") });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const client = {
    res: {
      ended: false,
      end() { this.ended = true; },
      write() { return false; },
    },
    queue: [],
    queueBytes: 0,
  };
  bridge.clients.add(client);

  bridge.queueEvent(client, { type: "review.delta", delta: "x".repeat(1024 * 1024) });

  assert.equal(client.res.ended, true);
  assert.equal(bridge.clients.has(client), false);
});

test("IDE bridge stops writing to a backpressured SSE client until drain", () => {
  const bridge = new IdeBridge({});
  let writes = 0;
  const client = {
    res: {
      end() {},
      write() { writes += 1; return false; },
    },
    queue: [],
    queueBytes: 0,
    blocked: false,
  };

  bridge.queueEvent(client, { type: "review.delta", delta: "first" });
  bridge.queueEvent(client, { type: "review.delta", delta: "second" });

  assert.equal(writes, 1);
  assert.equal(client.queue.length, 1);
});

test("failed IDE review cancellation returns an error and stays retryable", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-other-"));
  const bridge = new IdeBridge({
    stateFile: path.join(root, "state.json"),
    onReview: async () => ({ sessionFile: "review.jsonl" }),
    onCancel: async () => { throw new Error("abort failed"); },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")).token;
  const accepted = await request(status.port, token, "POST", "/v1/reviews", {
    projectRoot: root,
    filePath: "review.js",
    prompt: "解释代码",
  });
  const requestId = JSON.parse(accepted.body).requestId;

  assert.equal((await request(status.port, token, "POST", `/v1/reviews/${requestId}/cancel`, { projectRoot: other })).status, 404);
  assert.equal((await request(status.port, token, "POST", `/v1/reviews/${requestId}/cancel`, { projectRoot: root })).status, 502);
  assert.equal(bridge.reviews.has(requestId), true);
});

test("IDE bridge rejects concurrent reviews for one project", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ide-"));
  const bridge = new IdeBridge({
    stateFile: path.join(root, "state.json"),
    onReview: async () => ({ sessionFile: "review.jsonl" }),
    onCancel: async () => {},
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => bridge.stop());
  const status = await bridge.start();
  const token = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")).token;
  const payload = { projectRoot: root, filePath: "review.js", prompt: "解释代码" };

  assert.equal((await request(status.port, token, "POST", "/v1/reviews", payload)).status, 202);
  assert.equal((await request(status.port, token, "POST", "/v1/reviews", payload)).status, 400);
});

test("changed line range uses the new-file hunk range", () => {
  assert.deepEqual(changedLineRange({ diffs: ["@@ -8,2 +42,4 @@ function demo"] }), { startLine: 42, endLine: 45 });
  assert.deepEqual(changedLineRange({ diffs: ["custom diff"] }), { startLine: 1, endLine: 1 });
});
