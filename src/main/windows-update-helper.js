"use strict";

// 独立运行于 Electron 的 Node 模式。只使用内置模块，更新时应用目录会被替换。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const PID_POLL_MS = 50;
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

async function waitForExit(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("更新进程号无效");
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") return;
      throw err;
    }
    await delay(PID_POLL_MS);
  }
  throw new Error("等待 PI Desktop 退出超时，未替换文件");
}

function safeRelPath(name) {
  if (typeof name !== "string" || /[\\:\0]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("更新文件路径无效：" + String(name));
  }
  return name;
}

function compileExcludePatterns(excludes) {
  return (excludes || []).map((pattern) => {
    const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`, "i");
  });
}

function isProtectedPath(rel, excludePatterns, excludeTopDirs) {
  const parts = rel.split("/");
  if (parts.length > 1 && excludeTopDirs.has(parts[0].toLowerCase())) return true;
  if (parts.length === 1 && excludeTopDirs.has(parts[0].toLowerCase())) return true;
  const base = parts[parts.length - 1];
  return excludePatterns.some((re) => re.test(base));
}

async function retryFs(action, { attempts = 12, delayMs = 100 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (attempt >= attempts || !RETRYABLE_FS_CODES.has(error?.code)) throw error;
      await delay(delayMs);
    }
  }
}

function pruneEmptyDirs(startDir, stopDir) {
  const stop = path.resolve(stopDir).toLowerCase();
  let current = path.resolve(startDir);
  while (current.toLowerCase() !== stop && current.toLowerCase().startsWith(stop + path.sep)) {
    try {
      fs.rmdirSync(current);
    } catch {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function canCleanupRoot(root, dst, cleanupRoot) {
  if (!cleanupRoot) return false;
  const resolvedRoot = path.resolve(root);
  const resolvedDst = path.resolve(dst);
  if (!path.basename(resolvedRoot).startsWith("pi-desktop-update-")) return false;
  const normRoot = resolvedRoot.toLowerCase();
  const normDst = resolvedDst.toLowerCase();
  return normDst !== normRoot && !normDst.startsWith(normRoot + path.sep);
}

async function applyInPlaceDelta({
  src, dst, backup, applyFiles = [], deleteFiles = [], excludes = [], excludeDirs = [],
  nodeRelative, verifyRuntime = false, write, execute, relaunch,
}) {
  const excludePatterns = compileExcludePatterns(excludes);
  const excludeTopDirs = new Set((excludeDirs || []).map((dir) => String(dir).toLowerCase()));
  const safeApply = applyFiles.map(safeRelPath);
  const safeDelete = deleteFiles.map((rel) => {
    safeRelPath(rel);
    if (isProtectedPath(rel, excludePatterns, excludeTopDirs)) {
      throw new Error("拒绝删除受保护路径：" + rel);
    }
    return rel;
  });

  const applySet = new Set(safeApply.map((rel) => rel.toLowerCase()));
  const touchMap = new Map();
  for (const rel of [...safeApply, ...safeDelete]) {
    const key = rel.toLowerCase();
    if (!touchMap.has(key)) touchMap.set(key, rel);
  }

  const backedUp = [];
  const newFiles = new Set();
  write("备份待变更文件（" + touchMap.size + " 项）");
  try {
    fs.mkdirSync(backup, { recursive: true });
    for (const [key, rel] of touchMap.entries()) {
      const targetFile = path.join(dst, rel);
      let exists = false;
      try {
        const stat = fs.lstatSync(targetFile);
        exists = stat.isFile() || stat.isSymbolicLink();
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
      if (exists) {
        const backupFile = path.join(backup, rel);
        fs.mkdirSync(path.dirname(backupFile), { recursive: true });
        await retryFs(() => fs.copyFileSync(targetFile, backupFile));
        backedUp.push(rel);
      } else if (applySet.has(key)) {
        newFiles.add(rel);
      }
    }
  } catch (error) {
    write("备份失败，保留原版本：" + error.message);
    await relaunch();
    throw error;
  }

  const touchedCreated = [];
  try {
    write("增量替换文件（更新 " + safeApply.length + " 项，删除 " + safeDelete.length + " 项）");
    for (const rel of safeDelete) {
      const targetFile = path.join(dst, rel);
      await retryFs(() => fs.rmSync(targetFile, { force: true }));
      pruneEmptyDirs(path.dirname(targetFile), dst);
    }
    for (const rel of safeApply) {
      const sourceFile = path.join(src, rel);
      const targetFile = path.join(dst, rel);
      if (newFiles.has(rel)) touchedCreated.push(rel);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      await retryFs(() => fs.copyFileSync(sourceFile, targetFile));
    }
    if (verifyRuntime && nodeRelative) {
      write("校验新版本");
      execute(path.join(dst, nodeRelative), [path.join(dst, "tools", "pi-runtime-worker.js"), "verify-bundle"], 0, 60000);
    }
  } catch (error) {
    write("更新失败，恢复备份：" + error.message);
    for (const rel of touchedCreated) {
      const targetFile = path.join(dst, rel);
      try {
        await retryFs(() => fs.rmSync(targetFile, { force: true }));
        pruneEmptyDirs(path.dirname(targetFile), dst);
      } catch {
        // 尽量清理部分写入的新增文件，继续恢复备份。
      }
    }
    for (const rel of backedUp) {
      const backupFile = path.join(backup, rel);
      const targetFile = path.join(dst, rel);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      await retryFs(() => fs.copyFileSync(backupFile, targetFile));
    }
    await relaunch();
    throw error;
  }
}

async function run({
  mode = "mirror", src, dst, pid, exe, nodeRelative, excludes = [], excludeDirs = [],
  applyFiles = [], deleteFiles = [], verifyRuntime = true, cleanupRoot = false, restart = true,
  signalReady = () => process.stdout.write("ready\n"),
}) {
  const root = path.dirname(src);
  const backup = path.join(root, "backup-app");
  const log = fs.openSync(path.join(root, "apply-update.log"), "a");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const write = (message) => fs.writeSync(log, new Date().toISOString() + " " + message + "\r\n");
  function execute(program, args, maxCode, timeout) {
    const result = spawnSync(program, args, {
      cwd: path.dirname(root), windowsHide: true, shell: false, stdio: ["ignore", log, log], env, timeout,
    });
    if (result.error) throw result.error;
    if (result.status === null || result.status > maxCode) {
      throw new Error(path.basename(program) + " 退出码 " + result.status);
    }
  }
  function mirror(from, to) {
    const tool = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "robocopy.exe");
    const dirs = [from, to].flatMap(dir => excludeDirs.map(name => path.join(dir, name)));
    execute(tool, [from, to, "/MIR", "/XF", ...excludes, "/XD", ...dirs,
      "/XJ", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:3", "/W:1", "/MT:8"], 7, 300000);
  }
  async function relaunch() {
    if (!restart) return;
    const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: "ignore", env });
    await once(child, "spawn");
    child.unref();
  }
  let succeeded = false;
  try {
    write("等待应用退出");
    signalReady();
    await waitForExit(pid);
    if (mode === "inplace-delta") {
      await applyInPlaceDelta({
        src, dst, backup, applyFiles, deleteFiles, excludes, excludeDirs,
        nodeRelative, verifyRuntime, write, execute, relaunch,
      });
    } else {
      write("备份当前版本");
      try {
        mirror(dst, backup);
      } catch (error) {
        write("备份失败，保留原版本：" + error.message);
        await relaunch();
        throw error;
      }
      try {
        write("替换应用文件");
        mirror(src, dst);
        if (nodeRelative) {
          write("校验新版本");
          execute(path.join(dst, nodeRelative), [path.join(dst, "tools", "pi-runtime-worker.js"), "verify-bundle"], 0, 60000);
        }
      } catch (error) {
        write("更新失败，恢复备份：" + error.message);
        mirror(backup, dst);
        await relaunch();
        throw error;
      }
    }
    write("启动新版本");
    await relaunch();
    write("更新完成");
    succeeded = true;
  } catch (error) {
    write(error.message);
    throw error;
  } finally {
    fs.closeSync(log);
    if (succeeded && canCleanupRoot(root, dst, cleanupRoot)) {
      try {
        const normRoot = path.resolve(root).toLowerCase();
        const normCwd = path.resolve(process.cwd()).toLowerCase();
        if (normCwd === normRoot || normCwd.startsWith(normRoot + path.sep)) {
          process.chdir(os.tmpdir());
        }
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // 清理失败不影响已重启的新版本。
      }
    }
  }
}

function readConfigFromArgv(argv) {
  if (argv[2] === "--config-file" && argv[3]) {
    return JSON.parse(fs.readFileSync(argv[3], "utf8"));
  }
  return JSON.parse(argv[2]);
}

if (require.main === module) {
  run(readConfigFromArgv(process.argv)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { run, waitForExit, PID_POLL_MS };
