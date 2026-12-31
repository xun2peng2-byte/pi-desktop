"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("url");
const { SCHEME_PRIVILEGE, createFilePreviewService, registerFilePreviewIpc } = require("../src/main/file-preview");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  return { dir, write, service: createFilePreviewService({ fs, path }) };
}

// net.fetch 的替身：读本地文件并返回 Response，与 Electron 的 file: 抓取一致
const fakeNet = {
  fetch: async (url) => new Response(fs.readFileSync(fileURLToPath(url)), { status: 200, headers: { "content-type": "application/octet-stream" } }),
};

test("预览按扩展名分类，文本读出内容，图片等只给 pi-preview 地址", async (t) => {
  const { write, service } = fixture(t);
  const code = await service.describe(service.register(write("a.js", "﻿const a = 1;\n")));
  assert.equal(code.kind, "text");
  assert.equal(code.text, "const a = 1;\n", "去掉 BOM");
  assert.equal(code.truncated, false);
  const md = await service.describe(service.register(write("README.md", "# 标题")));
  assert.equal(md.kind, "markdown");
  const image = await service.describe(service.register(write("shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]))));
  assert.equal(image.kind, "image");
  assert.equal(image.text, undefined);
  assert.match(image.url, /^pi-preview:\/\/[a-f0-9]{24}\/shot\.png$/);
  const office = await service.describe(service.register(write("report.docx", "PK")));
  assert.equal(office.kind, "office");
  const unknownBinary = await service.describe(service.register(write("blob.dat", Buffer.from([1, 0, 2, 3]))));
  assert.equal(unknownBinary.kind, "binary", "含 NUL 的未知类型按二进制处理");
});

test("同一文件复用令牌，释放后失效；大文本只读前 2 MiB", async (t) => {
  const { write, service } = fixture(t);
  const file = write("big.log", "x".repeat(2 * 1024 * 1024 + 10));
  const token = service.register(file);
  assert.equal(service.register(file), token);
  const big = await service.describe(token);
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 2 * 1024 * 1024);
  service.release(token);
  assert.equal((await service.describe(token)).ok, false);
  assert.notEqual(service.register(file), token);
});

test("文件被删除时报告不存在，stat 跟随修改时间", async (t) => {
  const { write, service } = fixture(t);
  const file = write("gone.txt", "1");
  const token = service.register(file);
  const before = await service.stat(token);
  assert.equal(before.exists, true);
  fs.rmSync(file);
  assert.deepEqual(await service.stat(token), { ok: true, exists: false });
  const result = await service.describe(token);
  assert.equal(result.ok, false);
  assert.equal(result.exists, false);
});

test("pi-preview 协议只提供令牌所在目录内的文件，HTML 默认禁止脚本", async (t) => {
  const { dir, write, service } = fixture(t);
  write("page/index.html", "<p>hi</p>");
  write("page/style.css", "p{}");
  write("secret.txt", "secret");
  const token = service.register(path.join(dir, "page", "index.html"));
  const handle = service.createProtocolHandler(fakeNet);
  const request = (url) => handle(new Request(url));

  const page = await request(`pi-preview://${token}/index.html`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'none'/);
  const scripted = await request(`pi-preview://${token}/index.html?scripts=1`);
  assert.match(scripted.headers.get("content-security-policy"), /script-src pi-preview: 'unsafe-inline'/);
  assert.equal((await request(`pi-preview://${token}/style.css`)).status, 200, "同目录资源可加载");
  assert.equal((await request(`pi-preview://${token}/..%2Fsecret.txt`)).status, 403, "不能跳出目录");
  assert.equal((await request(`pi-preview://${token}/`)).status, 403);
  assert.equal((await request(`pi-preview://${token}/missing.css`)).status, 404, "缺失的资源返回 404 而不是抛错");
  assert.equal((await request("pi-preview://ffffffffffffffffffffffff/index.html")).status, 404);

  assert.equal(SCHEME_PRIVILEGE.privileges.corsEnabled, true, "pi-preview 必须启用 corsEnabled 否则 crossorigin=anonymous 图片会被 Chromium 拦截");
  assert.equal(SCHEME_PRIVILEGE.privileges.supportFetchAPI, true);

  write("page/shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  write("page/app.ico", Buffer.from([0x00, 0x00, 0x01, 0x00]));
  write("page/pic.webp", Buffer.from("RIFF"));
  write("page/icon.svg", "<svg></svg>");
  const pngResp = await request(`pi-preview://${token}/shot.png`);
  assert.equal(pngResp.status, 200);
  assert.equal(pngResp.headers.get("content-type"), "image/png");
  assert.equal(pngResp.headers.get("access-control-allow-origin"), "*");
  const icoResp = await request(`pi-preview://${token}/app.ico`);
  assert.equal(icoResp.status, 200);
  assert.equal(icoResp.headers.get("content-type"), "image/x-icon");
  assert.equal(icoResp.headers.get("access-control-allow-origin"), "*");
  const webpResp = await request(`pi-preview://${token}/pic.webp`);
  assert.equal(webpResp.status, 200);
  assert.equal(webpResp.headers.get("content-type"), "image/webp");
  assert.equal(webpResp.headers.get("access-control-allow-origin"), "*");
  const svgResp = await request(`pi-preview://${token}/icon.svg`);
  assert.equal(svgResp.status, 200);
  assert.equal(svgResp.headers.get("content-type"), "image/svg+xml");
  assert.equal(svgResp.headers.get("access-control-allow-origin"), "*");
  assert.equal(page.headers.get("access-control-allow-origin"), null);
});

test("files:preview 解析聊天路径并带回行号；目录交还给调用方", async (t) => {
  const { write, service } = fixture(t);
  const file = write("src/main.py", "print(1)\n");
  const handlers = new Map();
  registerFilePreviewIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    service,
    resolveTarget: (payload) => (payload.path === "dir"
      ? { info: { resolved: path.dirname(file), isDir: true } }
      : { info: { resolved: file, isDir: false, line: 12 } }),
  });
  const opened = await handlers.get("files:preview")(null, { path: "src/main.py:12" });
  assert.equal(opened.ok, true);
  assert.equal(opened.line, 12);
  assert.equal(opened.text, "print(1)\n");
  const dir = await handlers.get("files:preview")(null, { path: "dir" });
  assert.equal(dir.isDir, true);
  assert.equal((await handlers.get("files:previewRead")(null, opened.token)).ok, true);
  await handlers.get("files:previewRelease")(null, opened.token);
  assert.equal((await handlers.get("files:previewStat")(null, opened.token)).ok, false);
});

test("保存只覆盖令牌对应的文件：磁盘上已改过时拒绝，BOM 原样写回，不留临时文件", async (t) => {
  const { dir, write, service } = fixture(t);
  const file = write("note.txt", "﻿one\n");
  const token = service.register(file);
  const opened = await service.describe(token);
  const saved = await service.write(token, "two\n", opened.mtimeMs);
  assert.equal(saved.ok, true);
  assert.equal(fs.readFileSync(file, "utf8"), "﻿two\n", "BOM 保留");
  const conflict = await service.write(token, "three\n", opened.mtimeMs);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(fs.readFileSync(file, "utf8"), "﻿two\n", "冲突时不写盘");
  assert.equal((await service.write("ffffffffffffffffffffffff", "x", 0)).ok, false);
  assert.deepEqual(fs.readdirSync(dir), ["note.txt"], "不留临时文件");
});

test("对照基线取 git HEAD 的版本；不在仓库、文件未跟踪时没有基线", async (t) => {
  const { write, service } = fixture(t);
  const file = write("src/a.js", "new\n");
  const git = {
    runGit: async (args, cwd) => {
      assert.deepEqual(args, ["show", "HEAD:./a.js"]);
      assert.equal(cwd, path.dirname(file));
      return { code: 0, stdout: "old\n", truncated: false };
    },
  };
  const withGit = createFilePreviewService({ fs, path, git });
  const token = withGit.register(file);
  assert.deepEqual(await withGit.base(token), { ok: true, base: "old\n" });
  git.runGit = async () => ({ code: 128, stdout: "", truncated: false });
  assert.deepEqual(await withGit.base(token), { ok: true, base: null }, "未跟踪的文件没有基线");
  git.runGit = async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository", truncated: false });
  assert.deepEqual(await withGit.base(token), { ok: true, base: null }, "不在仓库里没有基线");
  assert.equal((await withGit.base("ffffffffffffffffffffffff")).ok, false);
  await assert.rejects(() => service.base(service.register(file)), /git/);
});

test("目录列表：只列一层，目录在前、同类按名称排序；空路径与不存在的目录报错", async (t) => {
  const { dir, write, service } = fixture(t);
  write("b.txt", "b");
  write("a.txt", "a");
  write("sub/inner.js", "x");
  const handlers = new Map();
  registerFilePreviewIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, service, resolveTarget: async () => ({}) });
  const listed = await handlers.get("files:listDir")(null, dir);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.entries.map((entry) => `${entry.kind}:${entry.name}`), ["dir:sub", "file:a.txt", "file:b.txt"]);
  assert.equal(listed.entries[0].path, path.join(dir, "sub"));
  assert.equal((await handlers.get("files:listDir")(null, "")).ok, false);
  const missing = await handlers.get("files:listDir")(null, path.join(dir, "missing"));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /ENOENT/);
});
