"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  SshConnectionStore,
  buildSshpassInvocation,
  validateConnection,
} = require("../src/main/ssh-core");
const { SshManager, resolveSshRuntime } = require("../src/main/ssh-manager");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-ssh-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function codec() {
  return {
    encrypt: (value) => Buffer.from(`encrypted:${value}`, "utf8").toString("base64"),
    decrypt: (value) => Buffer.from(value, "base64").toString("utf8").slice("encrypted:".length),
  };
}

function fakeSpawn(calls, output = "remote output\n") {
  return (command, args, options) => {
    const call = { command, args, options, writes: [] };
    calls.push(call);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = {
      write(script) {
        call.writes.push(script);
        const frame = /sh <<'([^']+)' 2>&1\n([\s\S]*?)\n\1\n/.exec(script);
        const remoteCommand = frame ? frame[2] : "";
        const marker = /(__PI_DESKTOP_SSH_[a-f0-9]+__):%s/.exec(script)?.[1];
        process.nextTick(() => child.stdout.write(`${remoteCommand === ":" ? "" : output}\n${marker}:0\n`));
        return true;
      },
      end() {
        process.nextTick(() => child.emit("close", 0, null));
      },
    };
    child.kill = () => process.nextTick(() => child.emit("close", null, "SIGTERM"));
    return child;
  };
}

test("SSH connection store encrypts passwords and preserves them on metadata edits", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "connections.json");
  const store = new SshConnectionStore(file, codec());
  const created = store.save({
    name: "production",
    host: "10.0.0.8",
    port: 2222,
    username: "deploy",
    password: "do-not-write-plain-text",
  });

  const raw = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /do-not-write-plain-text/);
  assert.equal(store.list()[0].hasPassword, true);
  assert.equal("password" in store.list()[0], false);
  assert.equal(store.find(created.connection.id).password, "do-not-write-plain-text");

  store.save({ name: "production-2", host: "10.0.0.9", port: 22, username: "root" }, created.connection.id);
  assert.equal(store.find("production-2").password, "do-not-write-plain-text");
  assert.throws(
    () => store.save({ name: "bad[name", host: "host", port: 22, username: "root", password: "x" }),
    /方括号/,
  );
});

test("sshpass invocation keeps the password out of process arguments", () => {
  const invocation = buildSshpassInvocation(
    { sshpassPath: "/bin/sshpass", sshPath: "/usr/bin/ssh" },
    { id: "one", name: "prod", host: "host", port: 22, username: "root", password: "secret-value" },
    { knownHostsPath: "/tmp/known_hosts" },
  );
  assert.equal(invocation.command, "/bin/sshpass");
  assert.deepEqual(invocation.args.slice(0, 2), ["-e", "/usr/bin/ssh"]);
  assert.ok(invocation.args.includes("-T"));
  assert.equal(invocation.args.at(-1), "sh -s");
  assert.doesNotMatch(invocation.args.join(" "), /secret-value/);
  assert.deepEqual(invocation.env, { SSHPASS: "secret-value" });
});

test("runtime resolver honors explicit sshpass and ssh paths", (t) => {
  const dir = tempDir(t);
  const sshpass = path.join(dir, process.platform === "win32" ? "sshpass.exe" : "sshpass");
  const ssh = path.join(dir, process.platform === "win32" ? "ssh.exe" : "ssh");
  fs.writeFileSync(sshpass, "");
  fs.writeFileSync(ssh, "");
  const runtime = resolveSshRuntime({
    platform: process.platform,
    env: { PI_DESKTOP_SSHPASS_PATH: sshpass, PI_DESKTOP_SSH_PATH: ssh, PATH: "" },
    appRoot: dir,
  });
  assert.equal(runtime.available, true);
  assert.equal(runtime.sshpassPath, sshpass);
  assert.equal(runtime.sshPath, ssh);
});

