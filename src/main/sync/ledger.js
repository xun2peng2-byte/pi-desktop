// 每账号独立的同步检查点。逐条提交已确认版本，断网后无需重传已完成的会话。
"use strict";

const { DatabaseSync } = require("node:sqlite");

/** 打开本地版本索引，返回当前游标、各条基线和持久化操作，不在索引复制聊天正文。 */
function openLedger(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS records (
    key TEXT PRIMARY KEY, rev INTEGER NOT NULL, hash TEXT, file TEXT, stamp TEXT, flag TEXT
  );
  CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, synced INTEGER NOT NULL);`);
  const update = db.prepare("INSERT OR REPLACE INTO records (key,rev,hash,file,stamp,flag) VALUES(?,?,?,?,?,?)");
  const advance = db.prepare("INSERT OR REPLACE INTO cursor (id,seq,synced) VALUES(1,?,?)");
  const position = db.prepare("SELECT seq,synced FROM cursor WHERE id=1");
  return {
    position: () => position.get() ?? { seq: 0, synced: null },
    records: () => new Map(db.prepare("SELECT * FROM records").all().map(record => [record.key, record])),
    /** 为 key 保存服务器确认的版本和磁盘特征，墓碑用空哈希表示。 */
    save(key, rev, record) {
      update.run(key, rev, record?.hash ?? null, record?.file ?? null, record?.stamp ?? null, record?.flag ?? null);
    },
    finish: seq => advance.run(seq, Date.now()),
    close: () => db.close(),
  };
}

module.exports = { openLedger };
