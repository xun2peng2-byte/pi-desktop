"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { DesktopTools } = require("../src/main/desktop-tools");
const { createLayout, buildTaskEnvironment } = require("../src/main/extensions/test-runner-core");
const { AntigravityAcpAdapter } = require("../src/main/antigravity-acp-client");
const { PiRpcClient } = require("../src/main/rpc-client");
const { resolvePiCli } = require("../src/main/pi-path");
const { ArtifactStore } = require("../src/main/artifact-store");
const { ArtifactBridge } = require("../src/main/artifact-bridge");

async function check(kernel) {
  const layout = createLayout();
  const cwd = layout.home;
  process.env.PI_CODING_AGENT_DIR = layout.agentDir;
  const skill = path.join(layout.agentDir, "skills", "demo");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nExplain this fixture.");
  const prompts = path.join(layout.agentDir, "prompts");
  fs.mkdirSync(prompts);
  fs.writeFileSync(path.join(prompts, "review.md"), "Review $ARGUMENTS now.");
  const bridge = new ArtifactBridge({ store: new ArtifactStore({ root: path.join(layout.root, "artifacts") }) });
  const services = { worker: { readSettings: () => ({ enabled: true }) } };
  const calls = [];
  const desktop = new DesktopTools({ services, artifactBridge: bridge, workerOnly: kernel === "pi",
    session: () => ({ cwd, busy: false, running: true, backend: kernel }) });
  const handle = desktop.handleRpcMessage.bind(desktop);
  desktop.handleRpcMessage = async (msg, context) => {
    const result = await handle(msg, context);
    if (msg.method === "tools/list") calls.push(result.result.tools.map(tool => tool.name));
    return result;
  };
  const client = kernel === "pi" ? new PiRpcClient() : new AntigravityAcpAdapter({ desktop, sessionsRoot: layout.sessionDir });
  const errors = [];
  client.on("stderr", text => { if (/error|fail|invalid/i.test(text)) errors.push(text.slice(0, 220)); });
  try {
    if (kernel === "pi") {
      const endpoint = await desktop.attach();
      client.start({ cwd, cliPath: resolvePiCli(), nodePath: process.execPath, env: buildTaskEnvironment(process.env, layout, {
        PI_DESKTOP_WORKER_URL: endpoint.url, PI_DESKTOP_WORKER_AUTH: endpoint.headers[0].value,
      }) });
    } else client.start({ cwd });
    const state = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
    assert.ok(state.success, state.error);
    const file = state.data.sessionFile;
    const commands = await client.sendCommand({ type: "get_commands" });
    assert.ok(commands.success, commands.error);
    assert.ok(commands.data.commands.some(c => c.name === "skill:demo"));
    assert.ok(commands.data.commands.some(c => c.name === "review"));
    if (kernel !== "pi") {
      assert.match(await desktop.context("/skill:demo help"), /Explain this fixture/);
      assert.match(await desktop.context("/review orders"), /Review orders now/);
    }
    for (let i = 0; i < 100 && !calls.length; i++) await delay(100);
    console.log(kernel, "commands", commands.data.commands.length, "MCP tools", calls.at(-1));
    assert.ok(calls.some(group => group.includes("pi_worker_run")), errors.join("\n"));
    if (kernel !== "pi") {
      assert.ok(calls.some(group => group.includes("draw_diagram") && group.includes("artifact")));
      if (state.data.model?.fastTier) {
        const cmd = { type: "set_fast_mode", modelId: state.data.model.id };
        const fast = await client.sendCommand({ ...cmd, enabled: true });
        const regular = await client.sendCommand({ ...cmd, enabled: false });
        assert.equal(fast.data.fastMode, true);
        assert.equal(regular.data.thinkingLevel, state.data.thinkingLevel);
        console.log("ACP thinking", state.data.thinkingLevel, "->", fast.data.thinkingLevel, "->", regular.data.thinkingLevel);
      }
    }
    assert.equal(!!file && fs.existsSync(file), false, "an empty session must remain in memory");
  } finally {
    if (client.sessionId) await client._rpcRequest("session/close", { sessionId: client.sessionId }, 3000).catch(() => {});
    client.stop();
    await desktop.shutdown();
    fs.rmSync(layout.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}

check(process.argv[2] === "acp" ? "antigravity-acp" : "pi").catch(error => { console.error(error); process.exitCode = 1; });
