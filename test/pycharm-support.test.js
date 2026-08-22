"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const zlib = require("node:zlib");

const {
  findPycharmPluginArtifact,
  installPycharmPlugin,
  normalizePycharmExecutable,
  parsePycharmProcessPids,
  parseRegistryInstallLocations,
  pycharmSearchRoots,
  restartPycharmPlugin,
} = require("../src/main/pycharm-support");

function zipFile(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, contents, method] of entries) {
    const filename = Buffer.from(name);
    const raw = Buffer.from(contents);
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(filename.length, 26);
    locals.push(Buffer.concat([local, filename, data]));
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, filename]));
    offset += locals.at(-1).length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

test("PyCharm discovery includes platform roots and registry output is parsed", () => {
  assert.ok(pycharmSearchRoots({ platform: "darwin", env: {}, home: "/Users/test" }).includes("/Applications"));
  assert.ok(pycharmSearchRoots({ platform: "linux", env: {}, home: "/home/test" }).includes("/opt"));
  assert.deepEqual(parseRegistryInstallLocations("InstallLocation    REG_SZ    C:\\Program Files\\JetBrains\\PyCharm 2025.3\n"), [
    "C:\\Program Files\\JetBrains\\PyCharm 2025.3",
  ]);
  assert.deepEqual(parseRegistryInstallLocations("(localized-default)    REG_SZ    D:\\PyCharm 2026.2.1\n"), [
    "D:\\PyCharm 2026.2.1",
  ]);
});

test("PyCharm plugin installation extracts and validates the plugin directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
    ["lib/review.jar", "compiled", 8],
  ]));

  const result = installPycharmPlugin({ artifact, configRoots: [config], fs, path });
  const destination = path.join(config, "plugins", "pi-desktop-review");
  assert.deepEqual(result.installed, [destination]);
  assert.equal(fs.existsSync(path.join(destination, "META-INF", "plugin.xml")), true);
  assert.equal(fs.readFileSync(path.join(destination, "lib", "review.jar"), "utf8"), "compiled");
  assert.equal(fs.existsSync(path.join(config, "plugins", "pi-desktop-review.zip")), false);
});

test("PyCharm plugin installation replaces an existing plugin directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-replace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  const destination = path.join(config, "plugins", "pi-desktop-review");
  fs.mkdirSync(path.join(destination, "META-INF"), { recursive: true });
  fs.writeFileSync(path.join(destination, "META-INF", "plugin.xml"), "old");
  fs.writeFileSync(path.join(destination, "stale.txt"), "old");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
    ["new.txt", "new", 0],
  ]));

  const result = installPycharmPlugin({ artifact, configRoots: [config], fs, path });
  assert.deepEqual(result.installed, [destination]);
  assert.equal(fs.readFileSync(path.join(destination, "new.txt"), "utf8"), "new");
  assert.equal(fs.existsSync(path.join(destination, "stale.txt")), false);
  assert.equal(fs.readdirSync(path.join(config, "plugins")).some((name) => name.includes(".backup-")), false);
});

test("PyCharm plugin installation restores the old directory when replacement is locked", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  const destination = path.join(config, "plugins", "pi-desktop-review");
  fs.mkdirSync(path.join(destination, "META-INF"), { recursive: true });
  fs.writeFileSync(path.join(destination, "META-INF", "plugin.xml"), "old");
  fs.writeFileSync(path.join(destination, "old.txt"), "old");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
  ]));
  const lockedFs = {
    ...fs,
    renameSync(source, target) {
      if (source.includes(".pi-desktop-review-") && target === destination) {
        const error = new Error("locked");
        error.code = "EPERM";
        throw error;
      }
      return fs.renameSync(source, target);
    },
  };

  assert.throws(
    () => installPycharmPlugin({ artifact, configRoots: [config], fs: lockedFs, path }),
    /关闭 PyCharm 后重试.*EPERM/,
  );
  assert.equal(fs.readFileSync(path.join(destination, "old.txt"), "utf8"), "old");
  assert.equal(fs.existsSync(path.join(destination, "META-INF", "plugin.xml")), true);
  assert.equal(fs.readdirSync(path.join(config, "plugins")).some((name) => name.includes(".backup-")), false);
});

