"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  buildCommandBatch,
  createNonce,
  createSentinelScanner,
  toPosixPath,
} = require("../src/main/extensions/persistent-shell-protocol");
const { createPersistentShell } = require("../src/main/extensions/persistent-shell-core");
const bashRuntime = require("../src/main/bash-runtime");

const ROOT = path.join(__dirname, "..");
const TEST_TIMEOUT = 60_000;

function findBash() {
  const candidates = [
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "/bin/bash",
    "/usr/bin/bash",
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

// 和 RPC 一样同时下发 bash 与工具 PATH；GUI 启动时不一定有 cat/sleep。
const runtimeEnvironment = bashRuntime.environment({ appRoot: ROOT });
const BASH = runtimeEnvironment.PI_DESKTOP_BASH_PATH || findBash();
const SHELL_ENV = { ...process.env, ...runtimeEnvironment };
if (process.platform === "win32" && BASH && !runtimeEnvironment.PI_DESKTOP_BASH_PATH) {
  const key = Object.keys(SHELL_ENV).find(key => key.toLowerCase() === "path") || "Path";
  SHELL_ENV[key] = [path.dirname(BASH), path.resolve(path.dirname(BASH), "../usr/bin"), SHELL_ENV[key]].join(path.delimiter);
}
const skipReason = BASH ? false : "本机没有可用的 bash";

function collect() {
  const chunks = [];
  return { chunks, onData: (data) => chunks.push(data.toString()), text: () => chunks.join("") };
}

// ---------------------------------------------------------------------------
// 协议纯函数
// ---------------------------------------------------------------------------

test("createNonce 只产生定长安全字符", () => {
  for (let round = 0; round < 50; round += 1) {
    const nonce = createNonce();
    assert.equal(nonce.length, 10);
    assert.match(nonce, /^[a-z0-9]{10}$/);
  }
});

test("toPosixPath 转换盘符与 UNC", () => {
  assert.equal(toPosixPath("D:\\a\\b"), "D:/a/b");
  assert.equal(toPosixPath("\\\\srv\\share\\x"), "//srv/share/x");
  assert.equal(toPosixPath("/already/posix"), "/already/posix");
  assert.equal(toPosixPath(""), "");
});

test("buildCommandBatch 把哨兵放在命令之后的独立语句里", () => {
  const batch = buildCommandBatch({ nonce: "abc1234567", seq: 4, command: "echo hi", cwd: "D:\\proj" });
  const lines = batch.trimEnd().split("\n");
  assert.equal(lines[0], "__pi_cd=0");
  assert.equal(lines[1], "cd -- 'D:/proj' 2>/dev/null || __pi_cd=1");
  assert.equal(lines[2], 'if [ "$__pi_cd" = 1 ]; then');
  assert.equal(lines[5], "else");
  assert.equal(lines[6], "echo hi", "命令必须原样落在 else 分支里");
  assert.equal(lines[7], "  __pi_rc=$?");
  assert.equal(lines[8], "fi");
  assert.equal(lines[9], "printf '%s:%s:%d\\n' 'abc1234567' '4' \"$__pi_rc\"", "哨兵仍在命令之后的独立语句里");
});

test("buildCommandBatch 单引号转义对 cwd 和报错文案都生效", () => {
  const batch = buildCommandBatch({ nonce: "abc1234567", seq: 1, command: "true", cwd: "C:\\it's here" });
  const quoted = `'C:/it'\\''s here'`;
  assert.equal(batch.split("\n")[1], `cd -- ${quoted} 2>/dev/null || __pi_cd=1`);
  assert.ok(batch.split("\n")[3].includes(quoted), "报错文案里的路径同样转义");
});

function scan(chunks) {
  const output = [];
  const sentinels = [];
  const scanner = createSentinelScanner({
    nonce: "abc1234567",
    onOutput: (text) => output.push(text),
    onSentinel: (seq, code) => sentinels.push([seq, code]),
  });
  for (const chunk of chunks) scanner.push(chunk);
  scanner.flush();
  return { output: output.join(""), sentinels };
}

test("scanner 扣下哨兵并转发其余输出", () => {
  const result = scan(["hello\nabc1234567:1:0\n"]);
  assert.equal(result.output, "hello\n");
  assert.deepEqual(result.sentinels, [[1, 0]]);
});

test("scanner 保留空行", () => {
  const result = scan(["a\n\nb\n", "abc1234567:1:0\n"]);
  assert.equal(result.output, "a\n\nb\n");
});

test("scanner 拆分无换行输出与哨兵的粘连", () => {
  const result = scan(["no-newlineabc1234567:2:0\n"]);
  assert.equal(result.output, "no-newline");
  assert.deepEqual(result.sentinels, [[2, 0]]);
});

test("scanner 能处理哨兵被切成多个 chunk", () => {
  const result = scan(["out\nabc12", "34567", ":7:1\n"]);
  assert.equal(result.output, "out\n");
  assert.deepEqual(result.sentinels, [[7, 1]]);
});

test("scanner 不把相似文本当成哨兵", () => {
  const result = scan(["literal abc1234567:1:0 tail\nabc1234567:3:9\n"]);
  assert.equal(result.output, "literal abc1234567:1:0 tail\n");
  assert.deepEqual(result.sentinels, [[3, 9]]);
});

// ---------------------------------------------------------------------------
// 真实 shell 集成
// ---------------------------------------------------------------------------

function makeShell(options = {}) {
  return createPersistentShell({ shellPath: BASH, size: 2, idleMs: 60_000, ...options });
}

async function run(shell, command, options = {}) {
  const sink = collect();
  const result = await shell.operations.exec(command, options.cwd || ROOT, {
    onData: sink.onData,
    env: SHELL_ENV,
    ...options,
  });
  return { ...result, output: sink.text() };
}

test("持久 shell：退出码与输出正确", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    assert.deepEqual(await run(shell, "echo hello"), { exitCode: 0, output: "hello\n" });
    assert.equal((await run(shell, "false")).exitCode, 1);
    assert.equal((await run(shell, "definitely_not_a_command_xyz")).exitCode, 127);
  } finally {
    shell.dispose();
  }
});

