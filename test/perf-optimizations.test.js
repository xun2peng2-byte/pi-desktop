"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const { createChatGPTAccountService } = require("../src/main/chatgpt-account");
const { registerGeneralSettingsIpc } = require("../src/main/general-settings");
const sessions = require("../src/main/sessions");
const thinkingFilter = require("../src/renderer/thinking-filter");
const { TerminalManager } = require("../src/main/terminal-manager");
const { execFile: nativeExecFile } = require("node:child_process");
const { registerProjectOpenerIpc } = require("../src/main/project-openers-ipc");
const { selectProjectOpenerCommand } = require("../src/main/project-openers");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadMarkdownSandbox() {
  const linksSrc = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "module-links.js"), "utf8");
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "markdown.js"), "utf8");
  const window = {};
  const ctx = { window, URL, URLSearchParams, console };
  vm.runInNewContext(linksSrc, ctx, { filename: "module-links.js" });
  vm.runInNewContext(src, ctx, { filename: "markdown.js" });
  return window.Markdown;
}

test("ChatGPT status is local and ignores unrelated Pi credentials", () => {
  const dir = makeTempDir("pi-chatgpt-status-");
  try {
    const service = createChatGPTAccountService({ getAgentDir: () => dir });
    const auth = path.join(dir, "auth.json");
    assert.equal(service.status().connected, false);
    fs.writeFileSync(auth, JSON.stringify({ "openai-codex": { type: "oauth", access: "stale" }, openai: { type: "api_key", key: "test" } }));
    assert.equal(service.status().connected, false);
    assert.deepEqual(fs.readdirSync(dir), ["auth.json"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("sessions.listMessagelessSessions reuses metaCache for unchanged message-bearing files and still catches empty ones", async () => {
  const dir = makeTempDir("pi-sessions-cache-");
  const sessionsRoot = path.join(dir, "sessions");
  const projDir = path.join(sessionsRoot, "--proj--");
  const cacheFile = path.join(dir, "session-metadata-v1.json");
  fs.mkdirSync(projDir, { recursive: true });
  try {
    const withMsg = path.join(projDir, "s1.jsonl");
    const emptyOnly = path.join(projDir, "s2.jsonl");
    fs.writeFileSync(withMsg, [
      JSON.stringify({ type: "session", id: "1", cwd: "/proj", timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "message", message: { role: "user", content: "hello world" } }),
    ].join("\n") + "\n");
    fs.writeFileSync(emptyOnly, JSON.stringify({ type: "session", id: "2", cwd: "/proj", timestamp: "2026-01-01T00:00:00Z" }) + "\n");

    sessions.configureSessionStorageRoot(sessionsRoot);
    sessions.configureSessionMetadataCache(cacheFile);

    const listed = await sessions.listSessions();
    assert.equal(listed.length, 2);

    const empty = await sessions.listMessagelessSessions();
    assert.deepEqual(empty, [emptyOnly]);

    // Appending a message to s2 invalidates size/mtime so it is no longer messageless
    fs.appendFileSync(emptyOnly, JSON.stringify({ type: "message", message: { role: "user", content: "now active" } }) + "\n");
    const emptyAfter = await sessions.listMessagelessSessions();
    assert.deepEqual(emptyAfter, []);

    // Search works using session metadata without errors
    const found = await sessions.searchSessionContents("hello world");
    assert.equal(found.length, 1);
    assert.equal(found[0].file, withMsg);
  } finally {
    sessions.configureSessionStorageRoot(null);
    sessions.configureSessionMetadataCache(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generalSettings:get runs distributions & openers concurrently and caches distributions within TTL", async () => {
  const handlers = new Map();
  let distroCalls = 0;
  let openerCalls = 0;
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const configStore = {
    read: () => ({}),
    writeStrict: () => {},
  };
  registerGeneralSettingsIpc({
    ipcMain,
    configStore,
    defaultCwd: os.tmpdir(),
    activeSettings: { agentEnvironment: "native", wslDistribution: "", emptyProjectCwd: os.tmpdir() },
    openers: {
      listDefaultOpeners: async () => {
        openerCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return [{ id: "vscode", label: "VS Code" }];
      },
    },
    dialog: {},
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    platform: "win32",
    createEnvironment: () => ({
      distributions: async () => {
        distroCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return ["Ubuntu"];
      },
    }),
  });

  const getHandler = handlers.get("generalSettings:get");
  const t0 = performance.now();
  const [r1, r2] = await Promise.all([getHandler(), getHandler()]);
  const elapsed = performance.now() - t0;
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.distributions, ["Ubuntu"]);
  assert.deepEqual(r2.distributions, ["Ubuntu"]);
  // Concurrent deduplication means only 1 distro call, and parallel with openers
  assert.equal(distroCalls, 1);
  assert.equal(openerCalls, 2);
  assert.ok(elapsed < 200, `expected concurrent execution, got ${elapsed}ms`);

  // Subsequent warm call hits TTL cache
  const r3 = await getHandler();
  assert.deepEqual(r3.distributions, ["Ubuntu"]);
  assert.equal(distroCalls, 1);
});

test("Markdown fast-paths preserve full rendering fidelity across inline syntax, links, paths, and fences", () => {
  const Markdown = loadMarkdownSandbox();
  Markdown.configure({ moduleLinks: true });
  assert.equal(Markdown.render(""), "");
  assert.equal(Markdown.render("plain text without markup"), "<p>plain text without markup</p>");

  const rich = [
    "# Title **bold** _italic_ ~~strike~~",
    "",
    "See `src/main/app.js` and [docs](https://example.com/a) and https://example.org/b.",
    "Module links: [Users](Pi://db/table?source=main&table=users) and [Commit](pI://git/commit?hash=abc1234).",
    "Dev server: localhost:5173/home and C:\\Users\\test\\report.pdf。",
    "",
    "````js",
    "const x = ```inner```;",
    "````",
  ].join("\n");
  const html = Markdown.render(rich);
  assert.match(html, /<h1>Title <strong>bold<\/strong> <em>italic<\/em> <del>strike<\/del><\/h1>/);
  assert.match(html, /data-file-path="src\/main\/app\.js"/);
  assert.match(html, /href="https:\/\/example\.com\/a"/);
  assert.match(html, /class="module-link module-link--db"[^>]*data-module-link="Pi:\/\/db\/table\?source=main&amp;table=users"/);
  assert.match(html, /class="module-link module-link--git"[^>]*data-module-link="pI:\/\/git\/commit\?hash=abc1234"/);
  assert.match(html, /href="https:\/\/example\.org\/b"/);
  assert.match(html, /href="http:\/\/localhost:5173\/home"/);
  assert.match(html, /data-file-path="C:\\Users\\test\\report\.pdf"/);
  assert.match(html, /const x = ```inner```;/);
});

test("ThinkingFilter fast-paths preserve stripping for DCP tags, inline think tags, and split chunks", () => {
  assert.equal(thinkingFilter.stripDcpTags("normal text"), "normal text");
  assert.equal(thinkingFilter.stripDcpTags("hi<dcp-id>123</dcp-id>!<dcp-system-reminder>x</dcp-system-reminder>"), "hi!");

  const st = { depth: 0, pending: "" };
  assert.equal(thinkingFilter.stripThinking("hello ", st), "hello ");
  assert.equal(thinkingFilter.stripThinking("<thi", st), "");
  assert.equal(thinkingFilter.stripThinking("nk>secret</think>world", st), "world");
});

test("TerminalManager supports lazy pty loader function and defers loading until create()", async () => {
  let loaded = 0;
  const fakeTerminal = {
    pid: 9999,
    cols: 80,
    rows: 24,
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write: () => {},
    resize: () => {},
    kill: () => {},
  };
  const manager = new TerminalManager({
    pty: () => {
      loaded += 1;
      return { spawn: () => fakeTerminal };
    },
    fs,
    path,
    platform: process.platform,
    env: process.env,
    homeDir: os.homedir(),
    useConptyDll: false,
  });
  assert.equal(loaded, 0, "pty loader must not run at construction time");
  const fakeWebContents = {
    id: 1,
    isDestroyed: () => false,
    send: () => {},
    once: () => {},
  };
  const created = await manager.create(fakeWebContents, { cwd: os.tmpdir(), cols: 80, rows: 24 });
  assert.equal(loaded, 1, "pty loader should run lazily on first create()");
  assert.ok(created && created.id);
  manager.killAll();
});

test("project-openers-ipc scans PATH in-process, ignores directories, and deduplicates concurrent calls", async () => {
  const dir = makeTempDir("pi-openers-path-");
  const binDir1 = path.join(dir, "bin1");
  const binDir2 = path.join(dir, "bin2");
  fs.mkdirSync(binDir1, { recursive: true });
  fs.mkdirSync(binDir2, { recursive: true });
  const prevPath = process.env.PATH;
  const prevPathAlt = process.env.Path;
  try {
    // Directory named "code" should be ignored, while bin2/code.cmd should be found
    fs.mkdirSync(path.join(binDir1, "code"));
    const codeCmd = path.join(binDir2, "code.cmd");
    fs.writeFileSync(codeCmd, "@echo off\n");
    const wtExe = path.join(binDir1, "wt.exe");
    fs.writeFileSync(wtExe, "");
    const pycharmExe = path.join(binDir1, "pycharm64.exe");
    fs.writeFileSync(pycharmExe, "");

    const fakePath = `${binDir1}${path.delimiter}${binDir2}`;
    process.env.PATH = fakePath;
    if (Object.hasOwn(process.env, "Path")) process.env.Path = fakePath;

    const handlers = new Map();
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
    let readdirCalls = 0;
    const trackedFs = {
      ...fs,
      readdirSync(target, opts) {
        if (target === binDir1 || target === binDir2) readdirCalls += 1;
        return fs.readdirSync(target, opts);
      },
    };
    const launched = [];
    const api = registerProjectOpenerIpc({
      ipcMain,
      app: { getPath: () => dir },
      fs: trackedFs,
      path,
      execFile: nativeExecFile,
      spawn: () => { throw new Error("unexpected spawn"); },
      dialog: {},
      BrowserWindow: { fromWebContents: () => null },
      getWindow: () => null,
      platform: "win32",
      selectProjectOpenerCommand,
      launchProjectOpener: (bin, targetDir) => {
        launched.push({ bin, targetDir });
      },
      shell: {},
    });

    const [first, second] = await Promise.all([api.listDefaultOpeners(), api.listDefaultOpeners()]);
    assert.ok(first.some((item) => item.id === "vscode"));
    assert.ok(first.some((item) => item.id === "pycharm"));
    assert.deepEqual(first, second);
    // Concurrent calls share a single PATH scan (binDir1 + binDir2 = 2 readdirSync calls)
    assert.equal(readdirCalls, 2);

    // Opening vscode must launch binDir2/code.cmd (ignoring directory binDir1/code)
    const openRes = await api.openProjectWith({ id: "vscode", dir });
    assert.deepEqual(openRes, { ok: true });
    assert.deepEqual(launched, [{ bin: codeCmd, targetDir: path.resolve(dir) }]);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathAlt === undefined) delete process.env.Path;
    else process.env.Path = prevPathAlt;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LazyPanels loads CSS and async=false scripts in parallel batch and recovers after both trailing and dependency failures", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "lazy-panels.js"), "utf8");
  const appendedHead = [];
  const appendedBody = [];
  let failTrailingOnce = true;
  let failDepOnce = true;

  function makeNode(tag) {
    const listeners = {};
    const node = {
      tagName: tag.toUpperCase(),
      dataset: {},
      childNodes: [],
      removed: false,
      remove() {
        this.removed = true;
      },
      addEventListener(type, fn) {
        (listeners[type] ||= []).push(fn);
      },
      emit(type) {
        for (const fn of listeners[type] || []) fn();
      },
      appendChild(child) {
        if (child.tagName === "FRAGMENT") {
          for (const item of child.childNodes) this.appendChild(item);
          child.childNodes = [];
          return child;
        }
        this.childNodes.push(child);
        if (this === doc.head) appendedHead.push(child);
        if (this === doc.body) appendedBody.push(child);
        if (this === doc.head || this === doc.body) {
          queueMicrotask(() => {
            if (child.src === "b.js" && failTrailingOnce) {
              failTrailingOnce = false;
              child.emit("error");
              return;
            }
            if (child.src === "b.js") ctx.TestPanel = { init() {} };
            if (child.src === "dep.js") {
              if (failDepOnce) {
                failDepOnce = false;
                child.emit("error");
                return;
              }
              ctx.DepReady = true;
            }
            if (child.src === "consumer.js" && ctx.DepReady) {
              ctx.DepPanel = { init() {} };
            }
            child.emit("load");
          });
        }
        return child;
      },
    };
    return node;
  }

  const doc = {
    baseURI: "file:///app/index.html",
    createDocumentFragment: () => makeNode("fragment"),
    createElement: (tag) => makeNode(tag),
    getElementById: () => null,
    head: null,
    body: null,
  };
  doc.head = makeNode("head");
  doc.body = makeNode("body");

  const ctx = {
    document: doc,
    URL,
    console: { ...console, error: () => {} },
    Promise,
    els: new Proxy({}, { get: () => makeNode("div") }),
    toast: () => {},
    MouseEvent: function MouseEvent() {},
    Shortcuts: { register: () => {} },
    addEventListener: () => {},
  };
  ctx.window = ctx;
  vm.runInNewContext(src, ctx, { filename: "lazy-panels.js" });

  // Case 1: trailing script failure reloads only the failed script
  const panel = ctx.LazyPanels.create("TestPanel", ["panel.css", "a.js", "b.js"], "测试面板");
  await assert.rejects(() => panel.load(), /无法加载 b\.js/);
  assert.equal(appendedHead.length, 1);
  assert.equal(appendedHead[0].href, "panel.css");
  assert.deepEqual(appendedBody.map((el) => [el.src, el.async]), [["a.js", false], ["b.js", false]]);

  const actual = await panel.load();
  assert.ok(actual && typeof actual.init === "function");
  assert.equal(appendedBody.length, 3);
  assert.equal(appendedBody[2].src, "b.js");

  // Case 2: earlier dependency failure evicts dependent script cache so retry cleanly re-executes both
  const depPanel = ctx.LazyPanels.create("DepPanel", ["dep.js", "consumer.js"], "依赖面板");
  ctx.DepPanel = depPanel;
  await assert.rejects(() => depPanel.load(), /无法加载 dep\.js/);
  const recovered = await depPanel.load();
  assert.ok(recovered && typeof recovered.init === "function");
});

test("main startup modules keep js-yaml and ssh2 strictly lazy (including db/drivers.statusAll)", () => {
  const Module = require("node:module");
  const origLoad = Module._load;
  Module._load = function patchedLoad(req, parent, isMain) {
    if (req === "electron") {
      return {
        app: { getPath: () => os.tmpdir(), isPackaged: false },
        shell: {},
        ipcMain: { handle: () => {} },
        dialog: {},
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    for (const key of Object.keys(require.cache)) {
      if (
        key.includes("js-yaml") ||
        key.includes("ssh2") ||
        key.endsWith(`${path.sep}extensions.js`) ||
        key.endsWith(`${path.sep}discovery.js`) ||
        key.endsWith(`${path.sep}drivers.js`) ||
        key.endsWith(`${path.sep}ssh-manager.js`) ||
        key.endsWith(`${path.sep}ssh-client.js`) ||
        key.endsWith(`${path.sep}terminal-workflows.js`)
      ) {
        delete require.cache[key];
      }
    }
    require("../src/main/extensions");
    require("../src/main/db/discovery");
    const drivers = require("../src/main/db/drivers");
    require("../src/main/ssh-manager");
    require("../src/main/terminal-workflows");
    const status = drivers.statusAll();
    assert.ok(Array.isArray(status) && status.some((item) => item.id === "ssh" && item.installed));
    const loadedHeavy = Object.keys(require.cache).filter((k) => k.includes("js-yaml") || k.includes("ssh2"));
    assert.deepEqual(loadedHeavy, [], `Expected js-yaml and ssh2 to remain unloaded, got: ${loadedHeavy.join(", ")}`);
  } finally {
    Module._load = origLoad;
  }
});

test("db/index.js recognizes custom injected adapters for session scope and bounded console SQL", async () => {
  const Module = require("node:module");
  const origLoad = Module._load;
  Module._load = function patchedLoad(req, parent, isMain) {
    if (req === "electron") {
      return { app: { getPath: () => os.tmpdir() }, ipcMain: { handle: () => {} }, dialog: {} };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../src/main/db/index.js")];
    const db = require("../src/main/db/index.js");
    const handlers = new Map();
    const seenSql = [];
    let setDbTarget = null;
    const customMysql = {
      createRaw: async () => ({ id: "raw1" }),
      closeRaw: () => {},
      txBegin: async () => {},
      txRollback: async () => {},
      run: async (_raw, sql) => {
        seenSql.push(sql);
        return { columns: [], rows: [] };
      },
      setDatabase: async (_raw, targetDb) => {
        setDbTarget = targetDb;
      },
    };
    const cfg = { dbSources: { s1: { id: "s1", type: "mysql", name: "M", readOnly: false, database: "mydb" } } };
    db.registerIpc({
      loadConfig: () => cfg,
      saveConfig: () => {},
      ipc: { handle: (ch, fn) => handlers.set(ch, fn) },
      adapters: { mysql: customMysql },
    });
    const begin = handlers.get("db:beginTransaction");
    const query = handlers.get("db:query");
    const resBegin = await begin({ sender: { id: 1, once: () => {} } }, "s1", "otherdb", null);
    assert.equal(resBegin.ok, true);
    assert.equal(setDbTarget, "otherdb");
    const resQ = await query({ sender: { id: 1 } }, "s1", "SELECT * FROM users", "otherdb", null, 10, {
      transactionId: resBegin.transactionId,
    });
    assert.equal(resQ.ok, true);
    assert.equal(seenSql.length, 1);
    assert.match(seenSql[0], /LIMIT 11/);
    db.shutdown();
  } finally {
    Module._load = origLoad;
  }
});

test("project-openers-ipc uses async readdir on native fs and still scans Windows registry when PATH only has .cmd script", async () => {
  const dir = makeTempDir("pi-openers-reg-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const prevPath = process.env.PATH;
  const prevPathAlt = process.env.Path;
  try {
    fs.writeFileSync(path.join(binDir, "pycharm.cmd"), "@echo off\n");
    const fakePath = binDir;
    process.env.PATH = fakePath;
    if (Object.hasOwn(process.env, "Path")) process.env.Path = fakePath;

    const regCalls = [];
    const fakeExecFile = (cmd, args, _opts, cb) => {
      if (cmd === "reg.exe") {
        regCalls.push(args);
        cb(null, "");
        return;
      }
      if (cmd === "where" && args[0] === "pycharm") {
        cb(null, path.join(binDir, "pycharm.cmd"));
        return;
      }
      cb(new Error("not found"), "");
    };
    const api = registerProjectOpenerIpc({
      ipcMain: { handle: () => {} },
      app: { getPath: () => dir },
      fs,
      path,
      execFile: fakeExecFile,
      spawn: () => { throw new Error("unexpected spawn"); },
      dialog: {},
      BrowserWindow: { fromWebContents: () => null },
      getWindow: () => null,
      platform: "win32",
      selectProjectOpenerCommand,
      launchProjectOpener: () => {},
      shell: {},
    });
    await api.listDefaultOpeners();
    assert.equal(regCalls.length, 3, "registry scan should run when only .cmd script is available");

    // Verify native fs path uses async fs.promises.readdir (never blocks with readdirSync)
    const origReaddirSync = fs.readdirSync;
    const origReaddirAsync = fs.promises.readdir;
    let asyncCalled = 0;
    const wrappedFs = {
      ...fs,
      readdirSync: origReaddirSync,
      promises: {
        readdir: async (...args) => {
          if (args[0] === binDir) asyncCalled += 1;
          return origReaddirAsync(...args);
        },
      },
    };
    const apiNative = registerProjectOpenerIpc({
      ipcMain: { handle: () => {} },
      app: { getPath: () => dir },
      fs: wrappedFs,
      path,
      execFile: nativeExecFile,
      spawn: () => { throw new Error("unexpected spawn"); },
      dialog: {},
      BrowserWindow: { fromWebContents: () => null },
      getWindow: () => null,
      platform: "win32",
      selectProjectOpenerCommand,
      launchProjectOpener: () => {},
      shell: {},
    });
    await apiNative.listDefaultOpeners();
    assert.equal(asyncCalled, 1);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathAlt === undefined) delete process.env.Path;
    else process.env.Path = prevPathAlt;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderer regressions: PiTooltip setText & xterm skip, sidebar collapsed rows, composer Shift+Enter autogrow, app.js ResizeObserver settle, session-inspector preview revert", () => {
  // 1. ui-tooltip: setText clears lastPointerTarget & xterm record is skipped before scheduling rAF
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "ui-tooltip.js"), "utf8");
    const docListeners = {};
    let observerCb = null;
    let rafCalls = 0;
    const makeEl = (tag, opts = {}) => {
      const attrs = new Map();
      return {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        style: {},
        classList: { contains: (c) => (opts.classes || []).includes(c) },
        childElementCount: opts.childElementCount || 0,
        isConnected: true,
        textContent: "",
        contains: (other) => other === opts.child,
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        hasAttribute: (k) => attrs.has(k),
        closest(sel) {
          if (sel.split(/,\s*/).includes(".xterm")) return opts.inXterm ? this : null;
          if (sel === "[data-tip]") return attrs.has("data-tip") ? this : null;
          return null;
        },
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 40, height: 20, bottom: 30 }),
        append: () => {},
        appendChild: () => {},
        querySelectorAll: () => [],
      };
    };
    const timers = [];
    const ctx = {
      Node: { ELEMENT_NODE: 1, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
      PiPlatform: { shortcutText: (s) => s },
      MutationObserver: class {
        constructor(cb) { observerCb = cb; }
        observe() {}
      },
      requestAnimationFrame: () => { rafCalls += 1; return rafCalls; },
      document: {
        readyState: "loading",
        createElement: (t) => makeEl(t),
        body: makeEl("body"),
        addEventListener: (ev, fn) => { docListeners[ev] = fn; },
        querySelectorAll: () => [],
      },
      window: { innerWidth: 1000, innerHeight: 800, addEventListener: () => {} },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
      console,
    };
    vm.runInNewContext(src + "; this.PiTooltip = PiTooltip;", ctx);
    docListeners.DOMContentLoaded();
    // xterm record should NOT schedule rAF even with added child divs
    const xtermRows = makeEl("div", { inXterm: true });
    const rowDiv = makeEl("div", { childElementCount: 3 });
    observerCb([{ target: xtermRows, addedNodes: [rowDiv] }]);
    assert.equal(rafCalls, 0);

    // setText while pointer already on button must allow tooltip to schedule
    const btn = makeEl("button");
    docListeners.pointermove({ target: btn });
    ctx.PiTooltip.setText(btn, "Updated tip");
    timers.length = 0;
    docListeners.pointermove({ target: btn });
    assert.equal(timers.length, 1);
  }

  // 2. workspace-sidebar: visibleSessionRows returns [] when #sidebar is collapsed
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "workspace-sidebar.js"), "utf8");
    const m = src.match(/function visibleSessionRows\(\) \{[\s\S]*?\n\}/);
    const fn = vm.runInNewContext(`(${m[0]})`, {
      document: { querySelectorAll: () => [{ hidden: false, closest: () => null }] },
      els: { sidebar: { classList: { contains: (c) => c === "collapsed" } } },
    });
    assert.deepEqual(Array.from(fn()), []);
  }

  // 3. composer: autogrow grows on Shift+Enter blank lines and resets when truly empty
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "composer.js"), "utf8");
    const m = src.match(/let lastComposerHeight = "";[\s\S]*?function autogrow\([^)]*\) \{[\s\S]*?\n\}/);
    const input = {
      tagName: "DIV",
      value: "\n\n",
      textContent: "",
      firstChild: { nodeName: "DIV", nodeType: 1 },
      childNodes: [{ nodeName: "DIV", nodeType: 1 }, { nodeName: "DIV", nodeType: 1 }],
      style: { height: "" },
      scrollHeight: 84,
    };
    const ctx = { els: { input } };
    vm.runInNewContext(m[0] + "; autogrow();", ctx);
    assert.equal(input.style.height, "84px");

    // Clearing to single browser placeholder <br> resets height without measuring scrollHeight
    input.firstChild = { nodeName: "BR", nodeType: 1 };
    input.childNodes = [input.firstChild];
    vm.runInNewContext("autogrow();", ctx);
    assert.equal(input.style.height, "");
  }

  // 4. app.js: settleScrollToBottom uses ResizeObserver to catch late async growth with 0 idle rAF polling
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "app.js"), "utf8");
    const mCancel = src.match(/function cancelBottomSettle\(\) \{[\s\S]*?\n\}/);
    const mSettle = src.match(/const CHAT_BOTTOM_FALLBACK_STABLE_MS[\s\S]*?function settleScrollToBottom\(\) \{[\s\S]*?\n\}/);
    const mScroll = src.match(/function scrollToBottom\(force\) \{[\s\S]*?\n\}/);
    let roCallback = null;
    let disconnected = false;
    let rafs = [];
    let now = 0;
    const inner = { id: "chat-inner" };
    const chat = {
      scrollHeight: 500,
      scrollTop: 500,
      clientHeight: 400,
      querySelector: (s) => (s === ".chat-inner" ? inner : null),
    };
    const ctx = {
      CHAT_BOTTOM_SETTLE_MS: 1500,
      bottomSettleRaf: 0,
      bottomSettleUntil: 0,
      bottomSettleTimer: null,
      bottomSettleObserver: null,
      bottomSettleTarget: null,
      bottomSettleLastHeight: -1,
      bottomSettleStableSince: 0,
      returningToLatest: false,
      stickToBottom: true,
      programmaticScrollUntil: 0,
      lastChatScrollTop: 500,
      els: { chat },
      performance: { now: () => now },
      chatBottomDistance: () => Math.max(0, chat.scrollHeight - chat.scrollTop - chat.clientHeight),
      hasChatTextSelection: () => false,
      updateChatScrollButton: () => {},
      requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
      cancelAnimationFrame: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      ResizeObserver: class {
        constructor(cb) { roCallback = cb; }
        observe() { disconnected = false; }
        disconnect() { disconnected = true; }
      },
    };
    ctx.document = { hidden: true };
    vm.runInNewContext(`${mCancel[0]}\n${mSettle[0]}\n${mScroll[0]}`, ctx);
    chat.scrollTop = 0;
    ctx.scrollToBottom(true);
    assert.equal(rafs.length, 0);
    ctx.document.hidden = false;
    ctx.scrollToBottom(true);
    ctx.scrollToBottom();
    ctx.scrollToBottom();
    assert.equal(chat.scrollTop, 0, "do not force layout during DOM writes");
    assert.equal(rafs.length, 1);
    rafs.shift()();
    assert.equal(chat.scrollTop, 500);
    // Zero extra rAFs scheduled while idle!
    assert.equal(rafs.length, 0);
    // Late async expansion at t=600ms (e.g. Mermaid / GenUI / image) triggers ResizeObserver and snaps!
    now = 600;
    chat.scrollHeight = 1400;
    roCallback();
    assert.equal(chat.scrollTop, 1400);
    assert.equal(rafs.length, 0);
    ctx.cancelBottomSettle();
    assert.equal(disconnected, true);
  }

  // 5. session-inspector: renderSessionInspector calls syncInspectorPollTimer when preview reverts
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "session-inspector.js"), "utf8");
    const renderFn = src.match(/function renderSessionInspector\(\) \{[\s\S]*?\n\}/)[0];
    assert.match(renderFn, /syncInspectorPollTimer\(\)/);
  }
});

