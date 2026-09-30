"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { PiRpcClient } = require("../src/main/rpc-client");

test("真实 RPC 扩展命令返回 handled 和有界分支元数据，不调用模型", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-branch-rpc-"));
  const client = new PiRpcClient({ runtime: null });
  const events = [];
  client.on("event", (event) => events.push(event));
  t.after(async () => {
    const proc = client.proc;
    client.stop();
    if (proc && proc.exitCode == null) await new Promise((resolve) => proc.once("close", resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  client.start({ cwd: root, cliPath: path.resolve("vendor/pi/dist/cli.js"), nodePath: process.execPath,
    env: { PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"), PI_OFFLINE: "1" } });
  const state = await client.sendCommand({ type: "get_state" }, { timeoutMs: 15000 });
  assert.equal(state.success, true);
  const result = await client.sendCommand({ type: "prompt", message: "/desktop-branches test 0" }, { timeoutMs: 15000 });
  assert.equal(result.success, true, result.error);
  assert.equal(result.data.disposition, "handled");
  const status = events.find((event) => event.statusKey === "pi-desktop:branch-page");
  assert.ok(status);
  const page = JSON.parse(status.statusText);
  assert.equal(page.token, "test");
  assert.ok(page.entries.length <= 40);
  assert.equal(events.some((event) => event.type === "agent_start"), false);
});
