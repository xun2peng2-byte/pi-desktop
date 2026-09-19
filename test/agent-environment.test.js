"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { AgentEnvironment } = require("../src/main/agent-environment");
const { buildKernelLaunch, probeKernelVersion } = require("../src/main/agent-kernels");
const { PiRpcClient } = require("../src/main/rpc-client");
const { CodexAdapter } = require("../src/main/codex-adapter");
const { DshAcpAdapter } = require("../src/main/dsh-adapter");

function runtime(options = {}) {
  return new AgentEnvironment({ environment: "wsl", distribution: "Ubuntu", platform: "win32",
    exec: (_command, _args, _options, callback) => callback(null, Buffer.from("Ubuntu\r\nDebian\r\n", "utf16le")),
    execSync: (_command, args) => {
      if (args.includes("wslpath")) return args.at(-1).replace(/^([a-z]):/i, (_m, drive) => `/mnt/${drive.toLowerCase()}`).replace(/\\/g, "/");
      if (args.includes("-p")) return "24.11.0";
      return `/usr/bin/${args.at(-1).match(/'([^']+)'$/)[1]}`;
    }, ...options,
  });
}

test("WSL translates drive and distro paths and preserves command and prompt text", () => {
  const env = runtime();
  assert.equal(env.toAgentPath("D:\\项目 A\\file.txt"), "/mnt/d/项目 A/file.txt");
  assert.equal(env.toHostPath("/mnt/d/项目 A/file.txt"), "D:\\项目 A\\file.txt");
  assert.equal(env.toAgentPath("\\\\wsl.localhost\\Ubuntu\\home\\me"), "/home/me");
  assert.equal(env.toHostPath("/home/me"), "\\\\wsl.localhost\\Ubuntu\\home\\me");
  assert.throws(() => env.toAgentPath("\\\\wsl$\\Debian\\home\\me"), /Debian/);
  assert.deepEqual(env.mapMessage({ cwd: "D:\\repo", sessionPath: "D:\\s.jsonl", message: "D:\\repo", command: "cd D:\\repo" }, "toAgentPath"),
    { cwd: "/mnt/d/repo", sessionPath: "/mnt/d/s.jsonl", message: "D:\\repo", command: "cd D:\\repo" });
  assert.equal(new AgentEnvironment({ platform: "linux", environment: "wsl" }).isWsl, false);
});

