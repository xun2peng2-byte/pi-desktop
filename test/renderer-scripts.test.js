"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const test = require("node:test");

const rendererDir = path.join(__dirname, "..", "src", "renderer");

function rendererScripts() {
  const context = {};
  const manifest = fs.readFileSync(path.join(rendererDir, "renderer-script-manifest.js"), "utf8");
  vm.runInNewContext(manifest, context, { filename: "renderer-script-manifest.js" });
  return context.PiRendererScriptManifest;
}

test("renderer scripts compile together in manifest order", () => {
  const source = rendererScripts()
    .map((file) => `// ${file}\n${fs.readFileSync(path.join(rendererDir, file), "utf8")}`)
    .join("\n");

  new vm.Script(source, { filename: "renderer-page-scripts.js" });
});

test("renderer page loads the single canonical script manifest", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const files = html
    .split('<script src="')
    .slice(1)
    .map((part) => part.split('"', 1)[0]);

  assert.deepEqual(files, ["renderer-script-manifest.js"]);
  assert.equal(rendererScripts().at(-1), "bootstrap.js");
});

test("session-bound renderer commands carry their captured session file", () => {
  const controls = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  const runtime = fs.readFileSync(path.join(rendererDir, "run-runtime.js"), "utf8");

  assert.match(controls, /type: "set_model", provider, modelId, __sessionFile: targetFile/);
  assert.match(controls, /type: "set_thinking_level", level, __sessionFile: targetFile/);
  assert.match(runtime, /type: "prompt", message, __sessionFile: sendFile/);
  assert.equal((runtime.match(/queueStateForFile\(sendFile\)\.items\.unshift\(item\)/g) || []).length, 2);
});

test("Codex Fast control sits beside the model picker and is OAuth-gated", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const controls = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  assert.ok(html.indexOf('id="model-picker"') < html.indexOf('id="codex-fast-toggle"'));
  assert.match(html, /id="model-picker-effort"/);
  assert.equal(html.includes('id="thinking-picker"'), false, "推理等级已合并进模型选择器");
  assert.match(html, /id="model-drawer"[^>]+picker-drawer/, "模型 / 推理等级列表用右侧抽屉承载");
  assert.match(html, /id="codex-fast-toggle"[^>]+role="switch"/);
  // 未登录时隐藏；Codex 内核与 Pi 内核的官方 OAuth 模型均支持 Fast。
  assert.match(html, /id="codex-fast-toggle"[^>]*\shidden/);
  assert.match(controls, /toggle\.classList\.toggle\("hidden", !available\)/);
  assert.match(controls, /state\.codexAccountConnected === true/);
  assert.match(controls, /kernelId === "codex"/);
  assert.match(controls, /kernelId === "pi" && model && model\.provider === "openai-codex" && model\.api === "openai-codex-responses"/);
  assert.match(controls, /api\.setCodexFastMode\(enabled\)/);
});

test("Pi 官方 Codex 模型显示 Fast，并在切换 / 失败后同步开关状态", async () => {
  const source = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  const toggle = fakeElement("button");
  toggle.classList = {
    toggle(name, on) { if (on) toggle.__classes.add(name); else toggle.__classes.delete(name); },
  };
  const state = {
    session: { kernel: "pi", model: { provider: "openai-codex", api: "openai-codex-responses" } },
    codexAccountConnected: true,
    codexFastMode: true,
  };
  const calls = [];
  const errors = [];
  let rejected = false;
  const sandbox = {
    state, els: { codexFastToggle: toggle }, console, toast() {},
    showErrorToast: (title, message) => errors.push([title, message]),
    api: { setCodexFastMode: async (enabled) => {
      calls.push(enabled);
      if (rejected) throw new Error("fixture failure");
      return { ok: true, fastMode: enabled };
    } },
  };
  vm.runInNewContext(source.slice(source.indexOf("let codexAccountStatus"), source.indexOf("// 初始加载时检查 Codex 状态")), sandbox);
  sandbox.updateCodexFastToggle();
  assert.equal(toggle.__classes.has("hidden"), false);
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  const click = () => toggle.__handlers.get("click")[0]({ stopPropagation() {} });
  await click();
  assert.deepEqual(calls, [false]);
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  rejected = true;
  await click();
  assert.equal(state.codexFastMode, false);
  assert.equal(toggle.disabled, false);
  assert.equal(errors.at(-1)[1], "fixture failure");
  state.session.model.provider = "openai";
  sandbox.updateCodexFastToggle();
  assert.equal(toggle.__classes.has("hidden"), true);
  state.session.kernel = "codex";
  sandbox.updateCodexFastToggle();
  assert.equal(toggle.__classes.has("hidden"), false);
  state.session.kernel = "dsh";
  sandbox.updateCodexFastToggle();
  assert.equal(toggle.__classes.has("hidden"), true);
  state.session.kernel = "pi";
  state.session.model.provider = "openai-codex";
  state.codexAccountConnected = false;
  sandbox.updateCodexFastToggle();
  assert.equal(toggle.__classes.has("hidden"), true);
  assert.equal(toggle.disabled, true);
});

