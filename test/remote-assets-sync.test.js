"use strict";

// 手机页与桌面共用同一份渲染逻辑：一旦桌面改了而手机没同步，这里立刻失败。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { sync, build, normalizeEol, ASSETS, TARGET_DIR } = require("../tools/sync-remote-assets");

test("手机远程页的共享资源与桌面源保持一致", () => {
  assert.deepEqual(sync({ check: true }), [], "请运行 node tools/sync-remote-assets.js 重新生成");
});

test("生成的副本逐字来自桌面源，只追加手机端别名", () => {
  for (const asset of ASSETS) {
    // 行尾按 LF 归一化后再比：Windows 上 autocrlf 会把工作区文件转成 CRLF，
    // 逐字节比较会把「同一份源」误报成不同步。
    const generated = fs.readFileSync(path.join(TARGET_DIR, asset.file), "utf8");
    assert.equal(normalizeEol(generated), build(asset));
    const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", asset.file), "utf8");
    assert.ok(normalizeEol(generated).includes(normalizeEol(source)), `${asset.file} 必须原样包含桌面源`);
  }
});

test("同步后的两份脚本在浏览器环境里都能用", () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(TARGET_DIR, "markdown.js"), "utf8"), { window });
  assert.equal(typeof window.Markdown.renderCached, "function");
  assert.match(window.Markdown.render("**粗体**"), /<strong>粗体<\/strong>/);

  const filterWindow = {};
  vm.runInNewContext(fs.readFileSync(path.join(TARGET_DIR, "thinking-filter.js"), "utf8"), { window: filterWindow });
  assert.equal(typeof filterWindow.PiRemoteThinkingFilter.visibleMessageText, "function");
  assert.equal(typeof filterWindow.PiThinkingFilter.visibleMessageText, "function");
  const message = { role: "assistant", content: [{ type: "text", text: "<think>私密</think>可见" }] };
  assert.equal(filterWindow.PiRemoteThinkingFilter.visibleMessageText(message), "可见");
});
