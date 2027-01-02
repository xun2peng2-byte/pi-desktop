"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const view = require("../src/renderer/transcript-view");

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
  };
}

test("work details default to summaries and require an explicit choice for diagnostic steps", () => {
  assert.deepEqual(view.MODES, ["compact", "standard", "detailed", "verbose"]);
  assert.equal(view.DEFAULT_MODE, "standard");
  assert.deepEqual(view.MODES.map(mode => view.policyFor(mode).showToolDetails), [false, false, true, true]);
  const pick = (mode) => {
    const { foldCompletedTurns, stepGrouping } = view.policyFor(mode);
    return { foldCompletedTurns, stepGrouping };
  };
  assert.deepEqual(pick("compact"), { foldCompletedTurns: true, stepGrouping: "collapsed" });
  assert.deepEqual(pick("standard"), { foldCompletedTurns: true, stepGrouping: "collapsed" });
  assert.deepEqual(pick("detailed"), { foldCompletedTurns: true, stepGrouping: "history" });
  assert.deepEqual(pick("verbose"), { foldCompletedTurns: false, stepGrouping: "none" });
  // 同一组选择返回同一个对象；未知值回落到默认
  assert.equal(view.policyFor("compact", "next-input"), view.policyFor("compact", "next-input"));
  assert.equal(view.policyFor("bogus", "bogus"), view.policyFor("standard", "completion"));
  assert.equal(view.policyFor("verbose", "next-input").collapseTiming, "next-input");
});

test("store persists choices, notifies once per change and tags the document root", () => {
  const storage = memoryStorage({ "piDesktop.transcriptView": "standard", "piDesktop.collapseTiming": "nonsense" });
  const doc = { documentElement: { dataset: {} } };
  const store = view.createStore(storage, doc);
  assert.equal(store.getMode(), "standard");
  assert.equal(store.getCollapseTiming(), "completion");
  assert.equal(doc.documentElement.dataset.transcriptView, "standard");

  const seen = [];
  const unsubscribe = store.subscribe((policy) => seen.push(`${policy.mode}/${policy.collapseTiming}`));
  assert.equal(store.setMode("standard"), false);
  assert.equal(store.setMode("verbose"), true);
  assert.equal(store.setCollapseTiming("next-input"), true);
  assert.equal(view.createStore(storage).getCollapseTiming(), "next-input");
  assert.equal(store.setCollapseTiming("completion"), true);
  assert.equal(store.setMode("not-a-mode"), true); // 回落到默认档
  unsubscribe();
  store.setMode("compact");
  assert.deepEqual(seen, ["verbose/completion", "verbose/next-input", "verbose/completion", "standard/completion"]);
  assert.equal(storage.data["piDesktop.transcriptView"], "compact");
  assert.equal(storage.data["piDesktop.collapseTiming"], "completion");
  assert.equal(doc.documentElement.dataset.transcriptView, "compact");
});

function loadToolActivity(policy) {
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", "src", "renderer", name), "utf8");
  const source = read("tool-activity.js");
  let seq = 0;
  const context = vm.createContext({
    document: { addEventListener() {} },
    els: { chat: { addEventListener() {} }, sessionInspectorBody: { addEventListener() {} } },
    escapeHtml: (value) => String(value),
    nextBlockId: () => `b${++seq}`,
    PiTurnSummary: require("../src/renderer/turn-summary"),
    Markdown: loadMarkdown(),
    PiThinkingFilter: { visibleMessageText: (message) => message.text || "" },
    messageHasStructuredContent: (message) => !!message.media,
    PiTranscriptView: { policy: () => policy.current, subscribe() {} },
    state: { cwd: "/work", activeFile: "/s.jsonl", blocks: [] },
  });
  vm.runInContext(read("tool-icons.js"), context);
  vm.runInContext(read("tool-visibility.js"), context);
  vm.runInContext(source, context);
  context.renderActivityGroup = () => {};
  return context;
}

function loadMarkdown() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/markdown.js"), "utf8"), { window, URL });
  return window.Markdown;
}