test("all renderer toasts use the dismissible shared mount", () => {
  const app = fs.readFileSync(path.join(rendererDir, "app.js"), "utf8");
  const updates = fs.readFileSync(path.join(rendererDir, "app-updates.js"), "utf8");
  const center = fs.readFileSync(path.join(rendererDir, "notifications.js"), "utf8");

  // toast 的挂载、关闭按钮、自动消失与悬停暂停统一由 NotificationCenter 负责，
  // 业务模块只能通过 toast()/mountToast() 入口使用，不能自己 setTimeout 移除。
  assert.equal((app.match(/^function mountToast/gm) || []).length, 1);
  assert.match(app, /return NotificationCenter\.mount\(el, \{ ms \}\)/);
  assert.match(app, /return NotificationCenter\.notify\(message, kind, \{ ms \}\)/);
  assert.equal((updates.match(/mountToast\(el, 15000\)/g) || []).length, 0, "更新提示改用共享入口");
  assert.match(updates, /NotificationCenter\.mount\(el, \{ ms: 15000 \}\)/);
  assert.match(updates, /NotificationCenter\.dismiss\(el\)/);
  assert.match(center, /function scheduleDismiss/);
  assert.match(center, /addEventListener\("pointerenter", \(\) => clearTimer\(el\)\)/);
  assert.match(center, /close\.addEventListener\("click"/);

  // 行为验证：真实挂载 → 关闭按钮可移除；悬停暂停 → 清除定时器
  const toastBox = new FakeToastBox();
  const centerModule = loadNotificationCenter({ els: { toasts: toastBox } });
  const el = centerModule.notify("测试通知", "info", { ms: 4000 });
  assert.equal(toastBox.children.length, 1);
  assert.equal(el.querySelector(".toast-close").__attrs["aria-label"], "关闭通知");
  el.querySelector(".toast-close").__dispatch("click");
  assert.equal(toastBox.children.length, 0, "关闭按钮立即移除 toast");
});

test("任务完成通知在看过的会话上自动已读：会话切换 / 回标签 / 回到前台三处接线", () => {
  const connection = fs.readFileSync(path.join(rendererDir, "connection.js"), "utf8");
  const tabs = fs.readFileSync(path.join(rendererDir, "tabs.js"), "utf8");
  const bootstrap = fs.readFileSync(path.join(rendererDir, "bootstrap.js"), "utf8");
  const center = fs.readFileSync(path.join(rendererDir, "notifications.js"), "utf8");

  // 切换 / 新建会话落地（state.activeFile 的两处赋值）后都要同步已读
  assert.equal((connection.match(/syncNotificationSeen\(/g) || []).length, 3, "助手函数 + 两处 activeFile 赋值各一次");
  assert.match(connection, /state\.activeFile = \(data\.state && data\.state\.sessionFile\) \|\| null;\r?\n  syncNotificationSeen\(state\.activeFile\);/);
  assert.match(connection, /state\.activeFile = activeFile;\r?\n  syncNotificationSeen\(activeFile\);/);
  // 从 Git / 数据库标签点回会话标签不会重走 switchSession，必须自己标记
  assert.match(tabs, /NotificationCenter\.markSessionSeen\(tab\.file\)/);
  // 正在看哪个会话由 bootstrap 注入，不靠模块间反向引用
  assert.match(bootstrap, /currentSession: \(\) => state\.activeFile/);
  assert.match(center, /window\.addEventListener\("focus"/);
});

/** 极简 toast 容器 + 元素，只为验证 mount/close 契约 */
class FakeToastBox {
  constructor() {
    this.children = [];
  }
  appendChild(el) {
    el.parentNode = this;
    this.children.push(el);
    return el;
  }
  querySelectorAll() {
    return this.children.slice();
  }
}

function fakeElement(tag) {
  const el = {
    tagName: tag,
    children: [],
    parentNode: null,
    __attrs: {},
    __classes: new Set(),
    __handlers: new Map(),
    textContent: "",
    setAttribute(name, value) { el.__attrs[name] = String(value); },
    getAttribute(name) { return name in el.__attrs ? el.__attrs[name] : null; },
    hasAttribute(name) { return name in el.__attrs; },
    addEventListener(type, handler) {
      if (!el.__handlers.has(type)) el.__handlers.set(type, []);
      el.__handlers.get(type).push(handler);
    },
    __dispatch(type) {
      for (const handler of el.__handlers.get(type) || []) handler({ target: el, stopPropagation() {} });
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const index = el.parentNode.children.indexOf(el);
      if (index >= 0) el.parentNode.children.splice(index, 1);
      el.parentNode = null;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const className = selector.replace(/^\./, "");
      const found = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.__classes.has(className)) found.push(child);
          walk(child);
        }
      };
      walk(el);
      return found;
    },
  };
  Object.defineProperty(el, "className", {
    get: () => [...el.__classes].join(" "),
    set: (value) => { el.__classes = new Set(String(value).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

/** 在最小沙箱里加载分级 + 历史 + 通知中心三个模块 */
function loadNotificationCenter({ els }) {
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    document: { createElement: fakeElement, body: fakeElement("body"), hasFocus: () => true, visibilityState: "visible", addEventListener: () => {} },
    window: {
      innerWidth: 1400,
      addEventListener: () => {},
    },
    location: { hash: "" },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval: () => 0,
    setTimeout: (fn) => { sandbox.__timers.push(fn); return sandbox.__timers.length; },
    clearTimeout: () => {},
    __timers: [],
  };
  sandbox.globalThis = sandbox;
  for (const file of ["notification-classify.js", "notification-history.js", "notifications.js"]) {
    vm.runInNewContext(fs.readFileSync(path.join(rendererDir, file), "utf8"), sandbox, { filename: file });
  }
  sandbox.NotificationCenter.init({ els, onOpenSession() {} });
  return sandbox.NotificationCenter;
}
