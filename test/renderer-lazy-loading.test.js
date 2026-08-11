"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("cold renderer defers optional panels and xterm assets", () => {
  const html = read("src/renderer/index.html");
  const lazy = read("src/renderer/lazy-panels.js");
  const terminal = read("src/renderer/terminal-panel.js");

  assert.match(html, /<script src="lazy-panels\.js"><\/script>/);
  for (const asset of [
    "git-panel.js", "db-panel.js", "provider-manager.js", "extension-manager.js", "usage-panel.js",
    "styles-git.css", "styles-db.css", "styles-usage.css", "xterm.js", "addon-fit.js", "xterm.css",
  ]) {
    assert.equal(html.includes(asset), false, `${asset} must not load eagerly`);
    assert.ok(lazy.includes(asset) || terminal.includes(asset), `${asset} must have a lazy load path`);
  }
  assert.match(lazy, /window\.GitPanel = LazyPanels\.create/);
  assert.match(lazy, /window\.DbPanel = LazyPanels\.create/);
  assert.match(lazy, /window\.UsagePanel = LazyPanels\.create/);
  assert.match(lazy, /createAction\("openProviderManager"/);
  assert.match(lazy, /createAction\("openExtensionManager"/);
  assert.ok(lazy.indexOf('"git-panel-ops.js"') < lazy.indexOf('"git-panel.js"'));
  assert.ok(lazy.indexOf('"db-panel-sources.js"') < lazy.indexOf('"db-panel.js"'));
  assert.match(terminal, /await ensureRuntime\(\)/);
  assert.match(terminal, /@xterm\/xterm\/lib\/xterm\.js/);
  assert.match(terminal, /displayTerminalTitle\(clean, info\.shell\).*projectName\(info\.cwd\)/);
});

test("cold renderer reveals the workspace before background startup completes", () => {
  const bootstrap = read("src/renderer/bootstrap.js");
  const connection = read("src/renderer/connection.js");
  const sidebar = read("src/renderer/workspace-sidebar.js");
  const connect = bootstrap.indexOf("connectTo(info.cwd, sessionsReady)");
  const reveal = bootstrap.indexOf('els.boot.classList.add("hidden")');
  const wait = bootstrap.indexOf("await connectionReady");

  assert.ok(connect < reveal && reveal < wait);
  assert.match(bootstrap, /WorkspaceTabs\.restore\(projectConnectSeq === startupConnectSeq\)/);
  assert.match(connection, /sessionsReady \|\| refreshSessions\(false\)/);
  assert.doesNotMatch(sidebar, /setTimeout\(\(\) => loadProjectOpeners/);
});

test("closed or hidden session inspector does no workspace polling", () => {
  const inspector = read("src/renderer/session-inspector.js");

  assert.match(inspector, /if \(!state\.inspectorOpen \|\| document\.visibilityState === "hidden"\) return;/);
  assert.match(inspector, /state\.inspectorOpen && document\.visibilityState !== "hidden"/);
  assert.doesNotMatch(inspector, /state\.inspectorOpen \|\| document\.visibilityState !== "hidden"/);
});