test("verbose keeps completed turn process visible; other modes fold it", () => {
  const policy = { current: view.policyFor("verbose") };
  const context = loadToolActivity(policy);
  const block = { kind: "turnProcess", expanded: false };
  context.block = block;
  assert.equal(vm.runInContext("turnProcessExpanded(block)", context), true);
  assert.equal(vm.runInContext("activityGroupExpanded({ expanded: false })", context), true);
  policy.current = view.policyFor("compact");
  assert.equal(vm.runInContext("turnProcessExpanded(block)", context), false);
  assert.equal(vm.runInContext("activityGroupExpanded({ expanded: false })", context), false);
});

test("next-input timing keeps the finished process open until the next prompt", () => {
  const policy = { current: view.policyFor("detailed", "next-input") };
  const context = loadToolActivity(policy);
  const user = { kind: "user", text: "改一下" };
  const activity = { kind: "activity", expanded: true, items: [{ kind: "tool", name: "bash", status: "done", args: {} }] };
  const note = { kind: "assistant", message: { text: "先看看" } };
  const activity2 = { kind: "activity", expanded: true, items: [{ kind: "tool", name: "edit", status: "done", args: {} }] };
  const final = { kind: "assistant", message: { text: "好了" } };
  context.state.blocks = [user, activity, note, activity2, final];
  context.user = user;
  const decoration = vm.runInContext("decorateCompletedTurnBlocks(state.blocks, user, { deferCollapse: true })", context);
  assert.equal(decoration.processBlock.expanded, true);
  assert.equal(decoration.processBlock.deferredCollapse, true);
  assert.equal(activity2.expanded, true);

  vm.runInContext("collapseDeferredTurnProcesses()", context);
  assert.equal(decoration.processBlock.expanded, false);
  assert.equal(decoration.processBlock.deferredCollapse, false);
  assert.equal(activity.expanded, false);
  assert.equal(activity2.expanded, false);
});

test("completion timing folds the process and its batches immediately", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const user = { kind: "user", text: "跑一下" };
  const activity = { kind: "activity", expanded: true, items: [{ kind: "tool", name: "bash", status: "done", args: {} }] };
  const final = { kind: "assistant", message: { text: "完成" } };
  context.state.blocks = [user, activity, final];
  context.user = user;
  const decoration = vm.runInContext("decorateCompletedTurnBlocks(state.blocks, user)", context);
  assert.equal(decoration.processBlock.expanded, false);
  assert.equal(decoration.processBlock.deferredCollapse, false);
  assert.equal(activity.expanded, false);
});

test("exploration-only batches coalesce into Codex exploration copy in standard mode and stay quiet when settled in compact mode", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const items = ["read", "fs.read_file", "mcp__filesystem__read_text_file", "read_image", "view_image",
    "ls", "list_directory", "glob", "grep", "find", "search", "artifact"]
    .map((name, i) => ({ toolCallId: String(i), name, status: "running", args: { action: "read", path: "hidden.txt" } }));
  const group = { kind: "activity", items, closed: false };
  const turn = { items: [{ kind: "assistant", message: { text: "" } }, group] };

  assert.equal(context.activityGroupHeading(group).title, "正在探索 1 个文件、4 次搜索、2 个目录");
  assert.equal(context.activityGroupHeading(group).detail, "");
  group.closed = true;
  for (const item of items) item.status = "done";
  assert.equal(context.activityGroupHeading(group).title, "已探索 1 个文件、4 次搜索、2 个目录");
  assert.equal(context.turnProcessLabel(context.turnProcessMetrics(turn)), "已探索 1 个文件、4 次搜索、2 个目录");

  // Single exploration item shows concrete basename / query / dir
  const singleRead = { kind: "activity", closed: false, items: [{ toolCallId: "r1", name: "read", status: "running", args: { path: "src/renderer/chat-blocks.js" } }] };
  assert.equal(context.activityGroupHeading(singleRead).title, "正在读取 chat-blocks.js");
  singleRead.closed = true;
  singleRead.items[0].status = "done";
  assert.equal(context.activityGroupHeading(singleRead).title, "已读取 chat-blocks.js");

  const singleSearch = { kind: "activity", closed: false, items: [{ toolCallId: "g1", name: "grep", status: "running", args: { pattern: "reasoning-row" } }] };
  assert.equal(context.activityGroupHeading(singleSearch).title, '正在搜索 "reasoning-row"');
  singleSearch.closed = true;
  singleSearch.items[0].status = "done";
  assert.equal(context.activityGroupHeading(singleSearch).title, '已搜索 "reasoning-row"');

  // Compact mode keeps settled read-only lookups quiet while preserving live/error lookups
  policy.current = view.policyFor("compact");
  assert.equal(context.activityGroupActivity(group).count, 0);
  assert.equal(context.activityGroupHeading(group).title, "");
  assert.equal(context.turnProcessLabel(context.turnProcessMetrics(turn)), "");

  policy.current = view.policyFor("detailed");
  assert.equal(context.activityGroupActivity(group).count, items.length);
  assert.equal(items[0].args.path, "hidden.txt");
});

