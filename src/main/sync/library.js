// 账号会话库。只扫描应用会话目录，按磁盘特征跳过未改动正文，每次只加载一个待传文件。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { findSessionFiles } = require("../session-files");
const { chatKey, parseChat, serializeChat, dataHash, conflictCopy } = require("./transcript");
const { preferences, withPreference } = require("./preferences");

const fsp = fs.promises;
const stampOf = stat => [stat.size, stat.mtimeMs, stat.ctimeMs].join("-");
const flagOf = (config, file) => config.archived?.includes(file) ? "archived" :
  config.pinned?.includes(file) ? "pinned" : "normal";

/** 为单个文件替换互斥的置顶和归档状态；没有变化时避免重写整份配置。 */
function saveFlag(store, file, flag) {
  const config = store.load();
  if (flagOf(config, file) === flag) return;
  const pinned = (config.pinned || []).filter(item => item !== file);
  const archived = (config.archived || []).filter(item => item !== file);
  if (flag === "pinned") pinned.push(file);
  if (flag === "archived") archived.push(file);
  store.writeStrict({ ...config, pinned, archived });
}

/** 确认文件未被替换或追加。重新读取仅用于发起上传和处理有冲突的会话。 */
async function readChat(record) {
  const stat = await fsp.lstat(record.file);
  if (!stat.isFile() || stampOf(stat) !== record.stamp) throw new Error("会话已变更，请重新同步");
  const text = await fsp.readFile(record.file, "utf8");
  const chat = parseChat(text, record.flag, stat.mtimeMs);
  if (stampOf(await fsp.lstat(record.file)) !== record.stamp) throw new Error("会话仍在写入，请稍后同步");
  return chat;
}

/** 未改动的文件复用上次确认的身份和摘要，不缓存完整聊天正文。 */
async function inspect(file, config, previous) {
  const stat = await fsp.lstat(file);
  if (!stat.isFile()) throw new Error("会话路径无效 " + file);
  const record = { file, stamp: stampOf(stat), flag: flagOf(config, file) };
  if (previous?.stamp === record.stamp && previous.flag === record.flag) return previous;
  const chat = await readChat(record);
  if (!chat && previous) throw new Error("原有会话为空，已中止同步 " + file);
  if (!chat) return null;
  return { ...record, key: chatKey(chat.data.id), hash: dataHash(chat.data) };
}

/** 严格枚举会话和偏好。目录不可访问时抛错，避免误将整库作为删除提交。 */
async function scanLibrary(root, config, baseline) {
  if (!(await fsp.lstat(root)).isDirectory()) throw new Error("会话目录不可用 " + root);
  const files = await findSessionFiles(root, { strict: true });
  const previous = new Map([...baseline.values()].filter(row => row.file).map(row => [row.file, row]));
  const records = new Map();
  for (const file of files) {
    const record = await inspect(file, config, previous.get(file));
    if (!record) continue;
    if (records.has(record.key)) throw new Error("检测到重复的会话编号，请检查 " + file);
    records.set(record.key, record);
  }
  for (const [key, data] of preferences(config)) records.set(key, { data, hash: dataHash(data) });
  return records;
}

/** 复核读取快照后才提交替换，防止网络等待期间覆盖本机新增记录或当前聊天。 */
function checkTarget(context, file, record) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!record && stat) throw new Error("同名会话已存在，请重新同步");
  if (record && (!stat?.isFile() || stampOf(stat) !== record.stamp ||
      flagOf(context.config.load(), file) !== record.flag)) throw new Error("本机会话已变更，请重新同步");
  return context.release(file);
}

/** 在目标目录原子安装 Pi 记录；在线频道占用时返回 false 并保留待同步版本。 */
async function installChat(context, data, original) {
  const key = chatKey(data.id);
  const file = original?.file ?? path.join(context.root, key + ".jsonl");
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    const cwd = original?.cwd || context.emptyCwd;
    await fsp.writeFile(tmp, serializeChat(data, cwd), { mode: 0o600, flag: "wx" });
    const time = new Date(data.modified);
    await fsp.utimes(tmp, time, time);
    if (!checkTarget(context, file, original)) return false;
    fs.renameSync(tmp, file);
    saveFlag(context.config, file, data.flag);
    context.invalidate(file);
    return { file, key, stamp: stampOf(fs.statSync(file)), flag: data.flag, hash: dataHash(data) };
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/** 远端删除移入同目录的隐藏恢复文件，既不参与扫描也不覆盖历史备份。 */
function removeChat(context, record) {
  if (!record) return null;
  if (!checkTarget(context, record.file, record)) return false;
  const destination = path.join(path.dirname(record.file), ".sync-deleted-" + randomUUID());
  fs.renameSync(record.file, destination);
  saveFlag(context.config, record.file, "normal");
  context.invalidate(record.file);
  return null;
}

/** 从本机空间复制用户主动选择导入的内容，保留账号已有的同 ID 不同内容。 */
async function importLibrary(context, source, records) {
  const incoming = await scanLibrary(source.root, source.config, new Map());
  let imported = 0;
  let conflicts = 0;
  for (const [key, item] of incoming) {
    const existing = records.get(key);
    if (!item.file || existing?.hash === item.hash) continue;
    const { data } = await readChat(item);
    const copy = existing ? conflictCopy(data) : data;
    if (!await installChat(context, copy)) throw new Error("无法写入正在使用的会话");
    imported++;
    if (existing) conflicts++;
  }
  const merged = [...preferences(source.config)].reduce(
    (next, [key, data]) => withPreference(next, key, data), context.config.read());
  context.config.writeStrict(merged);
  return { imported, conflicts };
}

module.exports = { scanLibrary, readChat, installChat, removeChat, importLibrary, saveFlag };
