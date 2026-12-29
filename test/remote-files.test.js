"use strict";

// 手机远程预览的文件读取：路径必须钉在项目目录里，体积有上限。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createRemoteFileReader, MAX_DOWNLOAD_BYTES, DOWNLOAD_CHUNK_BYTES } = require("../src/main/remote-files");

function project(t) {
  const sandbox = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-remote-files-"));
  const root = path.join(sandbox, "project");
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.js"), "const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(root, "logo.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
  fs.writeFileSync(path.join(path.dirname(root), "outside.txt"), "secret", "utf8");
  return root;
}

test("文本、图片、二进制各自按合适的方式回传", async (t) => {
  const root = project(t);
  const reader = createRemoteFileReader({ fs, path });

  const text = await reader.read({ cwd: root, target: "src/app.js" });
  assert.equal(text.kind, "text");
  assert.equal(text.name, "app.js");
  assert.equal(text.text, "const a = 1;\n");
  assert.equal(text.path.replace(/\\/g, "/"), "src/app.js");

  const image = await reader.read({ cwd: root, target: "logo.png" });
  assert.equal(image.kind, "image");
  assert.equal(image.mediaType, "image/png");
  assert.ok(image.data.length > 0);

  const binary = await reader.read({ cwd: root, target: "blob.bin" });
  assert.equal(binary.kind, "binary");
  assert.ok(binary.data);
});

test("绝对路径也要落在项目目录内，越界一律拒绝", async (t) => {
  const root = project(t);
  const reader = createRemoteFileReader({ fs, path });

  // 项目内的绝对路径可以。
  const inside = await reader.read({ cwd: root, target: path.join(root, "src", "app.js") });
  assert.equal(inside.kind, "text");

  await assert.rejects(() => reader.read({ cwd: root, target: "../outside.txt" }), /只能预览项目目录内/);
  await assert.rejects(
    () => reader.read({ cwd: root, target: path.join(path.dirname(root), "outside.txt") }),
    /只能预览项目目录内/
  );
  await assert.rejects(() => reader.read({ cwd: root, target: "  " }), /文件路径无效/);
  // 空的 cwd 会被 path.resolve 解析成桌面进程的工作目录，必须直接拒绝。
  await assert.rejects(() => reader.read({ cwd: "", target: "src/app.js" }), /会话没有可用的项目目录/);
  await assert.rejects(() => reader.read({ cwd: "relative/dir", target: "src/app.js" }), /会话没有可用的项目目录/);
});

test("项目内的符号链接不能绕过文件预览目录限制", async (t) => {
  const root = project(t);
  const reader = createRemoteFileReader({ fs, path });
  let outside = "link.txt", inside = "inside.txt";
  try {
    fs.symlinkSync(path.join(path.dirname(root), "outside.txt"), path.join(root, outside));
    fs.symlinkSync(path.join(root, "src", "app.js"), path.join(root, inside));
  } catch (error) {
    if (error.code !== "EPERM" || process.platform !== "win32") throw error;
    // Junctions exercise realpath containment on Windows without developer mode.
    const sibling = path.join(path.dirname(root), "sibling");
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "outside.txt"), "secret");
    fs.symlinkSync(sibling, path.join(root, "external-link"), "junction");
    fs.symlinkSync(path.join(root, "src"), path.join(root, "internal-link"), "junction");
    outside = "external-link/outside.txt";
    inside = "internal-link/app.js";
  }
  await assert.rejects(() => reader.read({ cwd: root, target: outside }), /只能预览项目目录内/);
  assert.equal((await reader.read({ cwd: root, target: inside })).text, "const a = 1;\n");
  fs.writeFileSync(path.join(root, "..hidden.txt"), "inside");
  assert.equal((await reader.read({ cwd: root, target: "..hidden.txt" })).text, "inside");
});

test("超过上限的文件只回元信息，不把整份内容搬到手机上", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(4096), "utf8");
  const reader = createRemoteFileReader({ fs, path, maxBytes: 1024 });
  const info = await reader.read({ cwd: root, target: "big.txt" });
  assert.equal(info.kind, "too-large");
  assert.equal(info.limit, 1024);
  assert.equal(info.size, 4096);
  assert.equal(info.text, undefined);
  assert.equal(info.data, undefined);
});