test("ModelsStore caches parsed models.json by stat, isolates copies, and invalidates on write or external edit", () => {
  const { ModelsStore } = require("../src/main/models-store");
  const dir = makeTempDir("pi-models-cache-");
  const origReadFileSync = fs.readFileSync;
  try {
    let reads = 0;
    const file = path.join(dir, "models.json");
    fs.writeFileSync(file, JSON.stringify({ providers: { openai: { api: "openai", models: [] } } }));

    fs.readFileSync = (...args) => {
      if (args[0] === file) reads += 1;
      return origReadFileSync.apply(fs, args);
    };
    const store = new ModelsStore(dir);
    const first = store.read();
    const second = store.read();
    assert.equal(reads, 1, "second read on unchanged stat should hit cache");
    assert.deepEqual(second, first);
    // Deep-copy isolation: mutating top-level OR nested provider/model/visionModel fields must not poison cache
    first.providers.injected = { api: "bad" };
    first.providers.openai.api = "mutated";
    first.providers.openai.models.push({ id: "poison" });
    const reread = store.read();
    assert.equal(reread.providers.injected, undefined);
    assert.equal(reread.providers.openai.api, "openai");
    assert.deepEqual(reread.providers.openai.models, []);
    assert.equal(reads, 1);

    // Internal update invalidates cache and reflects immediately
    store.updateJson((data) => {
      data.providers.anthropic = { api: "anthropic", models: [] };
    });
    const afterUpdate = store.read();
    assert.ok(afterUpdate.providers.anthropic);

    // External edit with different size invalidates cache
    const readsBefore = reads;
    fs.writeFileSync(file, JSON.stringify({ providers: { external: { api: "openai", models: [{ id: "m1" }] } } }));
    const afterExternal = store.read();
    assert.equal(reads, readsBefore + 1);
    assert.ok(afterExternal.providers.external);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AppConfigStore.rememberCwd skips redundant disk writes when cwd state is unchanged", () => {
  const { AppConfigStore } = require("../src/main/app-config-store");
  const dir = makeTempDir("pi-cfg-noop-");
  const origWriteFileSync = fs.writeFileSync;
  try {
    const file = path.join(dir, "config.json");
    let writeCount = 0;
    fs.writeFileSync = (...args) => {
      if (String(args[0] || "").startsWith(file)) writeCount += 1;
      return origWriteFileSync.apply(fs, args);
    };
    const store = new AppConfigStore(file, dir);
    const cwd = path.join(dir, "proj-a");
    fs.mkdirSync(cwd, { recursive: true });

    store.rememberCwd(cwd);
    const writesAfterFirst = writeCount;
    assert.equal(writesAfterFirst, 1);

    // Repeated calls with same cwd must not rewrite config.json
    store.rememberCwd(cwd);
    store.rememberCwd(cwd);
    assert.equal(writeCount, writesAfterFirst);

    // Switching to another cwd persists normally
    const cwdB = path.join(dir, "proj-b");
    fs.mkdirSync(cwdB, { recursive: true });
    store.rememberCwd(cwdB);
    assert.equal(writeCount, writesAfterFirst + 1);
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UsageStore fast-skips oversized non-usage toolResult JSONL lines and prunes deleted files", async () => {
  const { UsageStore } = require("../src/main/usage");
  const dir = makeTempDir("pi-usage-fast-");
  try {
    const sessDir = path.join(dir, "proj");
    fs.mkdirSync(sessDir, { recursive: true });
    const sessionFile = path.join(sessDir, "2026-01-01_s1.jsonl");
    const hugeToolResult = JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T10:00:05.000Z",
      message: {
        role: "toolResult",
        toolName: "read",
        content: [{ type: "text", text: "X".repeat(12000) }],
      },
    });
    const assistantUsage = JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T10:00:02.000Z",
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-test",
        usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: { total: 0.01 } },
      },
    });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ type: "session", id: "s1", cwd: dir, timestamp: "2026-01-01T10:00:00.000Z" }),
      assistantUsage,
      hugeToolResult,
    ].join("\n") + "\n");

    const store = new UsageStore({ getRoot: () => dir, nativeParser: null });
    const res = await store.query();
    assert.equal(res.summary.requests, 1);
    assert.equal(res.summary.input, 100);
    assert.equal(res.summary.output, 50);

    // Seed per-file maps and delete file: rescan must prune stale keys
    store.lastIdentity.set(sessionFile, { provider: "openai", model: "gpt-test" });
    store.pendingAssistant.set(sessionFile, { startedAt: Date.now() });
    fs.rmSync(sessionFile);
    await store.scan();
    assert.equal(store.lastIdentity.has(sessionFile), false);
    assert.equal(store.pendingAssistant.has(sessionFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("chat-references resolves referenced files asynchronously and rejects missing paths", async () => {
  const { buildChatReferenceContext } = require("../src/main/chat-references");
  const dir = makeTempDir("pi-chat-ref-");
  try {
    const file = path.join(dir, "hello.txt");
    fs.writeFileSync(file, "line1\nline2\n");
    const deps = { getCurrentCwd: () => dir, getProjects: () => [dir], listSessions: async () => [] };
    const expanded = await buildChatReferenceContext([{ kind: "file", target: file, label: "hello.txt" }], deps);
    assert.equal(expanded.references.length, 1);
    assert.match(expanded.context, /hello\.txt/);

    const missing = await buildChatReferenceContext([{ kind: "file", target: path.join(dir, "nope.txt"), label: "nope.txt" }], deps);
    assert.equal(missing.references.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tools/renderer-bundle.js includes chat image support and keeps lazy assets intact", () => {
  const { bundleRenderer, SCRIPT_BUNDLE, STYLE_BUNDLE } = require("../tools/renderer-bundle");
  const tmpApp = makeTempDir("pi-bundle-compat-");
  try {
    fs.cpSync(path.join(__dirname, "..", "src"), path.join(tmpApp, "src"), { recursive: true });
    const result = bundleRenderer({ appDir: tmpApp });
    const manifest = {};
    require("node:vm").runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/renderer-script-manifest.js"), "utf8"), manifest);
    assert.equal(result.scripts, manifest.PiRendererScriptManifest.length);
    assert.equal(result.styles, 8);
    const outRenderer = path.join(tmpApp, "src", "renderer");
    assert.ok(fs.existsSync(path.join(outRenderer, SCRIPT_BUNDLE)));
    assert.match(fs.readFileSync(path.join(outRenderer, SCRIPT_BUNDLE), "utf8"), /customElements\.define\("pi-chat-image"/);
    assert.match(fs.readFileSync(path.join(outRenderer, SCRIPT_BUNDLE), "utf8"), /window\.SideChat =/);
    assert.match(fs.readFileSync(path.join(outRenderer, SCRIPT_BUNDLE), "utf8"), /customElements\.define\("pi-table-chart"/);
    assert.ok(fs.existsSync(path.join(outRenderer, "thinking-filter.js")), "side chat needs the shared thinking filter");
    assert.ok(fs.existsSync(path.join(outRenderer, "tool-visibility.js")), "remote transcript needs the shared lookup rules");
    assert.ok(fs.existsSync(path.join(outRenderer, STYLE_BUNDLE)));
    const html = fs.readFileSync(path.join(outRenderer, "index.html"), "utf8");
    assert.ok(html.includes(SCRIPT_BUNDLE));
    assert.ok(html.includes(STYLE_BUNDLE));

    // Every lazy-loaded script and stylesheet must remain on disk
    const mustExist = [
      "genui.js", "genui-renderer.js", "genui-charts.js", "genui-widgets.js", "genui-sandbox.js", "genui-problems.js", "styles-genui.css",
      "chat-widgets.js", "image-preview.js", "chat-find.js", "session-manager.js",
      "subagent-panel.js", "styles-subagent.css",
      "artifact-viewer.js", "styles-artifact-viewer.css",
      "file-preview-dock.js", "styles-file-preview.css",
      "styles-appearance.css",
      "db-import.js", "db-panel-design.js", "db-panel-objects.js", "db-panel-er.js", "db-panel-compare.js", "db-panel-jump.js",
      "git-clone-dialog.js",
    ];
    for (const name of mustExist) {
      assert.ok(fs.existsSync(path.join(outRenderer, name)), `lazy asset ${name} must remain after bundling`);
    }
  } finally {
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test("LazyPanels Round-2 proxies defer heavy chat/inspector modules until triggered and recover on load failure", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "lazy-panels.js"), "utf8");
  const loaded = [];
  const docListeners = new Map();
  let failNext = null;
  const appendNode = (node) => {
    const raw = node.src || node.href || "";
    const file = raw.split("/").pop();
    loaded.push(file);
    queueMicrotask(() => {
      if (failNext === file) {
        failNext = null;
        node._emit("error", new Error("boom"));
        return;
      }
      if (file === "file-preview-dock.js") {
        ctx.window.FilePreviewDock = {
          init: () => { ctx._fpInitCalls = (ctx._fpInitCalls || 0) + 1; },
          syncSession: () => {},
          syncSidebar: () => {},
          open: async () => true,
          close: () => {},
          isOpen: () => false,
          hasTabs: () => false,
          hasToken: () => false,
        };
      }
      if (file === "chat-find.js") {
        ctx.window.ChatFind = {
          open: (o) => { ctx._chatFindOpened = o || true; },
          close: () => {},
          isOpen: () => true,
        };
      }
      node._emit("load");
    });
  };
  const ctx = {
    window: null,
    console,
    Promise,
    Set,
    Map,
    Error,
    Array,
    Object,
    String,
    Number,
    URL,
    location: { href: "file:///D:/app/src/renderer/index.html" },
    MouseEvent: class { constructor(type) { this.type = type; } },
    toast: () => {},
    Shortcuts: { register: () => {} },
    state: { inspectorOpen: false, inspectorTab: "workspace", cwd: "/p" },
    els: {
      btnProviderManager: { addEventListener: () => {} },
      btnExtensions: { addEventListener: () => {} },
      btnSessionManager: { addEventListener: () => {}, removeEventListener: () => {} },
      btnSsh: { addEventListener: () => {}, removeEventListener: () => {} },
    },
    GenuiSegments: { hasBlocks: (t) => String(t || "").includes("```dil") },
    document: {
      baseURI: "file:///D:/app/src/renderer/index.html",
      head: { appendChild: appendNode },
      body: { appendChild: appendNode },
      createElement: () => {
        const ls = {};
        return {
          rel: "", href: "", src: "", async: true, dataset: {},
          addEventListener: (ev, fn) => { (ls[ev] = ls[ev] || []).push(fn); },
          _emit: (ev, arg) => {
            if (ev === "load" && typeof ls.load?.[0] === "function") ls.load.forEach((fn) => fn(arg));
            if (ev === "error" && typeof ls.error?.[0] === "function") ls.error.forEach((fn) => fn(arg));
          },
          remove: () => {},
        };
      },
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev).add(fn);
      },
      removeEventListener: (ev, fn) => {
        docListeners.get(ev)?.delete(fn);
      },
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(src, ctx, { filename: "lazy-panels.js" });

  // Plain text does NOT load GenUI or PiChatWidgets
  assert.equal(ctx.GenUI.renderPart({ el: {} }, "hello world"), false);
  assert.equal(ctx.PiChatWidgets.renderPart({ el: {} }, "hello world"), false);
  assert.equal(loaded.length, 0);

  // SubagentPanel tracks pending blocks before loading
  ctx.SubagentPanel.registerBlock("/s.jsonl", { toolCallId: "t1", status: "running" });
  assert.equal(ctx.SubagentPanel.isRunning("subagent:t1"), true);
  ctx.SubagentPanel.closeContext("subagent:t1");
  assert.equal(ctx.SubagentPanel.isRunning("subagent:t1"), false);

  // FilePreviewDock preserves click interceptor on load failure and removes it on success
  ctx.FilePreviewDock.init({ api: { openPath: () => {} } });
  const clicksBefore = docListeners.get("click").size;
  failNext = "file-preview-dock.js";
  await assert.rejects(() => ctx.FilePreviewDock.open({ path: "/a.txt" }));
  assert.equal(docListeners.get("click").size, clicksBefore, "click fallback stays attached after failure");
  assert.equal(await ctx.FilePreviewDock.open({ path: "/a.txt" }), true);
  assert.equal(docListeners.get("click").size, clicksBefore - 1, "proxy click listener removed after real module loads");
  assert.equal(ctx._fpInitCalls, 1);

  // ChatFind recovers after failed load
  failNext = "chat-find.js";
  await ctx.ChatFind.open({ query: "abc" });
  assert.equal(ctx._chatFindOpened, undefined);
  await ctx.ChatFind.open({ query: "abc" });
  assert.deepEqual(ctx._chatFindOpened, { query: "abc" });
});

test("DbGrid Round-2: fast JSON heuristic, truncated data-tip, stable Schwartzian sort, and chunked render + flush", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-grid.js"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-views.js"), "utf8");
  // Extract pure helpers & test them directly + test full sortedRows edge cases
  const looksMatch = src.match(/function looksLikeJsonFast\(s\) \{[\s\S]*?\n  \}/);
  const sortMatch = src.match(/const SORT_COLLATOR[\s\S]*?function sortedRows\(tab\) \{[\s\S]*?\n  \}/);
  const cellDispMatch = src.match(/function cellDisplay\(val, isNull\) \{[\s\S]*?\n  \}/);
  assert.ok(looksMatch && sortMatch && cellDispMatch && viewsSrc.length > 0);
  const helperCtx = {
    CELL_TEXT_LIMIT: 80,
    CELL_TIP_LIMIT: 240,
    escapeHtml: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    Intl,
    Number,
    String,
    JSON,
  };
  const escapeHelpers = src.slice(src.indexOf("const HTML_SPECIAL_RE"), src.indexOf("const TX_KEY"));
  vm.runInNewContext(`${escapeHelpers}\n${looksMatch[0]}\n${cellDispMatch[0]}\n${sortMatch[0]}`, helperCtx);

  // looksLikeJsonFast edge cases
  assert.equal(helperCtx.looksLikeJsonFast('{"id":1}'), true);
  assert.equal(helperCtx.looksLikeJsonFast("  {} "), true);
  assert.equal(helperCtx.looksLikeJsonFast("[1, 2, 3]"), true);
  assert.equal(helperCtx.looksLikeJsonFast("[]"), true);
  assert.equal(helperCtx.looksLikeJsonFast("{foo}"), false);
  assert.equal(helperCtx.looksLikeJsonFast("[INFO] started"), false);
  assert.equal(helperCtx.looksLikeJsonFast("plain text"), false);

  // data-tip truncation on long cell (> 240 chars)
  const huge = "A".repeat(2000);
  const html = helperCtx.cellDisplay(huge, false);
  const tipMatch = html.match(/data-tip="([^"]+)"/);
  assert.ok(tipMatch && tipMatch[1].length <= 245, `data-tip should be bounded, got ${tipMatch && tipMatch[1].length}`);

  // sortedRows: numeric ordering, nulls last, empty string vs number 0 preserved!
  const tab = {
    baseRows: [
      { v: 10 },
      { v: null },
      { v: "" },
      { v: 0 },
      { v: 2 },
      { v: "abc" },
      { v: undefined },
    ],
    orderBy: [{ column: "v", dir: "asc" }],
  };
  const asc = helperCtx.sortedRows(tab).map((r) => r.v);
  assert.equal(asc[asc.length - 1], undefined);
  assert.equal(asc[asc.length - 2], null);
  assert.ok(asc.indexOf(0) < asc.indexOf(2) && asc.indexOf(2) < asc.indexOf(10));
  assert.ok(asc.indexOf("") < asc.indexOf("abc"), "empty string must not be coerced to '0'");
});

test("ChatEvents handleMessageUpdateEvent skips full ThinkingFilter scan once visible prose is cached", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-events.js"), "utf8");
  const fnForward = src.match(/function forwardArtifactToolCall\([\s\S]*?\n\}/)[0];
  const fnLen = src.match(/function assistantContentCharLength\([\s\S]*?\n\}/)[0];
  const fnUpdate = src.match(/function handleMessageUpdateEvent\([\s\S]*?\n\}/)[0];
  let filterCalls = 0;
  let scheduledCount = 0;
  let immediateCount = 0;
  const block = { kind: "assistant", message: { role: "assistant", content: [{ type: "text", text: "" }] }, firstVisibleRendered: false };
  const ctx = {
    window: {},
    state: { currentAssistant: block, activeMsgCount: 1 },
    noteRunStepDelta: () => {},
    newAssistantBlock: () => block,
    appendBlock: () => {},
    closeCurrentActivityGroup: () => {},
    assistantMessageVisible: (_m, opts) => !!(opts && opts.hasVisibleProse),
    scheduleRender: (_b, opts) => {
      scheduledCount += 1;
      if (opts && opts.immediate) {
        immediateCount += 1;
        block.firstVisibleRendered = true;
      }
    },
    PiThinkingFilter: {
      visibleMessageText: (m) => {
        filterCalls += 1;
        const txt = (m.content[0] && m.content[0].text) || "";
        return txt.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/, "");
      },
    },
  };
  vm.runInNewContext(`${fnForward}\n${fnLen}\n${fnUpdate}`, ctx);

  // Thinking chunk: no visible prose yet
  ctx.handleMessageUpdateEvent({
    message: { role: "assistant", content: [{ type: "text", text: "<think>planning" }] },
    assistantMessageEvent: { type: "text_delta", delta: "<think>planning" },
  });
  assert.equal(filterCalls, 1);
  assert.equal(immediateCount, 0);

  // First real prose chunk: triggers immediate render and caches hasVisibleProse=true
  ctx.handleMessageUpdateEvent({
    message: { role: "assistant", content: [{ type: "text", text: "<think>planning</think>Hello" }] },
    assistantMessageEvent: { type: "text_delta", delta: "</think>Hello" },
  });
  assert.equal(filterCalls, 2);
  assert.equal(immediateCount, 1);
  assert.equal(block.hasVisibleProse, true);

  // Next 50 streaming chunks must NOT re-scan ThinkingFilter!
  for (let i = 0; i < 50; i++) {
    ctx.handleMessageUpdateEvent({
      message: { role: "assistant", content: [{ type: "text", text: "<think>planning</think>Hello" + " word".repeat(i + 1) }] },
      assistantMessageEvent: { type: "text_delta", delta: " word" },
    });
  }
  assert.equal(filterCalls, 2, "ThinkingFilter should not rescan on subsequent chunks once prose is confirmed");
  assert.equal(scheduledCount, 52);
});

