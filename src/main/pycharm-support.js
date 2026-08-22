"use strict";

const nodeFs = require("node:fs");
const nodePath = require("node:path");
const nodeUtil = require("node:util");
const nodeZlib = require("node:zlib");
const { execFile: nodeExecFile, spawn: nodeSpawn } = require("node:child_process");

const execFileAsync = nodeUtil.promisify(nodeExecFile);
const PYCHARM_EXECUTABLE_NAMES = Object.freeze([
  "pycharm64.exe",
  "pycharm.exe",
  "pycharm.bat",
  "pycharm.cmd",
  "pycharm.sh",
  "pycharm64",
  "pycharm",
]);
const PYCHARM_SCAN_DEPTH = 6;
const PYCHARM_PLUGIN_DESTINATION = "pi-desktop-review.zip";
const PYCHARM_GRACEFUL_STOP_MS = 6000;
const PYCHARM_FORCE_STOP_MS = 4000;
const PYCHARM_STOP_POLL_MS = 250;
const PYCHARM_RESTART_SETTLE_MS = 400;
const WINDOWS_SCRIPT_EXTENSIONS = new Set([".bat", ".cmd"]);
const PYCHARM_PROCESS_QUERY = [
  "$rows = Get-CimInstance Win32_Process -Filter \"Name LIKE 'pycharm%.exe'\" | Select-Object ProcessId, ExecutablePath, CommandLine",
  "$rows | ConvertTo-Json -Compress",
].join("; ");
const PYCHARM_COMMAND_ENV = "PI_DESKTOP_PYCHARM_COMMAND";

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => String(value)))];
}

function isPycharmExecutableName(name) {
  return PYCHARM_EXECUTABLE_NAMES.some((candidate) => candidate.toLowerCase() === String(name).toLowerCase());
}

function homeFor({ env = process.env, home = "" } = {}) {
  return home || env.HOME || env.USERPROFILE || "";
}

function pycharmSearchRoots({ platform = process.platform, env = process.env, home = "", path = nodePath, searchRoots } = {}) {
  if (Array.isArray(searchRoots)) return unique(searchRoots);
  const userHome = homeFor({ env, home });
  if (platform === "win32") {
    return unique([
      env.ProgramFiles && path.join(env.ProgramFiles, "JetBrains"),
      env.ProgramW6432 && path.join(env.ProgramW6432, "JetBrains"),
      env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "JetBrains"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "JetBrains"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "JetBrains", "Toolbox", "apps", "PyCharm"),
      env.APPDATA && path.join(env.APPDATA, "JetBrains", "Toolbox", "apps", "PyCharm"),
    ]);
  }
  if (platform === "darwin") {
    return unique([
      "/Applications",
      "/System/Applications",
      userHome && path.join(userHome, "Applications"),
      userHome && path.join(userHome, "Library", "Application Support", "JetBrains", "Toolbox", "apps", "PyCharm"),
    ]);
  }
  return unique([
    "/opt",
    "/usr/local",
    "/snap/pycharm-community/current/bin",
    "/snap/pycharm-professional/current/bin",
    userHome && path.join(userHome, ".local", "share", "JetBrains", "Toolbox", "apps", "PyCharm"),
    userHome && path.join(userHome, ".cache", "JetBrains", "Toolbox", "apps", "PyCharm"),
  ]);
}

function appExecutable(appPath, { path = nodePath, fs = nodeFs } = {}) {
  const names = ["pycharm", "pycharm64", "pycharm.sh"];
  const candidates = names.map((name) => path.join(appPath, "Contents", "MacOS", name));
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function scanPycharmRoot(root, options, output, depth = 0) {
  const { fs = nodeFs, path = nodePath, platform = process.platform } = options;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isFile() && isPycharmExecutableName(entry.name)) output.push(target);
    if (!entry.isDirectory()) continue;
    if (platform === "darwin" && entry.name.toLowerCase().endsWith(".app")) {
      const executable = appExecutable(target, options);
      if (executable) output.push(executable);
      continue;
    }
    if (depth < PYCHARM_SCAN_DEPTH) scanPycharmRoot(target, options, output, depth + 1);
  }
}