test("预览读取时文件变大不会绕过体积限制", async (t) => {
  const root = project(t);
  const file = path.join(root, "grow.txt");
  fs.writeFileSync(file, "x".repeat(1000));
  const wrapped = { ...fs, promises: Object.create(fs.promises) };
  wrapped.promises.stat = async (target) => {
    const original = await fs.promises.stat(target);
    if (path.basename(target) === "grow.txt") fs.appendFileSync(file, "y".repeat(2048));
    return original;
  };
  const reader = createRemoteFileReader({ fs: wrapped, path, maxBytes: 1024 });
  await assert.rejects(() => reader.read({ cwd: root, target: "grow.txt" }), /文件读取过程中已更改/);
});

test("目录不是文件，直接报错", async (t) => {
  const root = project(t);
  const reader = createRemoteFileReader({ fs, path });
  await assert.rejects(() => reader.read({ cwd: root, target: "src" }), /不是文件/);
});

test("大文件只能分块下载：完整还原且拒绝越界、改写、目录外符号链接和超限文件", async (t) => {
  const root = project(t);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0x7e);
  bytes[DOWNLOAD_CHUNK_BYTES + 9] = 0x33;
  fs.writeFileSync(path.join(root, "large.bin"), bytes);
  const reader = createRemoteFileReader({ fs, path });
  const info = await reader.read({ cwd: root, target: "large.bin" });
  assert.equal(info.kind, "too-large");
  const parts = [];
  for (let offset = 0; offset < info.size;) {
    const part = await reader.readChunk({ cwd: root, target: "large.bin", offset, expectedSize: info.size, expectedMtime: info.mtimeMs });
    const decoded = Buffer.from(part.data, "base64");
    assert.ok(decoded.length <= DOWNLOAD_CHUNK_BYTES);
    parts.push(decoded);
    offset += decoded.length;
  }
  assert.deepEqual(Buffer.concat(parts), bytes);
  const request = { cwd: root, target: "large.bin", offset: info.size, expectedSize: info.size, expectedMtime: info.mtimeMs };
  await assert.rejects(() => reader.readChunk(request), /超出文件范围/);
  await assert.rejects(() => reader.readChunk({ ...request, offset: -1 }), /下载位置/);
  fs.appendFileSync(path.join(root, "large.bin"), "changed");
  await assert.rejects(() => reader.readChunk({ ...request, offset: 0 }), /文件已更改/);
  try { fs.symlinkSync(path.join(path.dirname(root), "outside.txt"), path.join(root, "escape.txt")); }
  catch (error) { if (error.code !== "EPERM") throw error; }
  if (fs.existsSync(path.join(root, "escape.txt"))) {
    await assert.rejects(() => reader.readChunk({ ...request, offset: 0, target: "escape.txt" }), /只能下载项目目录内/);
  }
  const oversized = path.join(root, "oversized.bin");
  fs.closeSync(fs.openSync(oversized, "w"));
  fs.truncateSync(oversized, MAX_DOWNLOAD_BYTES + 1);
  const tooBig = await reader.read({ cwd: root, target: "oversized.bin" });
  await assert.rejects(() => reader.readChunk({ cwd: root, target: "oversized.bin", offset: 0, expectedSize: tooBig.size, expectedMtime: tooBig.mtimeMs }), /下载上限/);
});

test("越界路径和目录联接分别报告预览、下载操作，拒绝前不打开文件", async t => {
  const root = project(t);
  const outside = path.join(path.dirname(root), "unrelated");
  fs.mkdirSync(outside);
  const file = path.join(outside, "outside.txt");
  fs.writeFileSync(file, "fixture");
  const stat = fs.statSync(file);
  fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const calls = [];
  const reader = createRemoteFileReader({ path, fs: { promises: {
    realpath: fs.promises.realpath,
    open: async name => { calls.push(name); throw new Error("unexpected read"); },
  } } });
  for (const target of [file, "../unrelated/outside.txt", "link/outside.txt"]) {
    await assert.rejects(reader.read({ cwd: root, target }), /只能预览项目目录内的文件/);
    await assert.rejects(reader.readChunk({ cwd: root, target, offset: 0, expectedMtime: stat.mtimeMs, expectedSize: stat.size }),
      /只能下载项目目录内的文件/);
  }
  assert.deepEqual(calls, []);
});
