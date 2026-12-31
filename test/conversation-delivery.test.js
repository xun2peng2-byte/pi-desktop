"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = id => ({id, clientMessageId: "m" + id, message: "消息" + id, rawText: "消息" + id, images: [], atts: []});
const noop = () => {};

function desktop(command) {
  const state = {isStreaming:true, activeFile:"a", session:{}, activeMsgCount:0, blocks:[], sendQueues:new Map(), request:{status:"streaming"}};
  const el = {addEventListener:noop};
  const ctx = vm.createContext({
    window:{}, state, api:{command}, els:{btnSound:el, composerSendMode:el, queueChips:el},
    toast:noop, setTimeout:noop, hideSlashPopup:noop, syncTurnNavigation:noop, renderEmptyState:noop,
    closeCurrentActivityGroup:noop, collapseDeferredTurnProcesses:noop, parseUserMessage:text=>({text}),
    appendBlock:b=>state.blocks.push(b), upsertCurrentSessionEntry:noop, refreshSessionsDebounced:noop,
    errorText:e=>e.message, rerenderUserBlock:noop, currentModelSupportsImages:()=>false,
  });
  const file = name => fs.readFileSync(path.join(__dirname,"../src/renderer",name),"utf8");
  vm.runInContext(file("run-runtime.js"),ctx);
  Object.assign(ctx, {renderQueueChips:noop, setRequestStatus:status=>{state.request.status=status;}, setRunPhase:noop});
  return ctx;
}

test("批量插话期间切换会话，后续消息留在原队列且顺序不变", async () => {
  const sent = [];
  const first = Promise.withResolvers();
  const ctx = desktop(cmd => { sent.push(cmd.__sessionFile); return first.promise; });
  const q = ctx.queueState();
  q.items.push(item(1),item(2),item(3));
  ctx.steerAllQueued();
  ctx.state.activeFile="b";
  ctx.state.session={};
  ctx.pruneEmptySendQueues();
  first.resolve({success:true});
  await tick();
  assert.deepEqual(sent,["a"]);
  assert.deepEqual(Array.from(q.items,i=>i.id),[2,3]);
  assert.equal(ctx.queueState().items.length,0);
});

test("停止已退回的插话，迟到的失败响应不重复入队", async () => {
  const rpc = Promise.withResolvers();
  const ctx = desktop(()=>rpc.promise);
  const p = ctx.steerQueueItem(item(1));
  ctx.restoreSteeringToQueue("a");
  ctx.state.isStreaming=false;
  rpc.resolve({success:false});
  await p;
  assert.equal(ctx.queueState().items.length,1);
  assert.equal(ctx.queueState().paused,true);
});

test("识图中的插话在停止后不再提交，也不重复退回", async () => {
  const vision = Promise.withResolvers();
  const calls = [];
  const ctx = desktop(cmd => {calls.push(cmd);return {success:true};});
  ctx.visionDescribeStream=()=>vision.promise;
  const p = ctx.steerQueueItem({...item(1),images:[{data:"png"}]});
  ctx.restoreSteeringToQueue("a");
  ctx.state.isStreaming=false;
  vision.resolve({ok:true,description:"描述"});
  await p;
  assert.equal(ctx.queueState().items.length,1);
  assert.equal(calls.length,0);
});

test("文字插话先送达时不会误删尚在识图的消息", async () => {
  const vision = Promise.withResolvers();
  const sent = [];
  const ctx = desktop(cmd => { sent.push(cmd.message); return {success:true}; });
  ctx.visionDescribeStream = () => vision.promise;
  const first = ctx.steerQueueItem({...item(1),images:[{data:"png"}]});
  await ctx.steerQueueItem(item(2));
  ctx.noteSteerEvent("a",{type:"message_start",message:{role:"user",content:"消息2"}});
  assert.deepEqual(Array.from(ctx.queueState().steering,i=>i.id),[1]);
  vision.resolve({ok:true,description:"描述"});
  await first;
  assert.deepEqual(sent,["消息2","消息1\n\n[图片内容]\n描述"]);
});

test("停止后立即重试同一条插话，首次失败回执不能撤回重试", async () => {
  const rpc = Promise.withResolvers();
  let attempt = 0;
  const ctx = desktop(()=>++attempt===1?rpc.promise:{success:true});
  const first = ctx.steerQueueItem(item(1));
  ctx.restoreSteeringToQueue("a");
  const q = ctx.queueState();
  await ctx.steerQueueItem(q.items.shift());
  rpc.resolve({success:false});
  await first;
  assert.equal(q.items.length,0);
  assert.equal(q.steering.length,1);
});

test("IPC 抛错时保留原始消息和附件，清理临时消息并暂停等待重试", async () => {
  const ctx = desktop(async()=>{throw new Error("IPC unavailable");});
  ctx.state.isStreaming=false;
  const payload={...item(1),atts:[{kind:"file",path:"README.md"}]};
  assert.equal(await ctx.sendQueueItem(payload),false);
  assert.equal(ctx.queueState().items[0],payload);
  assert.equal(ctx.queueState().paused,true);
  assert.equal(ctx.state.blocks.length,0);
  assert.equal(ctx.state.pendingUserBlocks.length,0);
});

test("上一会话的迟到成功不能改写当前会话标题和消息计数", async () => {
  const rpc = Promise.withResolvers();
  const ctx = desktop(()=>rpc.promise);
  ctx.state.isStreaming=false;
  let titles=0;
  ctx.upsertCurrentSessionEntry=()=>titles++;
  const p=ctx.sendQueueItem(item(1));
  ctx.state.activeFile="b";
  ctx.state.session={};
  rpc.resolve({success:true});
  await p;
  assert.equal(ctx.state.activeMsgCount,0);
  assert.equal(titles,0);
});

