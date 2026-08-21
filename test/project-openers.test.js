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

test("PyCharm placeholder does not poison opener cache before manual selection", async (t) => {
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
    appRoot: root,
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
});

test("Windows opener selection prefers native executables across command aliases", () => {
  assert.equal(
    selectProjectOpenerCommand(
      [
        "E:\\PyCharm 2026.1.4\\bin\\pycharm.bat",
        "E:\\PyCharm 2026.1.4\\bin\\pycharm64.exe",
      ],
      "win32"
    ),
    "E:\\PyCharm 2026.1.4\\bin\\pycharm64.exe"
  );
});

test("Windows opener selection skips extensionless Unix shims and keeps cmd fallback", () => {
  assert.equal(
    selectProjectOpenerCommand(
      ["D:\\Cursor\\resources\\app\\bin\\cursor", "D:\\Cursor\\resources\\app\\bin\\cursor.cmd"],
      "win32"
    ),
    "D:\\Cursor\\resources\\app\\bin\\cursor.cmd"
  );
  assert.equal(selectProjectOpenerCommand(["D:\\Cursor\\resources\\app\\bin\\cursor"], "win32"), null);
});

test("non-Windows opener selection preserves the first PATH match", () => {
  assert.equal(selectProjectOpenerCommand(["/usr/local/bin/code", "/usr/bin/code"], "linux"), "/usr/local/bin/code");
});

test("Windows command scripts are routed through cmd.exe with values outside command text", () => {
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe", KEEP: "yes" };
  const spec = createProjectOpenerSpawnSpec(
    "E:\\IDE & Tools\\open.cmd",
    "E:\\Projects\\name %TEMP% & demo",
    { platform: "win32", env }
  );

  assert.equal(spec.command, env.ComSpec);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    spec.args[3],
    '""%PI_DESKTOP_PROJECT_OPENER_BIN%" "%PI_DESKTOP_PROJECT_OPENER_TARGET%""'
  );
  assert.equal(spec.options.windowsVerbatimArguments, true);
  assert.equal(spec.options.env.PI_DESKTOP_PROJECT_OPENER_BIN, "E:\\IDE & Tools\\open.cmd");
  assert.equal(spec.options.env.PI_DESKTOP_PROJECT_OPENER_TARGET, "E:\\Projects\\name %TEMP% & demo");
  assert.equal(spec.options.env.KEEP, "yes");
});

test("native Windows executables still launch directly", () => {
  const spec = createProjectOpenerSpawnSpec("E:\\IDE\\idea64.exe", "E:\\Projects\\demo", {
    platform: "win32",
    env: {},
  });
  assert.equal(spec.command, "E:\\IDE\\idea64.exe");
  assert.deepEqual(spec.args, ["E:\\Projects\\demo"]);
  assert.equal(spec.options.windowsVerbatimArguments, undefined);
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
    { code: "EINVAL" }
  );
});

test(
  "Windows script launcher preserves spaces and cmd metacharacters in paths",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi opener & "));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));

    const script = path.join(temp, "capture.cmd");
    const result = path.join(temp, "result.txt");
    const target = path.join(temp, "project %literal% & caret^ bang! (demo)");
    fs.mkdirSync(target);
    fs.writeFileSync(
      script,
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n>"%~dp0result.txt" <nul set /p "=%~1"\r\n',
      "utf8"
    );

    await launchProjectOpener(script, target, { platform: "win32" });
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(result) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.equal(fs.readFileSync(result, "utf8"), target);
  }
);
