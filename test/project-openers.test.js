"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { registerProjectOpenerIpc } = require("../src/main/project-openers-ipc");
const {
  createProjectOpenerSpawnSpec,
  launchProjectOpener,
  selectProjectOpenerCommand,
} = require("../src/main/project-openers");

test("PyCharm opener remains a generic project launcher", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-opener-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const pycharm = path.join(root, "pycharm");
  fs.mkdirSync(project);
  fs.writeFileSync(pycharm, "launcher");
  const handlers = new Map();
  let chooserCalls = 0;
  let launchCalls = 0;
  registerProjectOpenerIpc({
    ipcMain: { handle(channel, handler) { handlers.set(channel, handler); } },
    app: { getPath() { return root; } },
    fs,
    path,
    dialog: {
      showOpenDialog: async () => {
        chooserCalls++;
        return { canceled: false, filePaths: [pycharm] };
      },
    },
    BrowserWindow: null,
    getWindow: () => null,
    platform: "test",
    execFile(_command, _args, _options, callback) { callback(new Error("not found"), ""); },
    spawn: () => ({ unref() {} }),
    selectProjectOpenerCommand: (commands) => commands[0] || null,
    launchProjectOpener: async () => { launchCalls++; },
  });

  const visible = await handlers.get("projects:listOpeners")({}, {});
  assert.equal(visible.some((item) => item.id === "pycharm"), true);
  const opened = await handlers.get("projects:openPycharm")({ sender: {} }, project);
  assert.deepEqual(opened, { ok: true });
  assert.equal(chooserCalls, 1);
  assert.equal(launchCalls, 1);
  assert.equal(handlers.has("pycharm:buildPlugin"), false);
  assert.equal(handlers.has("pycharm:installPlugin"), false);
});
test("Windows opener selection prefers native executables across command aliases", () => {
  assert.equal(
    selectProjectOpenerCommand(
      ["E:\\PyCharm 2026.1.4\\bin\\pycharm.bat", "E:\\PyCharm 2026.1.4\\bin\\pycharm64.exe"],
      "win32",
    ),
    "E:\\PyCharm 2026.1.4\\bin\\pycharm64.exe",
  );
});

test("isolated Windows profile without appData still opens general settings", async () => {
  const openers = registerProjectOpenerIpc({
    ipcMain: { handle() {} }, fs, path, platform: "win32",
    app: { getPath() { throw new Error("Failed to get 'appData' path"); } },
    execFile(_name, _args, _options, done) { done(new Error("not installed"), ""); },
    selectProjectOpenerCommand: (items) => items[0] || null,
  });
  assert.deepEqual(await openers.listDefaultOpeners(), []);
});

test("default opener reads saved preferences on each open and supports custom applications", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-opener-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const editor = path.join(root, "editor.exe");
  fs.writeFileSync(editor, "stub");
  let settings = { defaultFileOpener: "system" };
  const calls = [];
  const openers = registerProjectOpenerIpc({
    ipcMain: { handle() {} }, fs, path, app: { getPath: () => root }, platform: "test",
    execFile(_file, args, _opts, done) { done(null, args[0] === "code" ? editor : ""); },
    selectProjectOpenerCommand: (items) => items[0] || null,
    getGeneralSettings: () => settings,
    shell: { openPath: async (target) => { calls.push(["system", target]); return ""; } },
    launchProjectOpener: async (command, target) => calls.push([command, target]),
  });
  await openers.openDefaultPath(root);
  settings = { defaultFileOpener: "vscode" };
  await openers.openDefaultPath(root);
  settings = { defaultFileOpener: "custom", customFileOpener: editor };
  await openers.openDefaultPath(root);
  assert.deepEqual(calls, [["system", root], [editor, root], [editor, root]]);
  fs.unlinkSync(editor);
  await assert.rejects(openers.openDefaultPath(root), /默认打开应用不可用/);
});
test("Windows command scripts are routed through cmd.exe with values outside command text", () => {
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe", KEEP: "yes" };
  const spec = createProjectOpenerSpawnSpec(
    "E:\\IDE & Tools\\open.cmd",
    "E:\\Projects\\name %TEMP% & demo",
    { platform: "win32", env },
  );

  assert.equal(spec.command, env.ComSpec);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(spec.options.windowsVerbatimArguments, true);
  assert.equal(spec.options.env.PI_DESKTOP_PROJECT_OPENER_BIN, "E:\\IDE & Tools\\open.cmd");
  assert.equal(spec.options.env.PI_DESKTOP_PROJECT_OPENER_TARGET, "E:\\Projects\\name %TEMP% & demo");
  assert.equal(spec.options.env.KEEP, "yes");
});

test("launcher reports synchronous spawn failures", async () => {
  await assert.rejects(
    launchProjectOpener("missing", "/project", {
      platform: "linux",
      spawnImpl() {
        const err = new Error("spawn EINVAL");
        err.code = "EINVAL";
        throw err;
      },
    }),
    { code: "EINVAL" },
  );
});