test("识图中切换会话时清理占位，保留原始附件且不提交", async () => {
  const vision=Promise.withResolvers();
  const ctx=desktop(()=>assert.fail("不应发送"));
  ctx.state.isStreaming=false;
  ctx.visionDescribeStream=()=>vision.promise;
  const original={...item(1),images:[{data:"png"}]};
  const p=ctx.sendQueueItem(original);
  ctx.state.activeFile="b";
  ctx.state.session={};
  vision.resolve({ok:true,description:"描述"});
  await p;
  assert.equal(ctx.queueStateForFile("a").items[0],original);
  assert.equal(ctx.state.pendingVisionBlocks.length,0);
});

test("同一会话重复触发自动发送，前一条进行中时不会再取一条", async () => {
  const rpc=Promise.withResolvers();
  let count=0;
  const ctx=desktop(()=>{count++;return rpc.promise;});
  ctx.state.isStreaming=false;
  ctx.queueState().items.push(item(1),item(2));
  const a=ctx.maybeDrainQueue();
  const b=ctx.maybeDrainQueue();
  rpc.resolve({success:true});
  await Promise.all([a,b]);
  assert.equal(count,1);
  assert.equal(ctx.queueState().items.length,1);
});
test("停止后新输入绕过暂停队列，不自动重发旧消息", async () => {
  const sent = [];
  const ctx = desktop(async cmd => { sent.push(cmd.message); return { success:true }; });
  ctx.state.isStreaming = false;
  const q = ctx.queueState();
  q.items.push(item(1));
  q.paused = true;
  assert.equal(ctx.hasPendingQueue(), false);
  await ctx.sendQueueItem(item(2));
  await ctx.handleQueueOnSettle(false, "a");
  assert.deepEqual(sent, ["消息2"]);
  assert.equal(q.paused, true);
  assert.equal(q.items[0].id, 1);
});

test("后台续发只使用原会话的模型能力和请求 ID，失败时暂停原队列", async () => {
  const sent = [];
  const ctx = desktop(async cmd => {
    sent.push(cmd);
    return { success:cmd.message !== "消息2" };
  });
  ctx.state.session = { model:{ reasoning:true } };
  ctx.state.autoThinking = true;
  const q = ctx.queueState();
  q.items.push(item(1), item(2));
  ctx.state.activeFile = "b";
  ctx.state.autoThinking = false;
  await ctx.handleQueueOnSettle(false, "a");
  ctx.noteSteerEvent("a", { type:"agent_start" });
  await ctx.maybeDrainQueue("a");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].__automatic, true);
  assert.equal(sent[1].__clientMessageId, "m1");
  await ctx.handleQueueOnSettle(false, "a");
  assert.ok(sent.every(cmd => cmd.__sessionFile === "a"));
  assert.equal(q.paused, true);
  assert.equal(q.items[0].id, 2);
  assert.equal(ctx.state.blocks.length, 0);
  assert.equal(ctx.queueState().items.length, 0);
});

test("插队使用停止回执，不依赖已被主进程过滤的结束事件", async () => {
  const ack = Promise.withResolvers();
  const sent = [];
  const ctx = desktop(async cmd => { sent.push(cmd); return { success:true }; });
  const q = ctx.queueState();
  q.items.push(item(1), item(2));
  ctx.abortCurrentRun = () => { ctx.state.isStreaming = false; return ack.promise; };
  const jump = ctx.jumpQueuedItem(2);
  ctx.state.activeFile = "b";
  assert.equal(q.items.length, 2);
  ack.resolve({ success:true });
  await jump;
  assert.deepEqual(sent.map(cmd => [cmd.__sessionFile, cmd.message]), [["a","消息2"]]);
  assert.equal(q.items[0].id, 1);
});

test("中文重构请求使用高思考，尊重模型支持的档位", () => {
  const ctx = desktop(noop);
  const text = "帮我重构登录模块并拆分成三个文件";
  assert.equal(ctx.autoThinkingLevel(text), "high");
  assert.equal(ctx.autoThinkingLevel(text, ["off", "medium"]), "medium");
  assert.equal(ctx.autoThinkingLevel("继续", ["off", "low"]), "low");
});

test("重连保留当前视图，迟到的响应不能覆盖已切换的项目", async () => {
  const source = fs.readFileSync(path.join(__dirname,"../src/renderer/connection.js"),"utf8");
  const rpc = Promise.withResolvers();
  const calls = [];
  const applied = [];
  const state = { activeFile:"a.jsonl", cwd:"first", connected:false };
  const ctx = vm.createContext({
    state, setTimeout:fn => fn(), setConnDot:noop, renderSessionList:noop, refreshPoolStatus:noop,
    api:{ switchSession:file => { calls.push(file); return rpc.promise; } },
  });
  vm.runInContext(source,ctx);
  ctx.applyConnectData = (bundle,options) => applied.push(options.retainConversation);
  const pending = ctx.scheduleSessionReconnect();
  await tick();
  state.cwd = "second";
  rpc.resolve({ ok:true, data:{ state:{ sessionFile:"a.jsonl" } } });
  assert.equal(await pending, false);
  assert.deepEqual(applied, []);
  state.cwd = "first";
  assert.equal(await ctx.scheduleSessionReconnect(), true);
  assert.deepEqual(applied, [true]);
  assert.deepEqual(calls, ["a.jsonl","a.jsonl"]);
});
