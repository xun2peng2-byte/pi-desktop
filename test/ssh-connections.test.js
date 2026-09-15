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
  buildSftpInvocation,
  buildSshInvocation,
  buildSshpassInvocation,
  validateConnection,
} = require("../src/main/ssh-core");
const { SshManager, resolveSshRuntime } = require("../src/main/ssh-manager");
const { discoverSshDirectory, parseOpenSshConfig, resolveAlias } = require("../src/main/ssh-import");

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

test("private-key connections preserve encrypted passphrases and never copy key content into the store", (t) => {
  const dir = tempDir(t);
  const keyPath = path.join(dir, "id_ed25519");
  const keyContent = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-private-key-material\n-----END OPENSSH PRIVATE KEY-----\n";
  fs.writeFileSync(keyPath, keyContent, { mode: 0o600 });
  const file = path.join(dir, "connections.json");
  const store = new SshConnectionStore(file, codec());
  const created = store.save({
    name: "key-target",
    host: "key.example.test",
    port: 22,
    username: "deploy",
    authType: "key",
    keyPath,
    passphrase: "key-passphrase-secret",
  });

  const raw = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /key-passphrase-secret|fixture-private-key-material/);
  assert.equal(store.list()[0].authType, "key");
  assert.equal(store.list()[0].keyPath, keyPath);
  assert.equal(store.list()[0].hasPassphrase, true);
  assert.equal("passphrase" in store.list()[0], false);
  assert.equal(store.find(created.connection.id).passphrase, "key-passphrase-secret");

  store.save({ name: "key-target-2", host: "key.example.test", port: 2222, username: "deploy", authType: "key", keyPath }, created.connection.id);
  assert.equal(store.find(created.connection.id).passphrase, "key-passphrase-secret");

  const invalidKey = path.join(dir, "not-a-key.txt");
  fs.writeFileSync(invalidKey, "ordinary text file that is not an SSH private key");
  assert.throws(() => store.save({
    name: "invalid-key",
    host: "invalid.example.test",
    port: 22,
    username: "root",
    authType: "key",
    keyPath: invalidKey,
  }), /无法识别 SSH 私钥格式/);
});

test("private-key invocation enables public-key auth and keeps passphrases out of arguments", () => {
  const runtime = { sshpassPath: "/bin/sshpass", sshPath: "/usr/bin/ssh" };
  const base = {
    id: "key-one",
    name: "key target",
    host: "host",
    port: 22,
    username: "root",
    authType: "key",
    keyPath: "/home/user/.ssh/id_ed25519",
  };
  const direct = buildSshInvocation(runtime, base, { knownHostsPath: "/tmp/known_hosts" });
  assert.equal(direct.command, runtime.sshPath);
  assert.ok(direct.args.includes("PreferredAuthentications=publickey"));
  assert.ok(direct.args.includes("IdentitiesOnly=yes"));
  assert.ok(direct.args.includes(base.keyPath));
  assert.ok(direct.args.includes("NumberOfPasswordPrompts=0"));
  assert.deepEqual(direct.env, {});

  const protectedKey = buildSshInvocation(runtime, { ...base, passphrase: "never-in-argv" }, { knownHostsPath: "/tmp/known_hosts" });
  assert.equal(protectedKey.command, runtime.sshpassPath);
  assert.deepEqual(protectedKey.args.slice(0, 4), ["-P", "Enter passphrase for key", "-e", runtime.sshPath]);
  assert.ok(protectedKey.args.includes("NumberOfPasswordPrompts=1"));
  assert.deepEqual(protectedKey.env, { SSHPASS: "never-in-argv" });
  assert.doesNotMatch(protectedKey.args.join(" "), /never-in-argv/);

  const sftpDirect = buildSftpInvocation({ ...runtime, sftpPath: "/usr/bin/sftp" }, base, { knownHostsPath: "/tmp/known_hosts", platform: "linux" });
  assert.ok(sftpDirect.args.includes("-b"));
  assert.deepEqual(sftpDirect.args.slice(-1), ["root@host"]);
  assert.equal(sftpDirect.marker, null);
  const sftpProtected = buildSftpInvocation({ ...runtime, sftpPath: "/usr/bin/sftp" }, { ...base, passphrase: "never-in-argv" }, { knownHostsPath: "/tmp/known_hosts", platform: "linux" });
  assert.equal(sftpProtected.args.includes("-b"), false);
  assert.equal(sftpProtected.command, runtime.sshpassPath);
  assert.deepEqual(sftpProtected.args.slice(0, 4), ["-P", "Enter passphrase for key", "-e", "/usr/bin/sftp"]);
  assert.equal(sftpProtected.marker, null);
  assert.doesNotMatch(sftpProtected.args.join(" "), /never-in-argv/);
  // Windows 版 sshpass 不回收，必须包一层 cmd.exe 并带回完成标记与退出码。
  const windows = buildSftpInvocation({ ...runtime, sftpPath: "C:/runtime/sftp.exe" }, { ...base, passphrase: "never-in-argv" }, { knownHostsPath: "/tmp/known_hosts", platform: "win32" });
  assert.deepEqual(windows.args.slice(0, 6), ["-P", "Enter passphrase for key", "-e", "cmd.exe", "/c", windows.args[5]]);
  assert.match(windows.args[5], /&& echo PI_SFTP_DONE:0 \|\| echo PI_SFTP_DONE:1$/);
  assert.equal(windows.args[5].includes("never-in-argv"), false);
  assert.equal(windows.marker, "PI_SFTP_DONE:");
});

