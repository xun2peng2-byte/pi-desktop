"use strict";

const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const bashRuntime = require("../src/main/bash-runtime");
const { createPersistentShell } = require("../src/main/extensions/persistent-shell-core");
const { resolvePiSdk } = require("../src/main/pi-path");

Object.assign(process.env, bashRuntime.environment());
const cwd = process.env.PI_TEST_ROOT || process.cwd();
const shellPath = process.env.PI_DESKTOP_BASH_PATH || "bash";
const importFile = (file) => import(pathToFileURL(file).href);

test("Pi reports a timed-out command as a tool error and can run another command", { timeout: 15000 }, async () => {
  const sdkPath = resolvePiSdk();
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await importFile(sdkPath);
  const corePackage = createRequire(sdkPath).resolve("@earendil-works/pi-agent-core/package.json");
  const { runToolCall } = await importFile(path.resolve(path.dirname(corePackage), require(corePackage).main));
  const settingsManager = SettingsManager.inMemory();
  const agentDir = path.join(cwd, "agent");
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true,
    additionalExtensionPaths: [path.resolve(__dirname, "../src/main/extensions/desktop-tools.ts")],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
  });
  const errors = [];
  try {
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    assert.deepEqual(errors, []);
    const run = async (args, expectedTimeout) => runToolCall({ id: "command", name: "bash", arguments: args }, {
      tools: session.agent.state.tools,
      context: session.agent.state,
      beforeToolCall: async (call) => {
        const result = await session.agent.beforeToolCall(call);
        assert.equal(call.args.timeout, expectedTimeout);
        return result;
      },
    });

    const timeout = await run({ command: "printf started; sleep 8", timeout: 1 }, 1);
    assert.equal(timeout.isError, true);
    assert.match(timeout.result.content[0].text, /started\s+Command timed out after 1 seconds/);

    const success = await run({ command: "printf recovered" }, 120);
    assert.equal(success.isError, false, success.result.content[0].text);
    assert.equal(success.result.content[0].text, "recovered");
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});

test("queued timeout and cancellation can complete while the only shell is occupied", { timeout: 12000 }, async () => {
  const shell = createPersistentShell({ shellPath, size: 1 });
  const onData = () => {};
  const exec = (command, options) => shell.operations.exec(command, cwd, { onData, ...options });
  const running = new AbortController();
  const queued = new AbortController();
  try {
    const active = assert.rejects(exec("sleep 8", { signal: running.signal }), { message: "aborted" });
    const expired = assert.rejects(exec("exit 9", { timeout: 0.2 }), { message: "timeout:0.2" });
    const cancelled = assert.rejects(exec("exit 9", { signal: queued.signal }), { message: "aborted" });
    const next = exec("true", { timeout: 5 });
    queued.abort();
    await Promise.all([expired, cancelled]);
    running.abort();
    await active;
    assert.deepEqual(await next, { exitCode: 0 });
  } finally {
    shell.dispose();
  }
});
