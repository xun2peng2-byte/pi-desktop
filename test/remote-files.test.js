"use strict";

// 手机远程预览的文件读取：路径必须钉在项目目录里，体积有上限。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createRemoteFileReader } = require("../src/main/remote-files");

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
  fs.symlinkSync(path.join(path.dirname(root), "outside.txt"), path.join(root, "link.txt"));
  await assert.rejects(() => reader.read({ cwd: root, target: "link.txt" }), /只能预览项目目录内/);
  fs.symlinkSync(path.join(root, "src", "app.js"), path.join(root, "inside.txt"));
  assert.equal((await reader.read({ cwd: root, target: "inside.txt" })).text, "const a = 1;\n");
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

test("目录不是文件，直接报错", async (t) => {
  const root = project(t);
  const reader = createRemoteFileReader({ fs, path });
  await assert.rejects(() => reader.read({ cwd: root, target: "src" }), /不是文件/);
});
