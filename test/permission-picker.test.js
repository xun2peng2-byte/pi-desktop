"use strict";

// Agent 权限档位选择框（Codex / DeepSeek Harness）：
//   - 内核不支持权限控制（pi）时整块隐藏；
//   - dsh 只提供工作区 / 完全访问，不提供无法在 dsh 侧强制的只读档位；
//   - 选择档位走 agentKernel:setPermission 热切换并回写 state.agentKernel。

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const rendererDir = path.join(__dirname, "..", "src", "renderer");

function fakeElement() {
  const el = {
    textContent: "",
    innerHTML: "",
    dataset: {},
    classes: new Set(),
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => ({ focus: () => { el.focused = true; } }),
    setAttribute() {},
    hasAttribute: () => false,
  };
  el.classList = {
    add: (name) => el.classes.add(name),
    remove: (name) => el.classes.delete(name),
    contains: (name) => el.classes.has(name),
    toggle: (name, force) => {
      const on = force === undefined ? !el.classes.has(name) : force;
      if (on) el.classes.add(name);
      else el.classes.delete(name);
      return on;
    },
  };
  return el;
}

function loadPicker({ kernel = "dsh", permissionMode = "workspace", sessionKernel = null, response = null } = {}) {
  const source = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  const start = source.indexOf("const PERMISSION_MODES");
  assert.ok(start > 0, "session-controls.js 缺少权限档位表");
  const els = { permissionPicker: fakeElement(), permissionPickerLabel: fakeElement(), permissionPopover: fakeElement() };
  // 真实 DOM 里弹层初始带 hidden；togglePermissionPicker 依赖它判断展开方向。
  els.permissionPopover.classList.add("hidden");
  const calls = [];
  const toastMessages = [];
  const errors = [];
  const sandbox = {
    els,
    state: { session: sessionKernel ? { kernel: sessionKernel } : null, agentKernel: { id: kernel, path: "", permissionMode } },
    openPopoverEl: null,
    PiTooltip: { setText() {} },
    closeAllPopovers: () => { sandbox.closed += 1; },
    togglePopover: () => {},
    escapeHtml: (value) => String(value == null ? "" : value),
    api: {
      setAgentKernelPermission: async (mode) => {
        calls.push(mode);
        if (response && response.ok === false) return response;
        return response || { ok: true, kernel: { id: kernel, path: "", permissionMode: mode } };
      },
    },
    toast: (message) => toastMessages.push(message),
    showErrorToast: (title, message) => errors.push([title, message]),
    closed: 0,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source.slice(start), sandbox, { filename: "permission-picker.js" });
  return { sandbox, els, calls, toastMessages, errors };
}

test("dsh 内核显示两档权限（工作区 / 完全访问），不提供只读", () => {
  const { els, sandbox } = loadPicker({ kernel: "dsh" });
  assert.equal(els.permissionPicker.classes.has("hidden"), false);
  assert.equal(els.permissionPickerLabel.textContent, "工作区");
  sandbox.togglePermissionPicker();
  const html = els.permissionPopover.innerHTML;
  assert.match(html, /data-mode="workspace"/);
  assert.match(html, /data-mode="full-access"/);
  assert.doesNotMatch(html, /data-mode="read-only"/);
  assert.match(html, /权限请求转给用户确认/);
  assert.equal(els.permissionPopover.focused, true);
  assert.match(html, /<button type="button" class="picker-row/);
});

test("codex 内核显示只读 / 工作区 / 完全访问三档", () => {
  const { els, sandbox } = loadPicker({ kernel: "codex", permissionMode: "read-only" });
  assert.equal(els.permissionPickerLabel.textContent, "只读");
  sandbox.togglePermissionPicker();
  const html = els.permissionPopover.innerHTML;
  assert.match(html, /data-mode="read-only"/);
  assert.match(html, /data-mode="workspace"/);
  assert.match(html, /data-mode="full-access"/);
  assert.match(html, /class="picker-row active" data-mode="read-only"/);
});

test("pi 内核没有权限控制：选择框整块隐藏", () => {
  const { els, sandbox } = loadPicker({ kernel: "pi" });
  assert.equal(els.permissionPicker.classes.has("hidden"), true);
  assert.equal(sandbox.permissionModes().length, 0);
});

test("会话内核优先于已配置内核：dsh 会话里不显示 pi 的隐藏态", () => {
  const { els } = loadPicker({ kernel: "pi", sessionKernel: "dsh" });
  assert.equal(els.permissionPicker.classes.has("hidden"), false);
  assert.equal(els.permissionPickerLabel.textContent, "工作区");
});

test("选择档位走 setAgentKernelPermission 热切换并回写 state", async () => {
  const { sandbox, els, calls, toastMessages } = loadPicker({ kernel: "dsh" });
  await sandbox.choosePermission("full-access");
  assert.deepEqual(calls, ["full-access"]);
  assert.equal(sandbox.state.agentKernel.permissionMode, "full-access");
  assert.equal(els.permissionPickerLabel.textContent, "完全访问");
  assert.match(toastMessages.at(-1), /完全访问/);
  assert.equal(sandbox.closed >= 1, true, "选择后应关闭弹层");
});

test("重复选择当前档位不发请求；内核拒绝时给出错误提示", async () => {
  const same = loadPicker({ kernel: "dsh", permissionMode: "workspace" });
  await same.sandbox.choosePermission("workspace");
  assert.deepEqual(same.calls, []);

  const rejected = loadPicker({ kernel: "dsh", response: { ok: false, error: "DeepSeek Harness 不支持「read-only」权限档位" } });
  await rejected.sandbox.choosePermission("full-access");
  assert.deepEqual(rejected.errors.at(-1), ["设置 Agent 权限失败", "DeepSeek Harness 不支持「read-only」权限档位"]);
  assert.equal(rejected.sandbox.state.agentKernel.permissionMode, "workspace", "失败时不能改本地状态");
});

test("权限选择框在输入卡片左侧工具区（DSH 布局，位于模型选择器之前），且桥接到 preload", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const controls = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  const preload = fs.readFileSync(path.join(__dirname, "..", "src", "main", "preload.js"), "utf8");
  const appIpc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "app-ipc.js"), "utf8");

  const left = html.slice(html.indexOf('class="composer-toolbar-left"'), html.indexOf('class="composer-toolbar-right"'));
  assert.match(left, /id="permission-picker"/);
  assert.ok(html.indexOf('id="permission-picker"') < html.indexOf('id="model-picker"'));
  assert.match(html, /id="permission-picker"[^>]*hidden/);
  assert.match(html, /id="permission-popover"/);
  assert.match(controls, /api\.setAgentKernelPermission\(modeId\)/);
  assert.match(controls, /picker\.classList\.toggle\("hidden", !available\)/);
  assert.match(preload, /setAgentKernelPermission: \(mode\) => ipcRenderer\.invoke\("agentKernel:setPermission", mode\)/);
  assert.match(appIpc, /ipcMain\.handle\("agentKernel:setPermission"/);
});
