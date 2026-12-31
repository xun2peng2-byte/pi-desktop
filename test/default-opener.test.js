"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  shouldUseSystemDefault,
  parseUwpFriendlyName,
  resolveWindowsDefaultApp,
  resolveSystemDefaultApp,
  createSystemDefaultAppCache,
  describeDefaultOpener,
} = require("../src/main/default-opener");
const { registerProjectOpenerIpc } = require("../src/main/project-openers-ipc");
const { registerFileIpc } = require("../src/main/files-ipc");

function createTempFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-opener-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  return { dir, write };
}

test("shouldUseSystemDefault 将 Office/PDF/媒体/二进制文件交由系统默认，代码与目录允许 IDE 接管", async (t) => {
  const { dir, write } = createTempFixture(t);
  const docx = write("proposal.docx", Buffer.from("PK\x03\x04\x00\x00"));
  const rtf = write("memo.rtf", "{\\rtf1\\ansi hello}");
  const pdf = write("spec.pdf", "%PDF-1.7\n");
  const png = write("shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const zip = write("archive.zip", Buffer.from("PK\x03\x04"));
  const customBin = write("model.weights", Buffer.from([1, 2, 0, 4, 5]));
  const py = write("main.py", "print('hello')\n");
  const md = write("README.md", "# Title\n");
  const html = write("index.html", "<h1>Hi</h1>\n");
  const utf16Text = write("utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]));

  assert.equal(await shouldUseSystemDefault(docx), true);
  assert.equal(await shouldUseSystemDefault(rtf), true);
  assert.equal(await shouldUseSystemDefault(pdf), true);
  assert.equal(await shouldUseSystemDefault(png), true);
  assert.equal(await shouldUseSystemDefault(zip), true);
  assert.equal(await shouldUseSystemDefault(customBin), true);

  assert.equal(await shouldUseSystemDefault(dir), false);
  assert.equal(await shouldUseSystemDefault(py), false);
  assert.equal(await shouldUseSystemDefault(md), false);
  assert.equal(await shouldUseSystemDefault(html), false);
  assert.equal(await shouldUseSystemDefault(utf16Text), false);
});

test("resolveWindowsDefaultApp 解析友好应用名、UWP 包名回退与可执行文件回退", async () => {
  const fakeExec = (file, _args, opts, cb) => {
    const ext = opts.env.PI_DEFAULT_OPENER_EXT;
    if (ext === ".docx") {
      return cb(null, JSON.stringify({
        progId: "WPS.Docx.6",
        name: "WPS Office",
        rawAppName: "",
        command: "C:\\Program Files\\WPS\\wps.exe",
      }));
    }
    if (ext === ".jpg") {
      return cb(null, JSON.stringify({
        progId: "AppX123",
        name: "",
        rawAppName: "@{Microsoft.Windows.Photos_2024.1_x64__8wekyb3d8bbwe?ms-resource://AppName}",
        command: "",
      }));
    }
    if (ext === ".zip") {
      return cb(null, JSON.stringify({
        progId: "Bandizip.zip",
        name: "",
        rawAppName: "",
        command: "C:\\Program Files\\Bandizip\\Bandizip.exe",
      }));
    }
    cb(null, "");
  };

  assert.deepEqual(await resolveWindowsDefaultApp("docx", { execFile: fakeExec }), {
    name: "WPS Office",
    command: "C:\\Program Files\\WPS\\wps.exe",
  });
  assert.deepEqual(await resolveWindowsDefaultApp(".jpg", { execFile: fakeExec }), {
    name: "Windows Photos",
    command: "",
  });
  assert.deepEqual(await resolveWindowsDefaultApp(".zip", { execFile: fakeExec }), {
    name: "Bandizip",
    command: "C:\\Program Files\\Bandizip\\Bandizip.exe",
  });
  assert.deepEqual(await resolveWindowsDefaultApp(".unknown", { execFile: fakeExec }), {
    name: "",
    command: "",
  });
  assert.equal(parseUwpFriendlyName("@{Microsoft.WindowsNotepad_11.0_x64__8wekyb3d8bbwe?ms-resource://App}"), "WindowsNotepad");
});

test("resolveSystemDefaultApp 支持缓存、目录名称及 macOS/Linux 解析", async (t) => {
  const { dir, write } = createTempFixture(t);
  const docx = write("a.docx", "PK\x00");
  const docx2 = write("b.docx", "PK\x00");

  let calls = 0;
  const winExec = (_file, _args, _opts, cb) => {
    calls += 1;
    cb(null, JSON.stringify({ name: "WPS Office", command: "C:\\WPS\\wps.exe" }));
  };
  const cache = createSystemDefaultAppCache(60_000);
  const first = await resolveSystemDefaultApp(docx, { platform: "win32", execFile: winExec, cache });
  const second = await resolveSystemDefaultApp(docx2, { platform: "win32", execFile: winExec, cache });
  assert.equal(first.name, "WPS Office");
  assert.equal(second.name, "WPS Office");
  assert.equal(calls, 1, "同扩展名命中缓存只查一次");

  assert.equal((await resolveSystemDefaultApp(dir, { platform: "win32", execFile: winExec })).name, "文件资源管理器");
  assert.equal((await resolveSystemDefaultApp(dir, { platform: "darwin", execFile: winExec })).name, "访达");
  assert.equal((await resolveSystemDefaultApp(dir, { platform: "linux", execFile: winExec })).name, "文件管理器");

  const macExec = (_file, _args, _opts, cb) => cb(null, "WPS Office.app\n");
  assert.deepEqual(
    await resolveSystemDefaultApp(docx, { platform: "darwin", execFile: macExec }),
    { name: "WPS Office", command: "WPS Office.app" },
  );

  const desktopDir = path.join(dir, ".local/share/applications");
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(path.join(desktopDir, "wps-office-wps.desktop"), "[Desktop Entry]\nName=WPS Writer\n");
  const linuxExec = (_file, args, _opts, cb) => {
    if (args[1] === "filetype") return cb(null, "application/vnd.openxmlformats-officedocument.wordprocessingml.document\n");
    if (args[1] === "default") return cb(null, "wps-office-wps.desktop\n");
    cb(null, "");
  };
  assert.deepEqual(
    await resolveSystemDefaultApp(docx, { platform: "linux", execFile: linuxExec, env: { HOME: dir } }),
    { name: "WPS Writer", command: "wps-office-wps.desktop" },
  );
});

test("describeDefaultOpener：配置 PyCharm 时 docx 仍跟随系统 WPS，py/目录走 PyCharm", async (t) => {
  const { dir, write } = createTempFixture(t);
  const docx = write("plan.docx", Buffer.from("PK\x03\x04\x00"));
  const py = write("app.py", "print(42)\n");
  const fakeIdeBin = write("pycharm64.exe", "stub");
  const fakeCustomBin = write("my-editor.exe", "stub");

  const fakeWinExec = (_file, _args, opts, cb) => {
    if (opts.env.PI_DEFAULT_OPENER_EXT === ".docx") {
      return cb(null, JSON.stringify({ name: "WPS Office", command: "C:\\WPS\\wps.exe" }));
    }
    cb(null, "");
  };
  const detectProjectOpeners = async () => [{ id: "pycharm", label: "PyCharm", group: "ide", bin: fakeIdeBin }];

  const docxWithPycharm = await describeDefaultOpener(docx, {
    settings: { defaultFileOpener: "pycharm", customFileOpener: "" },
    detectProjectOpeners,
    platform: "win32",
    execFile: fakeWinExec,
  });
  assert.equal(docxWithPycharm.mode, "system");
  assert.equal(docxWithPycharm.source, "system");
  assert.equal(docxWithPycharm.forcedSystem, true);
  assert.equal(docxWithPycharm.appName, "WPS Office");

  const pyWithPycharm = await describeDefaultOpener(py, {
    settings: { defaultFileOpener: "pycharm", customFileOpener: "" },
    detectProjectOpeners,
    platform: "win32",
    execFile: fakeWinExec,
  });
  assert.equal(pyWithPycharm.mode, "ide");
  assert.equal(pyWithPycharm.source, "settings");
  assert.equal(pyWithPycharm.forcedSystem, false);
  assert.equal(pyWithPycharm.appName, "PyCharm");
  assert.equal(pyWithPycharm.command, fakeIdeBin);

  const dirWithPycharm = await describeDefaultOpener(dir, {
    settings: { defaultFileOpener: "pycharm", customFileOpener: "" },
    detectProjectOpeners,
    platform: "win32",
    execFile: fakeWinExec,
  });
  assert.equal(dirWithPycharm.mode, "ide");
  assert.equal(dirWithPycharm.appName, "PyCharm");

  const docxWithCustom = await describeDefaultOpener(docx, {
    settings: { defaultFileOpener: "custom", customFileOpener: fakeCustomBin },
    detectProjectOpeners,
    platform: "win32",
    execFile: fakeWinExec,
  });
  assert.equal(docxWithCustom.mode, "system");
  assert.equal(docxWithCustom.forcedSystem, true);
  assert.equal(docxWithCustom.appName, "WPS Office");

  const pyWithCustom = await describeDefaultOpener(py, {
    settings: { defaultFileOpener: "custom", customFileOpener: fakeCustomBin },
    detectProjectOpeners,
    platform: "win32",
    execFile: fakeWinExec,
  });
  assert.equal(pyWithCustom.mode, "custom");
  assert.equal(pyWithCustom.source, "settings");
  assert.equal(pyWithCustom.appName, "my-editor");
});

test("IPC 集成：files:openPath 与 files:defaultOpener 对 docx 走 shell.openPath，对 py 走 PyCharm", async (t) => {
  const { dir, write } = createTempFixture(t);
  const docx = write("doc.docx", Buffer.from("PK\x03\x04\x00"));
  const py = write("tool.py", "x = 1\n");
  const fakePycharm = write("pycharm64.exe", "stub");

  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const shellCalls = [];
  const ideCalls = [];
  const shell = {
    openPath: async (target) => {
      shellCalls.push(target);
      return "";
    },
    showItemInFolder: () => {},
    openExternal: () => {},
  };
  const fakeExecFile = (file, args, opts, cb) => {
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    if ((file === "where" || file === "where.exe") && args && args[0] === "pycharm64") {
      return cb(null, `${fakePycharm}\r\n`);
    }
    if (opts && opts.env && opts.env.PI_DEFAULT_OPENER_EXT === ".docx") {
      return cb(null, JSON.stringify({ name: "WPS Office", command: "C:\\WPS\\wps.exe" }));
    }
    cb(null, "");
  };

  const origPathEnv = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${origPathEnv || ""}`;
  t.after(() => { process.env.PATH = origPathEnv; });

  const projectOpeners = registerProjectOpenerIpc({
    ipcMain,
    app: { getPath: () => dir },
    fs,
    path,
    execFile: fakeExecFile,
    spawn: () => {},
    dialog: {},
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    platform: "win32",
    selectProjectOpenerCommand: (list) => list[0] || null,
    launchProjectOpener: async (cmd, target) => { ideCalls.push({ cmd, target }); },
    getGeneralSettings: () => ({ defaultFileOpener: "pycharm", customFileOpener: "" }),
    shell,
  });

  registerFileIpc({
    ipcMain,
    shell,
    path,
    fs,
    clipboard: { writeText: () => {} },
    dialog: {},
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    getCurrentCwd: () => dir,
    platform: "win32",
    resolveChatFile: async (p) => ({ exists: fs.existsSync(p), resolved: path.resolve(p), isDir: fs.statSync(p).isDirectory() }),
    openDefaultPath: (target) => projectOpeners.openDefaultPath(target),
    getDefaultOpenerInfo: (target) => projectOpeners.getDefaultOpenerInfo(target),
  });

  const openPath = handlers.get("files:openPath");
  const defaultOpener = handlers.get("files:defaultOpener");

  const docxMeta = await defaultOpener({}, { path: docx });
  assert.equal(docxMeta.ok, true);
  assert.equal(docxMeta.mode, "system");
  assert.equal(docxMeta.appName, "WPS Office");
  assert.equal(docxMeta.forcedSystem, true);

  const docxOpen = await openPath({}, { path: docx });
  assert.equal(docxOpen.ok, true);
  assert.deepEqual(shellCalls, [docx]);
  assert.equal(ideCalls.length, 0, "docx 不应唤起 PyCharm");

  const pyMeta = await defaultOpener({}, { path: py });
  assert.equal(pyMeta.ok, true);
  assert.equal(pyMeta.mode, "ide");
  assert.equal(pyMeta.appName, "PyCharm");
  assert.equal(pyMeta.source, "settings");
  assert.equal(pyMeta.forcedSystem, false);

  const pyOpen = await openPath({}, { path: py });
  assert.equal(pyOpen.ok, true);
  assert.equal(ideCalls.length, 1);
  assert.equal(ideCalls[0].target, py);
  assert.equal(path.basename(ideCalls[0].cmd).toLowerCase(), path.basename(fakePycharm).toLowerCase());
});
