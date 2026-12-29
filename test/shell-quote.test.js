"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const { shellQuoteArg, shellQuoteArgs } = require("../src/main/shell-quote");

const ROOT = path.join(__dirname, "..");

/** POSIX 分支必须用真的 shell 验证：这组用例本身就是它要防的注入串。 */
function findBash() {
  const candidates = [
    path.join(ROOT, "vendor", "bash", `${process.platform}-${process.arch}`, "usr", "bin", "bash.exe"),
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "/bin/bash",
    "/usr/bin/bash",
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

const BASH = findBash();

test("POSIX 参数引用后仍能原样传给程序", { skip: BASH ? false : "本机没有可用的 bash" }, () => {
  const samples = [
    "plain",
    "with space",
    "it's",
    "$(rm -rf /)",
    "`whoami`",
    "a;b|c&d",
    'a"b',
    "*",
  ];
  const quoted = samples.map((value) => shellQuoteArg(value, "linux")).join(" ");
  const result = spawnSync(BASH, ["-c", `printf '%s\\n' ${quoted}`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split("\n").slice(0, samples.length), samples);
});

test("Windows 引用保留空格，遇到 cmd 元字符明确报错", () => {
  assert.equal(shellQuoteArg("plain", "win32"), "plain");
  assert.equal(shellQuoteArg("with space", "win32"), '"with space"');
  for (const unsafe of ["a&b", "a|b", "a>b", "a<b", "a^b", "a!b", "a%b", 'a"b', "a(b)"]) {
    assert.throws(() => shellQuoteArg(unsafe, "win32"), /cmd 元字符/, `${unsafe} 必须被拒绝`);
  }
});

test("整组参数里只要有一个不安全就整体拒绝，不会漏引用", () => {
  assert.throws(() => shellQuoteArgs(["rev-parse", "feature/x&calc"], "win32"), /cmd 元字符/);
  assert.deepEqual(shellQuoteArgs(["rev-parse", "--show-toplevel"], "linux"), [
    "'rev-parse'",
    "'--show-toplevel'",
  ]);
});
