"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const {
  mergeDesktopToolNames,
  resolveBashPath,
  resolveGitBashPath,
  resolveShellCommandPrefix,
} = require("../src/main/extensions/desktop-tools-core");

function windowsExists(paths) {
  const normalized = new Set(paths.map((value) => path.win32.normalize(value).toLowerCase()));
  return (value) => normalized.has(path.win32.normalize(value).toLowerCase());
}

test("Git Bash resolver prefers a verified Git for Windows installation", () => {
  let commandCalls = 0;
  const bashPath = resolveGitBashPath({
    platform: "win32",
    env: { ProgramFiles: "D:\\Apps" },
    existsSync: windowsExists([
      "D:\\Apps\\Git\\bin\\bash.exe",
      "D:\\Apps\\Git\\git-bash.exe",
    ]),
    spawnSync() {
      commandCalls += 1;
      return { status: 1, stdout: "" };
    },
  });

  assert.equal(bashPath, "D:\\Apps\\Git\\bin\\bash.exe");
  assert.equal(commandCalls, 0);
});

test("Git Bash resolver supports per-user and portable Git installations", () => {
  const perUser = resolveGitBashPath({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
    existsSync: windowsExists([
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\usr\\bin\\bash.exe",
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\git-bash.exe",
    ]),
    spawnSync: () => ({ status: 1, stdout: "" }),
  });
  assert.equal(perUser, "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\usr\\bin\\bash.exe");

  const portable = resolveGitBashPath({
    platform: "win32",
    env: {},
    existsSync: windowsExists([
      "E:\\PortableGit\\bin\\bash.exe",
      "E:\\PortableGit\\git-bash.exe",
    ]),
    spawnSync(command) {
      if (command === "git.exe") {
        return { status: 0, stdout: "E:/PortableGit/mingw64/libexec/git-core\n" };
      }
      return { status: 1, stdout: "" };
    },
  });
  assert.equal(portable, "E:\\PortableGit\\bin\\bash.exe");
});

test("Git Bash resolver never accepts a generic PATH bash", () => {
  const bashPath = resolveGitBashPath({
    platform: "win32",
    env: {},
    existsSync: windowsExists(["E:\\msys64\\usr\\bin\\bash.exe"]),
    spawnSync(command) {
      if (command === "git.exe") {
        return { status: 0, stdout: "E:/msys64/mingw64/libexec/git-core\n" };
      }
      return { status: 0, stdout: "E:\\msys64\\mingw64\\bin\\git.exe\n" };
    },
  });
  assert.equal(bashPath, null);
  assert.equal(resolveGitBashPath({ platform: "linux" }), null);
});

test("desktop tool merge enables grep/find/ls without removing extension tools", () => {
  const active = ["read", "bash", "edit", "write", "todo_batch", "user_tool"];
  const available = [...active, "grep", "find", "ls"];
  assert.deepEqual(mergeDesktopToolNames(active, available), [
    "read", "bash", "edit", "write", "todo_batch", "user_tool", "grep", "find", "ls",
  ]);
  assert.deepEqual(mergeDesktopToolNames(active, available, { disableBash: true }), [
    "read", "edit", "write", "todo_batch", "user_tool", "grep", "find", "ls",
  ]);
});

test("shell command prefix keeps Pi global/project setting precedence", () => {
  const cwd = path.join("C:", "workspace");
  const agentDir = path.join("C:", "agent");
  const files = new Map([
    [path.join(agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "global-prefix" })],
    [path.join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "project-prefix" })],
  ]);
  const readFileSync = (filePath) => {
    if (!files.has(filePath)) throw new Error("missing");
    return files.get(filePath);
  };

  assert.equal(resolveShellCommandPrefix(cwd, {
    agentDir,
    configDirName: ".pi",
    projectTrusted: true,
    readFileSync,
  }), "project-prefix");
  assert.equal(resolveShellCommandPrefix(cwd, {
    agentDir,
    configDirName: ".pi",
    projectTrusted: false,
    readFileSync,
  }), "global-prefix");
});

test("desktop tools extension loads through Pi", async () => {
  const root = path.join(__dirname, "..");
  const extensionPath = path.join(root, "src", "main", "extensions", "desktop-tools.ts");
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([extensionPath], root);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.ok(loaded.extensions[0].handlers.get("session_start")?.length > 0);
  assert.ok(loaded.extensions[0].handlers.get("user_bash")?.length > 0);
});

test("resolveBashPath 优先使用内置运行时且不探测系统 Git", () => {
  const bundled = "C:\\Apps\\pi-desktop\\runtime\\bash\\win32-x64\\usr\\bin\\bash.exe";
  let spawnCalls = 0;
  const result = resolveBashPath({
    platform: "win32",
    env: { PI_DESKTOP_BASH_PATH: bundled, ProgramFiles: "D:\\Git" },
    existsSync: windowsExists([bundled, "D:\\Git\\bin\\bash.exe", "D:\\Git\\git-bash.exe"]),
    spawnSync() {
      spawnCalls += 1;
      return { status: 1, stdout: "" };
    },
  });
  assert.equal(result, bundled);
  assert.equal(spawnCalls, 0);
});

test("resolveBashPath 在内置路径缺失时回退到系统 Git Bash", () => {
  const result = resolveBashPath({
    platform: "win32",
    env: { PI_DESKTOP_BASH_PATH: "C:\\missing\\bash.exe", ProgramFiles: "D:\\Apps" },
    existsSync: windowsExists(["D:\\Apps\\Git\\bin\\bash.exe", "D:\\Apps\\Git\\git-bash.exe"]),
    spawnSync: () => ({ status: 1, stdout: "" }),
  });
  assert.equal(result, "D:\\Apps\\Git\\bin\\bash.exe");
});

test("resolveBashPath 在没有内置也没有系统 Git 时返回 null", () => {
  const result = resolveBashPath({
    platform: "win32",
    env: {},
    existsSync: () => false,
    spawnSync: () => ({ status: 1, stdout: "" }),
  });
  assert.equal(result, null);
});
