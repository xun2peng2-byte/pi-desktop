"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "shortcuts.js"), "utf8");

/** 在最小沙箱里加载注册表：只需要 document 的监听注册和 PiPlatform.isModKey。 */
function loadShortcuts({ isMac = false } = {}) {
  const listeners = [];
  const context = {
    document: { addEventListener: (type, handler) => listeners.push({ type, handler }), querySelectorAll: () => [] },
    PiPlatform: {
      isModKey: (event) => (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey),
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  // const 声明不会挂到 context 上，得在沙箱里取值
  return { Shortcuts: vm.runInContext("Shortcuts", context), keydown: listeners.find((item) => item.type === "keydown").handler };
}

function keyEvent(key, { ctrl = false, meta = false, shift = false, alt = false, code } = {}) {
  return {
    key,
    code: code !== undefined ? code : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : "",
    ctrlKey: ctrl,
    metaKey: meta,
    shiftKey: shift,
    altKey: alt,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

test("修饰键必须精确匹配，命中后消费按键并只跑第一个注册项", () => {
  const { Shortcuts, keydown } = loadShortcuts();
  const hits = [];
  Shortcuts.register({ keys: "Ctrl+Shift+F", group: "会话与导航", desc: "搜索会话列表", run: () => hits.push("shift-f") });
  Shortcuts.register({ keys: "Ctrl+F", group: "会话与导航", desc: "会话内查找", run: () => hits.push("f") });

  const plain = keyEvent("f", { ctrl: true });
  keydown(plain);
  assert.deepEqual(hits, ["f"]);
  assert.equal(plain.defaultPrevented, true);

  keydown(keyEvent("f", { ctrl: true, shift: true }));
  assert.deepEqual(hits, ["f", "shift-f"]);

  const alt = keyEvent("f", { ctrl: true, alt: true });
  keydown(alt);
  assert.deepEqual(hits, ["f", "shift-f"], "Ctrl+Alt+F 不该命中任何注册项");
  assert.equal(alt.defaultPrevented, false);

  const meta = keyEvent("f", { ctrl: true, meta: true });
  keydown(meta);
  assert.equal(meta.defaultPrevented, false, "Windows 上 Ctrl+Win+F 不该被当成 Ctrl+F");
});

test("非拉丁布局 / 输入法下按物理键位命中", () => {
  const { Shortcuts, keydown } = loadShortcuts();
  let ran = 0;
  Shortcuts.register({ keys: "Ctrl+K", run: () => { ran += 1; } });
  keydown(keyEvent("Process", { ctrl: true, code: "KeyK" })); // 中文输入法组合态：e.key 不是拉丁字母
  keydown(keyEvent("л", { ctrl: true, code: "KeyK" })); // 俄语布局：物理 K 键
  assert.equal(ran, 2);
});

test("Ctrl+` 在 macOS 上仍是 Control；普通字母用 ⌘", () => {
  const mac = loadShortcuts({ isMac: true });
  let terminal = 0;
  let sidebar = 0;
  mac.Shortcuts.register({ keys: "Ctrl+`", run: () => { terminal += 1; } });
  mac.Shortcuts.register({ keys: "Ctrl+B", run: () => { sidebar += 1; } });

  mac.keydown(keyEvent("`", { ctrl: true, code: "Backquote" }));
  assert.equal(terminal, 1);
  const cmdBackquote = keyEvent("`", { meta: true, code: "Backquote" });
  mac.keydown(cmdBackquote);
  assert.equal(terminal, 1, "⌘` 被系统占用，不该由注册表消费");
  assert.equal(cmdBackquote.defaultPrevented, false);

  mac.keydown(keyEvent("b", { meta: true }));
  assert.equal(sidebar, 1);
  const ctrlB = keyEvent("b", { ctrl: true });
  mac.keydown(ctrlB);
  assert.equal(sidebar, 1, "macOS 上 Ctrl+B 不是主修饰键组合");
  assert.equal(ctrlB.defaultPrevented, false);
});

test("when 返回 false 时不消费按键", () => {
  const { Shortcuts, keydown } = loadShortcuts();
  let ran = 0;
  Shortcuts.register({ keys: "Ctrl+K", when: () => false, run: () => { ran += 1; } });
  const event = keyEvent("k", { ctrl: true });
  keydown(event);
  assert.equal(ran, 0);
  assert.equal(event.defaultPrevented, false);
});

test("速查面板数据来自注册表：只收带 desc 的项，按注册顺序分组", () => {
  const { Shortcuts } = loadShortcuts();
  Shortcuts.register({ keys: "Ctrl+N", group: "会话与导航", desc: "新建会话", run: () => {} });
  Shortcuts.register({ keys: "Ctrl+B", group: "会话与导航", desc: "折叠侧边栏", run: () => {} });
  Shortcuts.register({ keys: "Ctrl+`", run: () => {} }); // 没 desc 的不进面板
  Shortcuts.register({ keys: "Ctrl+/", group: "运行与终端", desc: "打开本面板", run: () => {} });
  // 沙箱里的数组原型不同，deepEqual 会因跨 realm 失败，这里比 JSON
  assert.equal(JSON.stringify(Shortcuts.groups()), JSON.stringify([
    { label: "会话与导航", items: [["Ctrl+N", "新建会话"], ["Ctrl+B", "折叠侧边栏"]] },
    { label: "运行与终端", items: [["Ctrl+/", "打开本面板"]] },
  ]));
});
