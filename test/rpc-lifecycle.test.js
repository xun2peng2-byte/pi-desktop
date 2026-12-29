"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { errorResult } = require("../src/main/ipc-result");
const { PiRpcClient, RPC_STOPPED_CODE } = require("../src/main/rpc-client");

function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("等待条件超时"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("missing working directory is reported instead of a misleading spawn ENOENT", () => {
  const client = new PiRpcClient();
  const missing = path.join(os.tmpdir(), `pi-desktop-missing-${process.pid}`);
  assert.throws(
    () => client.start({ cwd: missing, cliPath: "/pi/cli.js" }),
    new RegExp(`项目目录不存在：${missing.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`)
  );
  assert.equal(client.running, false);
});

test("intentional RPC stops reject pending commands as expected cancellation", () => {
  const client = new PiRpcClient();
  let rejected = null;
  let ended = false;
  let killed = false;
  client.proc = {
    stdin: { end: () => { ended = true; } },
    kill: () => { killed = true; },
  };
  client.pending.set("request", { reject: (error) => { rejected = error; } });

  client.stop();

  assert.equal(ended, true);
  assert.equal(killed, true);
  assert.equal(client.running, false);
  assert.equal(client.pending.size, 0);
  assert.equal(rejected.code, RPC_STOPPED_CODE);
  assert.equal(rejected.cancelled, true);
  assert.notEqual(rejected.message, "pi rpc stopped");
});

test("被新进程取代后的旧进程退出不会清掉新进程和它的 pending", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-restart-"));
  const cliPath = path.join(dir, "fake-cli.js");
  fs.writeFileSync(cliPath, "process.stdin.resume();\nsetInterval(() => {}, 1000);\n");

  const client = new PiRpcClient();
  const exits = [];
  client.on("exit", (info) => exits.push(info));
  // 先停进程再删目录：子进程的 cwd/脚本句柄会让 Windows 上的 rmdir EBUSY。
  t.after(() => {
    client.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  client.start({ cwd: process.cwd(), cliPath });
  const first = client.proc;
  client.stop();
  client.start({ cwd: process.cwd(), cliPath });
  const second = client.proc;
  assert.notEqual(second, first);

  let rejected = null;
  client.pending.set("request", { reject: (error) => { rejected = error; } });
  await waitFor(() => exits.length > 0);

  assert.equal(client.proc, second, "旧进程的迟到 exit 不能把新进程句柄置空");
  assert.equal(client.pending.size, 1, "新进程的 pending 不能被旧进程 reject");
  assert.equal(rejected, null);
  assert.equal(exits[0].intentional, true, "主动停止的退出不算崩溃");
});

test("extension UI responses keep their request id and acknowledge after stdin write", async () => {
  const client = new PiRpcClient();
  let written = null;
  client.proc = {
    stdin: {
      write(line, callback) {
        written = JSON.parse(line);
        callback();
      },
    },
  };

  const response = await client.sendCommand({
    type: "extension_ui_response",
    id: "ui-request-1",
    confirmed: true,
  });

  assert.deepEqual(written, {
    type: "extension_ui_response",
    id: "ui-request-1",
    confirmed: true,
  });
  assert.deepEqual(response, {
    type: "response",
    command: "extension_ui_response",
    success: true,
  });
  assert.equal(client.pending.size, 0);
});

test("IPC error results preserve cancellation and stale navigation flags", () => {
  const error = new Error("cancelled");
  error.cancelled = true;
  error.stale = true;

  assert.deepEqual(errorResult(error), {
    ok: false,
    error: "cancelled",
    cancelled: true,
    stale: true,
  });
});

test("JSONL framing joins lines split across chunks, strips CRLF and handles several lines per chunk", () => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  const client = new PiRpcClient({ runtime: null, spawnFn: () => proc });
  const events = [];
  client.on("event", (event) => events.push(event));
  client.start({ cwd: os.tmpdir(), cliPath: "/pi/cli.js", nodePath: process.execPath });
  const big = "x".repeat(200000);
  const emit = (text) => proc.stdout.emit("data", Buffer.from(text));
  emit('{"type":"a"}\n{"type":"b","v":"');
  emit(big.slice(0, 100000));
  emit(`${big.slice(100000)}"}\r\n\nnoise\n{"type":"c"}`);
  emit("\n");
  assert.deepEqual(events.map((event) => event.type), ["a", "b", "c"]);
  assert.equal(events[1].v.length, big.length);
});
