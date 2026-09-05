"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const renderer = (name) => fs.readFileSync(path.join(__dirname, "..", "src", "renderer", name), "utf8");

// content-visibility: auto 让屏幕外的聊天块先按占位高度参与布局，重建聊天后同步读到的
// scrollHeight 还是占位值。贴底必须跨帧补偿，否则长回答切回来会停在会话开头。
test("scrollToBottom keeps re-pinning while the chat height is still settling", () => {
  const app = renderer("app.js");
  const css = renderer("styles-chat.css");

  assert.match(css, /\.chat-inner > \*[^}]*content-visibility: auto/);
  assert.match(app, /function settleScrollToBottom\(\)/);
  assert.match(app, /els\.chat\.scrollTop = els\.chat\.scrollHeight;\s*\n\s*settleScrollToBottom\(\);/);
  assert.match(app, /bottomSettleRaf = requestAnimationFrame\(step\)/);
  // 高度还在变就继续贴底，直到补偿窗口结束
  assert.match(app, /if \(height !== lastHeight\) \{[\s\S]*els\.chat\.scrollTop = height;/);
  assert.match(app, /if \(performance\.now\(\) < bottomSettleUntil\) bottomSettleRaf = requestAnimationFrame\(step\)/);
});

test("chat scroll events cannot cancel the pin, user gestures can", () => {
  const app = renderer("app.js");

  // 重建聊天导致的 scrollTop 复位也会派发 scroll 事件；它一旦参与判定就会在内容
  // 撑开前把 stickToBottom 判成 false，贴底补偿随即失效。
  assert.match(app, /if \(!bottomSettleRaf\) stickToBottom = chatBottomDistance\(\) < CHAT_BOTTOM_THRESHOLD;/);
  assert.match(app, /for \(const type of \["wheel", "touchstart", "pointerdown", "keydown"\]\) \{\s*\n\s*els\.chat\.addEventListener\(type, cancelBottomSettle/);
  assert.match(app, /function cancelBottomSettle\(\) \{[\s\S]*cancelAnimationFrame\(bottomSettleRaf\)/);
  // 贴底只在该贴底的时候进行，跳转到某一轮后不能把用户拽回底部
  assert.match(app, /if \(!stickToBottom\) return;/);
  assert.match(renderer("chat-turn-navigation.js"), /stickToBottom = false;/);
});

test("manual disclosures preserve their anchor instead of forcing the chat to bottom", () => {
  const app = renderer("app.js");
  const blocks = renderer("chat-blocks.js");
  const activity = renderer("tool-activity.js");
  const css = renderer("styles-chat.css");

  assert.match(app, /function preserveChatScroll\(anchor, update\)/);
  assert.match(app, /stickToBottom = false;\s*\n\s*update\(\);\s*\n\s*els\.chat\.scrollTop \+= anchor\.getBoundingClientRect\(\)\.top - top;/);
  assert.match(blocks, /preserveChatScroll\(el, \(\) => \{/);
  assert.match(activity, /preserveChatScroll\(el, \(\) => \{/);
  assert.match(css, /\.tool-card-inline-edit\.expanded > \.tool-inline-header \{[^}]*position: sticky/);
  assert.match(css, /\.tool-card-inline-edit\.expanded > \.tool-body \{[^}]*max-height: 65vh[^}]*overflow: auto/);
});

test("preserveChatScroll compensates for disclosure height changes", () => {
  const source = renderer("app.js");
  const start = source.indexOf("function preserveChatScroll(");
  const end = source.indexOf("\n/**", start);
  let anchorTop = 100;
  const chat = { scrollTop: 200 };
  const anchor = { getBoundingClientRect: () => ({ top: anchorTop }) };
  let cancelled = 0;
  let refreshed = 0;
  const context = vm.createContext({
    anchor,
    chat,
    els: { chat },
    cancelBottomSettle: () => { cancelled++; },
    updateChatScrollButton: () => { refreshed++; },
    stickToBottom: true,
    update: () => { anchorTop = 160; },
  });

  vm.runInContext(`${source.slice(start, end)}; preserveChatScroll(anchor, update)`, context);
  assert.equal(chat.scrollTop, 260);
  assert.equal(context.stickToBottom, false);
  assert.equal(cancelled, 1);
  assert.equal(refreshed, 1);
});
