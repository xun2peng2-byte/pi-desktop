"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findPycharmExecutables, normalizePycharmExecutable } = require("../src/main/pycharm-discovery");

const ROOT = path.join(__dirname, "..");
const PLUGIN_ROOT = path.join(ROOT, "pycharm-plugin");
const DISTRIBUTIONS = path.join(PLUGIN_ROOT, "build", "distributions");

function log(message) {
  process.stdout.write(`[pycharm-plugin] ${message}\n`);
}

function fail(message) {
  throw new Error(message);
}

function uniquePaths(values) {
  const seen = new Set();
  return values.filter((value) => {
    const key = process.platform === "win32" ? value.toLowerCase() : value;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseArgs(argv) {
  const first = argv[0] || "package";
  const command = first.startsWith("-") ? "package" : first;
  const values = first.startsWith("-") ? argv : argv.slice(1);
  const options = { command, noBuild: false, pycharm: "" };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--no-build") options.noBuild = true;
    else if (value === "--dry-run") options.dryRun = true;
    else if (value === "--help" || value === "-h") options.help = true;
    else if (value === "--pycharm") options.pycharm = values[++index] || "";
    else if (value.startsWith("--pycharm=")) options.pycharm = value.slice("--pycharm=".length);
    else fail(`Unknown option: ${value}`);
  }
  if (!["package", "import"].includes(options.command) && !options.help) {
    fail(`Unknown command: ${options.command}`);
  }
  return options;
}

function printHelp() {
  process.stdout.write([
    "Usage:",
    "  pnpm run pycharm:package",
    "  pnpm run pycharm:import [-- --pycharm <path>] [-- --no-build]",
    "",
    "Commands:",
    "  package   Build the standalone PyCharm plugin ZIP.",
    "  import    Build and install the plugin into detected PyCharm installations.",
    "",
    "Options:",
    "  --pycharm <path>  Target one PyCharm executable or installation directory.",
    "  --no-build        Use the newest existing plugin ZIP.",
    "  --dry-run         Resolve targets without changing the IDE plugin directory.",
  ].join("\n") + "\n");
}

function commandOnPath(names, env = process.env) {
  const resolver = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    const result = spawnSync(resolver, [name], {
      encoding: "utf8",
      env,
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
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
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
  return command ? path.dirname(path.dirname(command)) : null;
}

function macJavaHomes(env = process.env) {
  // /usr/libexec/java_home 只认注册过的 JDK；brew 的 keg-only 安装和 IDE 自带的 JBR 都要单独找
  const found = [];
  const result = spawnSync("/usr/libexec/java_home", ["-V"], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  for (const line of output.split(/\r?\n/)) {
    const home = line.match(/\s(\/\S+)\s*$/)?.[1];
    if (home) found.push(home);
  }
  return found;
}

function unixJavaRoots(env = process.env) {
  const userHome = env.HOME || "";
  const roots = [
    ...macJavaHomes(env),
    path.join(userHome, ".jdks"),
    "/Library/Java/JavaVirtualMachines",
    "/usr/lib/jvm",
    "/opt/homebrew/opt",
    "/usr/local/opt",
  ].filter(Boolean);
  const homes = [];
  for (const root of roots) {
    if (isJavaHome(root)) {
      homes.push(root);
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = path.join(root, entry.name);
      for (const suffix of ["", "Contents/Home", "libexec/openjdk.jdk/Contents/Home"]) {
        const candidate = suffix ? path.join(base, suffix) : base;
        if (isJavaHome(candidate)) homes.push(candidate);
      }
    }
  }
  // IDE 自带的 JBR 也是一套完整 JDK，实在没别的就用它
  for (const app of ["/Applications/PyCharm.app", "/Applications/IntelliJ IDEA.app"]) {
    const jbr = path.join(app, "Contents", "jbr", "Contents", "Home");
    if (isJavaHome(jbr)) homes.push(jbr);
  }
  return homes;
}

function javaCandidates(env = process.env) {
  const configured = env.JAVA_HOME || env.JDK_HOME;
  const fromPath = javaHomeFromCommand(commandOnPath(
    process.platform === "win32" ? ["java.exe", "java"] : ["java"],
    env,
  ));
  const candidates = [configured, fromPath].filter(isJavaHome);
  if (process.platform !== "win32") {
    candidates.push(...unixJavaRoots(env).filter(isJavaHome));
    return [...new Set(candidates)];
  }

  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const localAppData = env.LOCALAPPDATA || "";
  const userHome = env.USERPROFILE || env.HOME || "";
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

/**
 * Gradle 自己只要 JDK 17+ 就能跑；编译用的 21 由 toolchain（foojay resolver）解决。
 * 所以这里不再强求恰好 21，有 21 优先用，没有就退而求其次挑最新的 17+。
 */
function findJavaHome(env = process.env) {
  const candidates = javaCandidates(env)
    .map((home) => ({ home, major: javaMajorVersion(home) }))
    .filter((entry) => Number.isInteger(entry.major) && entry.major >= 17);
  if (!candidates.length) return null;
  return (candidates.find((entry) => entry.major === 21) || candidates.sort((a, b) => b.major - a.major)[0]).home;
}

function javaVersionSummary(env = process.env) {
  const versions = javaCandidates(env).map((candidate) => `${candidate}=${javaMajorVersion(candidate) || "未知"}`);
  return versions.length ? versions.join(", ") : "未发现可执行的 Java";
}

function effectiveEnvironment(env = process.env) {
  return { ...env };
}

/** 已解压的 Gradle 发行版（GRADLE_HOME / dists / pi-desktop 缓存）。
 *  单独导出：gradlew 总是存在于仓库里，导致「缓存发行版」这条分支从
 *  findGradleCommand 里测不到。 */
function findCachedGradle(env = process.env) {
  const userHome = env.USERPROFILE || env.HOME || "";
  const gradleHome = env.GRADLE_HOME;
  const gradleUserHome = env.GRADLE_USER_HOME || path.join(userHome, ".gradle");
  const roots = [
    gradleHome,
    process.platform === "win32" ? path.join(env.ProgramFiles || "C:\\Program Files", "Gradle") : "/opt/gradle",
    path.join(env.LOCALAPPDATA || "", "Programs", "Gradle"),
    path.join(userHome, "scoop", "apps", "gradle", "current"),
    path.join(gradleUserHome, "wrapper", "dists"),
    path.join(gradleUserHome, "pi-desktop"),
  ].filter(Boolean);
  const names = process.platform === "win32" ? ["gradle.bat", "gradle.cmd"] : ["gradle"];
  return roots.flatMap((root) => findFiles(root, names, 7))[0] || null;
}

function findGradleCommand(env = process.env) {
  const configured = String(env.PI_GRADLE || env.PI_DESKTOP_GRADLE || "").trim().replace(/^['"]|['"]$/g, "");
  if (configured) {
    const configuredPath = /[\\/]/.test(configured) || /\.(?:bat|cmd|exe)$/i.test(configured)
      ? path.resolve(ROOT, configured)
      : commandOnPath([configured], env);
    try {
      if (configuredPath && fs.statSync(configuredPath).isFile()) return configuredPath;
    } catch {
      // Continue with the other Gradle locations when the override is stale.
    }
  }
  const wrapper = path.join(PLUGIN_ROOT, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  if (fs.existsSync(wrapper)) return wrapper;

  const fromPath = commandOnPath(
    process.platform === "win32" ? ["gradle.bat", "gradle.cmd", "gradle"] : ["gradle"],
    env,
  );
  if (fromPath) return fromPath;

  return findCachedGradle(env);
}

function finishRun(result, label) {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} exited with code ${result.status}`);
}

function run(command, args, cwd = ROOT, env = process.env) {
  const isBatch = process.platform === "win32" && /\.(?:bat|cmd)$/i.test(command);
  const options = { cwd, stdio: "inherit", env, windowsHide: true };
  if (!isBatch) return finishRun(spawnSync(command, args, options), command);

  const requiresLocalBatch = /[\\/]/.test(command) || /["\r\n&|<>^;]/.test(command);
  if (requiresLocalBatch) {
    const resolvedCommand = path.resolve(command);
    let stat;
    try { stat = fs.statSync(resolvedCommand); } catch { stat = null; }
    if (!stat?.isFile()) throw new Error("Windows 批处理命令不是文件");
  }
  const batchEnv = { ...env, PI_DESKTOP_BATCH_COMMAND: requiresLocalBatch ? path.resolve(command) : command };
  const argumentTokens = args.map((value, index) => {
    const text = String(value);
    if (/["\r\n]/.test(text)) throw new Error("Windows 批处理参数无法安全引用");
    const name = `PI_DESKTOP_BATCH_ARG_${index}`;
    batchEnv[name] = text;
    return `"%${name}%"`;
  });
  const commandLine = `""%PI_DESKTOP_BATCH_COMMAND%"${argumentTokens.length ? ` ${argumentTokens.join(" ")}` : ""}"`;
  return finishRun(spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", commandLine], {
    ...options,
    env: batchEnv,
    windowsVerbatimArguments: true,
  }), command);
}

function buildPlugin() {
  log("Building standalone plugin...");
  const env = effectiveEnvironment({ ...process.env });
  const javaHome = findJavaHome(env);
  const command = findGradleCommand(env);
  const missing = [];
  if (!javaHome) missing.push(`未找到 JDK 17 或更高版本（检测到：${javaVersionSummary(env)}；当前 PATH：${env.PATH || "空"}）`);
  if (!command) missing.push(`未找到 Gradle（未发现 gradlew、GRADLE_HOME/GRADLE_USER_HOME 或 PATH 中的 gradle；当前 PATH：${env.PATH || "空"}）`);
  if (missing.length) fail(missing.join("\n"));
  env.JAVA_HOME = javaHome;
  env.PATH = [path.join(javaHome, "bin"), env.PATH].filter(Boolean).join(path.delimiter);
  try {
    run(command, ["buildPlugin"], PLUGIN_ROOT, env);
  } catch (error) {
    fail(`构建 PyCharm 插件失败：${error.message || error}。请检查 JDK 17+、Gradle 及网络依赖`);
  }
}

function newestArchive() {
  let names;
  try {
    names = fs.readdirSync(DISTRIBUTIONS).filter((name) => name.endsWith(".zip"));
  } catch {
    fail(`Plugin distribution directory not found: ${DISTRIBUTIONS}`);
  }
  if (!names.length) fail("No PyCharm plugin ZIP found; run the package command first");
  return names
    .map((name) => ({ name, mtime: fs.statSync(path.join(DISTRIBUTIONS, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)
    .map((entry) => path.join(DISTRIBUTIONS, entry.name))[0];
}

function executableRoot(executable) {
  return path.dirname(path.dirname(executable));
}

function productInfo(executable) {
  const root = executableRoot(executable);
  // macOS 的 .app 把它放在 Contents/Resources 下，其它平台在安装根目录
  const files = [path.join(root, "product-info.json"), path.join(root, "Resources", "product-info.json")];
  for (const file of files) {
    try {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      if (info.dataDirectoryName) return info;
    } catch {
      // 换下一个候选路径；都失败时下面统一报错，把路径列出来给用户看
    }
  }
  fail(`PyCharm product-info.json is missing or invalid: ${files.join(", ")}`);
}

function homeDirectory(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function dataRoot(executable, env = process.env) {
  const { dataDirectoryName } = productInfo(executable);
  const home = homeDirectory(env);
  if (process.platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "JetBrains", dataDirectoryName);
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "JetBrains", dataDirectoryName);
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "JetBrains", dataDirectoryName);
}

function targets(options) {
  if (options.pycharm) {
    const executable = normalizePycharmExecutable(options.pycharm);
    if (!executable) fail(`PyCharm executable not found: ${options.pycharm}`);
    return [executable];
  }
  const resolver = process.platform === "win32" ? "where.exe" : "which";
  const pathMatches = ["pycharm64.exe", "pycharm.exe", "pycharm", "pycharm.sh"].flatMap((name) => {
    const result = spawnSync(resolver, [name], { encoding: "utf8", windowsHide: true });
    return result.status === 0
      ? String(result.stdout).split(/\r?\n/).map((value) => normalizePycharmExecutable(value.trim())).filter(Boolean)
      : [];
  });
  const executables = uniquePaths([...findPycharmExecutables(), ...pathMatches]);
  const seenInstallations = new Set();
  const installations = executables.filter((executable) => {
    const configRoot = dataRoot(executable);
    const key = process.platform === "win32" ? configRoot.toLowerCase() : configRoot;
    if (seenInstallations.has(key)) return false;
    seenInstallations.add(key);
    return true;
  });
  if (!installations.length) fail("No PyCharm installation found; pass --pycharm <path>");
  return installations;
}

function javaTool(env = process.env) {
  const name = process.platform === "win32" ? "jar.exe" : "jar";
  // 不是每个 JDK 都带 jar：IDE 自带的 JBR 就没有。挑一个真有这个工具的
  const homes = [findJavaHome(env), env.JAVA_HOME, env.JDK_HOME].filter(Boolean);
  for (const home of homes) {
    const candidate = path.join(home, "bin", name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return commandOnPath([name], env) || name;
}

function archiveEntries(archive, env = process.env) {
  const result = spawnSync(javaTool(env), ["tf", archive], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) fail(`Invalid PyCharm plugin ZIP: ${archive}`);
  return String(result.stdout).split(/\r?\n/).filter(Boolean);
}

function validateArchive(archive, env = process.env) {
  for (const entry of archiveEntries(archive, env)) {
    const normalized = entry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[a-z]:\//i.test(normalized) || normalized.split("/").includes("..")) {
      fail(`Plugin ZIP contains an unsafe path: ${entry}`);
    }
  }
}

function hasDescriptor(directory, env = process.env) {
  if (fs.existsSync(path.join(directory, "META-INF", "plugin.xml"))) return true;
  let jars;
  try {
    jars = fs.readdirSync(path.join(directory, "lib")).filter((name) => name.endsWith(".jar"));
  } catch {
    return false;
  }
  return jars.some((name) => {
    const result = spawnSync(javaTool(env), ["tf", path.join(directory, "lib", name)], { encoding: "utf8", windowsHide: true });
    return result.status === 0 && String(result.stdout).split(/\r?\n/).includes("META-INF/plugin.xml");
  });
}

function extractedPlugin(staging, env = process.env) {
  if (hasDescriptor(staging, env)) return staging;
  const children = fs.readdirSync(staging, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (children.length === 1) {
    const nested = path.join(staging, children[0].name);
    if (hasDescriptor(nested, env)) return nested;
  }
  fail("Plugin ZIP does not contain META-INF/plugin.xml");
}

function replaceDirectory(source, destination, env = process.env) {
  const backup = `${destination}.backup-${process.pid}`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) fs.renameSync(destination, backup);
  try {
    fs.renameSync(source, destination);
    if (!hasDescriptor(destination, env)) fail("Installed plugin failed descriptor validation");
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(destination, { recursive: true, force: true });
    if (fs.existsSync(backup)) fs.renameSync(backup, destination);
    throw error;
  }
}

function installArchive(archive, executable, dryRun, env = process.env) {
  validateArchive(archive, env);
  const pluginsRoot = path.join(dataRoot(executable, env), "plugins");
  const destination = path.join(pluginsRoot, "pi-pycharm-plugin");
  log(`${dryRun ? "Would install" : "Installing"} ${archive} -> ${destination}`);
  if (dryRun) return;
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(pluginsRoot, ".pi-pycharm-plugin-"));
  try {
    run(javaTool(env), ["xf", archive], staging, env);
    replaceDirectory(extractedPlugin(staging, env), destination, env);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) return printHelp();
  if (options.command === "package") {
    buildPlugin();
    log(`Package ready: ${newestArchive()}`);
    return;
  }
  if (!options.noBuild) buildPlugin();
  const archive = newestArchive();
  for (const executable of targets(options)) installArchive(archive, executable, options.dryRun);
  log(options.dryRun ? "Dry run complete" : "Import complete; restart PyCharm to load the plugin");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[pycharm-plugin] ${error.message || error}`);
    process.exitCode = 1;
  }
}

module.exports = {
  dataRoot,
  findCachedGradle,
  findGradleCommand,
  findJavaHome,
  installArchive,
  javaMajorVersion,
  newestArchive,
  parseArgs,
  targets,
};
