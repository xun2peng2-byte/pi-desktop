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

test("Codex Fast control sits beside thinking strength and is OAuth-gated", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const controls = fs.readFileSync(path.join(rendererDir, "session-controls.js"), "utf8");
  assert.ok(html.indexOf('id="thinking-picker"') < html.indexOf('id="codex-fast-toggle"'));
  assert.match(html, /id="codex-fast-toggle"[^>]+role="switch"/);
  assert.match(controls, /state\.codexAccountConnected === true/);
  assert.match(controls, /api\.setCodexFastMode\(enabled\)/);
});

test("all renderer toasts use the dismissible shared mount", () => {
  const app = fs.readFileSync(path.join(rendererDir, "app.js"), "utf8");
  const updates = fs.readFileSync(path.join(rendererDir, "app-updates.js"), "utf8");
  const start = app.indexOf("function mountToast");
  const end = app.indexOf("\nfunction toast", start);
  const listeners = {};
  const close = {
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, listener) { listeners[name] = listener; },
  };
  const toast = {
    appendChild(child) { this.close = child; },
    remove() { this.removed = true; },
  };
  const context = vm.createContext({
    document: { createElement: () => close },
    els: { toasts: { appendChild(element) { this.toast = element; } } },
    setTimeout() {},
    toast,
  });

  vm.runInContext(`${app.slice(start, end)}; mountToast(toast, 5000)`, context);
  assert.equal(toast.close["aria-label"], "关闭通知");
  listeners.click();
  assert.equal(toast.removed, true);
  assert.equal((app.match(/^\s+mountToast\(el,/gm) || []).length, 2);
  assert.match(updates, /mountToast\(el, 15000\)/);
});
