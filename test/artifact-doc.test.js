"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  fillSection,
  outlineDocument,
  parsePartialJson,
  pendingMarker,
  pendingSections,
  splitBlocks,
} = require("../src/renderer/artifact-doc");

test("outline documents hold one pending marker per section with unique keys", () => {
  const doc = outlineDocument("  计划 \n书 ", "导语。", [{ key: "goal", intent: "目标：三件事" }, { key: "goal", intent: "重复 key" }, { intent: "风险 --> 兜底\n方案" }]);
  assert.equal(doc, "# 计划 书\n\n导语。\n\n<!-- pending:goal 目标：三件事 -->\n\n<!-- pending:s2 重复 key -->\n\n<!-- pending:s3 风险 → 兜底 方案 -->\n");
  assert.deepEqual(pendingSections(doc), [
    { key: "goal", intent: "目标：三件事" },
    { key: "s2", intent: "重复 key" },
    { key: "s3", intent: "风险 → 兜底 方案" },
  ]);
  assert.throws(() => outlineDocument("t", "", []), /至少需要一个章节/);
  assert.throws(() => outlineDocument("t", "", [{ intent: " " }]), /第 1 节缺少 intent/);
  assert.throws(() => pendingMarker("bad key", "x"), /key 无效/);
});

test("filling a section replaces only its marker line", () => {
  const doc = outlineDocument("T", "", [{ intent: "一" }, { intent: "二" }]);
  const once = fillSection(doc, "s2", "\n\n## 二\n\n正文\n\n");
  assert.equal(once, "# T\n\n<!-- pending:s1 一 -->\n\n## 二\n\n正文\n");
  assert.throws(() => fillSection(once, "s2", "x"), /没有待写章节 s2；仍待写：s1/);
  assert.throws(() => fillSection(once, "s1", "  \n"), /需要这一节的正文/);
  const done = fillSection(once, "s1", "## 一");
  assert.throws(() => fillSection(done, "s1", "x"), /所有章节都已写完[\s\S]*update/);
});

test("documents split into blocks with exact source ranges", () => {
  const text = "# 标题\n导语一行\n续行\n\n## 小节\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n<!-- pending:s1 待写 -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  const blocks = splitBlocks(text);
  assert.deepEqual(blocks.map((block) => [block.kind, block.source]), [
    ["md", "# 标题"],
    ["md", "导语一行\n续行"],
    ["md", "## 小节"],
    ["md", "```js\nconst a = 1;\n\nconst b = 2;\n```"],
    ["pending", "<!-- pending:s1 待写 -->"],
    ["md", "| a | b |\n|---|---|\n| 1 | 2 |"],
  ]);
  for (const block of blocks) assert.equal(text.slice(block.start, block.end), block.source);
  assert.deepEqual({ key: blocks[4].key, intent: blocks[4].intent }, { key: "s1", intent: "待写" });
  // 未闭合的代码围栏（流式写到一半）整体算一块
  assert.deepEqual(splitBlocks("段落\n```py\nprint(1)").map((block) => block.source), ["段落", "```py\nprint(1)"]);
  assert.deepEqual(splitBlocks(""), []);
});

test("partial tool-call JSON yields what has been written so far", () => {
  assert.deepEqual(parsePartialJson(""), {});
  assert.deepEqual(parsePartialJson('{"action":"fi'), { action: "fi" });
  assert.deepEqual(parsePartialJson('{"action":"fill","id":"abc","sec'), { action: "fill", id: "abc" });
  assert.deepEqual(parsePartialJson('{"action":"fill","section":"s1","content":"## 目标\\n\\n上线\\u65b0'), {
    action: "fill", section: "s1", content: "## 目标\n\n上线新",
  });
  // 转义写到一半、\u 只到了一半：先不显示这几个字符
  assert.deepEqual(parsePartialJson('{"content":"a\\'), { content: "a" });
  assert.deepEqual(parsePartialJson('{"content":"a\\u65'), { content: "a" });
  // 数组与嵌套对象按已有内容闭合，没写完的键丢弃
  assert.deepEqual(parsePartialJson('{"type":"document","outline":[{"intent":"目标"},{"intent":"风'), {
    type: "document", outline: [{ intent: "目标" }, { intent: "风" }],
  });
  assert.deepEqual(parsePartialJson('{"outline":[{"key":"a","in'), { outline: [{ key: "a" }] });
  // 数字和字面量可能还没写完：不显示
  assert.deepEqual(parsePartialJson('{"n":12'), {});
  assert.deepEqual(parsePartialJson('{"n":12,"ok":tr'), { n: 12 });
  assert.deepEqual(parsePartialJson('{"ok":true,"none":null,"list":[1,2]}'), { ok: true, none: null, list: [1, 2] });
  assert.deepEqual(parsePartialJson('{"a" x'), {});
  const full = { action: "create", title: "引号\"与\\反斜杠", outline: [{ intent: "a\tb" }] };
  assert.deepEqual(parsePartialJson(JSON.stringify(full)), full);
});
