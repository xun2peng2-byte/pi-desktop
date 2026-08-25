"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const tool = require("../tools/pycharm-plugin");

test("PyCharm tool exposes one-command package and import options", () => {
  assert.deepEqual(tool.parseArgs(["package"]), {
    command: "package",
    noBuild: false,
    pycharm: "",
  });
  assert.deepEqual(tool.parseArgs(["import", "--no-build", "--pycharm", "C:/PyCharm/bin/pycharm64.exe"]), {
    command: "import",
    noBuild: true,
    pycharm: "C:/PyCharm/bin/pycharm64.exe",
  });
});

test("built plugin artifact has the standard Gradle distribution shape", () => {
  const archive = tool.newestArchive();
  assert.ok(fs.statSync(archive).isFile());
  assert.match(path.basename(archive), /^pi-pycharm-plugin-.+\.zip$/);
});

test("import replaces a temporary PyCharm plugin directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-import-"));
  const executable = path.join(root, "PyCharm", "bin", "pycharm64.exe");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "fake");
  fs.writeFileSync(path.join(root, "PyCharm", "product-info.json"), JSON.stringify({ dataDirectoryName: "PyCharmTest" }));
  const env = { ...process.env, APPDATA: path.join(root, "appdata") };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  tool.installArchive(tool.newestArchive(), executable, false, env);

  const installed = path.join(env.APPDATA, "JetBrains", "PyCharmTest", "plugins", "pi-pycharm-plugin");
  assert.ok(fs.existsSync(path.join(installed, "lib", "pi-pycharm-plugin-0.1.0.jar")));
});
