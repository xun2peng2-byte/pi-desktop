"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const { resolveChatFile } = require("../src/main/chat-files");
const { createFileAccess } = require("../src/main/file-access");
const { registerFileIpc } = require("../src/main/files-ipc");

const EVENT = { sender: { id: 1 } };

async function setup(t, fileSystem = fs, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-files-ipc-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handlers = new Map();
  const opened = [];
  const revealed = [];
  const copied = [];
  const spawned = [];
  const externals = [];
  const spawn = options.spawn || ((command, args, spawnOptions) => {
    spawned.push({ command, args, options: spawnOptions });
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit("spawn"));
    return child;
  });
  registerFileIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    shell: {
      openExternal(url) { externals.push(url); },
      showItemInFolder(target) { revealed.push(target); },
      async openPath(target) {
        opened.push(target);
        return "";
      },
    },
    path,
    resolveChatFile,
    clipboard: { writeText: (text) => copied.push(text), writeBuffer: (format, buffer) => copied.push({ format, buffer }) },
    fs: fileSystem,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: options.picked || [] }) },
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    getCurrentCwd: () => root,
    fileAccess: createFileAccess({ path }),
    spawn,
    platform: options.platform || process.platform,
    openDefaultPath: options.openDefaultPath,
    mapAgentPath: options.mapAgentPath,
    searchWorkspaceEntries: options.searchWorkspaceEntries,
  });
  return { root, handlers, opened, revealed, copied, spawned, externals };
}

test("shell:openExternal opens web links, including local http dev servers, and nothing else", async (t) => {
  const { handlers, externals } = await setup(t);
  const open = handlers.get("shell:openExternal");
  for (const url of ["https://example.com/", "http://localhost:5173/", "http://0.0.0.0:8000/", "file:///etc/hosts", "vscode://x", "javascript:alert(1)"]) {
    await open(null, url);
  }
  assert.deepEqual(externals, ["https://example.com/", "http://localhost:5173/", "http://localhost:8000/"]);
});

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

test("default application handles files and directories while reveal still uses the file manager", async (t) => {
  const preferred = [];
  const { root, handlers, opened, revealed } = await setup(t, fs, { openDefaultPath: async (target) => { preferred.push(target); return ""; } });
  const file = path.join(root, "hello.txt");
  await fsp.writeFile(file, "hello");
  for (const target of [file, root]) assert.equal((await handlers.get("files:openPath")(null, { path: target })).ok, true);
  assert.deepEqual(preferred, [file, root]);
  assert.deepEqual(opened, []);
  assert.equal(handlers.get("files:revealPath")(null, { path: file }).ok, true);
  assert.deepEqual(revealed, [file]);
});

test("files without an associated application are revealed in the file manager instead", async (t) => {
  const { root, handlers, revealed } = await setup(t, fs, { openDefaultPath: async () => "Failed to open path" });
  const apk = path.join(root, "app-signed.apk");
  await fsp.writeFile(apk, "apk");

  assert.deepEqual(await handlers.get("files:openPath")(null, { path: apk }), {
    ok: true,
    revealed: true,
    resolved: apk,
    isDir: false,
  });
  assert.deepEqual(revealed, [apk]);

  const failedDir = await handlers.get("files:openPath")(null, { path: root });
  assert.equal(failedDir.ok, false, "目录打开失败不退回定位，避免在父目录里打开同一个目录");
  assert.deepEqual(revealed, [apk]);
});

test("Linux file references resolve through the host mapper before opening", async (t) => {
  let target;
  const { root, handlers, opened } = await setup(t, fs, { mapAgentPath: (value) => value === "/home/me/file.txt" ? target : value });
  target = path.join(root, "file.txt");
  await fsp.writeFile(target, "hello");
  assert.equal((await handlers.get("files:openPath")(null, { path: "/home/me/file.txt" })).ok, true);
  assert.deepEqual(opened, [target]);
});

