"use strict";

// 智能界面（DIL）：编译器、沙箱 Worker 运行时、回答拆分、状态存储与回灌、沙箱运行页。
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { compile } = require("../src/main/genui/compiler");
const { GENUI_GUIDANCE, GENUI_EXAMPLE } = require("../src/main/genui/guidance");
const { GenuiStateStore, changesToContext, normalizeState, MAX_VIEWS_PER_SESSION } = require("../src/main/genui/state-store");
const { buildRunnerPage, createRunnerProtocolHandler, RUNNER_SCHEME_PRIVILEGE } = require("../src/main/genui/runner");
const { createCompileCache, registerGenuiIpc } = require("../src/main/genui/ipc");
const { ArtifactBridge } = require("../src/main/artifact-bridge");
const { AGENT_GUIDANCE } = require("../src/main/agent-guidance");
const { isBlockedGenuiNavigation } = require("../src/main/ipc-security");
const GenuiSegments = require("../src/renderer/genui-segments");

const ROOT = path.join(__dirname, "..");
const WORKER_SOURCE = fs.readFileSync(path.join(ROOT, "src", "main", "genui", "sandbox", "worker.js"), "utf8");
const FIXTURES = path.join(__dirname, "fixtures", "genui");
const SOURCES = fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".dil.md")).map((f) => [f, fs.readFileSync(path.join(FIXTURES, f), "utf8")]);

const parses = (code) => {
  try {
    new vm.Script(`(function(){${code}\n})`);
    return true;
  } catch {
    return false;
  }
};

/** 在 Node 里按 Worker 的样子运行沙箱运行时：全局对象即 self，只有 postMessage / addEventListener。 */
function bootWorker() {
  const posted = [];
  let listener = null;
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    fetch: () => Promise.resolve("network"),
    postMessage: (msg) => posted.push(JSON.parse(JSON.stringify(msg))),
    addEventListener: (type, fn) => {
      if (type === "message") listener = fn;
    },
  });
  context.self = context;
  vm.runInContext(WORKER_SOURCE, context, { filename: "genui-worker.js" });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    posted,
    context,
    flush,
    async send(data) {
      listener({ data: { __genui: true, ...data } });
      await flush();
      await flush();
    },
    last(kind) {
      for (let i = posted.length - 1; i >= 0; i--) if (posted[i].kind === kind) return posted[i];
      return null;
    },
  };
}

function find(tree, predicate) {
  const stack = tree ? [tree] : [];
  while (stack.length) {
    const node = stack.shift();
    if (predicate(node)) return node;
    if (Array.isArray(node.c)) stack.push(...node.c);
  }
  return null;
}

const textOf = (node) => (node.t === "#text" ? node.v : (node.c || []).map(textOf).join(""));

// ---------------------------------------------------------------------------
// 编译器
// ---------------------------------------------------------------------------

test("guidance example compiles cleanly and declares semantic state keys", () => {
  const result = compile(GENUI_EXAMPLE);
  assert.equal(result.diagnosticSummary, "clean");
  assert.deepEqual(result.stateKeys, ["plan", "seats", "yearly"]);
  assert.match(result.code, /DIL\.useState\(5,\{key:"seats"\}\)/);
  assert.match(result.code, /function DilChartContentPropShim/);
  assert.ok(parses(result.code));
  assert.ok(AGENT_GUIDANCE.includes(GENUI_GUIDANCE), "DIL 方言说明注入系统提示词");
  assert.ok(GENUI_GUIDANCE.includes(GENUI_EXAMPLE));
  assert.match(GENUI_GUIDANCE, /与 artifact 工具并存/);
});

test("text is hoisted to the constant pool and code blocks stay raw text", () => {
  const result = compile("你好，世界\n\n<box><code>for i := 0; i &lt; n; i++ { wg.Add(1) }</code></box>");
  assert.equal(result.diagnosticSummary, "clean");
  assert.ok(Object.values(result.constants).includes("for i := 0; i < n; i++ { wg.Add(1) }"));
  assert.ok(!result.code.includes("你好，世界"));
});

