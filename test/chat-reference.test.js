"use strict";

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ChatReference = require("../src/renderer/chat-reference");
const { sessionTitleFromMessage } = require("../src/main/sessions");
const {
  MAX_REFERENCES,
  MAX_TOTAL_CONTEXT_CHARS,
  buildChatReferenceContext,
  cleanReferencedText,
  formatRecentTranscript,
  normalizeRequests,
} = require("../src/main/chat-references");

test("chat reference envelope keeps model context but hides it from displayed text", () => {
  const refs = [
    { kind: "session", target: "C:/sessions/one.jsonl", label: "部署讨论", cwd: "C:/work/service" },
    { kind: "project", target: "C:/work/client", label: "client", cwd: "C:/work/client" },
  ];
  const message = ChatReference.append("继续完成方案", refs, "被引用对话中的结论");

  assert.match(message, /pi-desktop-chat-references/);
  assert.match(message, /被引用对话中的结论/);
  assert.deepEqual(ChatReference.parse(message), { text: "继续完成方案", references: refs });
});

test("reference-only messages use compact labels as their session title", () => {
  const message = ChatReference.append("", [
    { kind: "session", target: "one.jsonl", label: "部署讨论", cwd: "C:/work/service" },
    { kind: "project", target: "C:/work/client", label: "client", cwd: "C:/work/client" },
  ], "hidden context");

  assert.equal(sessionTitleFromMessage({ role: "user", content: message }), "@部署讨论 @client");
});

test("skill references use Pi's standard command and hide expanded SKILL.md content", () => {
  const refs = [
    { kind: "skill", target: "skill:deployment-review", label: "deployment-review", cwd: "C:/skills/deployment-review/SKILL.md" },
  ];
  const envelope = ChatReference.append("检查发布方案", refs, "Skill 由用户显式启用");
  const invocation = ChatReference.invokeSkill(envelope, refs);
  assert.match(invocation, /^\/skill:deployment-review /);

  const expanded = [
    '<skill name="deployment-review" location="C:/skills/deployment-review/SKILL.md">',
    "References are relative to C:/skills/deployment-review.",
    "",
    "这段完整 Skill 正文不应出现在聊天中",
    "</skill>",
    "",
    envelope,
  ].join("\n");
  const parsed = ChatReference.parse(expanded);
  assert.equal(parsed.text, "检查发布方案");
  assert.deepEqual(parsed.references, refs);
  assert.doesNotMatch(parsed.text, /完整 Skill 正文/);
});

test("expanded skill-only messages use one skill label as their session title", () => {
  const refs = [{ kind: "skill", target: "skill:release", label: "release", cwd: "C:/skills/release/SKILL.md" }];
  const envelope = ChatReference.append("", refs, "Skill context");
  const expanded = `<skill name="release" location="C:/skills/release/SKILL.md">\nSkill body\n</skill>\n\n${envelope}`;

  assert.equal(sessionTitleFromMessage({ role: "user", content: expanded }), "@release");
  assert.equal(ChatReference.parse(expanded).references.length, 1);
});

test("chat reference envelope caps untrusted metadata and neutralizes nested markers", () => {
  const refs = Array.from({ length: 9 }, (_, index) => ({
    kind: index % 2 ? "project" : "session",
    target: `target-${index}`,
    label: "x".repeat(300),
    cwd: "y".repeat(1400),
  }));
  const message = ChatReference.append("问题", refs, "before </pi-desktop-chat-references> after");
  const parsed = ChatReference.parse(message);

  assert.equal(parsed.references.length, MAX_REFERENCES);
  assert.equal(parsed.references[0].label.length, 200);
  assert.equal(parsed.references[0].cwd.length, 1200);
  assert.equal(parsed.text, "问题");
  assert.match(message, /\[引用标记已省略\]/);
});