test("lookup classification separates read-only shell exploration from mutating commands and failures", () => {
  const policy = { current: view.policyFor("compact") };
  const context = loadToolActivity(policy);
  const cmd = command => ({ name: "bash", args: { command }, status: "done" });
  for (const command of ["Get-ChildItem", "Get-Content README.md | Select-Object -First 10", "rg --files", "cat a | head -n 2"]) {
    assert.equal(context.isLocalLookup(cmd(command)), true, command);
    assert.equal(context.showToolInChat(cmd(command)), false, command);
  }
  for (const command of ["node --test", "cat a > b", "ls && npm run build", "rg --pre tool x", "Get-Content a | Set-Content b", "cat $(touch b)"]) {
    assert.equal(context.isLocalLookup(cmd(command)), false, command);
    assert.equal(context.showToolInChat(cmd(command)), true, command);
  }
  for (const name of ["web_search", "web_fetch", "write", "edit", "apply_patch", "generate_image", "request_user_input", "todo", "unknown"]) {
    assert.equal(context.showToolInChat({ name, status: "done" }), true, name);
  }
  assert.equal(context.showToolInChat({ ...cmd("cat missing"), status: "error" }), true);
  assert.equal(context.showToolInChat({ name: "read", status: "done", cancelled: true }), true);

  // Standard mode keeps exploration tools visible so they coalesce instead of vanishing
  policy.current = view.policyFor("standard");
  assert.equal(context.showToolInChat(cmd("Get-ChildItem")), true);
  assert.equal(context.classifyExplorationBucket(cmd("Get-ChildItem")), "list");
  assert.equal(context.classifyExplorationBucket(cmd("Get-Content README.md | Select-Object -First 10")), "file");
  assert.equal(context.classifyExplorationBucket(cmd("rg --files")), "search");
  assert.equal(context.classifyExplorationBucket({ name: "web_search", args: { query: "codex" } }), "search");
});

test("closed groups rank visible categories and count commands cleanly", () => {
  const policy = { current: view.policyFor("compact") };
  const context = loadToolActivity(policy);
  context.group = { closed: true, items: [
    { toolCallId: "1", name: "bash", status: "done" }, { toolCallId: "2", name: "read_image", status: "done" },
  ] };
  assert.equal(context.activityGroupSummary(context.group), "已运行命令");
  context.group.items.push({ toolCallId: "3", name: "test_run", status: "done" });
  assert.equal(context.activityGroupSummary(context.group), "已运行 2 条命令");
  assert.equal(context.turnProcessMetrics({ items: [{ kind: "activity", ...context.group }] }).operations, 2);

  policy.current = view.policyFor("standard");
  context.group.items = [
    { toolCallId: "1", name: "edit", status: "done" }, { toolCallId: "2", name: "bash", status: "done" },
    { toolCallId: "3", name: "write", status: "done" }, { toolCallId: "4", name: "edit", status: "done" },
  ];
  assert.equal(context.activityGroupSummary(context.group), "已修改文件，已运行命令，已写入文件");
});