test("broken fragments degrade locally and every streamed prefix still parses", () => {
  const invalid = compile("<box><text>{a b c}</text><text>ok</text></box>");
  assert.ok(invalid.diagnostics.some((d) => d.code === "invalid_expression"));
  assert.ok(parses(invalid.code));
  const repaired = compile('<slider value={budget} onChange={setBudget} min={10} max={90}/>');
  assert.ok(repaired.diagnostics.some((d) => d.code === "implicit_state" && d.name === "budget"));
  assert.deepEqual(repaired.stateKeys, ["budget"]);
  for (const [name, source] of [["example", GENUI_EXAMPLE], ...SOURCES]) {
    for (let n = 1; n <= source.length; n += 13) {
      const result = compile(source.slice(0, n));
      assert.ok(parses(result.code), `${name} prefix ${n}`);
      assert.ok(!result.diagnostics.some((d) => d.code === "invalid_program"), `${name} prefix ${n} fell back to text`);
    }
  }
});

test("oversized sources are truncated and non-strings compile to an empty program", () => {
  const big = compile(`<text>${"x".repeat(210 * 1024)}</text>`);
  assert.ok(big.diagnostics.some((d) => d.code === "source_truncated"));
  const empty = compile(undefined);
  assert.equal(empty.sourceLength, 0);
  assert.ok(parses(empty.code));
});

test("compile cache returns the same result for repeated streamed prefixes", () => {
  const cached = createCompileCache(2);
  const a = cached("<text>a</text>");
  assert.equal(cached("<text>a</text>"), a);
  cached("<text>b</text>");
  cached("<text>c</text>");
  assert.notEqual(cached("<text>a</text>"), a, "LRU evicts the oldest entry");
});

// ---------------------------------------------------------------------------
// 沙箱 Worker 运行时
// ---------------------------------------------------------------------------

test("worker renders a serializable tree, round-trips handlers and reports keyed state", async () => {
  const worker = bootWorker();
  assert.equal(worker.posted[0].kind, "ready");
  const result = compile(GENUI_EXAMPLE);
  await worker.send({ kind: "create", program: result.code, constants: result.constants });
  const first = worker.last("snapshot");
  assert.equal(first.error, null);
  assert.equal(textOf(find(first.tree, (n) => n.t === "title" && n.p.size === "xl")), "$12,000");
  assert.deepEqual(worker.last("state"), { __genui: true, kind: "state", state: { plan: "pro", seats: 5, yearly: false }, reason: "initial" });
  const slider = find(first.tree, (n) => n.t === "slider");
  assert.ok(slider.p.onChange.__dilFn);
  await worker.send({ kind: "trigger", fnId: slider.p.onChange.__dilFn, args: [10] });
  assert.equal(textOf(find(worker.last("snapshot").tree, (n) => n.t === "title" && n.p.size === "xl")), "$24,000");
  assert.deepEqual(worker.last("state").state, { plan: "pro", seats: 10, yearly: false });
  assert.equal(worker.last("state").reason, "event");
  // 流式中的新源码保留已有状态
  await worker.send({ kind: "update", program: result.code, constants: result.constants });
  assert.equal(textOf(find(worker.last("snapshot").tree, (n) => n.t === "title" && n.p.size === "xl")), "$24,000");
});

test("worker seeds saved view state and only allows GenUI actions inside user events", async () => {
  const worker = bootWorker();
  const source = '{@body const [n,setN] = DIL.useState(1)}\n{@body GenUI.sendMessage("render-time")}\n' +
    '<box><text>n={n}</text><button onClick={()=>{GenUI.copy("v"+n);setN(n+1)}}>go</button></box>';
  const result = compile(source);
  await worker.send({ kind: "create", program: result.code, constants: result.constants, initialState: { n: 7 } });
  assert.equal(textOf(find(worker.last("snapshot").tree, (n) => n.t === "text")), "n=7");
  assert.equal(worker.last("action"), null, "渲染期间调用 GenUI 被忽略");
  const button = find(worker.last("snapshot").tree, (n) => n.t === "button");
  await worker.send({ kind: "trigger", fnId: button.p.onClick.__dilFn, args: [] });
  assert.deepEqual(worker.last("action"), { __genui: true, kind: "action", name: "copy", args: ["v7"] });
  assert.equal(textOf(find(worker.last("snapshot").tree, (n) => n.t === "text")), "n=8");
});

