"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { copyPycharmPlugin, findGradleCommand, findJavaHome, javaMajorVersion, run } = require("../tools/pack");

test("pack runs a Windows batch file from a special-character path", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-"));
  const gradleDir = path.join(root, "100%TOOLS%! amp& (gradle shim)");
  const gradle = path.join(gradleDir, "gradle.cmd");
  fs.mkdirSync(gradleDir);
  const marker = path.join(root, "ran.txt");
  const injected = path.join(root, "injected.txt");
  const previousMarker = process.env.PI_PACK_TEST_MARKER;
  fs.writeFileSync(gradle, `@echo ok>"${marker}"\r\n@exit /b 0\r\n`);
  process.env.PI_PACK_TEST_MARKER = injected;
  t.after(() => {
    if (previousMarker === undefined) delete process.env.PI_PACK_TEST_MARKER;
    else process.env.PI_PACK_TEST_MARKER = previousMarker;
    fs.rmSync(root, { recursive: true, force: true });
  });

  run(gradle, ["argument & type nul > %PI_PACK_TEST_MARKER% (special)"], "测试 Windows 批处理");
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(injected), false);
});

test("pack resolves a bare Windows batch command through PATH", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-path-"));
  const gradle = path.join(root, "gradle.cmd");
  const marker = path.join(root, "ran.txt");
  const previousPath = process.env.PATH;
  fs.writeFileSync(gradle, `@echo ok>"${marker}"\r\n@exit /b 0\r\n`);
  process.env.PATH = `${root};${previousPath || ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  run("gradle.cmd", [], "测试 PATH 中的 Windows 批处理");
  assert.equal(fs.existsSync(marker), true);
});

test("PyCharm packaging rejects command injection and missing artifacts", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-pycharm-"));
  const gradle = path.join(root, "gradle.cmd");
  const artifact = path.join(root, "plugin.zip");
  const marker = path.join(root, "injected.txt");
  const previousGradle = process.env.PI_DESKTOP_GRADLE;
  const previousGradleHome = process.env.GRADLE_HOME;
  const previousArtifact = process.env.PI_DESKTOP_PYCHARM_PLUGIN;
  fs.writeFileSync(gradle, "@exit /b 0\r\n");
  fs.writeFileSync(artifact, "plugin");
  process.env.PI_DESKTOP_GRADLE = `${gradle} & type nul > "${marker}"`;
  process.env.GRADLE_HOME = root;
  process.env.PI_DESKTOP_PYCHARM_PLUGIN = artifact;
  t.after(() => {
    if (previousGradle === undefined) delete process.env.PI_DESKTOP_GRADLE;
    else process.env.PI_DESKTOP_GRADLE = previousGradle;
    if (previousGradleHome === undefined) delete process.env.GRADLE_HOME;
    else process.env.GRADLE_HOME = previousGradleHome;
    if (previousArtifact === undefined) delete process.env.PI_DESKTOP_PYCHARM_PLUGIN;
    else process.env.PI_DESKTOP_PYCHARM_PLUGIN = previousArtifact;
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal(findGradleCommand(process.env), gradle);
  assert.throws(() => run(process.env.PI_DESKTOP_GRADLE, [], "测试失效配置"), /Windows 批处理命令不是文件/);
  assert.equal(fs.existsSync(marker), false);
  process.env.PI_DESKTOP_PYCHARM_PLUGIN = path.join(root, "missing.zip");

  assert.throws(() => copyPycharmPlugin(path.join(root, "app"), root), /pnpm run build:pycharm-plugin/);
});

test("JDK detection accepts only Java 21", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-jdk-detect-"));
  const jdk17 = path.join(root, "Eclipse Adoptium", "jdk-17");
  const jdk21 = path.join(root, "Eclipse Adoptium", "jdk-21");
  for (const [home, version] of [[jdk17, "17.0.12"], [jdk21, "21.0.12"]]) {
    fs.mkdirSync(path.join(home, "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, "bin", "java.exe"), "");
    fs.writeFileSync(path.join(home, "release"), `JAVA_VERSION="${version}"\n`);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const environment = {
    ProgramFiles: root,
    LOCALAPPDATA: root,
    USERPROFILE: root,
    HOME: root,
    PATH: "",
  };
  assert.equal(javaMajorVersion(jdk17), 17);
  assert.equal(javaMajorVersion(jdk21), 21);
  assert.equal(findJavaHome(environment), jdk21);
  assert.equal(findJavaHome({ ...environment, ProgramFiles: path.join(root, "missing") }), null);

  const toolboxJdk = path.join(root, "JetBrains", "Toolbox", "apps", "PyCharm", "ch-0", "261.1", "jbr");
  fs.mkdirSync(path.join(toolboxJdk, "bin"), { recursive: true });
  fs.writeFileSync(path.join(toolboxJdk, "bin", "java.exe"), "");
  fs.writeFileSync(path.join(toolboxJdk, "release"), `JAVA_VERSION="21.0.13"\n`);
  assert.equal(findJavaHome({ ...environment, ProgramFiles: path.join(root, "missing"), LOCALAPPDATA: root }), toolboxJdk);
});

test("Gradle detection finds a nested wrapper distribution", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-cache-"));
  const command = path.join(root, "wrapper", "dists", "gradle-8.14.3-bin", "hash", "gradle-8.14.3", "bin", "gradle.bat");
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "@exit /b 0\r\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const environment = {
    GRADLE_USER_HOME: root,
    PATH: "",
    PI_DESKTOP_GRADLE: "",
  };
  assert.equal(findGradleCommand(environment), command);
});

test("Gradle detection finds the project-managed cached distribution", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-managed-cache-"));
  const command = path.join(root, "pi-desktop", "gradle-8.14.3", "bin", "gradle.bat");
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "@exit /b 0\r\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const environment = {
    GRADLE_USER_HOME: root,
    PATH: "",
    PI_DESKTOP_GRADLE: "",
  };
  assert.equal(findGradleCommand(environment), command);
});

test("Gradle detection ignores stale or quoted PI_DESKTOP_GRADLE and falls back", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-config-"));
  const command = path.join(root, "gradle.cmd");
  fs.writeFileSync(command, "@exit /b 0\r\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const environment = {
    GRADLE_HOME: root,
    PATH: "",
    PI_DESKTOP_GRADLE: path.join(root, "missing", "gradle.bat"),
  };
  assert.equal(findGradleCommand(environment), command);
  assert.equal(findGradleCommand({ ...environment, PI_DESKTOP_GRADLE: `"${command}"` }), command);
});