test("nested calls contribute categories once and failed calls remain in the summary", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  const read = { toolCallId: "read", name: "read", status: "error" };
  context.group = { closed: true, items: [{ toolCallId: "code", name: "run_code", nestedTools: [read] }, read] };
  const categories = vm.runInContext("activityGroupActivity(group).categories", context);
  assert.deepEqual(Array.from(categories), ["code", "read"]);
  assert.equal(context.activityGroupActivity(context.group).count, 2);
  assert.equal(context.activityGroupActivity(context.group).failed, 1);
  assert.equal(context.activityGroupSummary(context.group), "操作记录");
});

test("expanded turn process flattens non-exploration batches and formats unified worked duration", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  const group = { kind: "activity", expanded: false, items: [{ name: "bash", status: "done", args: { command: "npm test" } }] };
  const exploration = { kind: "activity", expanded: false, items: [{ name: "read", status: "done", args: { path: "a.js" } }] };
  const owner = { items: [exploration, group], expanded: true, manualChoice: true, durationSec: 18 };
  group.processOwner = owner;
  exploration.processOwner = owner;
  assert.equal(context.activityGroupFlat(group), true);
  assert.equal(context.activityGroupFlat(exploration), false);
  assert.equal(context.turnProcessLabel(context.turnProcessMetrics(owner), owner), "已工作 18 秒");
  assert.equal(context.formatCodexDuration(0.4), "<1 秒");
  assert.equal(context.formatCodexDuration(125), "2 分 5 秒");
  assert.equal(context.formatCodexDuration(3660), "1 小时 1 分");
  // Without durationSec, falls back gracefully to descriptive work summary
  assert.equal(context.turnProcessLabel(context.turnProcessMetrics(owner)), "已读取文件并运行命令");
});

test("command rows use unified Codex verbs without spoofing bash as thinking", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const raw = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command \'node --test test/demo.js\'';
  const task = { name: "bash", args: { command: raw }, status: "running" };
  const group = { items: [task], presentationLive: true, closed: false };
  assert.equal(context.activityGroupHeading(group).title, "正在运行");
  assert.notEqual(context.activityGroupHeading(group).title, "正在思考");
  assert.equal(context.commandRowPreview(raw), "node --test test/demo.js");
  assert.equal(context.commandRowPreview("echo pwsh.exe -Command example"), "echo pwsh.exe -Command example");
  assert.equal(context.commandRowPreview("powershell -Command Get-Content a\n | Select-Object -First 1"), "Get-Content a | Select-Object -First 1");
  assert.equal(context.commandRowLabel(task), "正在运行");
  task.status = "done";
  assert.equal(context.commandRowLabel(task), "已运行");
  task.status = "error";
  assert.equal(context.commandRowLabel(task), "运行失败");
  task.cancelled = true;
  assert.equal(context.commandRowLabel(task), "已中断");
  const details = context.commandDetailHtml(task);
  assert.ok(details.includes(raw));
  assert.doesNotMatch(details, /data-tip/);
  assert.equal(task.args.command, raw);
});

test("live mixed batches reflect the latest active tool and coalesce exploration segments", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const bash = { toolCallId: "bash", name: "bash", status: "running", startedAt: 10, args: { command: "pnpm test" } };
  const read = { toolCallId: "read", name: "read", status: "running", startedAt: 20, args: { path: "src/app.js" } };
  context.group = { closed: false, items: [read, bash] };
  assert.equal(context.activityGroupSummary(context.group), "正在读取文件");
  assert.equal(context.activityGroupFlat(context.group), true);
  const segments = context.segmentActivityItems(context.group.items);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].kind, "exploration");
  assert.equal(segments[1].kind, "tool");
  read.status = "done";
  assert.equal(context.activityGroupSummary(context.group), "正在运行命令");
  bash.status = "done";
  context.group.closed = true;
  assert.equal(context.activityGroupSummary(context.group), "已读取文件并运行命令");
});