test("worker lockdown hides network and messaging globals from model code", async () => {
  const worker = bootWorker();
  assert.equal(worker.context.fetch, undefined);
  assert.equal(worker.context.postMessage, undefined);
  const source = '{@body const probe = typeof fetch + "," + typeof postMessage + "," + typeof self.postMessage}\n<text>{probe}</text>';
  const result = compile(source);
  await worker.send({ kind: "create", program: result.code, constants: result.constants });
  assert.equal(textOf(worker.last("snapshot").tree), "undefined,undefined,undefined");
});

test("worker reports render errors without dropping the last good tree and caps runaway output", async () => {
  const worker = bootWorker();
  await worker.send({ kind: "create", program: 'DIL.render(__dil.jsx("text",null,"ok"))', constants: {} });
  await worker.send({ kind: "update", program: 'throw new Error("boom")', constants: {} });
  const failed = worker.last("snapshot");
  assert.equal(failed.error.message, "boom");
  assert.equal(textOf(failed.tree), "ok");
  await worker.send({ kind: "update", program: 'DIL.render(__dil.jsx("box",null,Array.from({length:9000},(_, i)=>__dil.jsx("text",null,"r"+i))))', constants: {} });
  const capped = worker.last("snapshot").tree;
  assert.ok(capped.c.length < 4100, "节点数有上限");
  await worker.send({ kind: "trigger", fnId: "missing", args: [] });
});

test("every fixture streams through one worker without failures and ends interactive", async () => {
  for (const [name, source] of SOURCES) {
    const worker = bootWorker();
    let started = false;
    for (let n = 200; n <= source.length + 200; n += 397) {
      const result = compile(source.slice(0, n));
      await worker.send({ kind: started ? "update" : "create", program: result.code, constants: result.constants });
      started = true;
    }
    assert.deepEqual(worker.posted.filter((m) => m.kind === "failure"), [], name);
    assert.ok(worker.posted.filter((m) => m.kind === "snapshot").every((m) => !m.error), `${name} render errors`);
    assert.match(JSON.stringify(worker.last("snapshot").tree), /"__dilFn"/, `${name} has controls`);
  }
});

// ---------------------------------------------------------------------------
// 回答拆分
// ---------------------------------------------------------------------------

test("assistant text splits into markdown and dil segments in order", () => {
  const text = "先看这个：\n\n```dil\n<text>a</text>\n```\n\n结论。\n\n```js\nconst s = \"```dil\";\n```\n\n~~~genui\n<text>b</text>";
  assert.equal(GenuiSegments.hasBlocks(text), true);
  assert.deepEqual(GenuiSegments.split(text), [
    { kind: "md", text: "先看这个：" },
    { kind: "dil", source: "<text>a</text>", closed: true },
    { kind: "md", text: "结论。\n\n```js\nconst s = \"```dil\";\n```" },
    { kind: "dil", source: "<text>b</text>", closed: false },
  ]);
  assert.equal(GenuiSegments.hasBlocks("```js\n```dil\n```"), false, "其他代码块里的 ```dil 不算界面");
  assert.equal(GenuiSegments.hasBlocks("普通回答"), false);
  assert.equal(GenuiSegments.hasBlocks(null), false);
});

test("summaries replace interface source with a short label", () => {
  const { preview } = require("../src/main/remote-sessions");
  const answer = "看这里\n\n```dil\n{@body const [n,setN] = DIL.useState(1)}\n<box><title size=\"lg\">房贷计算器</title></box>\n```\n\n结束";
  assert.equal(GenuiSegments.plainText(answer), "看这里\n\n［交互界面：房贷计算器］\n\n结束");
  assert.equal(GenuiSegments.plainText("```dil\n<text>x</text>\n```"), "［交互界面］");
  assert.equal(GenuiSegments.plainText("普通回答"), "普通回答");
  assert.equal(GenuiSegments.plainText(undefined), "");
  assert.equal(preview(answer), "看这里 ［交互界面：房贷计算器］ 结束");
});

