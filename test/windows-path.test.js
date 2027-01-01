"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ensureWindowsSystemPath, expandWindowsEnvVars, windowsSystemExe } = require("../src/main/windows-path");
const { mergeWindowsPathEntries } = require("../src/main/terminal-manager");

test("ensureWindowsSystemPath expands unexpanded %SystemRoot% entries in-place and appends missing system dirs", () => {
  const env = {
    SYSTEMROOT: "C:\\Windows",
    LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local",
    PATH: "%SystemRoot%\\system32;%SystemRoot%;%LOCALAPPDATA%\\agy\\bin;C:\\Program Files\\Git\\cmd",
  };
  ensureWindowsSystemPath(env, "win32");
  assert.equal(env.Path, undefined);
  assert.deepEqual(env.PATH.split(";"), [
    "C:\\Windows\\system32",
    "C:\\Windows",
    "C:\\Users\\Demo\\AppData\\Local\\agy\\bin",
    "C:\\Program Files\\Git\\cmd",
    "C:\\Windows\\System32\\Wbem",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
    "C:\\Windows\\System32\\OpenSSH",
  ]);
});

test("ensureWindowsSystemPath deduplicates Path/PATH keys, avoids %PATH% self-expansion, and is a no-op outside win32", () => {
  const winEnv = {
    SystemRoot: "D:\\Windows",
    Path: "C:\\Tools\\bin;%PATH%",
    PATH: "D:\\Windows\\System32;C:\\Tools\\bin\\",
  };
  ensureWindowsSystemPath(winEnv, "win32");
  assert.equal(winEnv.PATH, undefined);
  assert.deepEqual(winEnv.Path.split(";"), [
    "C:\\Tools\\bin",
    "%PATH%",
    "D:\\Windows\\System32",
    "D:\\Windows",
    "D:\\Windows\\System32\\Wbem",
    "D:\\Windows\\System32\\WindowsPowerShell\\v1.0",
    "D:\\Windows\\System32\\OpenSSH",
  ]);

  const posixEnv = { PATH: "/usr/bin" };
  ensureWindowsSystemPath(posixEnv, "darwin");
  assert.equal(posixEnv.PATH, "/usr/bin");
});

test("expandWindowsEnvVars, windowsSystemExe, and mergeWindowsPathEntries handle REG_SZ processPath", () => {
  assert.equal(
    expandWindowsEnvVars("%SystemRoot%\\system32;%UNKNOWN_VAR%", {}),
    "C:\\Windows\\system32;%UNKNOWN_VAR%",
  );
  assert.equal(windowsSystemExe("reg.exe", { SystemRoot: "D:\\Win\\" }), "D:\\Win\\System32\\reg.exe");

  const merged = mergeWindowsPathEntries(
    "%SystemRoot%\\system32;C:\\Program Files\\nodejs\\",
    "%SystemRoot%\\System32;C:\\Program Files\\Git\\cmd",
    "%LOCALAPPDATA%\\agy\\bin",
    { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
  );
  assert.equal(
    merged,
    "C:\\Windows\\system32;C:\\Program Files\\nodejs\\;C:\\Program Files\\Git\\cmd;C:\\Users\\Alice\\AppData\\Local\\agy\\bin",
  );
});
