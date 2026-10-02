"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { TerminalManager, selectShell, shellLabel, clampDimension } = require("../src/main/terminal-manager");

class FakeTerminal {
  constructor() {
    this.writes = [];
    this.resizes = [];
    this.killed = 0;
  }

  onData(handler) { this.dataHandler = handler; }
  onExit(handler) { this.exitHandler = handler; }
  write(data) { this.writes.push(data); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  kill() { this.killed += 1; }
}

class FakeSender extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.messages = [];
    this.destroyed = false;
  }

  send(channel, payload) { this.messages.push([channel, payload]); }
  isDestroyed() { return this.destroyed; }
}

function createHarness(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const spawned = [];
  const pty = {
    spawn(file, args, options) {
      const terminal = new FakeTerminal();
      spawned.push({ file, args, options, terminal });
      return terminal;
    },
  };
  const manager = new TerminalManager({
    pty,
    fs,
    path,
    platform: "linux",
    env: { SHELL: "/bin/bash", PATH: process.env.PATH },
    homeDir: cwd,
  });
  return { cwd, manager, spawned };
}

test("terminal shell selection is platform-aware and labels executable names", () => {
  assert.deepEqual(selectShell({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    existsSync: () => true,
  }), {
    file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoLogo"],
    label: "PowerShell",
  });
  assert.equal(shellLabel("/opt/bin/pwsh"), "PowerShell");
  assert.equal(shellLabel("/bin/zsh"), "zsh");
  assert.equal(clampDimension(900, 10, 500, 100), 500);
  assert.equal(clampDimension("bad", 10, 500, 100), 100);
});

test("TerminalManager streams PTY data and validates owner-scoped operations", (t) => {
  const { cwd, manager, spawned } = createHarness(t);
  const owner = new FakeSender(7);
  const stranger = new FakeSender(8);

  const created = manager.create(owner, { cwd, cols: 4, rows: 999 });
  assert.equal(created.shell, "bash");
  assert.equal(created.cwd, cwd);
  assert.deepEqual(spawned[0].options, {
    name: "xterm-256color",
    cols: 10,
    rows: 200,
    cwd,
    env: { SHELL: "/bin/bash", PATH: process.env.PATH, TERM: "xterm-256color", COLORTERM: "truecolor" },
  });

  manager.write(owner, created.id, "echo ready\r");
  manager.resize(owner, created.id, 120.9, 34.8);
  assert.deepEqual(spawned[0].terminal.writes, ["echo ready\r"]);
  assert.deepEqual(spawned[0].terminal.resizes, [[120, 34]]);
  assert.throws(() => manager.write(stranger, created.id, "no"), /不存在/);
  assert.throws(() => manager.write(owner, created.id, "x".repeat(1024 * 1024 + 1)), /过长/);

  spawned[0].terminal.dataHandler("ready\r\n");
  assert.deepEqual(owner.messages[0], ["terminal:data", { id: created.id, data: "ready\r\n" }]);
  spawned[0].terminal.exitHandler({ exitCode: 0, signal: 0 });
  assert.deepEqual(owner.messages[1], ["terminal:exit", { id: created.id, exitCode: 0, signal: 0 }]);
  assert.equal(manager.sessions.size, 0);
});

test("TerminalManager kills every PTY when its renderer is destroyed", (t) => {
  const { cwd, manager, spawned } = createHarness(t);
  const owner = new FakeSender(12);
  manager.create(owner, { cwd });
  manager.create(owner, { cwd });

  owner.destroyed = true;
  owner.emit("destroyed");

  assert.equal(manager.sessions.size, 0);
  assert.deepEqual(spawned.map((entry) => entry.terminal.killed), [1, 1]);
});

test("TerminalManager IPC handlers return bounded errors instead of throwing", (t) => {
  const { manager } = createHarness(t);
  const handlers = new Map();
  manager.registerIpc({ handle: (channel, handler) => handlers.set(channel, handler) });
  const sender = new FakeSender(20);

  const missingDirectory = handlers.get("terminal:create")({ sender }, { cwd: "missing-directory" });
  assert.equal(missingDirectory.ok, false);
  assert.equal(missingDirectory.error, `终端工作目录不存在：${path.resolve("missing-directory")}`);
  assert.deepEqual(handlers.get("terminal:kill")({ sender }, "missing"), {
    ok: false,
    error: "终端会话不存在",
  });
});

test("TerminalManager reports a shell as busy while another foreground program runs", (t) => {
  const { manager, spawned } = createHarness(t);
  const owner = new FakeSender(3);
  const { id } = manager.create(owner, {});
  const terminal = spawned[0].terminal;

  terminal.process = "bash";
  assert.deepEqual(manager.status(owner, id), { busy: false });
  terminal.process = "node";
  assert.deepEqual(manager.status(owner, id), { busy: true });
  terminal.process = "";
  assert.deepEqual(manager.status(owner, id), { busy: false }, "拿不到前台进程时按空闲处理");
  assert.throws(() => manager.status(new FakeSender(4), id), /不存在/);

  manager.platform = "win32";
  terminal.process = "xterm-256color";
  assert.deepEqual(manager.status(owner, id), { busy: false }, "Windows 的 node-pty 只返回终端名");
});
