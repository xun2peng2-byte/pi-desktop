"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("cold renderer defers optional panels and xterm assets", () => {
  const html = read("src/renderer/index.html");
  const manifest = read("src/renderer/renderer-script-manifest.js");
  const lazy = read("src/renderer/lazy-panels.js");
  const terminal = read("src/renderer/terminal-panel.js");

  assert.match(html, /<script src="renderer-script-manifest\.js"><\/script>/);
  assert.match(manifest, /"lazy-panels\.js"/);
  for (const asset of [
    "git-panel.js", "db-panel.js", "provider-manager.js", "extension-manager.js", "usage-panel.js",
    "styles-git.css", "styles-db.css", "styles-usage.css", "xterm.js", "addon-fit.js", "xterm.css",
  ]) {
    assert.equal(manifest.includes(asset), false, `${asset} must not load eagerly`);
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
  const html = read("src/renderer/index.html");
  const bootstrap = read("src/renderer/bootstrap.js");
  const connection = read("src/renderer/connection.js");
  const sidebar = read("src/renderer/workspace-sidebar.js");
  const connect = bootstrap.indexOf("connectTo(info.cwd, sessionsReady)");
  const reveal = bootstrap.indexOf('els.boot.classList.add("hidden")');
  const wait = bootstrap.indexOf("await connectionReady");

  assert.ok(connect < reveal && reveal < wait);
  assert.match(bootstrap, /WorkspaceTabs\.restore\(projectConnectSeq === startupConnectSeq\)/);
  assert.match(connection, /sessionsReady \|\| refreshSessions\(false\)/);
  assert.match(connection, /refreshGitButton\(\)/);
  assert.doesNotMatch(html, /id="btn-git"[^>]*icon-only/);
  assert.doesNotMatch(html, /id="btn-git-label"[^>]*hidden/);
  assert.doesNotMatch(sidebar, /setTimeout\(\(\) => loadProjectOpeners/);
});

test("closed or hidden session inspector does no workspace polling", () => {
  const inspector = read("src/renderer/session-inspector.js");

  assert.match(inspector, /if \(!state\.inspectorOpen \|\| document\.visibilityState === "hidden"\) return;/);
  assert.match(inspector, /state\.inspectorOpen && document\.visibilityState !== "hidden"/);
  assert.doesNotMatch(inspector, /state\.inspectorOpen \|\| document\.visibilityState !== "hidden"/);
});

test("session inspector keeps width and merges session files across projects", () => {
  const html = read("src/renderer/index.html");
  const inspector = read("src/renderer/session-inspector.js");
  const styles = read("src/renderer/styles-session-inspector.css");
  const activity = read("src/renderer/tool-activity.js");

  assert.match(html, /id="session-inspector-resizer"/);
  assert.match(inspector, /SESSION_INSPECTOR_WIDTH_KEY/);
  assert.match(inspector, /PiTurnSummary\.collectChangedFiles\(state\.blocks\)/);
  assert.match(inspector, /Promise\.all\(queryCwds\.map/);
  assert.match(inspector, /result\.root \|\| entry\.cwd/);
  assert.match(inspector, /data-inspector-git-cwd/);
  assert.match(styles, /cursor: col-resize/);
  assert.match(activity, /setSessionInspectorSummary\(\)/);
  assert.match(activity, /block\.expanded = false/);
  assert.match(inspector, /classList\.add\("needs-attention"\)/);
});

test("old sessions render indexed history before the Pi channel finishes resuming", () => {
  const agentIpc = read("src/main/agent-ipc.js");
  const preload = read("src/main/preload.js");
  const connection = read("src/renderer/connection.js");
  const history = read("src/renderer/chat-history.js");
  const sidebar = read("src/renderer/workspace-sidebar.js");

  assert.match(agentIpc, /sessions:initialHistory/);
  assert.match(preload, /loadInitialHistory/);
  assert.match(connection, /historyPage = null/);
  assert.ok(sidebar.indexOf("api.loadInitialHistory(file)") < sidebar.indexOf("api.switchSession(file)"));
  assert.match(sidebar, /historyPage: response\.page/);
  assert.match(sidebar, /historyPageMatchesBundle\(renderedHistoryPage, res\.data\)/);
  assert.match(connection, /if \(!retainConversation\)/);
  assert.match(connection, /!connectedStreaming.*finalizeSettledTurnPresentation/s);
  assert.match(sidebar, /state\.sessionPreparing = true/);
  assert.match(history, /state\.sessionPreparing \|\| !state\.history\.hasMore/);
});

test("SSH、终端、远程控制面板不在首屏加载，点击时才注入脚本与样式", () => {
  const html = read("src/renderer/index.html");
  const manifest = read("src/renderer/renderer-script-manifest.js");
  const lazy = read("src/renderer/lazy-panels.js");

  for (const asset of ["ssh-manager.js", "terminal-panel.js", "remote-control.js"]) {
    assert.equal(manifest.includes(asset), false, `${asset} 不应在首屏清单中`);
  }
  for (const asset of ["styles-ssh.css", "styles-terminal.css", "styles-remote-control.css"]) {
    assert.equal(html.includes(asset), false, `${asset} 不应在首屏 head 中`);
  }
  // 每个面板都要有按需加载入口，否则模块再也加载不到。
  for (const asset of [
    "styles-ssh.css", "ssh-manager.js",
    "styles-terminal.css", "terminal-panel.js",
    "styles-remote-control.css", "remote-control.js",
  ]) {
    assert.ok(lazy.includes(`"${asset}"`), `${asset} 缺少按需加载路径`);
  }
  assert.match(lazy, /bindLazyAction\(els\.btnSsh,/);
  assert.match(lazy, /bindLazyAction\(els\.btnSshRef,/);
  assert.match(lazy, /bindLazyAction\(els\.btnTerminal,/);
  assert.match(lazy, /bindLazyAction\(els\.btnRemoteControl,/);
  assert.match(lazy, /event\.code !== "Backquote"/);
  assert.match(lazy, /window\.TerminalPanel\.init\(panelContext\)/);
  assert.ok(
    lazy.indexOf("event.__lazyReplay") < lazy.indexOf("element.removeEventListener(\"click\", handler, true)"),
    "首次点击先拦下并重放，不能漏给模块自己的处理器"
  );
});

test("从未加载的数据库面板代理可回答事务查询，关闭恢复的数据库标签不会抛错", async () => {
  const stub = { addEventListener() {} };
  const window = vm.createContext({
    els: new Proxy({}, { get: () => stub }),
    document: { addEventListener() {} },
    toast() {},
  });
  window.window = window; // 渲染进程脚本共享全局作用域：window.X 与裸名 X 是同一个
  vm.runInContext(read("src/renderer/lazy-panels.js"), window);
  assert.equal(window.DbPanel.hasPendingTransactions("db-1"), false);
  assert.equal(await window.DbPanel.finishContext("db-1"), true);
});
