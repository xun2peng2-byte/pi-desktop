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

test("PyCharm tool detects JDK 21 without relying on PATH", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-jdk-"));
  const jdk17 = path.join(root, "jdk-17");
  const jdk21 = path.join(root, "jdk-21");
  for (const [home, version] of [[jdk17, "17.0.12"], [jdk21, "21.0.12"]]) {
    fs.mkdirSync(path.join(home, "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, "bin", "java.exe"), "");
    fs.writeFileSync(path.join(home, "release"), `JAVA_VERSION="${version}"\n`);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(tool.javaMajorVersion(jdk17), 17);
  assert.equal(tool.javaMajorVersion(jdk21), 21);
  assert.equal(tool.findJavaHome({ JAVA_HOME: jdk21, PATH: "" }), jdk21);
});

test("PyCharm tool detects a cached Gradle distribution without PATH", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pycharm-gradle-"));
  const command = path.join(root, "pi-desktop", "gradle-8.14.3", "bin", "gradle.bat");
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "@exit /b 0\r\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(tool.findGradleCommand({ GRADLE_USER_HOME: root, PI_GRADLE: "", PATH: "" }), command);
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
