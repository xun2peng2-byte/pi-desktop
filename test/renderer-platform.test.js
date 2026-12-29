"use strict";

// 平台快捷键文案：macOS 显示 ⌘ 符号，Windows / Linux 保持 Ctrl+X 写法

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "platform.js"), "utf8");

function load(userAgent) {
  const sandbox = { navigator: { userAgent }, document: { documentElement: { dataset: {} } } };
  vm.runInNewContext(`${source}\nthis.PiPlatform = PiPlatform;`, sandbox, { filename: "platform.js" });
  return sandbox;
}

const mac = load("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/43.2.0");
const win = load("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.2.0");

test("页面根节点标记当前平台", () => {
  assert.equal(mac.document.documentElement.dataset.platform, "mac");
  assert.equal(win.document.documentElement.dataset.platform, "windows");
});

test("macOS 把 Ctrl 显示为 ⌘ 并按系统顺序排列修饰键", () => {
  assert.equal(mac.PiPlatform.shortcut("Ctrl+N"), "⌘N");
  assert.equal(mac.PiPlatform.shortcut("Ctrl+Shift+F"), "⇧⌘F");
  assert.equal(mac.PiPlatform.shortcut("Ctrl+Enter"), "⌘↩");
  assert.equal(JSON.stringify(mac.PiPlatform.shortcutKeys("Shift+Enter")), JSON.stringify(["⇧", "↩"]));
});

test("系统占用的 ⌘Tab / ⌘` / ⌘Space 在 macOS 上仍显示 Control", () => {
  assert.equal(mac.PiPlatform.shortcut("Ctrl+Tab"), "⌃Tab");
  assert.equal(mac.PiPlatform.shortcut("Ctrl+`"), "⌃`");
  assert.equal(mac.PiPlatform.shortcut("Ctrl+Space"), "⌃Space");
});

test("文案内的组合键按平台替换，其余文字不变", () => {
  const text = "折叠侧边栏（Ctrl+B）· Ctrl+C/V 复制粘贴 · Shift 连选";
  assert.equal(mac.PiPlatform.shortcutText(text), "折叠侧边栏（⌘B）· ⌘C/V 复制粘贴 · ⇧ 连选");
  assert.equal(win.PiPlatform.shortcutText(text), text);
  assert.equal(win.PiPlatform.shortcut("Ctrl+Shift+F"), "Ctrl+Shift+F");
});

test("主修饰键：macOS 认 ⌘，Windows 认 Ctrl", () => {
  assert.equal(mac.PiPlatform.isModKey({ metaKey: true, ctrlKey: false }), true);
  assert.equal(mac.PiPlatform.isModKey({ metaKey: false, ctrlKey: true }), false);
  assert.equal(win.PiPlatform.isModKey({ metaKey: false, ctrlKey: true }), true);
  assert.equal(win.PiPlatform.isModKey({ metaKey: true, ctrlKey: false }), false);
});