test("持久 shell：命令内重定向不影响哨兵", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const file = path.join(os.tmpdir(), `pi-shell-${process.pid}.txt`);
    const result = await run(shell, `echo redirected > '${toPosixPath(file)}' && cat '${toPosixPath(file)}'`);
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "redirected\n");
    fs.rmSync(file, { force: true });
  } finally {
    shell.dispose();
  }
});

test("持久 shell：无换行输出不与哨兵粘连", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const result = await run(shell, "printf 'no-newline'");
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "no-newline");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：stderr 与 stdout 一样被转发", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const result = await run(shell, "echo oops >&2");
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "oops\n");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：复用同一个进程", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const first = await run(shell, "echo $$");
    const second = await run(shell, "echo $$");
    assert.equal(first.output, second.output);
    assert.match(first.output, /^\d+\n$/);
  } finally {
    shell.dispose();
  }
});

test("持久 shell：并发命令各自独立", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const [a, b] = await Promise.all([
      run(shell, "echo first"),
      run(shell, "echo second"),
    ]);
    assert.equal(a.output, "first\n");
    assert.equal(b.output, "second\n");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：超时抛出契约要求的 timeout:<秒>", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    await assert.rejects(() => run(shell, "sleep 30", { timeout: 1 }), /^Error: timeout:1$/);
    // 超时的 shell 已出池，池能重建并继续工作
    assert.equal((await run(shell, "echo alive")).output, "alive\n");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：取消抛出契约要求的 aborted", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const controller = new AbortController();
    const pending = run(shell, "sleep 30", { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(() => pending, /^Error: aborted$/);
    assert.equal((await run(shell, "echo alive")).output, "alive\n");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：命令内 cd 不污染下一条命令的 cwd", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    const root = await run(shell, "pwd");
    await run(shell, "cd /c/");
    const again = await run(shell, "pwd");
    assert.equal(root.output, again.output);
  } finally {
    shell.dispose();
  }
});

test("持久 shell：cwd 不存在时明确报错，而不是跑在上一个目录里", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  try {
    await run(shell, "echo first");
    const missing = path.join(os.tmpdir(), `pi-missing-cwd-${process.pid}-${Date.now()}`);
    const failed = await run(shell, "pwd", { cwd: missing });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.output, /无法进入工作目录/);
    assert.equal((await run(shell, "echo alive")).output, "alive\n", "失败后 shell 还能继续用");
  } finally {
    shell.dispose();
  }
});

test("持久 shell：dispose 后池拒绝新命令", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  const shell = makeShell();
  shell.dispose();
  await assert.rejects(() => run(shell, "echo hi"), /持久 shell 池已关闭/);
});

test("持久 shell：dispose 唤醒所有排队命令而不是让它们永久挂起", { skip: skipReason, timeout: TEST_TIMEOUT }, async () => {
  // 池容量 1：第一条占住唯一 shell，剩下的都卡在 acquire 的等待队列里。
  const shell = makeShell({ size: 1 });
  const running = run(shell, "sleep 5");
  const queued = [run(shell, "echo b"), run(shell, "echo c"), run(shell, "echo d")];
  await new Promise((resolve) => setTimeout(resolve, 200));
  shell.dispose();

  const settled = await Promise.allSettled([running, ...queued]);
  assert.equal(settled.filter((item) => item.status === "rejected").length, 4);
  assert.deepEqual(
    settled.map((item) => item.reason.message),
    ["持久 shell 已被回收", "持久 shell 池已关闭", "持久 shell 池已关闭", "持久 shell 池已关闭"]
  );
});