test("single-tool and detailed batches retain Codex verbs, targets, and active operation descriptions", () => {
  const context = loadToolActivity({ current: view.policyFor("detailed") });
  const heading = () => vm.runInContext("activityGroupHeading(group)", context);
  context.group = { closed: true, items: [{ toolCallId: "1", name: "bash", status: "done", args: { description: "跑测试", command: "pnpm test" } }] };
  let head = heading();
  assert.equal(head.icon, "bash");
  assert.equal(head.title, "已运行");
  assert.equal(head.detail, "跑测试");
  context.group = { closed: true, items: [{ toolCallId: "1", name: "edit", status: "done", args: { path: "src/app.js" } }] };
  head = heading();
  assert.equal(head.icon, "edit");
  assert.equal(head.title, "已编辑");
  assert.equal(head.detail, "src/app.js");
  context.group = { closed: true, items: [{ toolCallId: "1", name: "write", status: "done", args: { path: "src/new.js" } }] };
  head = heading();
  assert.equal(head.title, "已创建");
  context.group = { closed: false, items: [
    { toolCallId: "1", name: "bash", status: "running", startedAt: 10, args: { command: "pnpm test" } },
    { toolCallId: "2", name: "read", status: "done", startedAt: 5, args: { path: "a.js" } },
  ] };
  head = heading();
  assert.equal(head.icon, "bash");
  assert.equal(head.title, "正在运行命令");
  assert.equal(head.detail, "pnpm test");
  context.group.closed = true;
  head = heading();
  assert.equal(head.title, "已运行命令并读取文件");
  assert.equal(head.detail, "");
});

test("compact mode folds intermediate commentary instead of showing more prose than standard mode", () => {
  const policy = { current: view.policyFor("compact") };
  const context = loadToolActivity(policy);
  const note = { kind: "assistant", message: { text: "先看下配置" } };
  assert.equal(context.hasProcessNote(note), true);
  const fakeEl = {
    hidden: false,
    classList: { added: new Set(), add(c) { this.added.add(c); }, contains() { return false; } },
    attrs: new Map(),
    toggleAttribute(k, v) { this.attrs.set(k, v); },
  };
  context.syncTurnProcessItem(note, fakeEl, false);
  assert.equal(fakeEl.hidden, true);
  context.syncTurnProcessItem(note, fakeEl, true);
  assert.equal(fakeEl.hidden, false);
});

test("completed turns mark commentary, absorb final reasoning into worked turns, and tag only the latest turnActions", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const u1 = { kind: "user", text: "一", ts: 1000 };
  const f1 = { kind: "assistant", message: { text: "答复一", timestamp: 2000 } };
  const u2 = { kind: "user", text: "二", ts: 5000 };
  const c2 = { kind: "assistant", message: { text: "先检查文件", timestamp: 6000 } };
  const a2 = { kind: "activity", items: [{ kind: "tool", name: "read", status: "done", args: { path: "a.js" } }] };
  const f2 = { kind: "assistant", message: { text: "答复二", timestamp: 23000 } };
  context.state.blocks = [u1, f1, u2, c2, a2, f2];
  context.u1 = u1;
  context.u2 = u2;
  const d1 = vm.runInContext("decorateCompletedTurnBlocks(state.blocks, u1)", context);
  assert.equal(d1.processBlock, null);
  assert.equal(f1.absorbReasoning, undefined);
  assert.equal(d1.actionsBlock.isLatestTurn, true);

  const d2 = vm.runInContext("decorateCompletedTurnBlocks(state.blocks, u2)", context);
  assert.equal(d2.processBlock.durationSec, 18);
  assert.equal(c2.isCommentary, true);
  assert.equal(f2.absorbReasoning, true);
  assert.equal(d1.actionsBlock.isLatestTurn, false);
  assert.equal(d2.actionsBlock.isLatestTurn, true);
});

test("live detail prefers descriptions and tolerates incomplete argument values", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  context.item = { args: { description: "运行\n 相关测试", command: "pnpm test" } };
  assert.equal(vm.runInContext("activityDetail(item)", context), "运行 相关测试");
  context.item.args = { title: {}, questions: [{ question: "" }, { question: "选哪个？" }] };
  assert.equal(vm.runInContext("activityDetail(item)", context), "选哪个？");
});