test("PyCharm plugin installation rolls back earlier configs when a later config fails", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-multi-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const configs = [path.join(root, "PyCharm2025.3"), path.join(root, "PyCharm2026.1")];
  const destinations = configs.map((config) => path.join(config, "plugins", "pi-desktop-review"));
  for (const destination of destinations) {
    fs.mkdirSync(path.join(destination, "META-INF"), { recursive: true });
    fs.writeFileSync(path.join(destination, "META-INF", "plugin.xml"), "old");
    fs.writeFileSync(path.join(destination, "old.txt"), "old");
  }
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
    ["new.txt", "new", 0],
  ]));
  const lockedFs = {
    ...fs,
    renameSync(source, target) {
      if (source.includes(".pi-desktop-review-") && target === destinations[1]) {
        const error = new Error("locked");
        error.code = "EPERM";
        throw error;
      }
      return fs.renameSync(source, target);
    },
  };

  assert.throws(
    () => installPycharmPlugin({ artifact, configRoots: configs, fs: lockedFs, path }),
    /关闭 PyCharm 后重试.*EPERM/,
  );
  for (const destination of destinations) {
    assert.equal(fs.readFileSync(path.join(destination, "old.txt"), "utf8"), "old");
    assert.equal(fs.existsSync(path.join(destination, "new.txt")), false);
    assert.equal(fs.readdirSync(path.dirname(destination)).some((name) => name.includes(".backup-")), false);
  }
});

test("PyCharm plugin installation rejects a plugin.xml directory entry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-directory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  fs.writeFileSync(artifact, zipFile([["META-INF/plugin.xml/", "", 0]]));

  assert.throws(
    () => installPycharmPlugin({ artifact, configRoots: [path.join(root, "PyCharm2025.3")], fs, path }),
    /PyCharm 插件 ZIP 缺少 META-INF\/plugin\.xml/,
  );
});

test("PyCharm plugin installation accepts plugin.xml inside the main plugin JAR", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-plugin-jar-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  const secondConfig = path.join(root, "PyCharm2026.1");
  const pluginJar = zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 8],
  ]);
  fs.writeFileSync(artifact, zipFile([
    ["pi-pycharm-plugin/lib/pi-pycharm-plugin.jar", pluginJar, 8],
  ]));

  const result = installPycharmPlugin({ artifact, configRoots: [config, secondConfig], fs, path });
  const destinations = [config, secondConfig].map((rootPath) => path.join(rootPath, "plugins", "pi-desktop-review"));
  assert.deepEqual(result.installed, destinations);
  for (const destination of destinations) {
    assert.equal(fs.existsSync(path.join(destination, "lib", "pi-pycharm-plugin.jar")), true);
  }
});

test("PyCharm artifact discovery skips invalid newer distribution ZIPs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-artifacts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const distributions = path.join(root, "pycharm-plugin", "build", "distributions");
  fs.mkdirSync(distributions, { recursive: true });
  fs.mkdirSync(path.join(root, "pycharm-plugin"), { recursive: true });
  fs.writeFileSync(path.join(root, "pycharm-plugin", "pi-desktop-review.zip"), zipFile([["README.txt", "stale plugin", 0]]));
  fs.writeFileSync(path.join(distributions, "z-newer-unrelated.zip"), zipFile([["README.txt", "not a plugin", 0]]));
  const pluginJar = zipFile([["META-INF/plugin.xml", "<idea-plugin />", 8]]);
  fs.writeFileSync(
    path.join(distributions, "a-valid-plugin.zip"),
    zipFile([["pi-pycharm-plugin/lib/review.jar", pluginJar, 8]]),
  );

  assert.equal(
    findPycharmPluginArtifact({ appRoot: root, env: {}, fs, path }),
    path.join(distributions, "a-valid-plugin.zip"),
  );
});

test("PyCharm process output is filtered to the selected installation", () => {
  const command = "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe";
  const stdout = JSON.stringify([
    { ProcessId: 4242, ExecutablePath: command, CommandLine: command },
    { ProcessId: 8484, ExecutablePath: "C:\\Other\\PyCharm\\bin\\pycharm64.exe", CommandLine: "" },
    { ProcessId: 1, ExecutablePath: "C:\\Windows\\explorer.exe", CommandLine: "" },
  ]);
  assert.deepEqual(parsePycharmProcessPids(stdout, { command, path }), [4242]);
  assert.deepEqual(parsePycharmProcessPids("", { command, path }), []);
});

function fakeProcessRunner({ runningPids, onKill }) {
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "powershell.exe") {
      const rows = runningPids.value.map((pid) => ({
        ProcessId: pid,
        ExecutablePath: "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe",
        CommandLine: "",
      }));
      return { stdout: JSON.stringify(rows) };
    }
    if (file === "taskkill") {
      const pid = Number(args.at(-1));
      if (onKill) onKill(pid, args.includes("/F"));
      return { stdout: "" };
    }
    return { stdout: "" };
  };
  return { calls, execFile };
}

