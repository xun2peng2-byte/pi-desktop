"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const DatabaseReference = require("../src/renderer/database-reference");

test("database reference envelope preserves prompt context but hides it from display text", () => {
  const refs = [{
    sourceId: "primary",
    label: "Primary 数据库",
    type: "postgres",
    scopeLabel: "Schema sales",
  }];
  const message = DatabaseReference.append(
    "统计最近 30 天订单",
    refs,
    "[数据库引用]\n结构：\n- orders\n  - id: bigint"
  );

  assert.match(message, /pi-desktop-database-context/);
  assert.match(message, /orders/);
  const parsed = DatabaseReference.parse(message);
  assert.equal(parsed.text, "统计最近 30 天订单");
  assert.deepEqual(parsed.references, refs);
});

test("database-only reference remains a visible user turn through its reference metadata", () => {
  const refs = [{
    sourceId: "local",
    label: "Local",
    type: "sqlite",
    scopeLabel: "main.users",
    kind: "table",
    group: "main",
    groupKind: "db",
    table: "users",
  }];
  const message = DatabaseReference.append("", refs, "数据库文件：C:/data/app.db");
  const parsed = DatabaseReference.parse(message);

  assert.equal(parsed.text, "");
  assert.deepEqual(parsed.references, refs);
});

test("database reference parser handles multiple envelopes and caps untrusted metadata", () => {
  const first = DatabaseReference.append("问题", [
    { sourceId: "a", label: "A", type: "mysql", scopeLabel: "当前可见结构" },
  ], "context A");
  const secondEnvelope = DatabaseReference.append("", [
    { sourceId: "b", label: "B".repeat(300), type: "sqlite", scopeLabel: "main" },
  ], "context B");
  const parsed = DatabaseReference.parse(`${first}\n\n${secondEnvelope}`);

  assert.equal(parsed.text, "问题");
  assert.equal(parsed.references.length, 2);
  assert.equal(parsed.references[1].label.length, 200);
});

test("ordinary messages are unchanged", () => {
  assert.deepEqual(DatabaseReference.parse("hello\nworld"), { text: "hello\nworld", references: [] });
  assert.equal(DatabaseReference.append("hello", [], "ignored"), "hello");
});
