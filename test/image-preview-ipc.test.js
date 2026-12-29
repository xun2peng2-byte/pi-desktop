"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { registerAppIpc } = require("../src/main/app-ipc");

function imageHandlers(deps) {
  const handlers = new Map();
  registerAppIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, ...deps });
  return handlers;
}

test("图像菜单使用中文、绑定发起窗口，并返回用户选择或取消", async () => {
  let items;
  let popup;
  const sender = {};
  const parent = {};
  const handlers = imageHandlers({
    Menu: { buildFromTemplate: (value) => { items = value; return { popup: (options) => { popup = options; } }; } },
    BrowserWindow: { fromWebContents: (value) => { assert.equal(value, sender); return parent; } },
  });
  for (const action of ["copy", "save", null]) {
    const result = handlers.get("image:contextMenu")({ sender });
    assert.deepEqual(items.map((item) => item.label), ["复制图像", "图像另存为…"]);
    assert.equal(popup.window, parent);
    if (action) items[action === "copy" ? 0 : 1].click();
    popup.callback();
    assert.deepEqual(await result, { ok: true, action });
  }
});

test("复制解码后的图像，拒绝错误数据并暴露剪贴板失败", async () => {
  const dataUrl = "data:image/png;base64,AQID";
  const image = { isEmpty: () => false };
  let copied;
  const handlers = imageHandlers({
    nativeImage: { createFromDataURL: (value) => { assert.equal(value, dataUrl); return image; } },
    clipboard: { writeImage: (value) => { copied = value; } },
  });
  const copy = handlers.get("image:copy");
  assert.deepEqual(await copy(null, dataUrl), { ok: true });
  assert.equal(copied, image);
  assert.equal((await copy(null, "file:///private.png")).ok, false);
  image.isEmpty = () => true;
  assert.deepEqual(await copy(null, dataUrl), { ok: false, error: "无法解码图像" });
  const failed = imageHandlers({
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
    clipboard: { writeImage: () => { throw new Error("clipboard unavailable"); } },
  });
  assert.deepEqual(await failed.get("image:copy")(null, dataUrl), { ok: false, error: "clipboard unavailable" });
});

test("另存为原样写入图片字节，取消不写文件，写入错误明确返回", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "image-save-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "image.gif");
  const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const dataUrl = `data:image/gif;base64,${bytes.toString("base64")}`;
  let canceled = false;
  let calls = 0;
  const handlers = imageHandlers({
    fs,
    BrowserWindow: { fromWebContents: () => "sender-window" },
    dialog: { showSaveDialog: async (parent, options) => {
      calls++;
      assert.equal(parent, "sender-window");
      assert.equal(options.title, "图像另存为");
      assert.equal(options.defaultPath, "图像.gif");
      return { canceled, filePath };
    } },
  });
  const save = handlers.get("image:save");
  assert.deepEqual(await save({}, dataUrl), { ok: true });
  assert.deepEqual(fs.readFileSync(filePath), bytes);
  fs.unlinkSync(filePath);
  canceled = true;
  assert.deepEqual(await save({}, dataUrl), { ok: true, cancelled: true });
  assert.equal(fs.existsSync(filePath), false);
  assert.equal((await save({}, "https://example.com/picture.png")).ok, false);
  assert.equal((await save({}, "data:text/plain;base64,AQID")).ok, false);
  assert.equal(calls, 2);
  canceled = false;
  fs.mkdirSync(filePath);
  assert.equal((await save({}, dataUrl)).ok, false);
});
