"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  CANCEL_TEXT, PLAN_CUSTOM_TYPE, PLAN_REVIEW_OPTIONS, PLAN_REVIEW_TITLE,
  approvedText, bashProblem, parsePlanDecision, planBlockReason, reviseText, splitCommand,
} = require("../src/main/extensions/plan-mode-core");
const { PlanModeStore, registerPlanModeIpc } = require("../src/main/plan-modes");
const { ArtifactStore } = require("../src/main/artifact-store");
const { ArtifactBridge } = require("../src/main/artifact-bridge");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("plan mode lets read-only shell commands through", () => {
  for (const command of [
    "ls -la", "pwd", "cat src/a.js | head -40", "rg -n 'TODO' src", "git status && git log --oneline -5", "git diff HEAD~1 -- src",
    "git branch -a", "git tag", "git remote -v", "git config --get user.name", "find . -name '*.ts' -not -path './node_modules/*'",
    "sed -n '1,80p' README.md", "awk '{print $1}' a.txt", "npm ls --depth=0", "node --version", "curl -s https://example.com",
    "wget -qO- https://example.com", "ls 2>/dev/null", "cat a 2>&1 | tail", "FOO=1 git diff", "cd src && ls", "jq '.name' package.json",
  ]) {
    assert.equal(bashProblem(command), null, command);
  }
});

test("plan mode blocks commands that write, install, run code or can't be verified", () => {
  for (const [command, reason] of [
    ["echo hi > out.txt", /写进文件/],
    ["cat a >> b", /写进文件/],
    ["ls &> log.txt", /写进文件/],
    ["rm -rf build", /rm 不在只读命令白名单/],
    ["mkdir x && touch x/y", /mkdir/],
    ["find . -name '*.log' -delete", /find/],
    ["find . -exec rm {} \;", /find/],
    ["fd x -x rm", /fd/],
    ["sed -i 's/a/b/' f", /sed -i/],
    ["sed -n 'w out' f", /sed 脚本/],
    ["awk '{system(\"rm x\")}' f", /awk/],
    ["git commit -m x", /git commit/],
    ["git checkout -b feature", /git checkout/],
    ["git branch feature", /git branch/],
    ["git tag -d v1", /git tag/],
    ["git -c core.pager='sh -c id' log", /git -c/],
    ["git diff --output=patch.diff", /写文件/],
    ["git stash", /git stash/],
    ["npm install left-pad", /npm install/],
    ["npm audit fix", /audit fix/],
    ["pnpm add x", /pnpm add/],
    ["node -e 'require(\"fs\").rmSync(\"x\")'", /只允许查看版本/],
    ["python3 script.py", /只允许查看版本/],
    ["curl -o f https://x", /curl/],
    ["curl -X POST https://x", /curl/],
    ["wget https://x", /wget/],
    ["env rm x", /env/],
    ["xargs rm < files", /xargs/],
    ["sudo ls", /sudo/],
    ["bash -c 'rm x'", /bash/],
    ["cat $(ls)", /命令替换/],
    ["cat `ls`", /命令替换/],
    ["echo 'unterminated", /未闭合/],
  ]) {
    assert.match(bashProblem(command) || "", reason, command);
  }
});

test("shell splitting respects quotes and harmless redirects", () => {
  assert.deepEqual(splitCommand("git log --format='%h %s' | head -3 && echo \"a;b\""), {
    segments: [["git", "log", "--format=%h %s"], ["head", "-3"], ["echo", "a;b"]],
    redirect: false,
  });
  assert.equal(splitCommand("make 2>&1 >/dev/null").redirect, false);
  assert.equal(splitCommand("echo x 1>out").redirect, true);
  assert.equal(splitCommand("echo 'a > b'").redirect, false);
});