test("WorkspaceSidebar reconcileChildren keeps unchanged nodes mounted in-place without detach/reattach", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "workspace-sidebar.js"), "utf8");
  const fn = src.match(/function reconcileChildren\(container, desired\) \{[\s\S]*?\n\}/)[0];
  const ctx = {};
  vm.runInNewContext(fn, ctx);

  let insertCalls = 0;
  let removeCalls = 0;
  const makeNode = (id) => ({
    id,
    remove() {
      removeCalls += 1;
      const i = container.children.indexOf(this);
      if (i >= 0) container.children.splice(i, 1);
    },
  });
  const container = {
    children: [],
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    insertBefore(node, ref) {
      insertCalls += 1;
      const old = this.children.indexOf(node);
      if (old >= 0) this.children.splice(old, 1);
      if (!ref) {
        this.children.push(node);
      } else {
        const idx = this.children.indexOf(ref);
        this.children.splice(idx >= 0 ? idx : this.children.length, 0, node);
      }
    },
  };
  const [a, b, c, d] = [makeNode("a"), makeNode("b"), makeNode("c"), makeNode("d")];
  ctx.reconcileChildren(container, [a, b, c]);
  assert.deepEqual(container.children.map((n) => n.id), ["a", "b", "c"]);
  assert.equal(insertCalls, 3);

  // Identical list: ZERO DOM mutations
  insertCalls = 0;
  removeCalls = 0;
  ctx.reconcileChildren(container, [a, b, c]);
  assert.equal(insertCalls, 0);
  assert.equal(removeCalls, 0);

  // Replace 1 node (b -> d): only 1 insert + 1 remove; a and c stay untouched!
  ctx.reconcileChildren(container, [a, d, c]);
  assert.deepEqual(container.children.map((n) => n.id), ["a", "d", "c"]);
  assert.equal(insertCalls, 1);
  assert.equal(removeCalls, 1);
});

