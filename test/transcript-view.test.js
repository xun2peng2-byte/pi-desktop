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

test("lookup-only batches and turns have no heading, even with reasoning or nested reads", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const items = ["read", "fs.read_file", "mcp__filesystem__read_text_file", "read_image", "view_image",
    "ls", "list_directory", "glob", "grep", "find", "search", "artifact"]
    .map((name, i) => ({ toolCallId: String(i), name, status: "running", args: { action: "read", path: "hidden.txt" } }));
  const group = { kind: "activity", items };
  const turn = { items: [{ kind: "assistant", message: { text: "" } }, group] };
  for (const mode of ["standard", "compact"]) {
    policy.current = view.policyFor(mode);
    for (const closed of [false, true]) {
      group.closed = closed;
      assert.equal(context.activityGroupHeading(group).title, "");
      assert.equal(context.activityGroupHeading(group).detail, "");
      assert.equal(context.turnProcessLabel(context.turnProcessMetrics(turn)), "");
    }
  }
  policy.current = view.policyFor("detailed");
  assert.equal(context.activityGroupActivity(group).count, items.length);
  assert.equal(items[0].args.path, "hidden.txt");
  policy.current = view.policyFor("standard");
  const parent = { kind: "tool", name: "run_code", nestedTools: items };
  assert.deepEqual([...context.activityGroupActivity({items: [parent]}).categories], ["code"]);
  assert.equal(context.activityGroupActivity(group).count, 0);
});

test("only simple lookup commands are quiet, mixed commands, edits and failures remain visible", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  const cmd = command => ({ name: "bash", args: { command }, status: "done" });
  for (const command of ["Get-ChildItem", "Get-Content README.md | Select-Object -First 10", "rg --files", "cat a | head -n 2"]) {
    assert.equal(context.showToolInChat(cmd(command)), false, command);
  }
  for (const command of ["node --test", "cat a > b", "ls && npm run build", "rg --pre tool x", "Get-Content a | Set-Content b", "cat $(touch b)"]) {
    assert.equal(context.showToolInChat(cmd(command)), true, command);
  }
  for (const name of ["web_search", "web_fetch", "write", "edit", "apply_patch", "generate_image", "request_user_input", "todo", "unknown"]) {
    assert.equal(context.showToolInChat({ name }), true, name);
  }
  assert.equal(context.showToolInChat({ ...cmd("cat missing"), status: "error" }), true);
  assert.equal(context.showToolInChat({ name: "read", cancelled: true }), true);
});

test("closed groups rank visible categories only and count real commands", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  context.group = { closed: true, items: [
    { toolCallId: "1", name: "bash" }, { toolCallId: "2", name: "read_image" },
  ] };
  assert.equal(context.activityGroupSummary(context.group), "已运行命令");
  context.group.items.push({ toolCallId: "3", name: "test_run" });
  assert.equal(context.activityGroupSummary(context.group), "已运行 2 条命令");
  assert.equal(context.turnProcessMetrics({ items: [{ kind: "activity", ...context.group }] }).operations, 2);
  context.group.items = [
    { toolCallId: "1", name: "edit" }, { toolCallId: "2", name: "bash" },
    { toolCallId: "3", name: "read" }, { toolCallId: "4", name: "write" }, { toolCallId: "5", name: "edit" },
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

test("a manually opened turn with only one useful batch has no duplicate heading", () => {
  const context = loadToolActivity({ current: view.policyFor("standard") });
  const group = { kind: "activity", expanded: true, items: [{ name: "bash", args: { command: "npm test" } }] };
  const owner = { items: [group, { kind: "activity", items: [{ name: "read" }] }], manualChoice: true };
  group.processOwner = owner;
  assert.equal(context.activityGroupFlat(group), true);
  owner.items.push({ kind: "activity", items: [{ name: "edit" }] });
  assert.equal(context.activityGroupFlat(group), false);
  assert.equal(context.turnProcessLabel(context.turnProcessMetrics(owner)), "已运行命令并修改文件");
});

test("standard command rows show the operation and status without a hover popup", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const raw = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command \'node --test test/demo.js\'';
  const task = { name: "bash", args: { command: raw }, status: "running" };
  const group = { items: [task], presentationLive: true };
  assert.equal(context.activityGroupHeading(group).title, "正在思考");
  assert.equal(context.commandRowPreview(raw), "node --test test/demo.js");
  assert.equal(context.commandRowPreview("echo pwsh.exe -Command example"), "echo pwsh.exe -Command example");
  assert.equal(context.commandRowPreview("powershell -Command Get-Content a\n | Select-Object -First 1"), "Get-Content a | Select-Object -First 1");
  assert.equal(context.commandRowLabel(task), "正在运行");
  task.status = "done";
  assert.equal(context.commandRowLabel(task), "已运行");
  task.status = "error";
  assert.equal(context.commandRowLabel(task), "命令执行失败");
  const details = context.commandDetailHtml(task);
  assert.ok(details.includes(raw));
  assert.doesNotMatch(details, /data-tip/);
  assert.equal(task.args.command, raw);
  group.closed = true;
  assert.notEqual(context.activityGroupHeading(group).title, "正在思考");
});

test("live titles ignore background reads unless details are requested", () => {
  const policy = { current: view.policyFor("standard") };
  const context = loadToolActivity(policy);
  const bash = { toolCallId: "bash", name: "bash", status: "running", startedAt: 10, args: { command: "pnpm test" } };
  const read = { toolCallId: "read", name: "read", status: "running", startedAt: 20, args: { path: "src/app.js" } };
  context.group = { closed: false, items: [bash, read] };
  assert.equal(context.activityGroupSummary(context.group), "正在运行命令");
  assert.equal(context.activityGroupHeading(context.group).detail, "");
  policy.current = view.policyFor("detailed");
  assert.equal(context.activityGroupSummary(context.group), "正在读取文件");
  read.status = "done";
  assert.equal(context.activityGroupSummary(context.group), "正在运行命令");
  policy.current = view.policyFor("standard");
  bash.status = "done";
  assert.equal(context.activityGroupSummary(context.group), "已运行命令");
  context.group.closed = true;
  assert.equal(context.activityGroupSummary(context.group), "已运行命令");
});

test("detailed batches retain single-tool targets and active operation descriptions", () => {
  const context = loadToolActivity({ current: view.policyFor("detailed") });
  const heading = () => vm.runInContext("activityGroupHeading(group)", context);
  context.group = { closed: true, items: [{ toolCallId: "1", name: "bash", status: "done", args: { description: "跑测试", command: "pnpm test" } }] };
  let head = heading();
  assert.equal(head.icon, "bash");
  assert.equal(head.title, "Bash");
  assert.equal(head.detail, "跑测试");
  context.group = { closed: true, items: [{ toolCallId: "1", name: "edit", status: "done", args: { path: "src/app.js" } }] };
  head = heading();
  assert.equal(head.icon, "edit");
  assert.equal(head.title, "编辑");
  assert.equal(head.detail, "src/app.js");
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
