"use strict";

const crypto = require("node:crypto");

// 控制台事务使用独占连接，绝不借用元数据、网格或其它控制台的共享连接。
function createConsoleTransactions({ adapters, sourceById, effectiveConfig, applySessionScope, enqueueQuery }) {
  const transactions = new Map();
  const supported = new Set(["mysql", "postgres", "mssql", "sqlite", "oracle"]);

  function get(token, sourceId, owner) {
    const tx = transactions.get(token);
    if (!tx || tx.sourceId !== sourceId || tx.owner !== owner) throw new Error("事务已结束或不属于当前控制台，请重新开始事务");
    return tx;
  }

  async function close(tx) {
    if (!transactions.delete(tx.token)) return;
    if (tx.sender && tx.onDestroy) {
      tx.sender.removeListener("destroyed", tx.onDestroy);
      tx.sender.removeListener("did-start-navigation", tx.onDestroy);
    }
    await tx.adapter.closeRaw(tx.raw);
  }

  async function begin(sourceId, db, schema, owner, sender) {
    const source = sourceById(sourceId);
    if (source.readOnly) throw new Error("只读数据源不能开始写事务");
    if (!supported.has(source.type)) throw new Error("此数据源不支持独占连接的手动事务");
    const adapter = adapters[source.type];
    const raw = await adapter.createRaw(effectiveConfig(source));
    const tx = { token: crypto.randomUUID(), sourceId, type: source.type, db: db || null, schema: schema || null, owner, adapter, raw };
    try {
      await applySessionScope({ type: source.type, adapter, raw, sessionDb: source.database || null, sessionSchema: null }, tx.db, tx.schema);
      if (adapter.attachErrorHandler) adapter.attachErrorHandler(raw, () => { close(tx).catch(() => {}); });
      await adapter.txBegin(raw);
      transactions.set(tx.token, tx);
      if (sender && typeof sender.on === "function") {
        tx.sender = sender;
        tx.onDestroy = () => { abort(tx.token).catch(() => {}); };
        sender.on("destroyed", tx.onDestroy);
        sender.on("did-start-navigation", tx.onDestroy);
      }
      return { transactionId: tx.token };
    } catch (error) {
      await adapter.closeRaw(raw);
      throw error;
    }
  }

  async function finish(sourceId, token, owner, action) {
    return enqueueQuery(sourceId, async () => {
      const tx = get(token, sourceId, owner);
      try {
        await (action === "commit" ? tx.adapter.txCommit(tx.raw) : tx.adapter.txRollback(tx.raw));
        return {};
      } catch (error) {
        throw new Error(`${action === "commit" ? "提交结果不确定" : "回滚失败"}；连接已关闭，请检查数据库：${error.message}`);
      } finally {
        await close(tx);
      }
    });
  }

  async function abort(token) {
    const tx = transactions.get(token);
    if (tx) await close(tx); // 断线即由数据库回滚未提交事务
  }

  async function closeSource(sourceId) {
    return enqueueQuery(sourceId, async () => {
      for (const tx of [...transactions.values()]) if (tx.sourceId === sourceId) await abort(tx.token);
    });
  }

  function shutdown() {
    for (const tx of [...transactions.values()]) abort(tx.token).catch(() => {});
  }

  return { begin, get, finish, abort, closeSource, shutdown };
}

module.exports = { createConsoleTransactions };
