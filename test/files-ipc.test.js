"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { resolveChatFile } = require("../src/main/chat-files");
const { registerFileIpc } = require("../src/main/files-ipc");

async function setup(t, fileSystem = fs) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-files-ipc-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handlers = new Map();
  const opened = [];
  registerFileIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    shell: {
      openExternal() {},
      showItemInFolder() {},
      async openPath(target) {
        opened.push(target);
        return "";
      },
    },
    path,
    resolveChatFile,
    clipboard: {},
    fs: fileSystem,
    dialog: {},
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    getCurrentCwd: () => root,
  });
  return { root, handlers, opened };
}

test("files:openPath revalidates and opens the exact existing target", async (t) => {
  const { root, handlers, opened } = await setup(t);
  const target = path.join(root, "verified.txt");
  await fsp.writeFile(target, "verified");

  const result = await handlers.get("files:openPath")(null, {
    path: target,
    cwd: path.join(root, "wrong-cwd"),
    context: "ignored context",
  });

  assert.deepEqual(result, { ok: true, resolved: target, isDir: false });
  assert.deepEqual(opened, [target]);
});

test("files:openPath never invokes the shell for a missing target", async (t) => {
  const { root, handlers, opened } = await setup(t);
  const missing = path.join(root, "missing.txt");

  const result = await handlers.get("files:openPath")(null, { path: missing });

  assert.equal(result.ok, false);
  assert.equal(result.exists, false);
  assert.deepEqual(opened, []);
});

test("file attachment handlers use asynchronous filesystem APIs", async (t) => {
  const contents = Buffer.from("attachment");
  const fileSystem = {
    promises: {
      async stat() {
        return { isFile: () => true, size: contents.length };
      },
      async readFile() {
        return contents;
      },
    },
    statSync() {
      assert.fail("synchronous stat must not run in an IPC handler");
    },
    readFileSync() {
      assert.fail("synchronous read must not run in an IPC handler");
    },
  };
  const { handlers } = await setup(t, fileSystem);

  assert.deepEqual(await handlers.get("files:readBase64")(null, "attachment.txt"), {
    ok: true,
    data: contents.toString("base64"),
    size: contents.length,
  });
  assert.deepEqual(await handlers.get("files:stat")(null, "attachment.txt"), {
    size: contents.length,
    name: "attachment.txt",
  });
});