test("Detailed flattens only the live presentation; switching modes preserves manual choice", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  context.group = { presentationLive: true, expanded: false };
  assert.equal(vm.runInContext("activityGroupExpanded(group)", context), false);
  policy.current = view.policyFor("detailed");
  assert.equal(vm.runInContext("activityGroupFlat(group)", context), true);
  assert.equal(vm.runInContext("activityGroupExpanded(group)", context), true);
  policy.current = view.policyFor("compact");
  assert.equal(vm.runInContext("activityGroupExpanded(group)", context), false);
  context.group.expanded = true;
  policy.current = view.policyFor("verbose");
  assert.equal(vm.runInContext("activityGroupExpanded(group)", context), true);
  context.group.presentationLive = false;
  policy.current = view.policyFor("standard");
  assert.equal(vm.runInContext("activityGroupExpanded(group)", context), true);
});

test("stopped turns keep the process inspectable even with completion-time folding", () => {
  const context = loadToolActivity({ current: view.policyFor("standard", "completion") });
  context.user = { kind: "user" };
  context.state.blocks = [context.user, { kind: "activity", items: [] }, { kind: "assistant", stopReason: "aborted", message: { text: "已停止" } }];
  const decoration = vm.runInContext("decorateCompletedTurnBlocks(state.blocks, user)", context);
  context.process = decoration.processBlock;
  assert.equal(decoration.processBlock.foldable, false);
  assert.equal(vm.runInContext("turnProcessExpanded(process)", context), true);
});

test("extractReasoningHeadline picks standalone bold headings while ignoring inline bold fragments", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8");
  const context = vm.createContext({
    els: { todoPanel: { addEventListener() {} } },
    PiThinkingFilter: { stripThinkingParts: (parts) => parts },
    state: {},
  });
  vm.runInContext(source, context);
  const multi = "**第一步：检查结构**\n细节...\n**第二步：合并连续探索**\n更多细节";
  assert.equal(context.extractReasoningHeadline(multi, true), "第二步：合并连续探索");
  assert.equal(context.extractReasoningHeadline(multi, false), "第一步：检查结构");
  assert.equal(context.extractReasoningHeadline("## Inspecting `app.js`\n- Checking **diff**", true), "Checking diff");
  assert.equal(context.extractReasoningHeadline("## Inspecting `app.js`\n- Checking **diff**", false), "Inspecting app.js");
  assert.equal(context.extractReasoningHeadline("### `chat-blocks.js` 分析\n后续行", false), "chat-blocks.js 分析");
  assert.equal(context.extractReasoningHeadline("   \n  ", true), "");
  assert.equal(context.extractReasoningHeadline("a".repeat(80), true).length, 60);
});

test("worked turn process suppresses absorbed and bare thinking-only blocks while preserving commentary", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const makeFakeEl = () => ({
    hidden: false,
    classList: { added: new Set(), add(c) { this.added.add(c); }, contains() { return false; } },
    attrs: new Map(),
    toggleAttribute(k, v) { this.attrs.set(k, v); },
  });
  const owner = { hasOperations: true };
  const absorbed = { kind: "assistant", absorbedIntoActivity: true, processOwner: owner, message: { text: "" } };
  const bareThink = { kind: "assistant", processOwner: owner, message: { text: "" } };
  const commentary = { kind: "assistant", isCommentary: true, absorbReasoning: true, processOwner: owner, message: { text: "先看下渲染逻辑" }, partEls: [{ type: "thinking", empty: false, expanded: false, el: { hidden: false } }] };

  assert.equal(context.hasProcessNote(absorbed), false);
  const absorbedEl = makeFakeEl();
  const bareEl = makeFakeEl();
  const commentaryEl = makeFakeEl();
  context.syncTurnProcessItem(absorbed, absorbedEl, true);
  context.syncTurnProcessItem(bareThink, bareEl, true);
  context.syncTurnProcessItem(commentary, commentaryEl, true);
  assert.equal(absorbedEl.hidden, true);
  assert.equal(bareEl.hidden, true);
  assert.equal(commentaryEl.hidden, false);
  assert.equal(commentary.partEls[0].el.hidden, true);
});