test("WSL launch quotes every argument and excludes Windows-only environment paths", () => {
  const env = runtime();
  const spec = env.launch("/usr/bin/node", ["/mnt/d/O'Brien/a.js", "$(touch /tmp/pwn); `id`"], { cwd: "D:\\repo", env: { API_KEY: "a'b$()", BAD: "one\ntwo" } });
  assert.equal(spec.executable, "wsl.exe");
  assert.deepEqual(spec.args.slice(0, -1), ["--distribution", "Ubuntu", "--cd", "/mnt/d/repo", "--exec", "sh", "-lc"]);
  assert.match(spec.args.at(-1), /'\/mnt\/d\/O'\\''Brien\/a.js'/);
  assert.match(spec.args.at(-1), /'\$\(touch \/tmp\/pwn\); `id`'/);
  const vars = env.agentEnv({ NODE_OPTIONS: "windows-preload", PI_DESKTOP_BASH_PATH: "C:\\bash.exe", PI_CODING_AGENT_DIR: "C:\\agent", MY_VALUE: "kept" });
  assert.equal(vars.NODE_OPTIONS, undefined);
  assert.equal(vars.PI_DESKTOP_BASH_PATH, undefined);
  assert.equal(vars.PI_CODING_AGENT_DIR, "/mnt/c/agent");
  assert.equal(vars.MY_VALUE, "kept");
});

test("external sessions cannot be resumed against a different operating environment", () => {
  const env = runtime();
  assert.deepEqual(env.sessionMetadata(), { environment: "wsl", distribution: "Ubuntu" });
  assert.doesNotThrow(() => env.assertSessionEnvironment({ agentEnvironment: env.sessionMetadata() }));
  assert.throws(() => env.assertSessionEnvironment({ agentEnvironment: { environment: "wsl", distribution: "Debian" } }), /Debian/);
  assert.throws(() => env.assertSessionEnvironment({}), /本机/);
  assert.throws(() => new AgentEnvironment().assertSessionEnvironment({ agentEnvironment: env.sessionMetadata() }), /Ubuntu/);
});

test("WSL discovery decodes UTF-16 and rejects Windows CLI shims and old Node", async () => {
  assert.deepEqual(await runtime().distributions(), ["Ubuntu", "Debian"]);
  assert.throws(() => runtime({ execSync: () => "/mnt/c/npm/codex" }).resolveExecutable({ id: "codex" }), /Linux 版/);
  assert.throws(() => runtime({ execSync: () => { throw new Error("not found"); } }).resolveExecutable({ id: "pi" }), /Linux 版 node/);
  await assert.rejects(runtime({ execSync: (_file, args) => args.includes("-p") ? "22.10.0" : "/usr/bin/node" }).check(), /22.19/);
  await assert.rejects(runtime({ exec: (_file, _args, _opts, cb) => cb(new Error("WSL failed")) }).check(), /发行版无法启动/);
  await runtime().check();
});

test("external kernel launch and dsh version probe execute inside WSL", async () => {
  const env = runtime();
  assert.match(buildKernelLaunch({ id: "codex", path: "C:\\npm\\codex.cmd" }, { runtime: env }).args.at(-1), /'\/usr\/bin\/codex' 'app-server'/);
  const result = await probeKernelVersion({ id: "dsh" }, { runtime: env, execFileImpl: (command, args, options, done) => {
    assert.equal(command, "wsl.exe");
    assert.match(args.at(-1), /'dsh'|'\/usr\/bin\/dsh'/);
    assert.match(args.at(-1), /'--version'/);
    assert.equal(options.windowsHide, true);
    done(null, "0.1.5", "");
  } });
  assert.equal(result.ok, true);
});

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.writes = [];
  proc.kill = () => {};
  proc.stdin = { end() {}, write(text, cb) {
    const message = JSON.parse(text);
    proc.writes.push(message);
    cb?.();
    if (message.id) queueMicrotask(() => proc.stdout.emit("data", Buffer.from(JSON.stringify(message.jsonrpc
      ? { jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, sessionId: "one" } }
      : { type: "response", id: message.id, success: true, data: { sessionFile: "/mnt/d/sessions/one.jsonl" } }) + "\n")));
  } };
  return proc;
}

test("Pi, Codex and DeepSeek launch through WSL and translate RPC cwd/session paths", async () => {
  for (const Adapter of [PiRpcClient, CodexAdapter, DshAcpAdapter]) {
    const env = runtime();
    const proc = fakeProcess();
    let spec;
    const client = new Adapter({ runtime: env, executable: Adapter === CodexAdapter ? "/usr/bin/codex" : "/usr/bin/dsh",
      spawnFn: (executable, args, options) => { spec = { executable, args, options }; return proc; },
      execFileImpl: (_file, _args, _options, done) => done(null, "0.1.5", ""),
    });
    try {
      await client.start({ cwd: process.cwd(), cliPath: "D:\\pi\\cli.js" });
      assert.equal(spec.executable, "wsl.exe");
      assert.equal(spec.options.windowsHide, true);
      if (Adapter === PiRpcClient) {
        const state = await client.sendCommand({ type: "switch_session", sessionPath: "D:\\sessions\\one.jsonl" });
        assert.equal(proc.writes.at(-1).sessionPath, "/mnt/d/sessions/one.jsonl");
        assert.equal(state.data.sessionFile, "D:\\sessions\\one.jsonl");
        assert.match(spec.args.at(-1), /--extension/);
        assert.match(spec.args.at(-1), /PI_CODING_AGENT_DIR=/);
      } else {
        await client.sendRpc("test", { cwd: "D:\\repo", path: "D:\\image.png" });
        assert.deepEqual(proc.writes.at(-1).params, { cwd: "/mnt/d/repo", path: "/mnt/d/image.png" });
      }
    } finally { client.stop(); }
  }
});
