// 以每条记录的已确认版本为共同基线。变更清单只用于发现更新，写入必须通过服务端版本比较。
"use strict";

const { preferences, preferenceData, withPreference } = require("./preferences");
const { chatKey, remoteChat, dataHash, conflictCopy } = require("./transcript");
const { readChat, scanLibrary, installChat, removeChat, importLibrary, saveFlag } = require("./library");

const hashOf = item => item?.hash ?? null;
const DEFERRED = Object.freeze({ pending: 1 });

/** 为上传重新读取磁盘快照，避免将网络等待期间的变化误记为已发送。 */
async function upload(context, item, rev) {
  const { key, local } = item;
  const data = local?.file ? (await readChat(local)).data : local?.data ?? null;
  if (dataHash(data) !== hashOf(local)) throw new Error("本机记录已变更，请重新同步");
  const confirmed = await context.client.put(key, rev, data);
  context.ledger.save(key, confirmed, local);
  return { sent: 1 };
}

/** 偏好按字段合并。首次以云端为准，之后同时修改同一项以本次主动提交为准。 */
function receivePreference(context, item, data) {
  const { key, local, change, base } = item;
  const current = context.config.load();
  const value = preferences(current).get(key) ?? null;
  if (dataHash(value) !== hashOf(local)) return DEFERRED;
  const next = data === null ? null : preferenceData(key, data.value);
  const hash = dataHash(next);
  if (base && local && hash !== local.hash && local.hash !== base.hash) return upload(context, item, change.rev);
  if (hash !== hashOf(local)) context.config.writeStrict(withPreference(current, key, next));
  context.ledger.save(key, change.rev, { hash });
  return { received: Number(hash !== hashOf(local)) };
}

/** 只变更置顶或归档时不改写文件，保留正在使用的内核、项目和上下文。 */
function receiveFlag(context, item, data) {
  const { local, change, key } = item;
  saveFlag(context.config, local.file, data.flag);
  context.ledger.save(key, change.rev, { ...local, flag: data.flag, hash: dataHash(data) });
  return { received: 1 };
}

/** 在同一记录离线分叉时先保存本地副本，再接收远端版本。副本使用新 ID 独立同步。 */
async function preserveConflict(context, data) {
  const copy = conflictCopy(data);
  const record = await installChat(context, copy);
  if (!record) throw new Error("冲突副本被占用");
  return { key: chatKey(copy.id), local: record };
}

/** 对处于使用中的记录保留本地和远端两份原文，等频道释放后再应用。 */
async function receiveChat(context, item, source) {
  const { key, local, change } = item;
  const data = source === null ? null : remoteChat(key, source);
  const hash = dataHash(data);
  if (hash === hashOf(local)) {
    context.ledger.save(key, change.rev, local);
    return {};
  }
  const chat = local ? await readChat(local) : null;
  if (chat && data && dataHash({ ...chat.data, flag: data.flag }) === hash) return receiveFlag(context, item, data);
  return replaceChat(context, item, { data, chat });
}

/** 文件实际变动时才释放空闲频道。已挂载的活跃频道不允许被整体替换。 */
async function replaceChat(context, item, { data, chat }) {
  const { key, local, change, base } = item;
  if (local && !context.release(local.file)) return DEFERRED;
  const divergent = chat && hashOf(local) !== hashOf(base);
  const copy = divergent ? await preserveConflict(context, chat.data) : null;
  const original = local && { ...local, cwd: chat.head.cwd };
  const written = data ? await installChat(context, data, original) : removeChat(context, local);
  if (written === false) return DEFERRED;
  context.ledger.save(key, change.rev, written);
  if (copy) await upload(context, copy, 0);
  return { conflicts: Number(!!copy), received: 1, sent: Number(!!copy) };
}

/** 没有云端新版本时只上传有改动的数据。缺省偏好（例如本地自定义主题）不等于删除偏好。 */
function sendChanges(context, item) {
  const { key, base, local } = item;
  if (!local && key.startsWith("prefs-")) return {};
  if (hashOf(base) !== hashOf(local)) return upload(context, item, base?.rev ?? 0);
  if (local?.file && local.stamp !== base.stamp) context.ledger.save(key, base.rev, local);
  return {};
}

/** 逐项对比，不根据客户端时间决胜。未变动的项目无需下载正文。 */
async function reconcile(context, item) {
  const { key, base, change } = item;
  if (!change || change.rev === base?.rev) return sendChanges(context, item);
  if (base && change.rev < base.rev) throw new Error("同步版本已回退，请检查服务器");
  const data = change.deleted ? null : await context.client.get(change);
  if (key.startsWith("chat-")) return receiveChat(context, item, data);
  return receivePreference(context, item, data);
}

/** 统计本轮的变更和待处理项，便于展示部分完成的原因。 */
function addCounts(counts, delta) {
  return Object.fromEntries(Object.entries(counts).map(([key, n]) => [key, n + (delta[key] || 0)]));
}

/** 完成一轮双向增量同步。存在占用时保留旧游标，已确认条目由独立版本去重。 */
async function synchronize(context) {
  const { ledger, client } = context;
  const since = ledger.position().seq;
  const manifest = await client.changes(since);
  const changes = new Map(manifest.items.map(change => [change.key, change]));
  const baseline = ledger.records();
  const records = await scanLibrary(context.root, context.config.load(), baseline);
  const keys = new Set([...changes.keys(), ...records.keys(), ...baseline.keys()]);
  const oversized = [];
  let counts = { received: 0, sent: 0, pending: 0, conflicts: 0 };
  for (const key of keys) {
    const item = { key, change: changes.get(key), base: baseline.get(key), local: records.get(key) };
    try {
      counts = addCounts(counts, await reconcile(context, item));
    } catch (error) {
      if (error.code !== "SYNC_ITEM_TOO_LARGE") throw error;
      oversized.push(item.local?.file ?? key);
    }
  }
  if (oversized.length) throw new Error(`${oversized.length} 条记录超过服务器大小上限，未上传，原文保留在本机。\n${oversized.join("\n")}`);
  if (!counts.pending) ledger.finish(manifest.seq);
  return counts;
}

/** 用户明确发起导入时先拉取最新状态，再合并本机空间并把合并结果提交到账号。 */
async function importLocal(context, source) {
  const before = await synchronize(context);
  if (before.pending) throw new Error("有会话正等待远端更新，请切换会话后再导入");
  const records = await scanLibrary(context.root, context.config.load(), context.ledger.records());
  const result = await importLibrary(context, source, records);
  const after = await synchronize(context);
  return { ...addCounts(before, after), imported: result.imported, conflicts: before.conflicts + result.conflicts + after.conflicts };
}

module.exports = { synchronize, importLocal };
