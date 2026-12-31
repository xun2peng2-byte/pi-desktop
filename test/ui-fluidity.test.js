"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const source = file => fs.readFileSync(path.join(__dirname, "../src/renderer", file), "utf8");
const part = (file, from, to) => {
  const code = source(file);
  const start = code.indexOf(from);
  const end = code.indexOf(to, start);
  assert.ok(start >= 0 && end > start);
  return code.slice(start, end);
};
function clock() {
  const frames = new Map();
  let time = 0, id = 0;
  return {
    frames,
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(handle) { frames.delete(handle); },
    performance: { now: () => time },
    advance(ms) { time += ms; },
    tick(ms = 4) {
      time += ms;
      const batch = [...frames.values()];
      frames.clear();
      for (const fn of batch) fn(time);
    },
  };
}

test("正文首片和普通增量在下一帧合并，昂贵的批次让出帧，完成立即落地", () => {
  const seen = [];
  const ctx = vm.createContext({
    ...clock(), document: { hidden: false }, scrollToBottom() {},
    rerenderBlock(block) { seen.push(block); ctx.advance(block.cost || 0); },
  });
  vm.runInContext(part("chat-history.js", "const pendingRenders", "function rebuildChat"), ctx);
  const a = {}, b = { cost: 10 };
  ctx.scheduleRender(a);
  ctx.scheduleRender(a);
  ctx.scheduleRender(b);
  assert.equal(ctx.frames.size, 1);
  ctx.tick();
  assert.deepEqual(seen, [a, b]);
  ctx.scheduleRender(b);
  ctx.tick();
  assert.equal(seen.length, 2);
  ctx.scheduleRender(a, { immediate: true });
  ctx.tick();
  assert.deepEqual(seen, [a, b, b, a]);
  ctx.scheduleRender(a);
  ctx.flushScheduledRender(a);
  ctx.tick(80);
  assert.equal(seen.length, 5);
  assert.equal(ctx.frames.size, 0);
});

function viewport() {
  let top = 500;
  const chat = {
    scrollHeight: 926, clientHeight: 400,
    get scrollTop() { return top; },
    set scrollTop(v) { top = Math.round(Math.min(526, v)); },
  };
  const ctx = vm.createContext({
    ...clock(), els: { chat }, state: { isStreaming: true },
    bottomSettleRaf: 0, bottomSettleLastHeight: -1, bottomSettleUntil: 1500,
    bottomSettleStableSince: 0, bottomSettleTimer: 0, bottomSettleObserver: null,
    stickToBottom: true, lastChatScrollTop: top, returningToLatest: false,
    programmaticScrollUntil: 0, hasChatTextSelection: () => false,
    prefersReducedMotion: () => false, updateChatScrollButton() {},
    chatBottomDistance: () => 526 - top,
  });
  vm.runInContext(part("app.js", "function cancelBottomSettle()", "function preserveChatScroll")
    + part("app.js", "const CHAT_BOTTOM_FALLBACK_STABLE_MS", "function settleScrollToBottom"), ctx);
  return ctx;
}

test("自动跟随按真实时间收敛到最后一行，空闲不轮询", () => {
  for (const step of [3.6, 8.3, 16.7]) {
    const ctx = viewport();
    ctx.snapChatToBottomIfNeeded();
    ctx.tick(step);
    assert.ok(ctx.els.chat.scrollTop > 500 && ctx.els.chat.scrollTop < 526);
    for (let i = 0; i < 50; i++) ctx.tick(step);
    assert.equal(ctx.els.chat.scrollTop, 526);
    assert.equal(ctx.frames.size, 0);
  }
});

test("上滚和正文选区中止跟随，减少动态效果时直接对齐", () => {
  for (const cancel of [true, false]) {
    const ctx = viewport();
    ctx.snapChatToBottomIfNeeded();
    ctx.tick();
    const at = ctx.els.chat.scrollTop;
    if (cancel) ctx.cancelBottomSettle();
    else ctx.hasChatTextSelection = () => true;
    ctx.tick(30);
    assert.equal(ctx.els.chat.scrollTop, at);
    assert.equal(ctx.frames.size, 0);
  }
  const ctx = viewport();
  ctx.prefersReducedMotion = () => true;
  ctx.snapChatToBottomIfNeeded();
  assert.equal(ctx.els.chat.scrollTop, 526);
  assert.equal(ctx.frames.size, 0);
});

test("拖拽每帧只应用最后一个坐标，松手不会遗漏尾帧或重复提交", () => {
  const ctx = vm.createContext(clock());
  vm.runInContext(part("sidebar-layout.js", "function frameResizeHandler", "function notifyLayoutResizeCommit"), ctx);
  const sizes = [];
  const move = ctx.frameResizeHandler(event => sizes.push(event.clientX));
  for (let n = 1; n <= 20; n++) move({ clientX: n });
  assert.equal(ctx.frames.size, 1);
  ctx.tick();
  move({ clientX: 31 });
  move.flush();
  move.flush();
  ctx.tick();
  assert.deepEqual(sizes, [20, 31]);
});

test("确认消息只添加一次工具栏，保留气泡、图片和原位选区", () => {
  const ctx = vm.createContext({ userMessageActionsHtml: () => "actions" });
  vm.runInContext(part("chat-history.js", "function rerenderUserBlock", "const pendingRenders"), ctx);
  let actions = 0;
  const el = {
    classList: { toggle: (name, enabled) => assert.deepEqual([name, enabled], ["is-optimistic", false]) },
    querySelector: () => actions,
    insertAdjacentHTML(location, html) {
      assert.deepEqual([location, html], ["beforeend", "actions"]);
      actions++;
    },
  };
  const block = { kind: "user", el };
  ctx.rerenderUserBlock(block, { preserveContent: true });
  ctx.rerenderUserBlock(block, { preserveContent: true });
  assert.equal(block.el, el);
  assert.equal(actions, 1);
});

test("跨页恢复让位给后续用户操作，不把旧会话的滚动位置套给新会话", async () => {
  const page = Promise.withResolvers();
  const ctx = vm.createContext({
    ...clock(), state: { blocks: [], history: { cursor: 50, hasMore: true } },
    loadEarlierHistoryPage: () => page.promise,
    scrollToBottom() { assert.fail("已取消的恢复不得移动当前视口"); },
  });
  vm.runInContext(part("chat-history.js", "const chatReadingPositions", "const sentinelObserver"), ctx);
  const restore = vm.runInContext("readingRestore = { saved: {entryId:'old', ts: 1} }; restoreChatPosition(readingRestore)", ctx);
  ctx.cancelReadingRestore();
  ctx.state.blocks = [{kind: "user", entryId: "new", ts: 1}];
  ctx.state.history = { cursor: 0, hasMore: false };
  page.resolve();
  await restore;
  assert.equal(ctx.frames.size, 0);
  assert.equal(ctx.readingTurnIndex({entryId: "old", ts: 1}), -1);
});

test("正常贴底切换会话不为旧页面触发布局测量", () => {
  const ctx = vm.createContext({
    stickToBottom: true,
    els: { chat: { get clientHeight() { throw new Error("不应读取旧会话的高度"); } } },
  });
  vm.runInContext(part("chat-history.js", "const chatReadingPositions", "const sentinelObserver"), ctx);
  vm.runInContext("displayedChatFile = 'current'; chatReadingPositions.set(displayedChatFile, {}); rememberChatPosition()", ctx);
  assert.equal(vm.runInContext("chatReadingPositions.size", ctx), 0);
});
