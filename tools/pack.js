// Build a self-contained PI Desktop package for the current host platform.
// Windows: portable directory/ZIP plus app-file incremental update package.
// macOS: branded .app/ZIP/DMG plus a complete app-bundle update package.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const PLATFORM_KEY = `${process.platform}-${process.arch}`;
const { prunePackagedBundle, verifyPackagedBundle } = require("./package-prune");
const { signManifest } = require("../src/main/update-signature");
const { loadUpdateSigningKey } = require("./update-signing-key");
const { findPycharmPluginArtifact, PYCHARM_PLUGIN_DESTINATION } = require("../src/main/pycharm-support");
const {
  NATIVE_ROOT,
  nativeUsageParserDir,
  platformDirName,
  verifyNativeUsageParserBundle,
} = require("../src/main/usage-native");

function log(message) {
  process.stdout.write(`[pack] ${message}\n`);
}

function run(command, args, label, environment = process.env) {
  const options = { cwd: ROOT, stdio: "inherit", env: environment };
  const isWindows = process.platform === "win32";
  const isWindowsBatch = isWindows && /\.(?:bat|cmd)$/i.test(command);
  const isWindowsBatchCandidate = isWindows && /\.(?:bat|cmd)(?:$|[\s"'&|<>^])/i.test(command);
  const requiresLocalBatch = /[\\/]/.test(command) || /["\r\n&|<>^;]/.test(command);
  if (isWindowsBatchCandidate && requiresLocalBatch) {
    const resolvedCommand = path.resolve(ROOT, command);
    let stat;
    try { stat = fs.statSync(resolvedCommand); } catch { stat = null; }
    if (!stat?.isFile()) throw new Error("Windows 批处理命令不是文件");
  }
  if (isWindowsBatch) {
    const batchCommand = requiresLocalBatch ? path.resolve(ROOT, command) : command;
    // Keep values out of the /c text; fixed quoted environment tokens avoid a second expansion.
    const env = { ...environment, PI_DESKTOP_BATCH_COMMAND: batchCommand };
    const argumentTokens = args.map((value, index) => {
      const text = String(value);
      if (/["\r\n]/.test(text)) throw new Error("Windows 批处理参数无法安全引用");
      const name = `PI_DESKTOP_BATCH_ARG_${index}`;
      env[name] = text;
      return `"%${name}%"`;
    });
    const commandLine = `""%PI_DESKTOP_BATCH_COMMAND%"${argumentTokens.length ? ` ${argumentTokens.join(" ")}` : ""}"`;
    return finishRun(spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", commandLine], {
      ...options,
      env,
      windowsVerbatimArguments: true,
    }), label);
  }
  const result = spawnSync(command, args, options);
  return finishRun(result, label);
}

function persistentWindowsPath(environment) {
  if (process.platform !== "win32") return "";
  const keys = [
    "HKCU\\Environment",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  ];
  const values = [];
  for (const key of keys) {
    const result = spawnSync("reg.exe", ["query", key, "/v", "Path"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const line = String(result.stdout || "").split(/\r?\n/).find((entry) => /^\s*Path\s+REG_\w+\s+/i.test(entry));
    if (!line) continue;
    const value = line.replace(/^\s*Path\s+REG_\w+\s+/i, "").trim();
    values.push(value.replace(/%([^%]+)%/g, (_, name) => environment[name] || `%${name}%`));
  }
  return values.join(path.delimiter);
}

function effectiveEnvironment(environment = process.env) {
  const registeredPath = persistentWindowsPath(environment);
  if (!registeredPath) return environment;
  const currentPath = environment.PATH || "";
  return { ...environment, PATH: [currentPath, registeredPath].filter(Boolean).join(path.delimiter) };
}

function commandOnPath(names, environment = process.env) {
  const resolver = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    const result = spawnSync(resolver, [name], {
      encoding: "utf8",
      env: environment,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    if (result.error || result.status !== 0) continue;
    const found = String(result.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((file) => file && fs.existsSync(file));
    if (found) return found;
  }
  return null;
}

function findFiles(root, names, depth = 3) {
  if (!root || depth < 0) return [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const found = [];
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    if (entry.isFile() && names.includes(entry.name.toLowerCase())) found.push(file);
    if (entry.isDirectory() && depth > 0) found.push(...findFiles(file, names, depth - 1));
  }
  return found;
}

function isJavaHome(candidate) {
  if (!candidate) return false;
  const executable = process.platform === "win32" ? "java.exe" : "java";
  return fs.existsSync(path.join(candidate, "bin", executable));
}

function javaMajorVersion(candidate) {
  if (!isJavaHome(candidate)) return null;
  try {
    const release = fs.readFileSync(path.join(candidate, "release"), "utf8");
    const value = release.match(/^JAVA_VERSION="([^"]+)"/m)?.[1];
    if (value) {
      const major = Number(value.startsWith("1.") ? value.split(".")[1] : value.split(/[.-]/)[0]);
      if (Number.isInteger(major)) return major;
    }
  } catch {
    // Older JDK layouts may not expose a release file.
  }
  const executable = path.join(candidate, "bin", process.platform === "win32" ? "java.exe" : "java");
  const result = spawnSync(executable, ["-version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const value = output.match(/version\s+["'](?:1\.)?(\d+)/i)?.[1];
  return value ? Number(value) : null;
}

function javaHomeFromCommand(command) {
  if (!command) return null;
  return path.dirname(path.dirname(command));
}

function javaCandidates(environment = process.env) {
  const configured = environment.JAVA_HOME || environment.JDK_HOME;
  const fromPath = javaHomeFromCommand(commandOnPath(
    process.platform === "win32" ? ["java.exe", "java"] : ["java"],
    environment,
  ));
  const candidates = [configured, fromPath].filter(isJavaHome);

  if (process.platform !== "win32") return candidates;
  const programFiles = environment.ProgramFiles || "C:\\Program Files";
  const localAppData = environment.LOCALAPPDATA || "";
  const userHome = environment.USERPROFILE || environment.HOME || "";
  const roots = [
    path.join(programFiles, "Eclipse Adoptium"),
    path.join(programFiles, "Java"),
    path.join(programFiles, "Microsoft"),
    path.join(programFiles, "Amazon Corretto"),
    path.join(programFiles, "JetBrains"),
    path.join(localAppData, "Programs", "Eclipse Adoptium"),
    path.join(localAppData, "JetBrains", "Toolbox", "apps"),
    path.join(userHome, ".jdks"),
  ].filter(Boolean);
  const executable = process.platform === "win32" ? "java.exe" : "java";
  const discovered = roots.flatMap((root) => findFiles(root, [executable], 8).map(javaHomeFromCommand));
  candidates.push(...[...roots, ...discovered].filter(isJavaHome));
  return [...new Set(candidates)];
}

function findJavaHome(environment = process.env) {
  const candidates = javaCandidates(effectiveEnvironment(environment));
  return candidates.find((candidate) => javaMajorVersion(candidate) === 21) || null;
}

function javaVersionSummary(environment = process.env) {
  const versions = javaCandidates(effectiveEnvironment(environment)).map((candidate) => `${candidate}=${javaMajorVersion(candidate) || "未知"}`);
  return versions.length ? versions.join(", ") : "未发现可执行的 Java";
}

function findGradleCommand(environment = process.env) {
  environment = effectiveEnvironment(environment);
  const configured = String(environment.PI_DESKTOP_GRADLE || "").trim().replace(/^['"]|['"]$/g, "");
  if (configured) {
    const configuredPath = /[\\/]/.test(configured) || /\.(?:bat|cmd|exe)$/i.test(configured)
      ? path.resolve(ROOT, configured)
      : commandOnPath([configured], environment);
    if (configuredPath) {
      try {
        if (fs.statSync(configuredPath).isFile()) return configuredPath;
      } catch { /* 失效配置继续走其他 Gradle 探测路径。 */ }
    }
  }
  const wrapper = path.join(ROOT, "pycharm-plugin", process.platform === "win32" ? "gradlew.bat" : "gradlew");
  if (fs.existsSync(wrapper)) return wrapper;

  const fromPath = commandOnPath(
    process.platform === "win32" ? ["gradle.bat", "gradle.cmd", "gradle"] : ["gradle"],
    environment,
  );
  if (fromPath) return fromPath;

  const userHome = environment.USERPROFILE || environment.HOME || "";
  const gradleHome = environment.GRADLE_HOME;
  const gradleUserHome = environment.GRADLE_USER_HOME || path.join(userHome, ".gradle");
  const roots = [
    gradleHome,
    process.platform === "win32" ? path.join(environment.ProgramFiles || "C:\\Program Files", "Gradle") : "/opt/gradle",
    path.join(environment.LOCALAPPDATA || "", "Programs", "Gradle"),
    path.join(userHome, "scoop", "apps", "gradle", "current"),
    path.join(gradleUserHome, "wrapper", "dists"),
    path.join(gradleUserHome, "pi-desktop"),
  ].filter(Boolean);
  const names = process.platform === "win32" ? ["gradle.bat", "gradle.cmd"] : ["gradle"];
  return roots.flatMap((root) => findFiles(root, names, 7))[0] || null;
}

function finishRun(result, label) {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label}失败（退出码 ${result.status}）`);
}

function copy(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function electronRuntime(vendorDir) {
  if (process.platform === "win32") return path.join(vendorDir, "electron.exe");
  if (process.platform === "darwin") return path.join(vendorDir, "Electron.app", "Contents", "MacOS", "Electron");
  return path.join(vendorDir, "electron");
}

function ensureElectron(vendorDir) {
  if (fs.existsSync(electronRuntime(vendorDir))) return;
  run(process.execPath, ["tools/prepare-electron.js"], "准备 Electron");
  if (!fs.existsSync(electronRuntime(vendorDir))) throw new Error(`没有 ${PLATFORM_KEY} Electron 运行时`);
}

function buildPycharmPlugin() {
  const environment = effectiveEnvironment({ ...process.env });
  const javaHome = findJavaHome(environment);
  const command = findGradleCommand(environment);
  const missing = [];
  if (!javaHome) missing.push(`未找到 JDK 21（检测到：${javaVersionSummary(environment)}；当前 PATH：${environment.PATH || "空"}）`);
  if (!command) missing.push(`未找到 Gradle（未发现 gradlew、GRADLE_HOME/GRADLE_USER_HOME 或 PATH 中的 gradle；当前 PATH：${environment.PATH || "空"}）`);
  if (missing.length) throw new Error(missing.join("\n"));
  environment.JAVA_HOME = javaHome;
  environment.PATH = [path.join(javaHome, "bin"), environment.PATH].filter(Boolean).join(path.delimiter);
  try {
    run(command, ["-p", "pycharm-plugin", "buildPlugin", "--no-daemon"], "构建 PyCharm 插件", environment);
  } catch (error) {
    throw new Error(`构建 PyCharm 插件失败：${error.message || error}。请安装 JDK 21 和 Gradle`);
  }
  const artifact = findPycharmPluginArtifact({ appRoot: ROOT, env: process.env, fs, path });
  if (!artifact) throw new Error("PyCharm 插件构建完成但没有生成 build/distributions/*.zip");
  return artifact;
}

function copyPycharmPlugin(appDir, appRoot = ROOT) {
  const artifact = findPycharmPluginArtifact({ appRoot, env: process.env, fs, path });
  if (!artifact) {
    throw new Error("缺少 PyCharm 插件 ZIP；请先运行 pnpm run build:pycharm-plugin，再重新打包");
  }
  const destination = path.join(appDir, "pycharm-plugin", PYCHARM_PLUGIN_DESTINATION);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(artifact, destination);
  log(`已内置 PyCharm 插件（${path.basename(artifact)}）`);
}

function removeDevelopmentAssets(appDir) {
  const assets = path.join(appDir, "assets");
  for (const file of fs.readdirSync(assets)) {
    if (/^(electron-.*\.zip|pi-runtime-.*\.tar\.gz)$/i.test(file)) {
      fs.rmSync(path.join(assets, file), { force: true });
    }
  }
}

function normalizePackageSymlinks(packageRoot) {
  const visit = (directory) => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file);
      if (!stat.isSymbolicLink()) continue;
      const target = fs.readlinkSync(file);
      if (!path.isAbsolute(target)) continue;
      const marker = `${path.sep}node_modules${path.sep}`;
      const index = target.lastIndexOf(marker);
      const mapped = index >= 0 ? path.join(packageRoot, "node_modules", target.slice(index + marker.length)) : "";
      if (!mapped || !fs.existsSync(mapped)) throw new Error(`包内符号链接指向外部文件：${file} -> ${target}`);
      fs.rmSync(file);
      fs.symlinkSync(path.relative(path.dirname(file), mapped), file);
    }
  };
  visit(packageRoot);
}

function copyApplication(appDir) {
  log("拷贝应用源码…");
  copy(path.join(ROOT, "src"), path.join(appDir, "src"));
  copy(path.join(ROOT, "assets"), path.join(appDir, "assets"));
  copy(path.join(ROOT, "tools"), path.join(appDir, "tools"));
  copyPycharmPlugin(appDir);
  copy(path.join(ROOT, "vendor", "pi"), path.join(appDir, "vendor", "pi"));
  normalizePackageSymlinks(path.join(appDir, "vendor", "pi"));
  fs.copyFileSync(path.join(ROOT, "release-notes.js"), path.join(appDir, "release-notes.js"));
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(appDir, "package.json"));
  copyRuntimeDependencies(appDir);
  removeDevelopmentAssets(appDir);
}

function copyRuntimeDependencies(appDir) {
  const copied = new Set();
  const copyPackage = (name, searchPaths = [ROOT]) => {
    if (copied.has(name)) return;
    const packageFile = require.resolve(`${name}/package.json`, { paths: searchPaths });
    const packageDir = path.dirname(packageFile);
    const manifest = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    copied.add(name);
    copy(packageDir, path.join(appDir, "node_modules", ...name.split("/")));
    for (const dependency of Object.keys(manifest.dependencies || {})) {
      copyPackage(dependency, [packageDir, ROOT]);
    }
  };
  for (const dependency of Object.keys(PKG.dependencies || {})) copyPackage(dependency);
  log(`已内置 ${copied.size} 个应用运行时依赖`);
}

async function copyNodeRuntime(appDir) {
  log("准备便携 Node 运行时…");
  const runtime = require("./node-runtime");
  await runtime.ensureNode();
  const source = path.join(ROOT, "vendor", "node");
  const destination = path.join(appDir, "vendor", "node");
  fs.mkdirSync(destination, { recursive: true });
  const versionFile = path.join(source, "version.txt");
  if (fs.existsSync(versionFile)) fs.copyFileSync(versionFile, path.join(destination, "version.txt"));
  copy(path.join(source, runtime.platformDirName()), path.join(destination, runtime.platformDirName()));
  log(`已内置便携 Node（${runtime.platformDirName()}）`);
}

async function copySshRuntime(appDir) {
  log("准备 SSH 密码认证运行时…");
  const runtime = require("./ssh-runtime");
  const prepared = await runtime.ensureSshpass();
  if (!prepared.available) throw new Error(`当前平台没有可打包的 sshpass：${prepared.reason}`);
  copy(runtime.vendorDir(), path.join(appDir, "runtime", "ssh", runtime.platformDirName()));
  log(`已内置 sshpass ${prepared.version || ""}（${runtime.platformDirName()}）`);
}

function prepareNativeUsageParser() {
  if (process.env.PI_DESKTOP_SKIP_NATIVE === "1") return;
  const { buildNativeUsageParser } = require("./build-native-usage");
  buildNativeUsageParser({ required: false });
}

function copyNativeUsageParser(appDir) {
  let verified;
  try {
    verified = verifyNativeUsageParserBundle({ appRoot: ROOT });
  } catch (error) {
    log(`Rust 用量解析器未纳入包：${error.message || error}；运行时使用 JavaScript 回退`);
    return false;
  }
  if (!verified.available) {
    log("未找到有效 Rust 用量解析器；运行时使用 JavaScript 回退");
    return false;
  }
  const source = nativeUsageParserDir(ROOT);
  copy(source, path.join(appDir, NATIVE_ROOT, platformDirName()));
  log(`已内置 Rust 用量解析器（${platformDirName()}）`);
  return true;
}

async function populateApp(appDir, manifestUrl) {
  const piCli = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
  if (!fs.existsSync(piCli)) throw new Error("vendor/pi 不存在；先运行一次 pnpm start");
  fs.mkdirSync(appDir, { recursive: true });
  prepareNativeUsageParser();
  copyApplication(appDir);
  await copyNodeRuntime(appDir);
  await copySshRuntime(appDir);
  copyNativeUsageParser(appDir);
  if (manifestUrl) {
    fs.writeFileSync(path.join(appDir, "update.json"), JSON.stringify({ manifestUrl, platform: PLATFORM_KEY }, null, 2) + "\n");
  }
}

function powershellQuote(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

function compressWindows(sourcePattern, destination) {
  fs.rmSync(destination, { force: true });
  const command = `Compress-Archive -Path ${powershellQuote(sourcePattern)} -DestinationPath ${powershellQuote(destination)} -Force`;
  run("powershell", ["-NoProfile", "-Command", command], "压缩 ZIP");
}

function buildWindowsBundle(outDir) {
  const vendorDir = path.join(ROOT, "vendor", "electron");
  copy(vendorDir, outDir);
  const appDir = path.join(outDir, "resources", "app");
  return { appDir, executable: path.join(outDir, `${PKG.name}.exe`) };
}

function finishWindowsBundle(outDir) {
  const source = path.join(outDir, "electron.exe");
  const destination = path.join(outDir, `${PKG.name}.exe`);
  fs.renameSync(source, destination);
  return destination;
}

function createMacBundle(outDir) {
  const mac = require("./macos-package");
  const appPath = path.join(outDir, `${mac.PRODUCT_NAME}.app`);
  copy(path.join(ROOT, "vendor", "electron", "Electron.app"), appPath);
  fs.rmSync(path.join(appPath, "Contents", "Resources", "default_app.asar"), { force: true });
  return { appDir: path.join(appPath, "Contents", "Resources", "app"), appPath, mac };
}

function finishMacBundle(bundle) {
  const iconName = "pi-desktop.icns";
  const iconFile = path.join(bundle.appPath, "Contents", "Resources", iconName);
  bundle.mac.generateIcns(path.join(ROOT, "assets", "icon.png"), iconFile);
  bundle.mac.brandApp(bundle.appPath, { version: PKG.version, iconName });
  bundle.mac.signApp(bundle.appPath, path.join(ROOT, "tools", "installer", "entitlements.mac.plist"));
  bundle.mac.notarizeApp(bundle.appPath);
  return bundle.appPath;
}

function writeManifest(updateDir, manifestUrl, updatePackage, packageType) {
  const baseUrl = manifestUrl.replace(/\/[^/]*$/, "/");
  const manifest = {
    version: PKG.version,
    platform: process.platform,
    arch: process.arch,
    packageType,
    url: baseUrl + path.basename(updatePackage),
    notes: process.env.PI_UPDATE_NOTES || "",
    publishedAt: new Date().toISOString(),
    sha256: sha256(updatePackage),
    size: fs.statSync(updatePackage).size,
  };
  const signed = signManifest(manifest, loadUpdateSigningKey());
  fs.writeFileSync(path.join(updateDir, "latest.json"), JSON.stringify(signed, null, 2) + "\n");
}

function createWindowsUpdate(appDir, updatePackage) {
  const stage = path.join(path.dirname(updatePackage), ".stage-app");
  copy(appDir, stage);
  fs.rmSync(path.join(stage, "vendor"), { recursive: true, force: true });
  for (const file of fs.readdirSync(path.join(stage, "assets"))) {
    if (/^(electron|pi-runtime)-.*\.(zip|tar\.gz)$/i.test(file)) fs.rmSync(path.join(stage, "assets", file), { force: true });
  }
  compressWindows(path.join(stage, "*"), updatePackage);
  fs.rmSync(stage, { recursive: true, force: true });
}

function createMacUpdate(appPath, updatePackage, zipPath) {
  const mac = require("./macos-package");
  if (!fs.existsSync(zipPath)) mac.zipApp(appPath, zipPath);
  fs.rmSync(updatePackage, { force: true });
  try {
    fs.linkSync(zipPath, updatePackage);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    fs.copyFileSync(zipPath, updatePackage);
  }
}

async function main() {
  if (!["win32", "darwin"].includes(process.platform)) throw new Error(`暂不支持打包平台 ${process.platform}`);
  const args = process.argv.slice(2);
  const manifestArg = args.find((value) => value.startsWith("--update-url="));
  const manifestUrl = manifestArg ? manifestArg.slice("--update-url=".length) : PKG.updateUrl || "";
  if (args.includes("--update") && !manifestUrl) throw new Error("--update 需要 --update-url=<latest.json 地址>");

  const vendorDir = path.join(ROOT, "vendor", "electron");
  ensureElectron(vendorDir);
  const outName = `${PKG.name}-${PLATFORM_KEY}`;
  const outDir = path.join(ROOT, "release", outName);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const bundle = process.platform === "darwin" ? createMacBundle(outDir) : buildWindowsBundle(outDir);
  await populateApp(bundle.appDir, args.includes("--update") ? manifestUrl : "");
  const pruneReport = prunePackagedBundle({
    appDir: bundle.appDir,
    bundleRoot: process.platform === "darwin" ? bundle.appPath : outDir,
  });
  verifyPackagedBundle({
    appDir: bundle.appDir,
    bundleRoot: process.platform === "darwin" ? bundle.appPath : outDir,
  });
  log(`已裁剪 ${(pruneReport.removedBytes / 1024 / 1024).toFixed(1)} MiB 非运行时内容`);
  const executable = process.platform === "darwin" ? finishMacBundle(bundle) : finishWindowsBundle(outDir);
  log(`已生成 ${path.relative(ROOT, executable)}`);

  const zipPath = path.join(ROOT, "release", `${outName}.zip`);
  if (args.includes("--zip") || (process.platform === "darwin" && args.includes("--update"))) {
    if (process.platform === "darwin") bundle.mac.zipApp(bundle.appPath, zipPath);
    else compressWindows(outDir, zipPath);
    log(`已生成 ${path.relative(ROOT, zipPath)}`);
  }

  if (process.platform === "darwin" && args.includes("--dmg")) {
    const installerDir = path.join(ROOT, "release", "installer");
    fs.mkdirSync(installerDir, { recursive: true });
    const dmg = path.join(installerDir, `pi-desktop-${PKG.version}-mac-${process.arch}.dmg`);
    bundle.mac.createDmg(bundle.appPath, dmg);
    log(`已生成 ${path.relative(ROOT, dmg)}`);
  }

  if (args.includes("--update")) {
    const updateDir = path.join(ROOT, "release", "update");
    fs.rmSync(updateDir, { recursive: true, force: true });
    fs.mkdirSync(updateDir, { recursive: true });
    const updatePackage = path.join(updateDir, `app-${PKG.version}.zip`);
    if (process.platform === "darwin") createMacUpdate(bundle.appPath, updatePackage, zipPath);
    else createWindowsUpdate(bundle.appDir, updatePackage);
    writeManifest(updateDir, manifestUrl, updatePackage, process.platform === "darwin" ? "app-bundle" : "app-files");
    log(`已生成 ${path.relative(ROOT, path.join(updateDir, "latest.json"))}`);
  }
  log(`完成：${path.relative(ROOT, outDir)}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[pack] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildPycharmPlugin,
  copyPycharmPlugin,
  copyRuntimeDependencies,
  copyNativeUsageParser,
  findJavaHome,
  findGradleCommand,
  prepareNativeUsageParser,
  javaMajorVersion,
  removeDevelopmentAssets,
  run,
};
