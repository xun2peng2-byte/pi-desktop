"use strict";

// 独立运行于 Electron 的 Node 模式。只使用内置模块，更新时应用目录会被替换。
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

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
    await delay(250);
  }
  throw new Error("等待 PI Desktop 退出超时，未替换文件");
}

async function run({ src, dst, pid, exe, nodeRelative, excludes, excludeDirs, restart = true }) {
  const root = path.dirname(src);
  const backup = path.join(root, "backup-app");
  const log = fs.openSync(path.join(root, "apply-update.log"), "a");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const write = (message) => fs.writeSync(log, new Date().toISOString() + " " + message + "\r\n");
  function execute(program, args, maxCode, timeout) {
    const result = spawnSync(program, args, {
      cwd: root, windowsHide: true, shell: false, stdio: ["ignore", log, log], env, timeout,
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
  try {
    write("等待应用退出");
    process.stdout.write("ready\n");
    await waitForExit(pid);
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
    write("启动新版本");
    await relaunch();
    write("更新完成");
  } catch (error) {
    write(error.message);
    throw error;
  } finally {
    fs.closeSync(log);
  }
}

if (require.main === module) {
  run(JSON.parse(process.argv[2])).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
