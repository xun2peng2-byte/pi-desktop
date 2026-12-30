// 仅在临时目录启动真实的本机 Python 服务，测试账号由服务器命令创建。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const PYTHON = process.platform === "win32" ? "python" : "python3";
const APP = path.resolve(__dirname, "../../deploy/pi-desktop-site/sync-server/app.py");
const TEST_TIMEOUT_MS = 60_000;

/** 在全新目录创建测试账号并返回仅绑定回环地址的服务与显式清理方法。 */
async function startSyncServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-test-"));
  const env = { ...process.env, PI_SYNC_DATA: path.join(dir, "database"), PI_SYNC_PORT: "0", PYTHONUTF8: "1" };
  const username = "sync-test";
  const password = execFileSync(PYTHON, [APP, "create-user", "--generate-password"], {
    env, input: username + "\n", encoding: "utf8", timeout: TEST_TIMEOUT_MS,
  }).trim();
  const child = spawn(PYTHON, ["-u", APP], { env, stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(output, "line"), closed.then(() => { throw new Error("同步服务启动失败"); })]);
  const server = line.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  if (!server) throw new Error("同步服务未报告本机地址");
  return {
    dir, username, password, server,
    async close() {
      child.kill();
      await closed;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { startSyncServer };