test("plan mode blocks writing tools and browser actions but keeps reading tools", () => {
  for (const tool of ["edit", "write", "apply_patch", "generate_image", "ssh_exec", "ssh_transfer", "test_run", "powershell"]) {
    assert.match(planBlockReason(tool, {}), /^计划模式：这次调用被拦截/, tool);
  }
  for (const tool of ["read", "grep", "find", "ls", "artifact", "database", "describe_image", "todo_batch", "test_status", "mcp__docs__search"]) {
    assert.equal(planBlockReason(tool, {}), null, tool);
  }
  assert.equal(planBlockReason("browser", { action: "snapshot" }), null);
  assert.equal(planBlockReason("browser", { action: "goto" }), null);
  assert.match(planBlockReason("browser", { action: "click" }), /浏览器 click/);
  assert.match(planBlockReason("browser", { action: "screenshot" }), /浏览器 screenshot/);
  assert.equal(planBlockReason("bash", { command: "git status" }), null);
  assert.match(planBlockReason("bash", { command: "git push" }), /exit_plan_mode/);
});

test("plan mode state persists per session and the extension reads and switches it through the desktop bridge", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "plan.json");
  const planModes = new PlanModeStore({ file });
  assert.equal(planModes.isOn("/s/a.jsonl"), false);
  assert.equal(planModes.set("/s/a.jsonl", true), true);
  assert.equal(new PlanModeStore({ file }).isOn("/s/a.jsonl"), true, "重启后保持");
  assert.throws(() => planModes.set("", true), /会话文件/);

  const changes = [];
  const bridge = new ArtifactBridge({
    store: new ArtifactStore({ root: path.join(dir, "artifacts") }),
    planModes,
    mapAgentPath: (value) => value.replace(/^\/agent/, ""),
    onPlanChange: (change) => changes.push(change),
  });
  assert.deepEqual(bridge.handle({ action: "plan-state", sessionFile: "/agent/s/a.jsonl" }), { ok: true, action: "plan-state", plan: true });
  assert.equal(bridge.handle({ action: "plan-state", sessionFile: "/agent/s/b.jsonl" }).plan, false);

  // 模型批准后关闭 / 主动进入：写回桌面端（路径映射成主机路径）并通知界面
  assert.deepEqual(bridge.handle({ action: "plan-set", sessionFile: "/agent/s/a.jsonl", on: false }), { ok: true, action: "plan-set", plan: false });
  assert.equal(planModes.isOn("/s/a.jsonl"), false);
  assert.equal(bridge.handle({ action: "plan-set", sessionFile: "/agent/s/b.jsonl", on: true }).plan, true);
  assert.deepEqual(changes, [{ sessionFile: "/s/a.jsonl", on: false }, { sessionFile: "/s/b.jsonl", on: true }]);
  assert.throws(() => bridge.handle({ action: "plan-set", on: true }), /计划模式不可用/);
  assert.throws(() => new ArtifactBridge({ store: new ArtifactStore({ root: path.join(dir, "a2") }) }).handle({ action: "plan-set", sessionFile: "/s/a.jsonl", on: true }), /计划模式不可用/);
});

test("plan review answers are parsed into approve, revise or cancel", () => {
  assert.equal(PLAN_REVIEW_TITLE, "pi-desktop:plan-review");
  assert.deepEqual(parsePlanDecision(JSON.stringify({ decision: "approve" })), { decision: "approve", plan: "" });
  assert.deepEqual(parsePlanDecision(JSON.stringify({ decision: "approve", plan: "# 新方案" })), { decision: "approve", plan: "# 新方案" });
  assert.deepEqual(parsePlanDecision(JSON.stringify({ decision: "revise", feedback: "  先别动数据库 " })), { decision: "revise", feedback: "先别动数据库" });
  // 没走桌面卡片（如通用选择弹窗）时直接回的是选项文字
  assert.deepEqual(parsePlanDecision(PLAN_REVIEW_OPTIONS[0]), { decision: "approve" });
  assert.deepEqual(parsePlanDecision(PLAN_REVIEW_OPTIONS[1]), { decision: "revise", feedback: "" });
  for (const raw of [undefined, null, "", "随便", "{\"decision\":\"delete\"}", "{bad json"]) {
    assert.deepEqual(parsePlanDecision(raw), { decision: "cancel" }, String(raw));
  }

  assert.match(approvedText(""), /计划模式已关闭[\s\S]*开始实施/);
  assert.doesNotMatch(approvedText(""), /修改了方案/);
  assert.match(approvedText("# 改过的方案"), /以下面这版为准：\n\n# 改过的方案$/);
  assert.match(reviseText("拆成两步"), /拆成两步[\s\S]*仍在计划模式[\s\S]*exit_plan_mode/);
  assert.match(reviseText(""), /先问清楚/);
  assert.match(CANCEL_TEXT, /不要开始实施/);
});

test("plan mode IPC reads and toggles the per-session flag", async (t) => {
  const store = new PlanModeStore({ file: path.join(tempDir(t), "plan.json") });
  const handlers = new Map();
  const changes = [];
  registerPlanModeIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, store, onChange: (change) => changes.push(change) });
  assert.deepEqual(await handlers.get("planMode:get")({}, { sessionFile: "/s/x.jsonl" }), { ok: true, on: false });
  assert.deepEqual(await handlers.get("planMode:set")({}, { sessionFile: "/s/x.jsonl", on: true }), { ok: true, on: true });
  assert.deepEqual(await handlers.get("planMode:get")({}, { sessionFile: "/s/x.jsonl" }), { ok: true, on: true });
  assert.equal((await handlers.get("planMode:set")({}, { on: true })).ok, false);
  assert.deepEqual(changes, [{ sessionFile: "/s/x.jsonl", on: true }]);
});