test("local SSH bridge resolves a saved connection without exposing credentials", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const manager = new SshManager({
    file: path.join(dir, "connections.json"),
    dataDir: path.join(dir, "runtime"),
    appRoot: dir,
    codec: codec(),
    spawn: fakeSpawn(calls),
    runtimeResolver: () => ({ available: true, sshpassPath: "sshpass", sshPath: "ssh", error: null }),
  });
  manager.store.save({ name: "bridge-target", host: "server", port: 22, username: "root", password: "bridge-secret" });
  await manager.startBridge();
  t.after(() => manager.shutdown());

  const environment = manager.bridgeEnvironment();
  const request = () => fetch(`${environment.PI_DESKTOP_SSH_BRIDGE}/execute`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${environment.PI_DESKTOP_SSH_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ connection: "bridge-target", command: "pwd" }),
  });
  const result = await (await request()).json();
  const reused = await (await request()).json();
  const previousBridge = process.env.PI_DESKTOP_SSH_BRIDGE;
  const previousToken = process.env.PI_DESKTOP_SSH_TOKEN;
  process.env.PI_DESKTOP_SSH_BRIDGE = environment.PI_DESKTOP_SSH_BRIDGE;
  process.env.PI_DESKTOP_SSH_TOKEN = environment.PI_DESKTOP_SSH_TOKEN;
  let toolResult;
  try {
    const root = path.join(__dirname, "..");
    const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
    const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "ssh-tools.ts")], root);
    assert.deepEqual(loaded.errors, []);
    const tool = loaded.extensions[0].tools.get("ssh_exec").definition;
    toolResult = await tool.execute(
      "ssh-tool-call",
      { connection: "bridge-target", command: "whoami", timeoutSeconds: 5 },
      new AbortController().signal,
    );
  } finally {
    if (previousBridge === undefined) delete process.env.PI_DESKTOP_SSH_BRIDGE;
    else process.env.PI_DESKTOP_SSH_BRIDGE = previousBridge;
    if (previousToken === undefined) delete process.env.PI_DESKTOP_SSH_TOKEN;
    else process.env.PI_DESKTOP_SSH_TOKEN = previousToken;
  }
  assert.equal(result.ok, true);
  assert.equal(result.output, "remote output\n");
  assert.equal(result.reused, false);
  assert.equal(reused.reused, true);
  assert.equal(toolResult.details.reused, true);
  assert.equal(toolResult.details.exitCode, 0);
  assert.equal(toolResult.content[0].text, "remote output\n");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.SSHPASS, "bridge-secret");
  assert.equal(calls[0].writes.length, 4);
  assert.ok(calls[0].writes.every((script) => /sh <<'__PI_DESKTOP_COMMAND_[a-f0-9]+__' 2>&1/.test(script)));
  assert.doesNotMatch(calls[0].writes.join("\n"), /base64/);
  assert.doesNotMatch(JSON.stringify(result), /bridge-secret/);
  assert.doesNotMatch(calls[0].args.join(" "), /bridge-secret/);
  assert.equal(calls[0].writes.some((script) => script.includes("bridge-secret")), false);
});

test("SSH extension loads through Pi and keeps credentials out of its tool schema", async () => {
  const root = path.join(__dirname, "..");
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "ssh-tools.ts")], root);
  assert.deepEqual(loaded.errors, []);
  const registered = loaded.extensions[0].tools.get("ssh_exec");
  assert.ok(registered);
  const schema = JSON.stringify(registered.definition.parameters);
  assert.match(schema, /connection/);
  assert.match(schema, /command/);
  assert.doesNotMatch(schema, /password/i);
});

test("connection validation rejects unsafe identifiers and invalid ports", () => {
  assert.throws(() => validateConnection({ name: "x", host: "bad host", port: 22, username: "root" }), /主机/);
  assert.throws(() => validateConnection({ name: "x", host: "host", port: 70000, username: "root" }), /端口/);
  assert.deepEqual(validateConnection({ name: "测试机", host: "example.com", port: 22, username: "root" }), {
    name: "测试机",
    host: "example.com",
    port: 22,
    username: "root",
  });
});
