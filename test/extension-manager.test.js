"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const source = fs.readFileSync(
  path.join(__dirname, "..", "src", "renderer", "extension-manager.js"),
  "utf8",
);

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

const sharedSource = sliceBetween("function emErrorResult", "\nfunction isCurrentEmRender");
const currentRenderSource = sliceBetween("function isCurrentEmRender", "\nasync function openExtensionManager");
const managerRenderSource = sliceBetween("async function renderExtensionManager", "\nfunction renderEmTabAction");
const packageConfigSource = sliceBetween("async function renderPackageConfig", "\nfunction renderMagicContextConfig");
const packageOperationSource = source.slice(source.indexOf("/** 执行包操作"));
const toggleSource = sliceBetween(
  '  container.querySelectorAll(".em-toggle")',
  '  container.querySelectorAll(".em-reveal")',
);

function rejection(message, detail) {
  const error = new Error(message);
  error.detail = detail;
  return error;
}

function scanResult(label) {
  return {
    ok: true,
    agentDir: label,
    resources: { extensions: [], skills: [], prompts: [], themes: [] },
    packages: [],
    context: { files: [] },
    codex: {},
  };
}

function managerPrelude() {
  return `
    let emRenderSeq = 0;
    let emTab = "context";
    let emData = null;
    let emDiagErrors = [];
    const EM_TABS = [
      { id: "context", label: "上下文" },
      { id: "extensions", label: "扩展" },
      { id: "skills", label: "技能" },
      { id: "prompts", label: "提示词" },
      { id: "themes", label: "主题" },
      { id: "packages", label: "包" },
    ];
    const button = { addEventListener() {}, disabled: false };
    function renderEmTabAction() { return ""; }
    function selectEmTab() {}
    function closeExtensionManager() {}
    function bindEmTabAction() {}
    function renderEmContent() {}
    function runEmDiagnose() {}
  `;
}

function createManagerHarness() {
  const overlayState = { hidden: false };
  const modal = {
    innerHTML: "",
    querySelector: () => ({ ...buttonForQuery() }),
    querySelectorAll: () => [],
  };
  const resolvers = [];
  const context = vm.createContext({
    els: {
      extensionsOverlay: {
        classList: {
          contains: (name) => name === "hidden" && overlayState.hidden,
          add: (name) => { if (name === "hidden") overlayState.hidden = true; },
          remove: (name) => { if (name === "hidden") overlayState.hidden = false; },
        },
      },
      extensionsModal: modal,
      input: { focus() {} },
    },
    api: {
      extScan: () => new Promise((resolve) => resolvers.push(resolve)),
    },
    escapeHtml: (value) => String(value),
  });
  vm.runInContext(
    `${managerPrelude()}
     ${sharedSource}
     ${currentRenderSource}
     ${managerRenderSource}
     globalThis.renderManager = renderExtensionManager;
     globalThis.invalidate = () => {
       emRenderSeq += 1;
       els.extensionsOverlay.classList.add("hidden");
     };
     globalThis.reopen = () => els.extensionsOverlay.classList.remove("hidden");`,
    context,
  );
  return { context, modal, resolvers, overlayState };
}

function buttonForQuery() {
  return { addEventListener() {}, disabled: false };
}

test("package operation rejection clears the busy state and keeps the error log", async () => {
  const calls = { content: 0, refresh: 0, errors: [] };
  const context = vm.createContext({
    api: { pkgRun: () => Promise.reject(rejection("RPC channel closed", "pipe closed")) },
    renderEmContent: () => { calls.content += 1; },
    renderExtensionManager: () => { calls.refresh += 1; },
    showErrorToast: (...args) => calls.errors.push(args),
    applyExtChangeResult: () => assert.fail("a rejected package operation must not succeed"),
  });
  vm.runInContext(
    `let emPkgOp = null;
     let emPkgOpSeq = 0;
     let emPkgLog = null;
     ${sharedSource}
     ${packageOperationSource}
     globalThis.runOperation = runPkgOp;
     globalThis.snapshot = () => ({ op: emPkgOp, log: emPkgLog });`,
    context,
  );

  await context.runOperation("install", "npm:test-plugin", "安装 npm:test-plugin");
  const state = context.snapshot();
  assert.equal(state.op, null);
  assert.equal(state.log.error.message, "RPC channel closed");
  assert.equal(state.log.error.detail, "pipe closed");
  assert.equal(calls.content, 1);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.errors, [["安装 npm:test-plugin失败", "pipe closed"]]);
});