function fakeSpawn(launched) {
  return (command) => {
    if (launched) launched.push(command);
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
}

test("PyCharm restart closes a running instance, replaces the plugin and relaunches", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  const destination = path.join(config, "plugins", "pi-desktop-review");
  fs.mkdirSync(path.join(destination, "META-INF"), { recursive: true });
  fs.writeFileSync(path.join(destination, "META-INF", "plugin.xml"), "old");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
    ["new.txt", "new", 0],
  ]));

  const runningPids = { value: [4242] };
  const runner = fakeProcessRunner({
    runningPids,
    onKill: (pid) => {
      runningPids.value = runningPids.value.filter((candidate) => candidate !== pid);
    },
  });
  const launched = [];
  const result = await restartPycharmPlugin({
    artifact,
    configRoots: [config],
    command: "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe",
    platform: "win32",
    fs,
    path,
    execFile: runner.execFile,
    spawn: fakeSpawn(launched),
    settleMs: 0,
  });

  assert.equal(result.restarted, true);
  assert.deepEqual(result.installed, [destination]);
  assert.equal(fs.readFileSync(path.join(destination, "new.txt"), "utf8"), "new");
  assert.deepEqual(launched, ["C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe"]);
  assert.ok(runner.calls.some(([file, , pid]) => file === "taskkill" && pid === "4242"));
});

test("PyCharm restart relaunches the stopped instance when installation fails", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-restart-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  const destination = path.join(config, "plugins", "pi-desktop-review");
  fs.mkdirSync(path.join(destination, "META-INF"), { recursive: true });
  fs.writeFileSync(path.join(destination, "old.txt"), "old");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
  ]));
  const lockedFs = {
    ...fs,
    renameSync(source, target) {
      if (source.includes(".pi-desktop-review-") && target === destination) {
        const error = new Error("locked");
        error.code = "EPERM";
        throw error;
      }
      return fs.renameSync(source, target);
    },
  };
  const runningPids = { value: [4242] };
  const runner = fakeProcessRunner({
    runningPids,
    onKill: (pid) => {
      runningPids.value = runningPids.value.filter((candidate) => candidate !== pid);
    },
  });
  const launched = [];
  await assert.rejects(
    restartPycharmPlugin({
      artifact,
      configRoots: [config],
      command: "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe",
      platform: "win32",
      fs: lockedFs,
      path,
      execFile: runner.execFile,
      spawn: fakeSpawn(launched),
      settleMs: 0,
    }),
    /关闭 PyCharm 后重试.*EPERM/,
  );
  assert.deepEqual(launched, ["C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe"]);
  assert.equal(fs.readFileSync(path.join(destination, "old.txt"), "utf8"), "old");
});

test("PyCharm restart skips stopping and launching when PyCharm is not running", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-restart-idle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
  ]));

  const runner = fakeProcessRunner({ runningPids: { value: [] } });
  const launched = [];
  const result = await restartPycharmPlugin({
    artifact,
    configRoots: [config],
    command: "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe",
    platform: "win32",
    fs,
    path,
    execFile: runner.execFile,
    spawn: fakeSpawn(launched),
    settleMs: 0,
  });

  assert.equal(result.restarted, false);
  assert.equal(launched.length, 0);
  assert.ok(!runner.calls.some(([file]) => file === "taskkill"));
  assert.equal(fs.existsSync(path.join(config, "plugins", "pi-desktop-review", "META-INF", "plugin.xml")), true);
});

test("PyCharm restart falls back to a force kill when graceful close stalls", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-restart-force-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifact = path.join(root, "plugin.zip");
  const config = path.join(root, "PyCharm2025.3");
  fs.writeFileSync(artifact, zipFile([
    ["META-INF/plugin.xml", "<idea-plugin><id>com.pi.desktop.review</id></idea-plugin>", 0],
  ]));

  const runningPids = { value: [4242] };
  const runner = fakeProcessRunner({
    runningPids,
    onKill: (pid, force) => {
      if (force) runningPids.value = runningPids.value.filter((candidate) => candidate !== pid);
    },
  });

  const result = await restartPycharmPlugin({
    artifact,
    configRoots: [config],
    command: "C:\\Program Files\\JetBrains\\PyCharm\\bin\\pycharm64.exe",
    platform: "win32",
    fs,
    path,
    execFile: runner.execFile,
    spawn: fakeSpawn(),
    settleMs: 0,
  });

  assert.equal(result.restarted, true);
  assert.ok(runner.calls.some((call) => call[0] === "taskkill" && call.includes("/F")));
}, { timeout: 30 * 1000 });

test("PyCharm executable normalization accepts a macOS application bundle", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-app-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "PyCharm.app");
  const executable = path.join(app, "Contents", "MacOS", "pycharm");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "launcher");
  assert.equal(normalizePycharmExecutable(app, { platform: "darwin", fs, path }), executable);
});

test("PyCharm discovery scans a macOS Applications root", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-discovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, "PyCharm.app", "Contents", "MacOS", "pycharm");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "launcher");
  const { findPycharmExecutables } = require("../src/main/pycharm-support");
  assert.deepEqual(findPycharmExecutables({ platform: "darwin", fs, path, env: {}, searchRoots: [root] }), [executable]);
});
