"use strict";

// 跨会话全文搜索 + Markdown 导出：主进程序列化逻辑的单元检查。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function makeSessionsRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-search-"));
  process.env.PI_CODING_AGENT_SESSION_DIR = dir;
  delete require.cache[require.resolve("../src/main/sessions")];
  return dir;
}

function writeSession(dir, name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join("\n"));
  return file;
}

const SESSION_LINES = [
  JSON.stringify({ type: "session", cwd: "E:/proj/demo", timestamp: "2024-01-01T00:00:00Z" }),
  JSON.stringify({ type: "message", message: { role: "user", content: "帮我修复 login 按钮样式" } }),
  JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的，login 按钮改为圆角。" }] } }),
  JSON.stringify({ type: "message", message: { role: "toolResult", content: "tool noise login" } }),
];

test("全文搜索只命中 user/assistant 正文并给出计数与摘要", async () => {
  const dir = makeSessionsRoot();
  writeSession(dir, "s1.jsonl", SESSION_LINES);
  writeSession(dir, "s2.jsonl", [
    JSON.stringify({ type: "session", cwd: "E:/proj/other", timestamp: "2024-01-02T00:00:00Z" }),
    JSON.stringify({ type: "message", message: { role: "user", content: "无关内容" } }),
  ]);
  const sessions = require("../src/main/sessions");
  const matches = await sessions.searchSessionContents("login");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].count, 2); // toolResult 里的 login 不计
  assert.ok(matches[0].snippet.includes("login"));
  assert.equal(matches[0].cwd, "E:/proj/demo");
  assert.deepEqual(await sessions.searchSessionContents(""), []);
  assert.deepEqual(await sessions.searchSessionContents("不存在的词"), []);
});

test("Markdown 导出含元信息与角色小节，排除工具结果", async () => {
  const dir = makeSessionsRoot();
  const file = writeSession(dir, "s1.jsonl", SESSION_LINES);
  const sessions = require("../src/main/sessions");
  const md = await sessions.sessionToMarkdown(file, { title: "修复样式" });
  assert.ok(md.startsWith("# 修复样式\n\n- 项目：`E:/proj/demo`"));
  assert.ok(md.includes("## ❯ 用户\n\n帮我修复 login 按钮样式"));
  assert.ok(md.includes("## pi\n\n好的，login 按钮改为圆角。"));
  assert.ok(!md.includes("tool noise"));
});

test("跨会话搜索定位命令、SQL 和可见思考，过滤密码、字面量及工具结果", async t => {
  const dir = makeSessionsRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeSession(dir, "tools.jsonl", [...SESSION_LINES, JSON.stringify({ type: "message", message: { role: "assistant", content: [
    { type: "toolCall", id: "t1", name: "ssh_exec", arguments: { command: "du -sh /opt/example", password: "secret-one" } },
    { type: "toolCall", id: "t2", name: "database", arguments: { sql: "SELECT * FROM sys_report WHERE name='secret-two'" } },
    { type: "toolCall", id: "t3", name: "bash", arguments: { command: "mysql --password=secret-three" } },
    { type: "thinking", thinking: "先检查日志文件" },
    { type: "thinking", redacted: true, thinking: "secret-four" },
  ] } })]);
  const { searchSessionContents } = require("../src/main/sessions");
  assert.equal((await searchSessionContents("/opt/example"))[0].toolCallId, "t1");
  assert.equal((await searchSessionContents("SYS_REPORT"))[0].toolCallId, "t2");
  assert.equal((await searchSessionContents("检查日志"))[0].kind, "thinking");
  assert.deepEqual(await searchSessionContents("secret-"), []);
  assert.deepEqual(await searchSessionContents("tool noise"), []);
});