test("resource toggle rejection restores the checkbox and enables it again", async () => {
  const calls = { refresh: 0, errors: [] };
  const input = {
    dataset: { path: "C:/agent/extensions/example.ts" },
    checked: true,
    disabled: false,
    addEventListener(_event, handler) { this.handler = handler; },
  };
  const container = {
    querySelectorAll(selector) {
      return selector === ".em-toggle" ? [input] : [];
    },
  };
  const context = vm.createContext({
    container,
    type: "extensions",
    api: { extSetEnabled: () => Promise.reject(rejection("renderer disconnected", "ipc lost")) },
    showErrorToast: (...args) => calls.errors.push(args),
    renderExtensionManager: () => { calls.refresh += 1; },
    applyExtChangeResult: () => assert.fail("a rejected toggle must not succeed"),
  });
  vm.runInContext(`${sharedSource}\n${toggleSource}`, context);

  await input.handler();
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.errors, [["renderer disconnected", "ipc lost"]]);
});

test("a scan started before close and reopen cannot replace the current manager", async () => {
  const harness = createManagerHarness();
  const first = harness.context.renderManager();
  harness.context.invalidate();
  harness.context.reopen();
  const second = harness.context.renderManager();

  harness.resolvers[0](scanResult("OLD"));
  await first;
  assert.match(harness.modal.innerHTML, /正在扫描扩展资源/);
  assert.doesNotMatch(harness.modal.innerHTML, /OLD/);

  harness.resolvers[1](scanResult("NEW"));
  await second;
  assert.match(harness.modal.innerHTML, /NEW/);
});

test("a stale package configuration response cannot write into a closed modal", async () => {
  const overlayState = { hidden: false };
  let resolveConfig;
  const modal = { innerHTML: "", querySelector: () => buttonForQuery() };
  const context = vm.createContext({
    els: {
      extensionsOverlay: {
        classList: {
          contains: (name) => name === "hidden" && overlayState.hidden,
        },
      },
      extensionsModal: modal,
    },
    api: {
      pkgConfig: () => new Promise((resolve) => { resolveConfig = resolve; }),
    },
    escapeHtml: (value) => String(value),
    PACKAGE_CONFIG_RENDERERS: {},
    renderExtensionManager() {},
  });
  vm.runInContext(
    `let emRenderSeq = 0;
     ${sharedSource}
     ${currentRenderSource}
     ${packageConfigSource}
     globalThis.renderConfig = renderPackageConfig;
     globalThis.invalidate = () => { emRenderSeq += 1; };`,
    context,
  );

  const pending = context.renderConfig("magic-context");
  overlayState.hidden = true;
  context.invalidate();
  resolveConfig({ ok: true, kind: "model-picker", path: "OLD", historianModel: "old/model" });
  await pending;
  assert.match(modal.innerHTML, /正在读取包配置/);
  assert.doesNotMatch(modal.innerHTML, /OLD/);
});

test("RPIV Advisor package has a guidance switch and model/effort configurator", () => {
  assert.match(source, /"advisor-picker": renderAdvisorConfig/);
  assert.match(source, /role="switch" id="em-advisor-enabled"/);
  assert.match(source, /inputId: "em-advisor-model"/);
  assert.match(source, /inputId: "em-advisor-effort"/);
  assert.match(source, /disabledForModels/);
});