/** 加载计划模式扩展并接上一个真实的本地桥（临时目录），返回钩子、工具和开关存储。 */
async function loadPlanExtension(t) {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const root = path.join(__dirname, "..");
  const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "plan-mode.ts")], root);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions[0];
  const dir = tempDir(t);
  const planModes = new PlanModeStore({ file: path.join(dir, "plan.json") });
  const changes = [];
  const bridge = new ArtifactBridge({
    store: new ArtifactStore({ root: path.join(dir, "artifacts") }),
    planModes,
    onPlanChange: (change) => changes.push(change),
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const previous = { bridge: process.env.PI_DESKTOP_ARTIFACT_BRIDGE, token: process.env.PI_DESKTOP_ARTIFACT_TOKEN };
  Object.assign(process.env, bridge.environment());
  t.after(() => {
    for (const [key, value] of [["PI_DESKTOP_ARTIFACT_BRIDGE", previous.bridge], ["PI_DESKTOP_ARTIFACT_TOKEN", previous.token]]) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return {
    handler: (name) => extension.handlers.get(name)[0],
    tool: (name) => extension.tools.get(name).definition,
    planModes,
    changes,
  };
}

test("plan mode extension injects a hidden instruction, blocks writes live and drops stale instructions", async (t) => {
  const { handler, planModes } = await loadPlanExtension(t);
  const beforeStart = handler("before_agent_start");
  const toolCall = handler("tool_call");
  const context = handler("context");
  const ctx = { sessionManager: { getSessionFile: () => "/s/plan.jsonl" } };
  const stale = { role: "custom", customType: PLAN_CUSTOM_TYPE, content: "【计划模式】" };
  const user = { role: "user", content: "hi" };

  assert.equal(await beforeStart({}, ctx), undefined, "关着时不注入");
  assert.equal(await toolCall({ toolName: "edit", input: {} }, ctx), undefined, "关着时不拦");
  assert.deepEqual((await context({ messages: [stale, user] }, ctx)).messages, [user], "关着时历史里的计划说明不再发给模型");

  planModes.set("/s/plan.jsonl", true);
  const injected = await beforeStart({}, ctx);
  assert.equal(injected.message.customType, PLAN_CUSTOM_TYPE);
  assert.equal(injected.message.display, false);
  assert.match(injected.message.content, /【计划模式】[\s\S]*只读[\s\S]*exit_plan_mode/);
  assert.doesNotMatch(injected.message.content, /artifact|按此执行/, "方案不再写成 Artifact 文档");
  assert.equal(await context({ messages: [stale, user] }, ctx), undefined, "开着时保留说明");
  assert.match((await toolCall({ toolName: "edit", input: {} }, ctx)).reason, /计划模式/);
  assert.equal((await toolCall({ toolName: "bash", input: { command: "rm -rf src" } }, ctx)).block, true);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "git log -3" } }, ctx), undefined);
  assert.equal(await toolCall({ toolName: "read", input: { path: "a" } }, ctx), undefined);
  assert.equal(await toolCall({ toolName: "exit_plan_mode", input: { plan: "x" } }, ctx), undefined, "提交方案本身不拦");

  // 用户在回复进行中关掉计划模式：下一次会被拦的调用实时确认后放行
  planModes.set("/s/plan.jsonl", false);
  assert.equal(await toolCall({ toolName: "write", input: {} }, ctx), undefined);
});

