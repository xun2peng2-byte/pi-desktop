"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("cold renderer defers Git, database, and xterm scripts", () => {
  const html = read("src/renderer/index.html");
  const lazy = read("src/renderer/lazy-panels.js");
  const terminal = read("src/renderer/terminal-panel.js");

  assert.match(html, /<script src="lazy-panels\.js"><\/script>/);
  for (const script of ["git-panel.js", "db-panel.js", "xterm.js", "addon-fit.js"]) {
    assert.equal(html.includes(script), false, `${script} must not load eagerly`);
  }
  assert.match(lazy, /window\.GitPanel = LazyPanels\.create/);
  assert.match(lazy, /window\.DbPanel = LazyPanels\.create/);
  assert.ok(lazy.indexOf('"git-panel-ops.js"') < lazy.indexOf('"git-panel.js"'));
  assert.ok(lazy.indexOf('"db-panel-sources.js"') < lazy.indexOf('"db-panel.js"'));
  assert.match(terminal, /await ensureRuntime\(\)/);
  assert.match(terminal, /@xterm\/xterm\/lib\/xterm\.js/);
  assert.match(terminal, /displayTerminalTitle\(clean, info\.shell\).*projectName\(info\.cwd\)/);
});