function normalizePycharmExecutable(candidate, { platform = process.platform, fs = nodeFs, path = nodePath } = {}) {
  if (typeof candidate !== "string" || !candidate) return null;
  const resolved = path.resolve(candidate);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    if (platform === "darwin" && resolved.toLowerCase().endsWith(".app")) return appExecutable(resolved, { fs, path });
    const names = platform === "win32" ? ["pycharm64.exe", "pycharm.exe", "pycharm.bat"] : ["pycharm.sh", "pycharm"];
    return names.map((name) => path.join(resolved, "bin", name)).find((file) => fs.existsSync(file)) || null;
  }
  return isPycharmExecutableName(path.basename(resolved)) ? resolved : null;
}

function findPycharmExecutables(options = {}) {
  const output = [];
  for (const root of pycharmSearchRoots(options)) scanPycharmRoot(root, options, output);
  return unique(output.map((candidate) => normalizePycharmExecutable(candidate, options)));
}

function parseRegistryInstallLocations(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:\([^)]*\)|InstallLocation|InstallDir)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i))
    .filter(Boolean)
    .map((match) => match[1]);
}

function isPycharmConfigName(name) {
  return /^PyCharm(?:CE|Community|Professional)?(?:\d|$)/i.test(String(name || ""));
}

function pycharmConfigRoots({ platform = process.platform, env = process.env, home = "", fs = nodeFs, path = nodePath } = {}) {
  const userHome = homeFor({ env, home });
  const bases = platform === "win32"
    ? [env.APPDATA && path.join(env.APPDATA, "JetBrains")]
    : platform === "darwin"
      ? [userHome && path.join(userHome, "Library", "Application Support", "JetBrains")]
      : [
          env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, "JetBrains"),
          userHome && path.join(userHome, ".config", "JetBrains"),
          userHome && path.join(userHome, ".local", "share", "JetBrains"),
        ];
  const roots = [];
  for (const base of unique(bases)) {
    let entries;
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory() && isPycharmConfigName(entry.name)) roots.push(path.join(base, entry.name));
    }
  }
  return unique(roots);
}

function findPycharmPluginArtifact({ appRoot, env = process.env, fs = nodeFs, path = nodePath } = {}) {
  const distributions = appRoot && path.join(appRoot, "pycharm-plugin", "build", "distributions");
  const candidates = [
    env.PI_DESKTOP_PYCHARM_PLUGIN,
    appRoot && path.join(appRoot, "pycharm-plugin", PYCHARM_PLUGIN_DESTINATION),
    distributions,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate === distributions) {
      let names;
      try { names = fs.readdirSync(candidate).filter((name) => name.endsWith(".zip")).sort().reverse(); } catch { names = []; }
      const found = names.find((name) => {
        const file = path.join(candidate, name);
        return isPycharmPluginFile(file, { fs });
      });
      if (found) return path.join(candidate, found);
    } else if (isPycharmPluginFile(candidate, { fs })) {
      return candidate;
    }
  }
  return null;
}

function isPycharmPluginFile(file, { fs = nodeFs } = {}) {
  try { return fs.statSync(file).isFile() && isPycharmPluginArchive(fs.readFileSync(file)); } catch { return false; }
}

function zipEntries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buffer.length) throw new Error("PyCharm 插件 ZIP 缺少中央目录");
  const count = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralOffset = buffer.readUInt32LE(end + 16);
  if (centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error("不支持 ZIP64 格式的 PyCharm 插件");
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("PyCharm 插件 ZIP 中央目录损坏");
    const flags = buffer.readUInt16LE(cursor + 8);
    const compression = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameSize = buffer.readUInt16LE(cursor + 28);
    const extraSize = buffer.readUInt16LE(cursor + 30);
    const commentSize = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameSize).toString("utf8");
    entries.push({ commentSize, compressedSize, compression, flags, localOffset, name, uncompressedSize, extraSize });
    cursor += 46 + nameSize + extraSize + commentSize;
  }
  return entries;
}

function zipEntryData(buffer, entry) {
  if (entry.flags & 1) throw new Error("不支持加密的 PyCharm 插件 ZIP");
  const local = entry.localOffset;
  if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error("PyCharm 插件 ZIP 文件头损坏");
  const nameSize = buffer.readUInt16LE(local + 26);
  const extraSize = buffer.readUInt16LE(local + 28);
  const start = local + 30 + nameSize + extraSize;
  const compressed = buffer.subarray(start, start + entry.compressedSize);
  if (entry.compression === 0) return compressed;
  if (entry.compression === 8) return nodeZlib.inflateRawSync(compressed);
  throw new Error(`不支持 ZIP 压缩方式 ${entry.compression}`);
}

