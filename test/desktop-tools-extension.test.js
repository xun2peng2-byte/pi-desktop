"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const {
  mergeDesktopToolNames,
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