test("SshWorkspace terminalTheme calls getComputedStyle only once per invocation", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "ssh-workspace.js"), "utf8");
  const cssVarFn = src.match(/function cssVar\([\s\S]*?\n  \}/)[0];
  const themeFn = src.match(/function terminalTheme\(\) \{[\s\S]*?\n  \}/)[0];
  let styleCalls = 0;
  const ctx = {
    document: { documentElement: {} },
    getComputedStyle: () => {
      styleCalls += 1;
      return { getPropertyValue: (k) => (k === "--bg" ? " #111111 " : "") };
    },
  };
  vm.runInNewContext(`${cssVarFn}\n${themeFn}`, ctx);
  const theme = ctx.terminalTheme();
  assert.equal(styleCalls, 1);
  assert.equal(theme.background, "#111111");
});

test("Review fixes: UsageStore fast-path ignores truncated JSONL and nested details.timestamp", async () => {
  const { UsageStore } = require("../src/main/usage");
  const dir = makeTempDir("pi-usage-edge-");
  try {
    const sessDir = path.join(dir, "proj");
    fs.mkdirSync(sessDir, { recursive: true });
    const sessionFile = path.join(sessDir, "2026-01-01_edge.jsonl");
    const validTs = "2026-01-01T10:00:05.000Z";
    const truncated = JSON.stringify({
      type: "message",
      timestamp: "2029-01-01T00:00:00.000Z",
      message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "Z".repeat(6000) }] },
    }).slice(0, -5); // truncated JSON without closing brace
    const nestedFutureTs = JSON.stringify({
      type: "message",
      timestamp: validTs,
      message: {
        role: "toolResult",
        toolName: "read",
        content: [{ type: "text", text: "X".repeat(6000) }],
        details: { timestamp: 4102444800000, note: "nested" },
      },
    });
    const followUpUsage = JSON.stringify({
      type: "usage",
      id: "u-after",
      provider: "openai",
      model: "gpt-test",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } },
    });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ type: "session", id: "s1", cwd: dir, timestamp: "2026-01-01T10:00:00.000Z" }),
      nestedFutureTs,
      truncated,
      followUpUsage,
    ].join("\n") + "\n");

    const store = new UsageStore({ getRoot: () => dir, nativeParser: null });
    const res = await store.query({ from: 0, to: Date.parse("2030-01-01T00:00:00.000Z") });
    assert.equal(res.requests.length, 1);
    assert.equal(
      res.requests[0].timestamp,
      Date.parse(validTs),
      "lastEventAt inherited by usage record must ignore truncated JSON and nested details.timestamp"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review fixes: LazyPanels bindLazyAction retries after failure, SubagentPanel handles pre-load updates & cancel, GenUI/Widgets recover on load failure", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "lazy-panels.js"), "utf8");
  let failSet = new Set(["genui.js", "chat-widgets.js", "session-manager.js"]);
  let tabsRenderCount = 0;
  let subagentOpened = 0;
  let markdownFallbacks = [];
  const btnListeners = new Set();
  const fakeBtn = {
    dispatched: 0,
    addEventListener: (_ev, fn) => btnListeners.add(fn),
    removeEventListener: (_ev, fn) => btnListeners.delete(fn),
    dispatchEvent(ev) {
      this.dispatched += 1;
      for (const fn of [...btnListeners]) fn(ev);
    },
  };
  let realBtnClicks = 0;
  const appendNode = (node) => {
    const file = (node.src || node.href || "").split("/").pop();
    queueMicrotask(() => {
      if (failSet.has(file)) {
        failSet.delete(file);
        node._emit("error", new Error("load failed"));
        return;
      }
      if (file === "session-manager.js") {
        fakeBtn.addEventListener("click", () => { realBtnClicks += 1; });
        ctx.window.openSessionManager = () => { realBtnClicks += 1; };
      }
      if (file === "subagent-panel.js") {
        ctx.window.SubagentPanel = {
          registerBlock: () => {},
          openContext: () => { subagentOpened += 1; },
          clearContext: () => {},
          closeContext: () => {},
          isRunning: () => false,
        };
      }
      node._emit("load");
    });
  };
  const ctx = {
    window: null,
    console,
    Promise,
    Set,
    Map,
    Error,
    Array,
    Object,
    String,
    Number,
    URL,
    Date,
    MouseEvent: class { constructor(type) { this.type = type; } },
    toast: () => {},
    Shortcuts: { register: () => {} },
    WorkspaceTabs: { render: () => { tabsRenderCount += 1; } },
    Markdown: {
      resetStream: () => {},
      renderInto: (el, text) => {
        el.innerHTML = `<p>${text}</p>`;
        markdownFallbacks.push(text);
      },
    },
    state: { inspectorOpen: false, inspectorTab: "workspace", cwd: "/p" },
    els: {
      btnProviderManager: { addEventListener: () => {} },
      btnExtensions: { addEventListener: () => {} },
      btnSessionManager: fakeBtn,
    },
    GenuiSegments: { hasBlocks: (t) => String(t || "").includes("```dil") },
    document: {
      baseURI: "file:///D:/app/src/renderer/index.html",
      head: { appendChild: appendNode },
      body: { appendChild: appendNode },
      createElement: () => {
        const ls = {};
        return {
          rel: "", href: "", src: "", async: true, dataset: {}, className: "", innerHTML: "", textContent: "", isConnected: true,
          addEventListener: (ev, fn) => { (ls[ev] = ls[ev] || []).push(fn); },
          _emit: (ev, arg) => {
            if (ev === "load" && ls.load) ls.load.forEach((fn) => fn(arg));
            if (ev === "error" && ls.error) ls.error.forEach((fn) => fn(arg));
          },
          remove: () => {},
        };
      },
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(src, ctx, { filename: "lazy-panels.js" });

  // 1. bindLazyAction: first click fails -> listener re-attached -> second click succeeds!
  const clickEv = () => ({ type: "click", preventDefault() {}, stopImmediatePropagation() {} });
  fakeBtn.dispatchEvent(clickEv());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(realBtnClicks, 0, "first failed click should not open");
  assert.equal(btnListeners.size, 1, "capture listener must be restored on failure");
  fakeBtn.dispatchEvent(clickEv());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(realBtnClicks, 1, "second retry click should load and replay");

  // 2. SubagentPanel pre-load updateFromEvent updates running status + cancels stale openContext
  ctx.SubagentPanel.registerBlock("/s.jsonl", { toolCallId: "t9", status: "running" });
  assert.equal(ctx.SubagentPanel.isRunning("subagent:t9"), true);
  const updated = ctx.SubagentPanel.updateFromEvent("/s.jsonl", {
    type: "tool_execution_end",
    toolCallId: "t9",
    isError: false,
    result: { content: [{ type: "text", text: "all done" }] },
  });
  assert.equal(updated, true);
  assert.equal(ctx.SubagentPanel.isRunning("subagent:t9"), false);
  assert.ok(tabsRenderCount >= 1);

  const openPromise = ctx.SubagentPanel.openContext({ id: "subagent:t9" });
  ctx.SubagentPanel.clearContext(); // switch away before load completes
  await openPromise;
  assert.equal(subagentOpened, 0, "cleared openContext must not render after async load completes");

  // 3. GenUI & PiChatWidgets load failure falls back to Markdown instead of infinite spinner
  const genEl = { isConnected: true, innerHTML: "" };
  ctx.GenUI.renderPart({ el: genEl }, "Intro\n```dil\n<text>hi</text>\n```", { streaming: false });
  const widEl = { isConnected: true, innerHTML: "" };
  ctx.PiChatWidgets.renderPart({ el: widEl }, "Before\n```widget\n{}\n```", { streaming: false });
  const payloadEl = ctx.PiChatWidgets.renderWidgetPayload("{}");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(markdownFallbacks.length, 2, "both GenUI and PiChatWidgets must fall back to Markdown on failure");
  assert.doesNotMatch(genEl.innerHTML, /spinner/);
  assert.doesNotMatch(widEl.innerHTML, /spinner/);
  assert.match(payloadEl.textContent, /加载失败/);
});

test("Review fixes: DbGrid detached chunking terminates without spinning and rAF fallback finishes when hidden", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-grid.js"), "utf8");
  const chunkBlock = src.match(/function clearChunkTimers\(g\) \{[\s\S]*?function flushPendingRows\(g\) \{[\s\S]*?\n  \}/);
  assert.ok(chunkBlock);
  let rafCalls = 0;
  let appendedChunks = 0;
  const ctx = {
    ROW_CHUNK_SIZE: 220,
    CHUNK_CELLS: 3000,
    document: { hidden: false },
    // Simulate Chromium hidden/occluded window where rAF NEVER invokes its callback!
    requestAnimationFrame: () => { rafCalls += 1; return rafCalls; },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    rowsRangeHtml: (_g, _tab, _colInfo, s, e) => {
      appendedChunks += 1;
      return `<!--${s}-${e}-->`;
    },
    newRowHtml: () => "",
  };
  vm.runInNewContext(chunkBlock[0], ctx);
  const inserted = [];
  const g = {
    disposed: false,
    renderToken: 1,
    renderedRows: 80,
    tab: { rows: new Array(320).fill({}), newRows: [] },
    chunkRafHandle: null,
    chunkFallbackHandle: null,
    chunkState: {
      token: 1,
      colInfo: [],
      columns: 25, // 3,000 cells / 25 columns = 120 rows per chunk
      nextRow: 80,
      // Detached tbody (isConnected = false, e.g. user switched inner DB tab)
      tbody: { isConnected: false, insertAdjacentHTML: (_pos, html) => inserted.push(html) },
    },
  };
  ctx.scheduleNextChunk(g);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(g.renderedRows, 320, "all rows must finish via fallback timer even when rAF never fires and tbody is detached");
  assert.equal(g.chunkState, null, "chunkState must terminate cleanly with zero infinite loop");
  assert.equal(appendedChunks, 2);
  assert.equal(inserted.length, 2);
});

test("Review fixes: ArtifactsPanel keeps galleryDirty true when active artifact updates, and ChatEvents checks prose on snapshot events", () => {
  const afSrc = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "artifacts-panel.js"), "utf8");
  assert.match(afSrc, /galleryDirty:\s*true/);
  assert.match(afSrc, /viewerDirty:\s*false/);
  assert.doesNotMatch(afSrc, /\bview\.dirty\b/);

  const gitSrc = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "git-panel.js"), "utf8");
  assert.match(gitSrc, /if \(!gp\.open \|\| !gp\.contextActive \|\| epoch !== contextEpoch\) return;/);

  const ceSrc = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-events.js"), "utf8");
  const fnForward = ceSrc.match(/function forwardArtifactToolCall\([\s\S]*?\n\}/)[0];
  const fnLen = ceSrc.match(/function assistantContentCharLength\([\s\S]*?\n\}/)[0];
  const fnUpdate = ceSrc.match(/function handleMessageUpdateEvent\([\s\S]*?\n\}/)[0];
  let filterCalls = 0;
  const block = { kind: "assistant", message: { role: "assistant", content: [] }, firstVisibleRendered: false };
  const ceCtx = {
    window: {},
    state: { currentAssistant: block, activeMsgCount: 1 },
    noteRunStepDelta: () => {},
    newAssistantBlock: () => block,
    appendBlock: () => {},
    closeCurrentActivityGroup: () => {},
    assistantMessageVisible: (_m, opts) => !!(opts && opts.hasVisibleProse),
    scheduleRender: () => {},
    PiThinkingFilter: {
      visibleMessageText: (m) => {
        filterCalls += 1;
        return (m.content[0] && m.content[0].text) || "";
      },
    },
  };
  vm.runInNewContext(`${fnForward}\n${fnLen}\n${fnUpdate}`, ceCtx);
  // Thinking delta skips ThinkingFilter
  ceCtx.handleMessageUpdateEvent({
    message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] },
    assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
  });
  assert.equal(filterCalls, 0);
  // Snapshot / custom event type MUST still check ThinkingFilter so prose isn't missed
  ceCtx.handleMessageUpdateEvent({
    message: { role: "assistant", content: [{ type: "text", text: "Snapshot reply" }] },
    assistantMessageEvent: { type: "snapshot" },
  });
  assert.equal(filterCalls, 1);
  assert.equal(block.hasVisibleProse, true);
});