function isPycharmPluginArchive(buffer) {
  const entries = zipEntries(buffer);
  if (entries.some((entry) => safeZipName(entry.name) === "META-INF/plugin.xml")) return true;
  return entries.some((entry) => {
    const name = safeZipName(entry.name);
    if (entry.name.endsWith("/") || !/(^|\/)lib\/[^/]+\.jar$/i.test(name)) return false;
    try {
      return isPycharmPluginArchive(zipEntryData(buffer, entry));
    } catch {
      return false;
    }
  });
}

function safeZipName(name) {
  const normalized = String(name || "").replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-z]:\//i.test(normalized)) throw new Error("PyCharm 插件 ZIP 包含非法路径");
  if (normalized.split("/").includes("..")) throw new Error("PyCharm 插件 ZIP 包含越界路径");
  return normalized;
}

function extractPycharmPlugin(artifact, destination, { fs = nodeFs, path = nodePath } = {}) {
  const buffer = fs.readFileSync(artifact);
  for (const entry of zipEntries(buffer)) {
    const name = safeZipName(entry.name);
    const target = path.join(destination, name);
    if (name.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, zipEntryData(buffer, entry));
  }
}

function pluginRoot(staging, { fs = nodeFs, path = nodePath } = {}) {
  if (hasPycharmPluginDescriptor(staging, { fs, path })) return staging;
  const children = fs.readdirSync(staging, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (children.length !== 1) return null;
  const nested = path.join(staging, children[0].name);
  return hasPycharmPluginDescriptor(nested, { fs, path }) ? nested : null;
}

function hasPycharmPluginDescriptor(root, { fs = nodeFs, path = nodePath } = {}) {
  const descriptor = path.join(root, "META-INF", "plugin.xml");
  try {
    if (fs.statSync(descriptor).isFile()) return true;
  } catch {
    // 缺少描述文件或条目不是可读文件。
  }
  let entries;
  try { entries = fs.readdirSync(path.join(root, "lib"), { withFileTypes: true }); } catch { return false; }
  return entries.some((entry) => {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jar")) return false;
    try { return isPycharmPluginArchive(fs.readFileSync(path.join(root, "lib", entry.name))); } catch { return false; }
  });
}

function pathExists(target, fs = nodeFs) {
  try { fs.lstatSync(target); return true; } catch { return false; }
}

function removePycharmPath(target, fs = nodeFs) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function replacePycharmPlugin(source, destination, { fs = nodeFs, path = nodePath } = {}) {
  const backup = `${destination}.backup-${process.pid}-${Date.now()}`;
  let oldMoved = false;
  let newMoved = false;
  try {
    if (pathExists(destination, fs)) {
      fs.renameSync(destination, backup);
      oldMoved = true;
    }
    fs.renameSync(source, destination);
    newMoved = true;
    if (!hasPycharmPluginDescriptor(destination, { fs, path })) throw new Error("PyCharm 插件目录校验失败");
    return { backup: oldMoved ? backup : null, destination };
  } catch (error) {
    if (newMoved && pathExists(destination, fs)) {
      try { removePycharmPath(destination, fs); } catch { /* 保留原始安装错误。 */ }
    }
    if (oldMoved && !pathExists(destination, fs)) {
      try { fs.renameSync(backup, destination); } catch { /* 原目录无法恢复时保留原始错误。 */ }
    }
    throw error;
  }
}

function commitPycharmReplacement(replacement, fs = nodeFs) {
  if (!replacement.backup) return;
  try { removePycharmPath(replacement.backup, fs); } catch { /* 新插件已安装，遗留备份不阻断导入。 */ }
}

function rollbackPycharmReplacement(replacement, fs = nodeFs) {
  if (pathExists(replacement.destination, fs)) removePycharmPath(replacement.destination, fs);
  if (replacement.backup && pathExists(replacement.backup, fs)) {
    fs.renameSync(replacement.backup, replacement.destination);
  }
}

function assertPycharmPluginInstallable({ artifact, configRoots, fs = nodeFs } = {}) {
  if (!artifact || !fs.existsSync(artifact)) throw new Error("缺少 PyCharm 插件 ZIP，请先完成插件构建");
  if (!Array.isArray(configRoots) || !configRoots.length) {
    throw new Error("未找到 PyCharm 配置目录，请先启动一次 PyCharm 后重试");
  }
}

function installPycharmPlugin({ artifact, configRoots, fs = nodeFs, path = nodePath } = {}) {
  assertPycharmPluginInstallable({ artifact, configRoots, fs });
  const installed = [];
  const replacements = [];
  try {
    for (const configRoot of configRoots) {
      const pluginsRoot = path.join(configRoot, "plugins");
      fs.mkdirSync(pluginsRoot, { recursive: true });
      const staging = fs.mkdtempSync(path.join(pluginsRoot, ".pi-desktop-review-"));
      try {
        extractPycharmPlugin(artifact, staging, { fs, path });
        const source = pluginRoot(staging, { fs, path });
        if (!source) throw new Error("PyCharm 插件 ZIP 缺少 META-INF/plugin.xml");
        const destination = path.join(pluginsRoot, PYCHARM_PLUGIN_DESTINATION.replace(/\.zip$/i, ""));
        try {
          replacements.push(replacePycharmPlugin(source, destination, { fs, path }));
        } catch (error) {
          if (error?.code === "EPERM" || error?.code === "EACCES") {
            throw new Error(`无法覆盖现有 PyCharm 插件目录：${destination}。PyCharm 可能正在运行并锁定该目录，请关闭 PyCharm 后重试（${error.code}）`);
          }
          throw error;
        }
        installed.push(destination);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
    for (const replacement of replacements) commitPycharmReplacement(replacement, fs);
  } catch (error) {
    for (const replacement of replacements.reverse()) {
      try { rollbackPycharmReplacement(replacement, fs); } catch { /* 保留首个安装错误。 */ }
    }
    throw error;
  }
  return { installed, restartRequired: true };
}

function runProcessCommand(file, args, { execFile = execFileAsync, allowExitCodes = [] } = {}) {
  return execFile(file, args, { windowsHide: true, timeout: 15 * 1000 })
    .then((result) => ({ stdout: String((result && result.stdout) || "") }))
    .catch((error) => {
      if (!allowExitCodes.includes(error && error.code)) throw error;
      return { stdout: String((error && error.stdout) || "") };
    });
}

const delayMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parsePycharmProcessPids(stdout, { command, path = nodePath } = {}) {
  const parsed = JSON.parse(String(stdout || "").trim() || "[]");
  const processes = parsed == null ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const pathApi = path.win32 || path;
  const target = pathApi.normalize(pathApi.resolve(command));
  const targetLower = target.toLowerCase();
  const targetDir = pathApi.dirname(target).toLowerCase();
  const isScript = WINDOWS_SCRIPT_EXTENSIONS.has(pathApi.extname(target).toLowerCase());
  return [...new Set(processes
    .filter((process) => {
      const executable = String(process && process.ExecutablePath || "");
      if (!executable) return false;
      const executablePath = pathApi.normalize(pathApi.resolve(executable));
      if (executablePath.toLowerCase() === targetLower) return true;
      if (!isScript) return false;
      const sameInstall = pathApi.dirname(executablePath).toLowerCase() === targetDir
        && /^pycharm(?:64)?\.exe$/i.test(pathApi.basename(executablePath));
      const commandLine = String(process.CommandLine || "").replaceAll("/", "\\").toLowerCase();
      return sameInstall || commandLine.includes(targetLower);
    })
    .map((process) => Number(process && process.ProcessId))
    .filter((pid) => Number.isInteger(pid) && pid > 0))];
}

function escapePgrepPattern(value) {
  return String(value).replace(/[.+*?^${}()|[\]\\]/g, "\\$&");
}

function pycharmProcessMarker(command, { path = nodePath } = {}) {
  if (typeof command !== "string" || !command) return null;
  return path.resolve(command, "..", "..");
}

async function listPycharmPids({ platform = process.platform, command, path = nodePath, execFile } = {}) {
  if (platform === "win32") {
    if (!command) throw new TypeError("PyCharm executable is required");
    const { stdout } = await runProcessCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", PYCHARM_PROCESS_QUERY],
      { execFile },
    );
    return parsePycharmProcessPids(stdout, { command, path });
  }
  const marker = pycharmProcessMarker(command, { path });
  if (!marker) return [];
  const { stdout } = await runProcessCommand(
    "pgrep",
    ["-f", escapePgrepPattern(marker)],
    { execFile, allowExitCodes: [1] },
  );
  return String(stdout || "")
    .split(/\s+/)
    .map((value) => Number(value))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function stopPycharmProcesses({ platform = process.platform, command, path = nodePath, execFile } = {}) {
  let pids = await listPycharmPids({ platform, command, path, execFile });
  if (!pids.length) return { stopped: false, pids: [] };
  const signal = async (pid, force) => {
    if (platform === "win32") {
      const args = force ? ["/F", "/T", "/PID", String(pid)] : ["/PID", String(pid)];
      await runProcessCommand("taskkill", args, { execFile });
      return;
    }
    await runProcessCommand("kill", force ? ["-9", String(pid)] : [String(pid)], { execFile });
  };
  for (const pid of pids) await signal(pid, false);
  const gracefulDeadline = Date.now() + PYCHARM_GRACEFUL_STOP_MS;
  while (Date.now() < gracefulDeadline) {
    pids = await listPycharmPids({ platform, command, path, execFile });
    if (!pids.length) break;
    await delayMs(PYCHARM_STOP_POLL_MS);
  }
  if (pids.length) {
    for (const pid of pids) await signal(pid, true);
    const forceDeadline = Date.now() + PYCHARM_FORCE_STOP_MS;
    while (Date.now() < forceDeadline) {
      pids = await listPycharmPids({ platform, command, path, execFile });
      if (!pids.length) break;
      await delayMs(PYCHARM_STOP_POLL_MS);
    }
  }
  if (pids.length) {
    throw new Error(`无法关闭正在运行的 PyCharm（PID ${pids.join(", ")}），请手动退出 PyCharm 后重试`);
  }
  return { stopped: true, pids: [] };
}

function launchPycharm(command, {
  platform = process.platform,
  path = nodePath,
  env = process.env,
  spawn = nodeSpawn,
} = {}) {
  const isScript = platform === "win32" && WINDOWS_SCRIPT_EXTENSIONS.has(path.extname(command).toLowerCase());
  const baseOptions = { detached: true, stdio: "ignore", windowsHide: platform === "win32" };
  const baseEnv = env || process.env;
  const spec = isScript
    ? {
        command: baseEnv.ComSpec || baseEnv.COMSPEC || "cmd.exe",
        args: ["/d", "/s", "/c", `""%${PYCHARM_COMMAND_ENV}%""`],
        options: {
          ...baseOptions,
          env: { ...baseEnv, [PYCHARM_COMMAND_ENV]: command },
          windowsVerbatimArguments: true,
        },
      }
    : { command, args: [], options: baseOptions };
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, spec.options);
    } catch (error) {
      reject(new Error(`重新启动 PyCharm 失败：${(error && error.message) || error}`));
      return;
    }
    child.once("error", (error) => reject(new Error(`重新启动 PyCharm 失败：${error.message || error}`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

async function restartPycharmPlugin({
  artifact,
  configRoots,
  command,
  platform = process.platform,
  fs = nodeFs,
  path = nodePath,
  execFile,
  spawn,
  settleMs = PYCHARM_RESTART_SETTLE_MS,
} = {}) {
  assertPycharmPluginInstallable({ artifact, configRoots, fs });
  const stop = await stopPycharmProcesses({ platform, command, path, execFile });
  let install;
  try {
    if (stop.stopped && settleMs > 0) {
      // 进程退出后句柄释放存在延迟，稍等片刻再覆盖插件目录。
      await delayMs(settleMs);
    }
    install = installPycharmPlugin({ artifact, configRoots, fs, path });
  } catch (error) {
    if (stop.stopped) await launchPycharm(command, { platform, path, spawn });
    throw error;
  }
  if (stop.stopped) await launchPycharm(command, { platform, path, spawn });
  return { ...install, restarted: stop.stopped };
}

module.exports = {
  PYCHARM_EXECUTABLE_NAMES,
  PYCHARM_PLUGIN_DESTINATION,
  findPycharmExecutables,
  findPycharmPluginArtifact,
  installPycharmPlugin,
  listPycharmPids,
  normalizePycharmExecutable,
  parsePycharmProcessPids,
  parseRegistryInstallLocations,
  pycharmConfigRoots,
  pycharmSearchRoots,
  restartPycharmPlugin,
  stopPycharmProcesses,
};
