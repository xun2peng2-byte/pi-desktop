"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  buildTransferBatch,
  clampTimeoutSeconds,
  compactOutput,
  measureLocalTarget,
  normalizeDirection,
  normalizeRemotePath,
  planTransfer,
  remoteParentDirectories,
  resolveLocalPath,
  runSftpBatch,
} = require("../src/main/ssh-transfer");
const { SshManager } = require("../src/main/ssh-manager");

const SFTP_RUNTIME = {
  available: true,
  sshpassPath: "sshpass",
  sshPath: "ssh",
  sftpPath: "sftp",
  sftpAvailable: true,
  error: null,
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-sftp-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function codec() {
  return {
    encrypt: (value) => Buffer.from(`encrypted:${value}`, "utf8").toString("base64"),
    decrypt: (value) => Buffer.from(value, "base64").toString("utf8").slice("encrypted:".length),
  };
}

function unquote(value) {
  return value.replace(/\\(.)/g, "$1");
}

// 假 sftp 子进程：记录批处理脚本，可选地按 get 指令在本地落盘，然后按给定退出码结束。
function fakeSftpSpawn(calls, options = {}) {
  const exitCode = options.exitCode === undefined ? 0 : options.exitCode;
  return (command, args, spawnOptions) => {
    const call = { command, args, options: spawnOptions, batch: "" };
    calls.push(call);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.once("end", () => child.emit("close", exitCode, null));
    child.stdin = {
      on() {},
      write() { return true; },
      end(batch) {
        call.batch = String(batch || "");
        const downloaded = /^get(?: -r)? "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/m.exec(call.batch);
        if (downloaded && options.downloadContent !== undefined) {
          fs.writeFileSync(unquote(downloaded[2]), options.downloadContent);
        }
        process.nextTick(() => child.stdout.end(options.output || ""));
      },
    };
    child.kill = () => process.nextTick(() => child.emit("close", null, "SIGTERM"));
    return child;
  };
}

function transferManager(dir, spawn) {
  const manager = new SshManager({
    file: path.join(dir, "connections.json"),
    dataDir: path.join(dir, "runtime"),
    appRoot: dir,
    codec: codec(),
    spawn,
    runtimeResolver: () => SFTP_RUNTIME,
  });
  manager.store.save({ name: "transfer-target", host: "server", port: 22, username: "root", password: "transfer-secret" });
  return manager;
}

function postTransfer(environment, body) {
  return fetch(`${environment.PI_DESKTOP_SSH_BRIDGE}/transfer`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${environment.PI_DESKTOP_SSH_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("transfer paths are normalized against the remote home and the project directory", () => {
  assert.equal(normalizeRemotePath("~/logs/app.log"), "logs/app.log");
  assert.equal(normalizeRemotePath("~"), ".");
  assert.equal(normalizeRemotePath("/srv/app/dist.zip"), "/srv/app/dist.zip");
  assert.throws(() => normalizeRemotePath("~other/app"), /用户目录/);
  assert.throws(() => normalizeRemotePath("bad\npath"), /换行/);
  assert.throws(() => normalizeRemotePath(""), /远端路径/);

  const project = path.resolve(path.sep === "\\" ? "C:\\projects\\app" : "/projects/app");
  assert.equal(resolveLocalPath("dist/app.zip", project), path.join(project, "dist", "app.zip"));
  assert.equal(resolveLocalPath("~/notes.md", project, { home: project }), path.join(project, "notes.md"));
  assert.throws(() => resolveLocalPath("dist/app.zip", ""), /绝对路径/);

  assert.equal(normalizeDirection("Upload"), "upload");
  assert.throws(() => normalizeDirection("sync"), /upload 或 download/);
  assert.equal(clampTimeoutSeconds(undefined), 300);
  assert.equal(clampTimeoutSeconds(99999), 3600);
  assert.equal(clampTimeoutSeconds(12.9), 12);
});

test("upload batches create every missing remote parent and quote both sides", () => {
  assert.deepEqual(remoteParentDirectories("/srv/app/dist.zip"), ["/srv", "/srv/app"]);
  assert.deepEqual(remoteParentDirectories("releases/2026/dist.zip"), ["releases", "releases/2026"]);
  assert.deepEqual(remoteParentDirectories("dist.zip"), []);
  assert.deepEqual(remoteParentDirectories("/dist.zip"), []);
  assert.deepEqual(remoteParentDirectories("../escape/dist.zip"), []);

  const upload = buildTransferBatch({
    direction: "upload",
    localPath: "/home/dev/my app/dist.zip",
    remotePath: "/srv/app/dist.zip",
    recursive: false,
  }, "linux");
  assert.equal(upload, '-mkdir "/srv"\n-mkdir "/srv/app"\nput "/home/dev/my app/dist.zip" "/srv/app/dist.zip"\nexit\n');

  const recursiveUpload = buildTransferBatch({
    direction: "upload",
    localPath: "C:\\projects\\app\\dist",
    remotePath: "/srv/app/dist",
    recursive: true,
  }, "win32");
  assert.equal(recursiveUpload, '-mkdir "/srv"\n-mkdir "/srv/app"\nput -r "C:/projects/app/dist" "/srv/app/dist"\nexit\n');

  const download = buildTransferBatch({
    direction: "download",
    localPath: "/home/dev/logs",
    remotePath: "/var/log/app",
    recursive: true,
  }, "linux");
  assert.equal(download, 'get -r "/var/log/app" "/home/dev/logs"\nexit\n');
});

test("planning an upload detects directories and refuses missing or non-recursive sources", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "dist.zip");
  const directory = path.join(dir, "dist");
  fs.writeFileSync(file, Buffer.alloc(4096, 3));
  fs.mkdirSync(directory);

  const uploadFile = planTransfer({ direction: "upload", localPath: file, remotePath: "~/dist.zip" });
  assert.deepEqual(uploadFile, {
    direction: "upload",
    localPath: file,
    remotePath: "dist.zip",
    recursive: false,
    timeoutSeconds: 300,
    localKind: "file",
    localBytes: 4096,
  });

  const uploadDirectory = planTransfer({ direction: "upload", localPath: directory, remotePath: "/srv/dist" });
  assert.equal(uploadDirectory.recursive, true);
  assert.equal(uploadDirectory.localKind, "directory");

  assert.throws(
    () => planTransfer({ direction: "upload", localPath: directory, remotePath: "/srv/dist", recursive: false }),
    /recursive=true/,
  );
  assert.throws(
    () => planTransfer({ direction: "upload", localPath: path.join(dir, "absent.zip"), remotePath: "/srv/x" }),
    /本地路径不存在/,
  );

  // 下载前补建本地父目录，免得 sftp 因为目录不存在直接失败。
  const target = path.join(dir, "pulled", "nested", "app.log");
  const download = planTransfer({ direction: "download", localPath: target, remotePath: "/var/log/app.log" });
  assert.equal(download.recursive, false);
  assert.equal(fs.existsSync(path.dirname(target)), true);
  assert.deepEqual(measureLocalTarget(download), { localPath: target, kind: null, bytes: null });
});

test("a lingering sshpass is reaped once the completion marker reports the exit code", async () => {
  // Windows 版 sshpass 在 sftp 退出后不回收：子进程没有 close 事件，只有完成标记。
  const stuckSpawn = (marker) => {
    let killed = false;
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = {
        on() {},
        write() { return true; },
        end() { process.nextTick(() => child.stdout.write(`sftp> put a b\nUploading a to b\n${marker}\n`)); },
      };
      child.kill = () => { killed = true; };
      return child;
    };
    return { spawn, killed: () => killed };
  };

  const done = stuckSpawn("PI_SFTP_DONE:0 ");
  const settled = await runSftpBatch({
    spawn: done.spawn,
    invocation: { command: "sshpass", args: ["-e", "cmd.exe"] },
    environment: {},
    batch: 'put "a" "b"\nexit\n',
    marker: "PI_SFTP_DONE:",
    timeoutSeconds: 30,
  });
  assert.equal(settled.exitCode, 0);
  assert.equal(settled.timedOut, false);
  assert.equal(done.killed(), true, "拿到标记后必须回收 sshpass");
  assert.match(settled.output, /Uploading a to b/);

  const failed = stuckSpawn("PI_SFTP_DONE:1");
  const rejected = await runSftpBatch({
    spawn: failed.spawn,
    invocation: { command: "sshpass", args: ["-e", "cmd.exe"] },
    environment: {},
    batch: 'put "a" "b"\nexit\n',
    marker: "PI_SFTP_DONE:",
    timeoutSeconds: 30,
  });
  assert.equal(rejected.exitCode, 1);
  assert.equal(failed.killed(), true);
});

test("sftp output keeps errors readable and never echoes the password", async () => {
  const calls = [];
  const result = await runSftpBatch({
    spawn: fakeSftpSpawn(calls, {
      exitCode: 1,
      output: `Uploading dist.zip\u001b[1G\u0008\u0008done\nremote open("/srv/app/dist.zip"): Permission denied\npassword=hunter2\n`,
    }),
    invocation: { command: "sshpass", args: ["-e", "sftp", "root@server"] },
    environment: { SSHPASS: "hunter2" },
    batch: 'put "dist.zip" "/srv/app/dist.zip"\n',
    secrets: ["hunter2"],
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.match(result.output, /Permission denied/);
  assert.doesNotMatch(result.output, /hunter2/);
  assert.match(result.output, /\[已隐藏\]/);
  assert.doesNotMatch(result.output, /\u001b|\u0008/);

  const aborted = AbortSignal.abort();
  const cancelled = await runSftpBatch({ spawn: fakeSftpSpawn([]), invocation: { command: "sftp", args: [] }, signal: aborted });
  assert.equal(cancelled.cancelled, true);
  assert.equal(calls.length, 1);
  assert.equal(compactOutput(`${"x".repeat(9000)}`).startsWith("[SFTP 输出已截断"), true);
});

test("the SSH bridge uploads through sftp and keeps credentials out of argv and the batch", async (t) => {
  const dir = tempDir(t);
  const localFile = path.join(dir, "dist.zip");
  fs.writeFileSync(localFile, Buffer.alloc(2048, 7));
  const calls = [];
  const manager = transferManager(dir, fakeSftpSpawn(calls));
  await manager.startBridge();
  t.after(() => manager.shutdown());

  const environment = manager.bridgeEnvironment();
  const result = await (await postTransfer(environment, {
    connection: "transfer-target",
    direction: "upload",
    localPath: localFile,
    remotePath: "/srv/app/dist.zip",
  })).json();

  assert.equal(result.ok, true);
  assert.equal(result.direction, "upload");
  assert.equal(result.kind, "file");
  assert.equal(result.bytes, 2048);
  assert.equal(result.remotePath, "/srv/app/dist.zip");
  assert.equal(result.recursive, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "sshpass");
  assert.equal(calls[0].args[0], "-e");
  // Windows 上 sftp 被包进 cmd.exe（sshpass 不回收，见 ssh-core.js），参数串里依旧能看到 sftp 与批处理开关。
  assert.match(calls[0].args.join(" "), /(^| )sftp(\.exe)? /);
  // 密码认证不能带 -b：sftp 的 -b 会强制 BatchMode=yes，口令提示不再出现，sshpass 无从应答。
  assert.doesNotMatch(calls[0].args.join(" "), /(^| )-b( |$)/);
  assert.ok(calls[0].args.join(" ").includes("BatchMode=no"));
  assert.equal(calls[0].options.env.SSHPASS, "transfer-secret");
  assert.doesNotMatch(calls[0].args.join(" "), /transfer-secret/);
  assert.doesNotMatch(calls[0].batch, /transfer-secret/);
  assert.match(calls[0].batch, /^-mkdir "\/srv"\n-mkdir "\/srv\/app"\nput ".*dist\.zip" "\/srv\/app\/dist\.zip"\nexit\n$/);
  assert.doesNotMatch(JSON.stringify(result), /transfer-secret/);
});

test("a failing sftp batch surfaces the remote error instead of reporting success", async (t) => {
  const dir = tempDir(t);
  const localFile = path.join(dir, "dist.zip");
  fs.writeFileSync(localFile, "artifact");
  const manager = transferManager(dir, fakeSftpSpawn([], {
    exitCode: 1,
    output: 'remote open("/srv/app/dist.zip"): Permission denied\n',
  }));
  await manager.startBridge();
  t.after(() => manager.shutdown());

  const response = await postTransfer(manager.bridgeEnvironment(), {
    connection: "transfer-target",
    direction: "upload",
    localPath: localFile,
    remotePath: "/srv/app/dist.zip",
  });
  const result = await response.json();
  assert.equal(response.status, 400);
  assert.equal(result.ok, false);
  assert.match(result.error, /Permission denied/);
  assert.match(result.error, /SFTP exit 1/);
});

test("the bridge refuses transfers when the bundled sftp runtime is missing", async (t) => {
  const dir = tempDir(t);
  const localFile = path.join(dir, "dist.zip");
  fs.writeFileSync(localFile, "artifact");
  const manager = new SshManager({
    file: path.join(dir, "connections.json"),
    dataDir: path.join(dir, "runtime"),
    appRoot: dir,
    codec: codec(),
    spawn: fakeSftpSpawn([]),
    runtimeResolver: () => ({ ...SFTP_RUNTIME, sftpPath: null, sftpAvailable: false }),
  });
  manager.store.save({ name: "transfer-target", host: "server", port: 22, username: "root", password: "transfer-secret" });
  await manager.startBridge();
  t.after(() => manager.shutdown());

  const result = await (await postTransfer(manager.bridgeEnvironment(), {
    connection: "transfer-target",
    direction: "upload",
    localPath: localFile,
    remotePath: "/srv/app/dist.zip",
  })).json();
  assert.equal(result.ok, false);
  assert.match(result.error, /SFTP 运行时不可用/);
  assert.equal(manager.runtimeInfo().sftpAvailable, false);
});

test("ssh_transfer downloads through the loaded extension and resolves project-relative paths", async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const calls = [];
  const manager = transferManager(dir, fakeSftpSpawn(calls, { downloadContent: "line one\nline two\n" }));
  await manager.startBridge();
  t.after(() => manager.shutdown());

  const environment = manager.bridgeEnvironment();
  const previousBridge = process.env.PI_DESKTOP_SSH_BRIDGE;
  const previousToken = process.env.PI_DESKTOP_SSH_TOKEN;
  process.env.PI_DESKTOP_SSH_BRIDGE = environment.PI_DESKTOP_SSH_BRIDGE;
  process.env.PI_DESKTOP_SSH_TOKEN = environment.PI_DESKTOP_SSH_TOKEN;
  let toolResult;
  let tools;
  try {
    const root = path.join(__dirname, "..");
    const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
    const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "ssh-tools.ts")], root);
    assert.deepEqual(loaded.errors, []);
    tools = loaded.extensions[0].tools;
    toolResult = await tools.get("ssh_transfer").definition.execute(
      "ssh-transfer-call",
      {
        connection: "transfer-target",
        direction: "download",
        localPath: "logs/app.log",
        remotePath: "~/app.log",
        timeoutSeconds: 30,
      },
      new AbortController().signal,
      undefined,
      { cwd: project },
    );
  } finally {
    if (previousBridge === undefined) delete process.env.PI_DESKTOP_SSH_BRIDGE;
    else process.env.PI_DESKTOP_SSH_BRIDGE = previousBridge;
    if (previousToken === undefined) delete process.env.PI_DESKTOP_SSH_TOKEN;
    else process.env.PI_DESKTOP_SSH_TOKEN = previousToken;
  }

  const downloaded = path.join(project, "logs", "app.log");
  assert.equal(fs.readFileSync(downloaded, "utf8"), "line one\nline two\n");
  assert.equal(toolResult.details.direction, "download");
  assert.equal(toolResult.details.localPath, downloaded);
  assert.equal(toolResult.details.remotePath, "app.log");
  assert.equal(toolResult.details.kind, "file");
  assert.equal(toolResult.details.bytes, 18);
  assert.match(toolResult.content[0].text, /下载完成/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].batch, /^get "app\.log" ".*app\.log"\nexit\n$/);

  const schema = JSON.stringify(tools.get("ssh_transfer").definition.parameters);
  assert.match(schema, /direction/);
  assert.match(schema, /recursive/);
  assert.doesNotMatch(schema, /password/i);
  assert.ok(tools.get("ssh_exec"));
});
