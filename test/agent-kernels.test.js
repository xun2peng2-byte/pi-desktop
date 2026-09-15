"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  KERNELS,
  approvalPolicyForMode,
  kernelConfig,
  normalizePermissionMode,
  permissionModesForKernel,
  isPermissionModeSupported,
  permissionProfileForMode,
  sandboxModeForMode,
  sandboxPolicyForMode,
  resolveKernelExecutable,
  buildKernelLaunch,
  probeKernelVersion,
  capabilityError,
} = require("../src/main/agent-kernels");

test("normalizes kernels and keeps Pi as the default", () => {
  assert.deepEqual(kernelConfig(), { id: "pi", path: "" });
  assert.deepEqual(kernelConfig({ id: "unknown", path: "x" }), { id: "pi", path: "x" });
  assert.deepEqual(kernelConfig({ id: "codex" }), { id: "codex", path: "", permissionMode: "workspace" });
  assert.equal(normalizePermissionMode(":read-only"), "read-only");
  assert.equal(normalizePermissionMode("danger-full-access"), "full-access");
  assert.equal(permissionProfileForMode("full-access"), ":danger-full-access");
  assert.equal(permissionProfileForMode("unknown"), ":workspace");
  assert.deepEqual(sandboxPolicyForMode("read-only"), { type: "readOnly" });
  assert.deepEqual(sandboxPolicyForMode("full-access"), { type: "dangerFullAccess" });
  assert.deepEqual(sandboxPolicyForMode("unknown"), { type: "workspaceWrite" });
  assert.equal(sandboxModeForMode("read-only"), "read-only");
  assert.equal(sandboxModeForMode("full-access"), "danger-full-access");
  assert.equal(sandboxModeForMode("unknown"), "workspace-write");
  assert.equal(approvalPolicyForMode("full-access"), "never");
  assert.equal(approvalPolicyForMode("workspace"), "on-request");
  assert.equal(KERNELS.codex.capabilities.history, true);
  assert.equal(KERNELS.codex.capabilities.model, true);
  assert.equal(KERNELS.codex.capabilities.thinking, true);
});

test("permission modes are per kernel: dsh has no read-only, pi has none", () => {
  assert.deepEqual(permissionModesForKernel("codex"), ["read-only", "workspace", "full-access"]);
  // dsh 的 ACP profile 不暴露沙箱切换，只读档位无法强制，因此不提供。
  assert.deepEqual(permissionModesForKernel("dsh"), ["workspace", "full-access"]);
  assert.deepEqual(permissionModesForKernel("pi"), []);
  assert.deepEqual(permissionModesForKernel("unknown"), []);
  assert.equal(isPermissionModeSupported("codex", "read-only"), true);
  assert.equal(isPermissionModeSupported("codex", ":danger-full-access"), true);
  assert.equal(isPermissionModeSupported("dsh", "full-access"), true);
  assert.equal(isPermissionModeSupported("dsh", "read-only"), false);
  assert.equal(isPermissionModeSupported("pi", "workspace"), false);
  // 返回的是副本：调用方改不动内核能力表。
  permissionModesForKernel("dsh").push("read-only");
  assert.deepEqual(permissionModesForKernel("dsh"), ["workspace", "full-access"]);
});

test("Windows fallback finds the user bin when PATH does not contain Codex", () => {
  const home = process.env.USERPROFILE || process.env.HOME || "C:\\Users\\tester";
  const found = require("../src/main/agent-kernels").findOnPath("codex", "win32", {
    existsSync: (file) => file === `${home}\\bin\\codex.cmd`,
  }, () => { throw new Error("PATH miss"); });
  assert.equal(found, `${home}\\bin\\codex.cmd`);
});

test("non-Windows PATH lookup uses the injected resolver", () => {
  const found = require("../src/main/agent-kernels").findOnPath("codex", "linux", {
    existsSync: () => false,
  }, (command, args) => {
    assert.equal(command, "which");
    assert.deepEqual(args, ["codex"]);
    return "/usr/local/bin/codex\n";
  });
  assert.equal(found, "/usr/local/bin/codex");
});

test("custom CLI paths must be absolute and existing", () => {
  const win = { platform: "win32", fsImpl: { existsSync: () => true } };
  assert.throws(() => resolveKernelExecutable({ id: "codex", path: "codex.exe" }, win), /绝对路径/);
  assert.throws(() => resolveKernelExecutable({ id: "codex", path: "C:\\missing.exe" }, { ...win, fsImpl: { existsSync: () => false } }), /不存在/);
  assert.equal(resolveKernelExecutable({ id: "codex", path: "C:\\codex.exe" }, win), "C:\\codex.exe");
  assert.deepEqual(buildKernelLaunch({ id: "codex", path: "C:\\codex.exe" }, { fsImpl: { existsSync: () => true }, platform: "win32" }).args, ["app-server"]);
  assert.equal(buildKernelLaunch({ id: "codex", path: "C:\\codex.cmd" }, { fsImpl: { existsSync: (file) => file.endsWith("codex.cmd") || file.endsWith("codex.js") }, platform: "win32" }).args.at(-1), "app-server");
  const nativeCodex = buildKernelLaunch({ id: "codex", path: "C:\\codex.cmd" }, { fsImpl: { existsSync: (file) => file.endsWith("codex.cmd") || file.endsWith("codex.js") || file.endsWith("codex.exe") }, platform: "win32" });
  assert.match(nativeCodex.executable, /codex\.exe$/i);
  assert.deepEqual(nativeCodex.args, ["app-server"]);
  const customCmd = buildKernelLaunch({ id: "codex", path: "C:\\tools\\custom-agent.cmd" }, { fsImpl: { existsSync: (file) => file.endsWith("custom-agent.cmd") }, platform: "win32" });
  assert.equal(customCmd.executable, process.env.ComSpec || "cmd.exe");
  assert.deepEqual(customCmd.args, ["/d", "/s", "/c", 'call "C:\\tools\\custom-agent.cmd" app-server']);
  assert.equal(customCmd.windowsVerbatimArguments, true);
  assert.throws(() => buildKernelLaunch({ id: "codex", path: "C:\\bad&name.cmd" }, { fsImpl: { existsSync: () => true }, platform: "win32" }), /不安全字符/);
});

// npm 全局装的 dsh 在 Windows 是 .cmd：execFile 直接拉会 spawn EINVAL，探测必须走 cmd.exe 包装。
test("version probe wraps the npm dsh.cmd on Windows", async () => {
  const calls = [];
  const result = await probeKernelVersion({ id: "dsh", path: "C:\\npm\\dsh.cmd" }, {
    platform: "win32",
    fsImpl: { existsSync: () => true },
    execFileImpl: (file, args, options, callback) => {
      calls.push([file, args, options.windowsVerbatimArguments]);
      callback(null, "0.1.5-rc.1\n", "");
    },
  });
  assert.deepEqual(calls, [[process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", 'call "C:\\npm\\dsh.cmd" --version'], true]]);
  assert.deepEqual(result, { kernel: "dsh", version: "0.1.5", ok: true });
});

test("unsupported capabilities are machine-readable", () => {
  const error = capabilityError("codex", "history");
  assert.equal(error.code, "AGENT_CAPABILITY_UNSUPPORTED");
  assert.equal(error.capability, "history");
});
