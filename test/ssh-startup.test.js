"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { SshManager } = require("../src/main/ssh-manager");
const { ShellSession } = require("../src/main/ssh-shell");
const { listDirectory } = require("../src/main/ssh-sftp");

function fixture() {
  const stream = new EventEmitter();
  const client = new EventEmitter();
  const writes = [];
  const sent = [];
  const order = [];
  const connection = { id: "test", name: "demo" };
  const opened = { client, close: () => order.push("closed") };
  stream.write = text => writes.push(text);
  stream.close = () => {};
  const auth = Promise.withResolvers();
  const pty = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const manager = Object.create(SshManager.prototype);
  manager.shells = new Map();
  manager.sendToOwner = (...args) => sent.push(args);
  manager.executor = {
    requireConnection: () => connection,
    connect: () => auth.promise,
    runExec: () => { order.push("exec"); return probe.promise; },
  };
  client.shell = (_size, _env, done) => {
    order.push("shell");
    pty.promise.then(() => done(null, stream), err => done(err));
  };
  return { manager, stream, opened, connection, writes, sent, order, auth, pty, probe };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const info = { shell: "/bin/bash", os: "Test OS" };
const result = { exitCode: 0, output: "shell=/bin/bash\nos=Test OS\n" };

test("SSH requests the PTY first, returns without waiting for host info, and never injects over early input", async () => {
  const f = fixture();
  const opening = f.manager.shellOpen(3, "test", { requestId: "one" });
  assert.deepEqual(f.sent, []);
  f.auth.resolve(f.opened);
  await tick();
  assert.deepEqual(f.order, ["shell", "exec"]);
  assert.deepEqual(f.sent, [[3, "ssh:shellAuthenticated", "one"]]);
  f.pty.resolve();
  const { shell } = await opening;
  assert.deepEqual(shell.info, {});
  const session = f.manager.ownedShell(3, shell.id);
  f.stream.emit("data", Buffer.from("$ "));
  session.write("typing");
  f.probe.resolve(result);
  await tick();
  assert.equal(session.phase, "ready");
  assert.deepEqual(session.info, info);
  assert.deepEqual(f.writes, ["typing"]);
  assert.deepEqual(f.sent.at(-1)[2].info, info);
  session.close();
});

test("SSH reports a fast probe in the initial summary and initializes bash only once", async () => {
  const f = fixture();
  f.auth.resolve(f.opened);
  const opening = f.manager.shellOpen(3, "test");
  f.probe.resolve(result);
  await tick();
  f.pty.resolve();
  const { shell } = await opening;
  assert.deepEqual(shell.info, info);
  assert.deepEqual(f.sent, []);
  const session = f.manager.ownedShell(3, shell.id);
  session.becomeReady();
  session.becomeReady();
  session.write("a");
  assert.equal(f.writes.length, 1);
  assert.match(f.writes[0], /__pi_hook/);
  session.onData("\x1b]133;D;0\x07\x1b]7337;cwd;/demo\x07$ ");
  assert.equal(session.integration, true);
  assert.equal(session.cwd, "/demo");
  assert.equal(f.writes[1], "a");
  session.close();
});

test("An idle prompt waits for the delayed probe, but the startup deadline prevents late integration", () => {
  for (const hitDeadline of [true, false]) {
    const f = fixture();
    const pending = new Set();
    const timers = { setTimeout: fn => { pending.add(fn); return fn; }, clearTimeout: fn => pending.delete(fn) };
    const shell = new ShellSession({ ...f, id: "id", probePending: true, timers });
    const output = [];
    shell.on("data", data => output.push(data));
    shell.onData("banner");
    assert.deepEqual(output, ["banner"]);
    assert.equal(pending.size, 1);
    if (hitDeadline) shell.readyDeadline();
    shell.applyProbe(info);
    if (!hitDeadline) shell.readyTimer();
    assert.equal(f.writes.length, hitDeadline ? 0 : 1);
    assert.equal(shell.phase, hitDeadline ? "ready" : "injecting");
    shell.close();
    assert.equal(pending.size, 0);
  }
});

test("SSH authentication failure cannot start file prefetch or exec", async () => {
  const f = fixture();
  const opening = f.manager.shellOpen(3, "test", { requestId: "two" });
  f.auth.reject(new Error("denied"));
  await assert.rejects(opening, /denied/);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.order, []);
});

test("Single-channel servers can still open a terminal and closed sessions ignore late probe results", async () => {
  for (const failed of [true, false]) {
    const f = fixture();
    const opening = f.manager.shellOpen(1, "test");
    f.auth.resolve(f.opened);
    f.pty.resolve();
    const { shell } = await opening;
    const session = f.manager.ownedShell(1, shell.id);
    if (failed) {
      f.probe.reject(new Error("session limit"));
      await tick();
      assert.equal(session.probePending, false);
      assert.deepEqual(session.info, {});
    }
    session.close();
    const total = f.sent.length;
    f.probe.resolve(result);
    await tick();
    assert.equal(f.sent.length, total);
    assert.equal(f.manager.shells.size, 0);
  }
});

test("SFTP reuses only the initial resolved home path, caps concurrent stat calls and keeps directory / numeric order", async () => {
  let active = 0, peak = 0, count = 0;
  const paths = [];
  const raw = Array.from({ length: 205 }, (_, i) => ({ filename: "link" + i, attrs: { mode: 0o120777 } }));
  const sftp = {
    realpath(target, done) { paths.push(target); done(null, "/resolved"); },
    readdir(target, done) { done(null, target === "/demo" ? raw : []); },
    stat(filename, done) {
      count++;
      peak = Math.max(peak, ++active);
      setImmediate(() => {
        active--;
        if (filename.endsWith("link3")) done(new Error("missing target"));
        else done(null, { mode: /link(2|10)$/.test(filename) ? 0o040755 : 0o100644 });
      });
    },
  };
  const list = await listDirectory(sftp, "/demo", "/demo");
  assert.deepEqual(paths, []);
  assert.equal(count, 200);
  assert.equal(peak, 8);
  assert.deepEqual(list.entries.slice(0, 4).map(item => item.name), ["link2", "link10", "link0", "link1"]);
  assert.equal(list.entries.find(item => item.name === "link3").linkTarget, null);
  assert.equal((await listDirectory(sftp, "/custom", "/demo")).path, "/resolved");
  await listDirectory(sftp, "/demo");
  assert.deepEqual(paths, ["/custom", "/demo"]);
});
