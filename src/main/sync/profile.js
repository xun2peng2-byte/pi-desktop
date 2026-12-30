// 在 Electron 启动前选择独立账号目录。指针只保存经系统加密的设备密钥，不保存密码。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { serverUrl, validId } = require("./connection");

const CONFIG = "pi-desktop-config.json";

/** 将服务地址和账号 ID 映射成固定安全目录名，改设备密钥不会丢失离线副本。 */
function profileDirectory(base, account) {
  const key = JSON.stringify([serverUrl(account.server), validId(account.id)]);
  const digest = createHash("sha256").update(key).digest("hex");
  return path.join(base, "sync-profiles", digest);
}

/** 只允许缺失文件表示首次使用。损坏或无权访问时明确报错，避免误选本机库。 */
function readOptional(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** 原子切换登录指针，绝不在普通配置文件内写入登录材料。 */
function saveAccount(file, account) {
  if (!account) return fs.unlinkSync(file);
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(account), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 读取传入 userData 下的当前空间，返回本次启动的固定路径和下次启动的切换入口。 */
function selectProfile(base) {
  const pointer = path.join(base, "sync-login.json");
  const account = readOptional(pointer);
  const directory = account === undefined ? base : profileDirectory(base, account);
  const sessions = account ? path.join(directory, "sessions") : null;
  const browser = account ? path.join(directory, "browser") : null;
  if (account) {
    fs.mkdirSync(browser, { recursive: true, mode: 0o700 });
    // 已同步的库可能被迁移或临时不可读，不能把重新创建的空目录当成整库删除。
    if (!fs.existsSync(path.join(directory, "sync.sqlite3"))) fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  }
  return {
    account, directory, browser, sessions, configFile: path.join(directory, CONFIG),
    localConfig: () => readOptional(path.join(base, CONFIG)) ?? {},
    save: value => saveAccount(pointer, value),
  };
}

module.exports = { selectProfile };