// ---------------------------------------------------------------------------
// 状态存储与回灌
// ---------------------------------------------------------------------------

function tempStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "genui-state-"));
  return { root, store: new GenuiStateStore({ root }) };
}

test("state store keeps a baseline, detects user changes and delivers each change once", () => {
  const { root, store } = tempStore();
  try {
    const file = "/sessions/a.jsonl";
    assert.deepEqual(store.save(file, { key: "1:0:0", state: { amount: 100, years: 30 }, reason: "initial", label: "房贷" }), { modified: false });
    assert.deepEqual(store.takeChanges(file), []);
    store.save(file, { key: "1:0:0", state: { amount: 100, years: 30, rate: 3 }, reason: "shape" });
    assert.deepEqual(store.save(file, { key: "1:0:0", state: { amount: 300, years: 20, rate: 3 }, reason: "event", hash: "abc" }), { modified: true });
    const changes = store.takeChanges(file);
    assert.deepEqual(changes, [{ key: "1:0:0", label: "房贷", state: { amount: 300, years: 20, rate: 3 }, changed: ["amount", "years"] }]);
    assert.deepEqual(store.takeChanges(file), [], "送达后不重复");
    // 重新打开：从磁盘读取，渲染层按键或源码指纹恢复
    const reopened = new GenuiStateStore({ root });
    assert.deepEqual(reopened.list(file), { "1:0:0": { state: { amount: 300, years: 20, rate: 3 }, hash: "abc" } });
    // 恢复后的首次上报不是用户操作，基线保持原值
    reopened.save(file, { key: "1:0:0", state: { amount: 300, years: 20, rate: 3 }, reason: "initial" });
    assert.deepEqual(reopened.takeChanges(file), []);
    reopened.save(file, { key: "1:0:0", state: { amount: 300, years: 25, rate: 3 }, reason: "event" });
    assert.deepEqual(reopened.takeChanges(file)[0].changed, ["amount", "years"]);
    const context = changesToContext(changes);
    assert.match(context, /genui_state_snapshots/);
    assert.match(context, /「房贷」：\{"amount":300,"years":20,"rate":3\}（用户改动：amount、years）/);
    assert.equal(changesToContext([]), "");
    assert.deepEqual(store.list(""), {});
    assert.deepEqual(store.takeChanges(""), []);
    store.remove(file);
    assert.deepEqual(store.list(file), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("state store rejects invalid input and bounds what it keeps", () => {
  const { root, store } = tempStore();
  try {
    assert.throws(() => store.save("", { key: "a", state: {} }), /会话文件/);
    assert.throws(() => store.save("f", { key: "../x", state: {} }), /界面键无效/);
    assert.throws(() => store.save("f", { key: "a", state: {}, reason: "boot" }), /reason/);
    assert.throws(() => normalizeState([1]), /对象/);
    assert.throws(() => normalizeState({ big: "x".repeat(17 * 1024) }), /过大/);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.throws(() => normalizeState(cyclic), /JSON/);
    assert.deepEqual(normalizeState({ f: () => 1, n: 1 }), { n: 1 });
    for (let i = 0; i <= MAX_VIEWS_PER_SESSION; i++) store.save("f", { key: `k${i}`, state: { i }, reason: "initial" });
    assert.equal(Object.keys(store.list("f")).length, MAX_VIEWS_PER_SESSION);
    const long = changesToContext(Array.from({ length: 80 }, (_, i) => ({ key: `k${i}`, label: "", state: { text: "y".repeat(200) }, changed: ["text"] })));
    assert.match(long, /其余界面状态过长/);
    assert.match(long, /界面 k0/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bridge hands pending view state to the pi extension through the agent path mapping", () => {
  const { root, store } = tempStore();
  try {
    store.save("/host/s.jsonl", { key: "1:0:0", state: { tab: "a" }, reason: "initial" });
    store.save("/host/s.jsonl", { key: "1:0:0", state: { tab: "b" }, reason: "event" });
    const bridge = new ArtifactBridge({ store: {}, genuiStates: store, mapAgentPath: (value) => value.replace("/agent", "/host") });
    const result = bridge.handle({ action: "genui-state", sessionFile: "/agent/s.jsonl" });
    assert.equal(result.count, 1);
    assert.match(result.context, /\{"tab":"b"\}/);
    assert.deepEqual(bridge.handle({ action: "genui-state", sessionFile: "/agent/s.jsonl" }), { ok: true, action: "genui-state", count: 0, context: "" });
    assert.equal(new ArtifactBridge({ store: {} }).handle({ action: "genui-state", sessionFile: "x" }).count, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("genui IPC compiles and reads/writes state with uniform results", async () => {
  const { root, store } = tempStore();
  const handlers = new Map();
  try {
    registerGenuiIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, store });
    const compiled = await handlers.get("genui:compile")(null, { source: GENUI_EXAMPLE });
    assert.equal(compiled.ok, true);
    assert.deepEqual(compiled.stateKeys, ["plan", "seats", "yearly"]);
    assert.equal(compiled.diagnosticSummary, "clean");
    assert.deepEqual(await handlers.get("genui:state:save")(null, { sessionFile: "f", key: "1:0:0", state: { a: 1 }, reason: "initial" }), { ok: true, modified: false });
    assert.deepEqual(await handlers.get("genui:state:list")(null, { sessionFile: "f" }), { ok: true, views: { "1:0:0": { state: { a: 1 }, hash: "" } } });
    const failed = await handlers.get("genui:state:save")(null, { sessionFile: "f", key: "bad key", state: {} });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /界面键无效/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 沙箱运行页
// ---------------------------------------------------------------------------

test("runner page pins its bootstrap by hash and allows no network", async () => {
  const { html, csp } = buildRunnerPage();
  const script = fs.readFileSync(path.join(ROOT, "src", "main", "genui", "sandbox", "frame.js"), "utf8");
  const hash = crypto.createHash("sha256").update(script, "utf8").digest("base64");
  assert.match(csp, /^default-src 'none'; /);
  assert.ok(csp.includes(`script-src 'sha256-${hash}' 'unsafe-eval'`));
  assert.ok(csp.includes("worker-src blob: data:"));
  assert.ok(!/connect-src|img-src|font-src|unsafe-inline/.test(csp));
  assert.ok(html.includes(`<script>${script}</script>`));
  assert.ok(html.includes('<template id="genui-worker-source">'));
  assert.equal(html.match(/<script>/g).length, 1, "worker source travels inert, never as a script tag");
  assert.equal(new vm.Script(script).constructor.name, "Script");
  assert.deepEqual(RUNNER_SCHEME_PRIVILEGE, { scheme: "pi-genui", privileges: { standard: true, secure: true } });

  const handle = createRunnerProtocolHandler();
  const ok = await handle({ url: "pi-genui://runner/" });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-security-policy"), csp);
  assert.equal((await handle({ url: "pi-genui://runner/other" })).status, 404);
  assert.equal((await handle({ url: "pi-genui://elsewhere/" })).status, 404);
  assert.equal((await handle({ url: "not a url" })).status, 404);
});

test("the runner iframe can never navigate away", () => {
  const frame = { url: "pi-genui://runner/" };
  assert.equal(isBlockedGenuiNavigation({ isMainFrame: false, frame, url: "https://example.com/" }), true);
  assert.equal(isBlockedGenuiNavigation({ isMainFrame: false, frame, url: "pi-genui://runner/" }), false);
  assert.equal(isBlockedGenuiNavigation({ isMainFrame: true, frame, url: "https://example.com/" }), false);
  assert.equal(isBlockedGenuiNavigation({ isMainFrame: false, frame: { url: "pi-artifact://x/v1" }, url: "https://example.com/" }), false);
  assert.equal(isBlockedGenuiNavigation(null), false);
});
