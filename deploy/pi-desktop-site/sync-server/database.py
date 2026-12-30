"""PI Desktop 独立同步库。一个账号共享一条版本序列，删除只写入墓碑。"""
import gzip
import hashlib
import json
import re
import sqlite3
import threading
from contextlib import contextmanager

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    salt BLOB NOT NULL, password BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS devices(
    id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id),
    label TEXT NOT NULL, created INTEGER NOT NULL, digest BLOB NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS user_devices ON devices(uid,created);
CREATE TABLE IF NOT EXISTS items(
    uid TEXT NOT NULL REFERENCES users(id), key TEXT NOT NULL,
    rev INTEGER NOT NULL, data BLOB,
    PRIMARY KEY(uid,key), UNIQUE(uid,rev)
);
"""
KEY = re.compile(r"chat-[0-9a-f]{64}|prefs-[a-z0-9-]+")
MAX_JS_INTEGER = (1 << 53) - 1


class Error(Exception):
    """可安全返回客户端的请求错误，包含 HTTP 状态。"""

    def __init__(self, status, message):
        """保存状态和给用户的消息，不记录请求体。"""
        self.status = status
        super().__init__(message)


def digest(token):
    """将随机设备令牌转换成数据库查找摘要。"""
    return hashlib.sha256(token.encode()).digest()


def serialize(value):
    """返回严格 UTF-8 JSON 字节，拒绝非有限数及无效字符。"""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def revision(value):
    """校验客户端的游标或基准版本，返回可被 JS 精确表示的非负整数。"""
    if type(value) is not int or not 0 <= value <= MAX_JS_INTEGER:
        raise Error(400, "版本号无效")
    return value


class Database:
    """请求线程共享同一个 SQLite 连接，命令行可同时打开数据库。"""

    def __init__(self, root):
        """在私有数据目录创建或打开同步库，初始化失败直接终止。"""
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(root / "sync.sqlite3", check_same_thread=False)
        self.db.executescript(SCHEMA)
        self.lock = threading.Lock()

    @contextmanager
    def transaction(self, *, write=False):
        """在锁内返回数据库连接，写事务先取保留锁防止跨进程的读改写竞争。"""
        with self.lock, self.db as db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def close(self):
        """服务停止后关闭连接。"""
        self.db.close()

    @staticmethod
    def identity(db, token):
        """在调用方事务内校验令牌，返回账号及设备标识。撤销后立即拒绝。"""
        row = db.execute(
            """SELECT users.id,users.name,devices.id FROM devices JOIN users ON users.id=devices.uid
               WHERE devices.digest=?""", (digest(token),)
        ).fetchone()
        if not row:
            raise Error(401, "设备密钥无效或已撤销，请重新登录")
        return dict(id=row[0], username=row[1], device=row[2])

    def check(self, token):
        """在读取较大请求体之前验证令牌，返回身份。提交时仍需再验证。"""
        with self.transaction() as db:
            return self.identity(db, token)

    def changes(self, token, since):
        """返回游标后的最新条目元数据及同一快照的最高版本。"""
        revision(since)
        with self.transaction() as db:
            uid = self.identity(db, token)["id"]
            seq = self._seq(db, uid)
            if since > seq:
                raise Error(409, "服务端版本低于本地游标，请核对同步数据库")
            rows = db.execute(
                "SELECT key,rev,data IS NULL FROM items WHERE uid=? AND rev>? ORDER BY rev", (uid, since)
            ).fetchall()
        return dict(seq=seq, items=[dict(key=k, rev=r, deleted=bool(d)) for k, r, d in rows])

    @staticmethod
    def _seq(db, uid):
        """读取指定账号当前版本；墓碑保留最新版本，无需额外序列表。"""
        return db.execute("SELECT coalesce(max(rev),0) FROM items WHERE uid=?", (uid,)).fetchone()[0]

    def get(self, token, key):
        """读取本账号的条目版本及压缩 JSON 正文，未创建与已删除分别处理。"""
        with self.transaction() as db:
            uid = self.identity(db, token)["id"]
            row = db.execute("SELECT rev,data FROM items WHERE uid=? AND key=?", (uid, key)).fetchone()
        if not row:
            raise Error(404, "没有这条同步记录")
        rev, payload = row
        return b'{"rev":%d,"data":' % rev + (gzip.decompress(payload) if payload else b"null") + b"}"

    def put(self, token, key, *, body):
        """以请求基准版本写入单个条目，返回新版本，竞争时返回 409。"""
        base = revision(body.get("rev"))
        if "data" not in body or not isinstance(body["data"], (dict, type(None))):
            raise Error(400, "data 必须是对象或 null")
        # 压缩开销放在锁外，避免长会话阻塞其他设备的查询。
        data = body["data"]
        payload = gzip.compress(serialize(data)) if data is not None else None
        with self.transaction(write=True) as db:
            uid = self.identity(db, token)["id"]
            current = db.execute("SELECT rev FROM items WHERE uid=? AND key=?", (uid, key)).fetchone()
            if (current[0] if current else 0) != base:
                raise Error(409, "条目已在其他设备更新，请先同步最新版本")
            rev = self._seq(db, uid) + 1
            db.execute(
                """INSERT INTO items(uid,key,rev,data) VALUES (?,?,?,?)
                   ON CONFLICT(uid,key) DO UPDATE SET rev=excluded.rev,data=excluded.data""",
                (uid, key, rev, payload)
            )
        return {"rev": rev}
