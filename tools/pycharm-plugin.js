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

function run(command, args, cwd = ROOT) {
  const isBatch = process.platform === "win32" && /\.(?:bat|cmd)$/i.test(command);
  const quoteWindows = (value) => /[\s&|<>^]/.test(value)
    ? `"${String(value).replace(/"/g, '\\"')}"`
    : String(value);
  const result = isBatch
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `${quoteWindows(command)} ${args.map(quoteWindows).join(" ")}`], {
      cwd,
      stdio: "inherit",
      windowsHide: true,
    })
    : spawnSync(command, args, { cwd, stdio: "inherit", windowsHide: true });
  if (result.error) fail(`${command} failed: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} exited with code ${result.status}`);
}

function gradleCommand() {
  return process.env.PI_GRADLE || (process.platform === "win32" ? "gradle.bat" : "gradle");
}

function buildPlugin() {
  log("Building standalone plugin...");
  run(gradleCommand(), ["buildPlugin", "--no-daemon"], PLUGIN_ROOT);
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
  const file = path.join(executableRoot(executable), "product-info.json");
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (info.dataDirectoryName) return info;
  } catch {
    // An explicit error below gives the user the installation path to inspect.
  }
  fail(`PyCharm product-info.json is missing or invalid: ${file}`);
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

function javaTool() {
  const name = process.platform === "win32" ? "jar.exe" : "jar";
  return process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", name) : name;
}

function archiveEntries(archive) {
  const result = spawnSync(javaTool(), ["tf", archive], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) fail(`Invalid PyCharm plugin ZIP: ${archive}`);
  return String(result.stdout).split(/\r?\n/).filter(Boolean);
}

function validateArchive(archive) {
  for (const entry of archiveEntries(archive)) {
    const normalized = entry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[a-z]:\//i.test(normalized) || normalized.split("/").includes("..")) {
      fail(`Plugin ZIP contains an unsafe path: ${entry}`);
    }
  }
}

function hasDescriptor(directory) {
  if (fs.existsSync(path.join(directory, "META-INF", "plugin.xml"))) return true;
  let jars;
  try {
    jars = fs.readdirSync(path.join(directory, "lib")).filter((name) => name.endsWith(".jar"));
  } catch {
    return false;
  }
  return jars.some((name) => {
    const result = spawnSync(javaTool(), ["tf", path.join(directory, "lib", name)], { encoding: "utf8", windowsHide: true });
    return result.status === 0 && String(result.stdout).split(/\r?\n/).includes("META-INF/plugin.xml");
  });
}

function extractedPlugin(staging) {
  if (hasDescriptor(staging)) return staging;
  const children = fs.readdirSync(staging, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (children.length === 1) {
    const nested = path.join(staging, children[0].name);
    if (hasDescriptor(nested)) return nested;
  }
  fail("Plugin ZIP does not contain META-INF/plugin.xml");
}

function replaceDirectory(source, destination) {
  const backup = `${destination}.backup-${process.pid}`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) fs.renameSync(destination, backup);
  try {
    fs.renameSync(source, destination);
    if (!hasDescriptor(destination)) fail("Installed plugin failed descriptor validation");
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(destination, { recursive: true, force: true });
    if (fs.existsSync(backup)) fs.renameSync(backup, destination);
    throw error;
  }
}

function installArchive(archive, executable, dryRun, env = process.env) {
  validateArchive(archive);
  const pluginsRoot = path.join(dataRoot(executable, env), "plugins");
  const destination = path.join(pluginsRoot, "pi-pycharm-plugin");
  log(`${dryRun ? "Would install" : "Installing"} ${archive} -> ${destination}`);
  if (dryRun) return;
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(pluginsRoot, ".pi-pycharm-plugin-"));
  try {
    run(javaTool(), ["xf", archive], staging);
    replaceDirectory(extractedPlugin(staging), destination);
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

module.exports = { dataRoot, installArchive, newestArchive, parseArgs, targets };