test("密码认证的 SFTP 不传 -b，避免 BatchMode 挡掉 sshpass 的口令提示", () => {
  const runtime = { sshpassPath: "/bin/sshpass", sftpPath: "/usr/bin/sftp" };
  const base = { id: "pw-one", name: "pw target", host: "host", port: 22, username: "root", authType: "password" };

  const linux = buildSftpInvocation(runtime, base, { knownHostsPath: "/tmp/known_hosts", platform: "linux" });
  assert.deepEqual(linux.args.slice(0, 2), ["-e", runtime.sftpPath]);
  // -b 会强制 BatchMode，口令提示不再出现，sshpass 无从应答，密码连接必然 Permission denied。
  assert.equal(linux.args.includes("-b"), false);
  assert.ok(linux.args.includes("BatchMode=no"));
  assert.deepEqual(linux.args.slice(-1), ["root@host"]);

  const windows = buildSftpInvocation({ sshpassPath: "/bin/sshpass", sftpPath: "C:/runtime/sftp.exe" }, base, { knownHostsPath: "/tmp/known_hosts", platform: "win32" });
  const windowsLine = windows.args[windows.args.indexOf("/c") + 1];
  assert.match(windowsLine, /^C:\/runtime\/sftp\.exe /);
  assert.doesNotMatch(windowsLine, /(^| )-b( |$)/);
  assert.equal(windows.marker, "PI_SFTP_DONE:");
});

test("OpenSSH discovery resolves saved hosts, wildcard defaults, quoted keys, and Windows paths", (t) => {
  const home = tempDir(t);
  const sshDir = path.join(home, ".ssh");
  fs.mkdirSync(sshDir);
  const keyPath = path.join(sshDir, "id_ed25519");
  fs.writeFileSync(keyPath, "-----BEGIN PRIVATE KEY-----\nfixture-key-data-that-is-long-enough\n-----END PRIVATE KEY-----\n");
  fs.writeFileSync(path.join(sshDir, "config"), [
    "Host production",
    "  HostName 10.0.0.8",
    "  Port 2222",
    "  IdentityFile \"~/.ssh/id_ed25519\" # primary key",
    "Host staging stage-alias",
    "  HostName stage.example.test",
    "Host *.internal",
    "  User ignored-pattern",
    "Host *",
    "  User deploy",
    "Match host blocked.example.test",
    "  User should-not-leak",
  ].join("\n"));

  const parsed = parseOpenSshConfig("Host win\n  IdentityFile C:\\Users\\tester\\.ssh\\id_rsa\nHost *\n  User root\n");
  assert.equal(resolveAlias(parsed, "win").identities[0], "C:\\Users\\tester\\.ssh\\id_rsa");
  const discovered = discoverSshDirectory(sshDir, { home, username: "local-user" });
  assert.equal(discovered.exists, true);
  assert.equal(discovered.keys.length, 1);
  assert.deepEqual(discovered.connections.map((item) => item.name), ["production", "staging", "stage-alias"]);
  assert.deepEqual(discovered.connections[0], {
    id: discovered.connections[0].id,
    name: "production",
    host: "10.0.0.8",
    port: 2222,
    username: "deploy",
    authType: "key",
    keyPath,
    keyName: "id_ed25519",
    source: path.join(sshDir, "config"),
  });
  assert.equal(discovered.connections[1].username, "deploy");
});

test("SSH manager imports a discovered snapshot once and broadcasts the new connection list", async (t) => {
  const home = tempDir(t);
  const sshDir = path.join(home, ".ssh");
  fs.mkdirSync(sshDir);
  const keyPath = path.join(sshDir, "id_ed25519");
  fs.writeFileSync(keyPath, "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key-data-that-is-long-enough\n-----END OPENSSH PRIVATE KEY-----\n");
  fs.writeFileSync(path.join(sshDir, "config"), "Host imported-host\n  HostName 192.0.2.10\n  User deploy\n  IdentityFile ~/.ssh/id_ed25519\n");
  const events = [];
  const manager = new SshManager({
    file: path.join(home, "store", "connections.json"),
    dataDir: path.join(home, "runtime"),
    appRoot: home,
    homeDir: home,
    codec: codec(),
    runtimeResolver: () => ({ available: true, sshpassPath: "sshpass", sshPath: "ssh", error: null }),
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
  });
  const discovery = await manager.discoverLocal(false);
  const result = manager.importDiscovered(discovery.discoveryId, [discovery.connections[0].id]);
  assert.equal(result.imported.length, 1);
  assert.equal(result.imported[0].authType, "key");
  assert.equal(manager.listConnections()[0].name, "imported-host");
  assert.equal(events.length, 1);
  assert.equal(events[0][0], "ssh:changed");
  assert.equal(events[0][1].connections.length, 1);

  const secondDiscovery = await manager.discoverLocal(false);
  const duplicate = manager.importDiscovered(secondDiscovery.discoveryId, [secondDiscovery.connections[0].id]);
  assert.equal(duplicate.imported.length, 0);
  assert.equal(duplicate.skipped.length, 1);
  assert.equal(manager.listConnections().length, 1);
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