test("file context actions revalidate before reveal and open-with", async (t) => {
  const { root, handlers, revealed, copied, spawned } = await setup(t, fs, { platform: "win32" });
  const target = path.join(root, "report.txt");
  await fsp.writeFile(target, "report");

  assert.deepEqual(await handlers.get("files:revealPath")(null, { path: target }), {
    ok: true,
    resolved: target,
    isDir: false,
  });
  assert.deepEqual(await handlers.get("files:copyPath")(null, { path: target }), {
    ok: true,
    resolved: target,
    isDir: false,
  });
  assert.deepEqual(await handlers.get("files:openWith")({ sender: {} }, { path: target }), {
    ok: true,
    resolved: target,
  });
  assert.deepEqual(revealed, [target]);
  assert.deepEqual(copied, [target]);
  assert.equal(spawned[0].command, "rundll32.exe");
  assert.deepEqual(spawned[0].args, ["shell32.dll,OpenAs_RunDLL", target]);

  await fsp.rm(target);
  const missingReveal = await handlers.get("files:revealPath")(null, { path: target });
  const missingCopy = await handlers.get("files:copyPath")(null, { path: target });
  const missingOpenWith = await handlers.get("files:openWith")({ sender: {} }, { path: target });
  assert.equal(missingReveal.exists, false);
  assert.equal(missingCopy.exists, false);
  assert.equal(missingOpenWith.exists, false);
  assert.deepEqual(revealed, [target]);
  assert.deepEqual(copied, [target]);
  assert.equal(spawned.length, 1);
});

test("files:copyFile writes the file itself in the platform clipboard format", async (t) => {
  const win = await setup(t, fs, { platform: "win32" });
  const target = path.join(win.root, "report.txt");
  await fsp.writeFile(target, "report");

  assert.deepEqual(await win.handlers.get("files:copyFile")(null, { path: target }), {
    ok: true,
    resolved: target,
    isDir: false,
  });
  const hdrop = win.copied[0];
  assert.equal(hdrop.format, "CF_HDROP");
  const pFiles = hdrop.buffer.readUInt32LE(0);
  assert.equal(hdrop.buffer.readUInt32LE(16), 1); // fWide
  const end = pFiles + Buffer.byteLength(target, "utf16le");
  assert.equal(hdrop.buffer.toString("utf16le", pFiles, end), target);
  assert.equal(hdrop.buffer.readUInt16LE(end), 0); // 单项以 NUL 结尾
  assert.equal(hdrop.buffer.readUInt16LE(end + 2), 0); // 列表以双 NUL 结尾

  const mac = await setup(t, fs, { platform: "darwin" });
  // `<` 在 Windows 上是非法文件名字符，这个分支跑在真实磁盘上，名字得随平台变
  const macName = process.platform === "win32" ? "a&b.txt" : "a&b<c.txt";
  const macTarget = path.join(mac.root, macName);
  await fsp.writeFile(macTarget, "report");
  assert.equal((await mac.handlers.get("files:copyFile")(null, { path: macTarget })).ok, true);
  assert.equal(mac.copied[0].format, "NSFilenamesPboardType");
  const escapedName = macName.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  assert.ok(mac.copied[0].buffer.toString("utf8").includes(`${escapedName}</string>`));

  await fsp.rm(target);
  const missing = await win.handlers.get("files:copyFile")(null, { path: target });
  assert.equal(missing.exists, false);
  assert.equal(win.copied.length, 1);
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
  const { handlers } = await setup(t, fileSystem, { picked: ["attachment.txt"] });

  await handlers.get("files:pick")(EVENT);
  assert.deepEqual(await handlers.get("files:readBase64")(EVENT, "attachment.txt"), {
    ok: true,
    data: contents.toString("base64"),
    size: contents.length,
  });
  assert.deepEqual(await handlers.get("files:stat")(EVENT, "attachment.txt"), {
    size: contents.length,
    name: "attachment.txt",
  });
});

test("file attachment handlers reject paths not authorized by a user file action", async (t) => {
  const { handlers } = await setup(t);
  const result = await handlers.get("files:readBase64")(EVENT, __filename);
  assert.equal(result.ok, false);
  assert.match(result.error, /未经用户授权/);
});

test("workspace reference search is scoped to the active project", async (t) => {
  const calls = [];
  const { root, handlers } = await setup(t, fs, {
    searchWorkspaceEntries: async (cwd, query, kind) => {
      calls.push({ cwd, query, kind });
      return [{ kind: "file", target: path.join(cwd, "main.js"), label: "main.js" }];
    },
  });

  const result = await handlers.get("files:searchWorkspace")(null, { cwd: root, query: "main", kind: "file" });
  assert.equal(result.ok, true);
  assert.equal(result.entries[0].label, "main.js");
  assert.deepEqual(calls, [{ cwd: root, query: "main", kind: "file" }]);

  const rejected = await handlers.get("files:searchWorkspace")(null, { cwd: path.dirname(root), query: "secret" });
  assert.equal(rejected.ok, false);
  assert.equal(calls.length, 1);
});
