"use strict";

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { errorResult } = require("../src/main/ipc-result");
const { PiRpcClient, RPC_STOPPED_CODE } = require("../src/main/rpc-client");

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
