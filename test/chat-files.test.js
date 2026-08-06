"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { extractChatPathHints, resolveChatFile, splitPathLocation } = require("../src/main/chat-files");

async function makeFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-chat-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("resolves a displayed basename against an explicit directory in the same message", async (t) => {
  const root = await makeFixture(t);
  const output = path.join(root, "output");
  const filename = "hospital-quote.docx";
  await fs.mkdir(output);
  await fs.writeFile(path.join(output, filename), "doc");

  const context = `Files:\n- \`${filename}\`\n\nLocal directory:\n\`\`\`text\n${output}\n\`\`\``;
  const result = resolveChatFile(filename, root, context);

  assert.equal(result.exists, true);
  assert.equal(result.resolved, path.join(output, filename));
  assert.equal(result.isDir, false);
});

test("uses an exact absolute file hint from quoted command text", async (t) => {
  const root = await makeFixture(t);
  const filename = "preview.pdf";
  const target = path.join(root, filename);
  await fs.writeFile(target, "pdf");

  const context = `ls -l '${target}'`;
  assert.deepEqual(extractChatPathHints(context), [target]);
  assert.equal(resolveChatFile(filename, path.join(root, "other"), context).resolved, target);
});

test("rejects a basename duplicated between cwd and an explicit message directory", async (t) => {
  const root = await makeFixture(t);
  const output = path.join(root, "output");
  await fs.mkdir(output);
  await fs.writeFile(path.join(root, "same.pdf"), "cwd");
  await fs.writeFile(path.join(output, "same.pdf"), "output");

  const result = resolveChatFile("same.pdf", root, output);
  assert.equal(result.exists, false);
  assert.equal(result.ambiguous, true);
});

test("rejects an ambiguous basename found in multiple explicit directories", async (t) => {
  const root = await makeFixture(t);
  const first = path.join(root, "one");
  const second = path.join(root, "two");
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(first, "same.txt"), "one");
  await fs.writeFile(path.join(second, "same.txt"), "two");

  const result = resolveChatFile("same.txt", path.join(root, "missing"), `${first}\n${second}`);
  assert.equal(result.exists, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.resolved, null);
});

test("does not use contextual guesses for an explicit missing path", async (t) => {
  const root = await makeFixture(t);
  const actualDir = path.join(root, "actual");
  await fs.mkdir(actualDir);
  await fs.writeFile(path.join(actualDir, "report.docx"), "doc");
  const explicitMissing = path.join(root, "wrong", "report.docx");

  const result = resolveChatFile(explicitMissing, root, actualDir);
  assert.equal(result.exists, false);
  assert.equal(result.resolved, explicitMissing);
});

test("opens an existing path when a source location suffix is present", async (t) => {
  const root = await makeFixture(t);
  const target = path.join(root, "report.js");
  await fs.writeFile(target, "module.exports = true;\n");

  assert.deepEqual(splitPathLocation(`${target}:27:4`), { path: target, line: 27, column: 4 });
  assert.deepEqual(splitPathLocation(`${target}#L12-L18`), { path: target, line: 12, column: null });

  const colonResult = resolveChatFile(`${target}:27:4`, root, "");
  assert.equal(colonResult.exists, true);
  assert.equal(colonResult.resolved, target);
  assert.equal(colonResult.line, 27);
  assert.equal(colonResult.column, 4);

  const hashResult = resolveChatFile(`${target}#L12-L18`, root, "");
  assert.equal(hashResult.exists, true);
  assert.equal(hashResult.resolved, target);
  assert.equal(hashResult.line, 12);
});

test("does not strip a numeric suffix from a literal existing filename", async (t) => {
  if (process.platform === "win32") return t.skip("Windows filenames cannot contain colons");
  const root = await makeFixture(t);
  const target = path.join(root, "report.js:27");
  await fs.writeFile(target, "literal filename");

  const result = resolveChatFile(target, root, "");
  assert.equal(result.exists, true);
  assert.equal(result.resolved, target);
  assert.equal(result.line, null);
});
