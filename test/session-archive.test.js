"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { exportSessionArchive, importSessionArchive, safeEntryName } = require("../src/main/session-archive");

test("会话包可以导出并导入 JSONL 文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-session-archive-"));
  const source = path.join(root, "sessions");
  const target = path.join(root, "imported");
  await fs.mkdir(path.join(source, "project"), { recursive: true });
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(source, "project", "one.jsonl"), "{\"type\":\"session\"}\n");
  const archive = path.join(root, "sessions.zip");
  await exportSessionArchive(source, archive);
  assert.deepEqual(await importSessionArchive(archive, target), { imported: 1 });
  assert.equal(await fs.readFile(path.join(target, "project", "one.jsonl"), "utf8"), "{\"type\":\"session\"}\n");
});

test("会话包拒绝越界路径", () => {
  assert.throws(() => safeEntryName("../outside.jsonl"), /越界路径/);
  assert.throws(() => safeEntryName("C:/outside.jsonl"), /非法路径/);
});