test("exit_plan_mode waits for the user's review and approval turns plan mode off", async (t) => {
  const { tool, planModes, changes } = await loadPlanExtension(t);
  const exitPlan = tool("exit_plan_mode");
  assert.deepEqual(Object.keys(exitPlan.parameters.properties), ["plan"]);
  const asked = [];
  let answer;
  const ctx = {
    sessionManager: { getSessionFile: () => "/s/review.jsonl" },
    ui: { select: async (title, options, opts) => { asked.push({ title, options, signal: opts && opts.signal }); return answer; } },
  };
  const run = (plan = "# 方案\n1. 改 a.js") => exitPlan.execute("call-1", { plan }, new AbortController().signal, undefined, ctx);

  // 没在计划模式：不打扰用户
  let result = await run();
  assert.deepEqual(result.details, { decision: "skipped" });
  assert.equal(asked.length, 0);

  planModes.set("/s/review.jsonl", true);
  answer = JSON.stringify({ decision: "revise", feedback: "先别动数据库" });
  result = await run();
  assert.deepEqual(asked[0].options, PLAN_REVIEW_OPTIONS);
  assert.equal(asked[0].title, PLAN_REVIEW_TITLE);
  assert.ok(asked[0].signal, "中断时审批请求随之取消");
  assert.deepEqual(result.details, { decision: "revise", feedback: "先别动数据库" });
  assert.match(result.content[0].text, /先别动数据库[\s\S]*再次调用 exit_plan_mode/);
  assert.equal(planModes.isOn("/s/review.jsonl"), true, "继续完善时保持计划模式");

  answer = undefined; // 中断 / 关掉弹窗
  result = await run();
  assert.deepEqual(result.details, { decision: "cancel" });
  assert.equal(result.content[0].text, CANCEL_TEXT);
  assert.equal(planModes.isOn("/s/review.jsonl"), true);

  answer = JSON.stringify({ decision: "approve", plan: "# 方案\n1. 改 a.js\n" });
  result = await run();
  assert.deepEqual(result.details, { decision: "approve", edited: false }, "内容没变不算修改");
  assert.doesNotMatch(result.content[0].text, /以下面这版为准/);
  assert.equal(planModes.isOn("/s/review.jsonl"), false, "批准后计划模式关闭");
  assert.deepEqual(changes.at(-1), { sessionFile: "/s/review.jsonl", on: false });

  planModes.set("/s/review.jsonl", true);
  answer = JSON.stringify({ decision: "approve", plan: "# 方案\n1. 只改 b.js" });
  result = await run();
  assert.deepEqual(result.details, { decision: "approve", edited: true, plan: "# 方案\n1. 只改 b.js" });
  assert.match(result.content[0].text, /以下面这版为准：\n\n# 方案\n1\. 只改 b\.js$/);
  assert.equal(planModes.isOn("/s/review.jsonl"), false);
});

test("enter_plan_mode lets the model switch into plan mode before a large change", async (t) => {
  const { tool, planModes, changes } = await loadPlanExtension(t);
  const enterPlan = tool("enter_plan_mode");
  const ctx = { sessionManager: { getSessionFile: () => "/s/enter.jsonl" } };
  let result = await enterPlan.execute("call-1", { reason: "要改十几个文件" }, undefined, undefined, ctx);
  assert.deepEqual(result.details, { entered: true });
  assert.match(result.content[0].text, /【计划模式】/);
  assert.equal(planModes.isOn("/s/enter.jsonl"), true);
  assert.deepEqual(changes, [{ sessionFile: "/s/enter.jsonl", on: true }]);

  result = await enterPlan.execute("call-2", {}, undefined, undefined, ctx);
  assert.deepEqual(result.details, { entered: false }, "已经在计划模式中");
  assert.equal(changes.length, 1);

  const noFile = { sessionManager: { getSessionFile: () => undefined } };
  await assert.rejects(enterPlan.execute("call-3", {}, undefined, undefined, noFile), /会话还没有文件/);
});