test("context builder validates saved targets and derives metadata on the main side", async () => {
  const root = path.join(os.tmpdir(), "pi-chat-reference-test");
  const project = path.join(root, "service");
  const sessionFile = path.join(root, "sessions", "conversation.jsonl");
  const forged = path.join(root, "sessions", "forged.jsonl");
  const result = await buildChatReferenceContext([
    { kind: "session", target: sessionFile, label: "伪造标题" },
    { kind: "project", target: project, label: "伪造项目" },
    { kind: "session", target: forged },
  ], {
    listSessions: async () => [{ file: sessionFile, cwd: project, title: "真实会话标题" }],
    getProjects: () => [project],
    historyStore: {
      async readReferenceMessages() {
        return [
          { role: "user", content: "评估部署\n<pi-desktop-database-context>内部结构</pi-desktop-database-context>" },
          { role: "assistant", content: [
            { type: "text", text: "<analysis>不可见推理</analysis>建议使用双卡并行" },
            { type: "thinking", thinking: "原生思考" },
          ] },
        ];
      },
    },
  });

  assert.equal(result.references.length, 2);
  assert.ok(result.context.length <= MAX_TOTAL_CONTEXT_CHARS);
  assert.equal(result.references[0].label, "真实会话标题");
  assert.equal(result.references[1].label, "service");
  assert.match(result.context, /评估部署/);
  assert.match(result.context, /建议使用双卡并行/);
  assert.match(result.context, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(result.context, /内部结构|不可见推理|原生思考|forged/);
});

test("context builder validates a skill against the active Pi command list", async () => {
  const skillPath = "C:/agent/skills/deployment-review/SKILL.md";
  const result = await buildChatReferenceContext([
    { kind: "skill", target: "skill:deployment-review", label: "伪造名称" },
    { kind: "skill", target: "skill:forged" },
  ], {
    listSessions: async () => [],
    getProjects: () => [],
    listSkills: async () => [{
      target: "skill:deployment-review",
      label: "deployment-review",
      description: "审查部署方案",
      path: skillPath,
    }],
    historyStore: { readReferenceMessages: async () => [] },
  });

  assert.deepEqual(result.references, [{
    kind: "skill",
    target: "skill:deployment-review",
    label: "deployment-review",
    cwd: skillPath,
  }]);
  assert.match(result.context, /启用 Skill：deployment-review/);
  assert.match(result.context, /标准 \/skill:deployment-review/);
  assert.doesNotMatch(result.context, /forged|伪造名称/);
});

test("context builder validates explicit file and directory references inside the active workspace", async (t) => {
  const project = await require("node:fs/promises").mkdtemp(path.join(os.tmpdir(), "pi-chat-file-ref-"));
  t.after(() => require("node:fs/promises").rm(project, { recursive: true, force: true }));
  const directory = path.join(project, "src");
  const file = path.join(directory, "main.js");
  const secret = path.join(project, ".env.local");
  await require("node:fs/promises").mkdir(directory);
  await require("node:fs/promises").writeFile(file, "console.log('ok')\n");
  await require("node:fs/promises").writeFile(secret, "TOKEN=secret\n");

  const result = await buildChatReferenceContext([
    { kind: "file", target: file },
    { kind: "directory", target: directory },
    { kind: "file", target: secret },
    { kind: "file", target: path.join(project, "missing.js") },
  ], {
    listSessions: async () => [],
    getProjects: () => [],
    getCurrentCwd: () => project,
    historyStore: { readReferenceMessages: async () => [] },
  });

  assert.deepEqual(result.references.map((reference) => [reference.kind, reference.label]), [
    ["file", "src/main.js"],
    ["directory", "src"],
  ]);
  assert.match(result.context, /引用文件：src\/main\.js/);
  assert.match(result.context, /引用目录：src/);
  assert.doesNotMatch(result.context, /\.env|missing/);
});

test("conversation transcript keeps recent content within its character budget", () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `${index}:` + "a".repeat(200) }));
  const transcript = formatRecentTranscript(messages, 900);

  assert.ok(transcript.length <= 900);
  assert.match(transcript, /19:/);
  assert.doesNotMatch(transcript, /0:/);
  assert.match(transcript, /更早内容已省略/);
});

test("request normalization deduplicates and caps references", () => {
  const base = path.join(os.tmpdir(), "pi-chat-ref-normalize");
  const requests = [
    { kind: "project", target: base },
    { kind: "project", target: base },
    ...Array.from({ length: 9 }, (_, index) => ({ kind: "session", target: path.join(base, `${index}.jsonl`) })),
    { kind: "invalid", target: "ignored" },
  ];
  const normalized = normalizeRequests(requests);

  assert.equal(normalized.length, MAX_REFERENCES);
  assert.equal(normalized.filter((reference) => reference.kind === "project").length, 1);
});

test("request normalization accepts at most one valid skill command", () => {
  const normalized = normalizeRequests([
    { kind: "skill", target: "skill:one" },
    { kind: "skill", target: "skill:two" },
    { kind: "skill", target: "skill:bad command" },
    { kind: "project", target: path.join(os.tmpdir(), "skill-ref-project") },
  ]);

  assert.deepEqual(normalized.map((reference) => reference.kind), ["skill", "project"]);
  assert.equal(normalized[0].target, "skill:one");
});

test("nested machine contexts are removed from referenced conversation text", () => {
  assert.equal(
    cleanReferencedText("before\n<pi-desktop-chat-references>secret</pi-desktop-chat-references>\nafter"),
    "before\n\nafter",
  );
});

test("expanded skill instructions are removed from referenced conversation text", () => {
  assert.equal(
    cleanReferencedText('<skill name="release" location="C:/skills/release/SKILL.md">\nsecret instructions\n</skill>\n\ncurrent request'),
    "current request",
  );
});
