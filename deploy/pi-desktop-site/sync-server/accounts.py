"""仅供服务器命令创建的独立账号和设备授权。服务端仅持久化口令派生值与随机密钥摘要。"""
import hashlib
import hmac
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from collections import deque

from database import Database, Error, digest

NAME = re.compile(r"[a-zA-Z0-9_\-\u4e00-\u9fff]{2,32}")
DEVICE_ID = re.compile(r"[a-f0-9]{32}")
DEVICE_LENGTH = 64
MIN_PASSWORD = 15
MAX_PASSWORD = 128
SALT_BYTES = 16
ID_BYTES = 16
KEY_BYTES = 32
SCRYPT_COST = dict(n=2**15, r=8, p=3, maxmem=48 << 20, dklen=KEY_BYTES)
HASH_WORKERS = 2
WINDOW_SECONDS = 300
IP_ATTEMPTS = 25
USER_ATTEMPTS = 12
NS_PER_MS = 1_000_000


def text(data, key):
    """从 JSON 请求中取字符串，拒绝类型不符和无效 Unicode。"""
    value = data.get(key, "")
    if not isinstance(value, str):
        raise Error(400, "参数必须是文本")
    value.encode()
    return value


def username(data):
    """返回归一化后的账号名，拒绝空白和无效字符。"""
    name = unicodedata.normalize("NFKC", text(data, "username")).strip()
    if not NAME.fullmatch(name):
        raise Error(400, "用户名限 2 至 32 个汉字、字母、数字、下划线或短横线")
    return name


def password_hash(password, salt):
    """使用每个账号独立的随机盐派生用于校验的口令摘要。"""
    return hashlib.scrypt(password.encode(), salt=salt, **SCRYPT_COST)


class Throttle:
    """进程内按来源和账号分别记录滑动时间窗。"""

    def __init__(self):
        """创建认证尝试表，按请求间隔清理过期项。"""
        self.lock = threading.Lock()
        self.buckets = {}
        self.next_cleanup = time.monotonic() + WINDOW_SECONDS

    def consume(self, scope, key, limit):
        """检查给定分组和限额，登记尝试；超额返回 429。"""
        now = time.monotonic()
        cutoff = now - WINDOW_SECONDS
        with self.lock:
            if now >= self.next_cleanup:
                self.buckets = {k: q for k, q in self.buckets.items() if q[-1] > cutoff}
                self.next_cleanup = now + WINDOW_SECONDS
            times = self.buckets.setdefault((scope, key), deque())
            while times and times[0] <= cutoff:
                times.popleft()
            if len(times) >= limit:
                raise Error(429, "验证过于频繁，请稍后重试")
            times.append(now)


class Accounts:
    """将昂贵的口令校验与设备变更事务分离。"""

    def __init__(self, store: Database):
        """装配数据源及登录节流器。"""
        self.store = store
        self.throttle = Throttle()
        self.workers = threading.BoundedSemaphore(HASH_WORKERS)

    def me(self, token):
        """返回令牌所属账号和其设备，标注当前设备，不返回摘要。"""
        with self.store.transaction() as db:
            me = self.store.identity(db, token)
            devices = db.execute(
                "SELECT id,label,created FROM devices WHERE uid=? ORDER BY created DESC", (me["id"],)
            ).fetchall()
        rows = [dict(id=i, label=n, created=t, current=i == me["device"]) for i, n, t in devices]
        return dict(id=me["id"], username=me["username"], devices=rows)

    def create_user(self, data):
        """仅供本机 CLI 调用，创建账号并返回标识，重复名返回 409。"""
        name = username(data)
        password = text(data, "password")
        if not MIN_PASSWORD <= len(password) <= MAX_PASSWORD or not password.strip():
            raise Error(400, "密码请用 15 至 128 个字符")
        uid = secrets.token_hex(ID_BYTES)
        salt = secrets.token_bytes(SALT_BYTES)
        hashed = password_hash(password, salt)
        with self.store.transaction(write=True) as db:
            try:
                db.execute("INSERT INTO users VALUES(?,?,?,?)", (uid, name, salt, hashed))
            except sqlite3.IntegrityError:
                raise Error(409, "用户名已存在") from None
        return dict(id=uid, username=name)

    @staticmethod
    def _issue(db, uid, label):
        """在当前事务插入设备，返回只展示一次的随机令牌。"""
        label = label.strip()
        if not 1 <= len(label) <= DEVICE_LENGTH or not label.isprintable():
            raise Error(400, "请填写 1 至 64 个字符的设备名称")
        token = "pi_" + secrets.token_urlsafe(KEY_BYTES)
        db.execute(
            "INSERT INTO devices VALUES(?,?,?,?,?)",
            (secrets.token_hex(ID_BYTES), uid, label, time.time_ns() // NS_PER_MS, digest(token))
        )
        return token

    def _verify(self, name, password):
        """校验密码并返回账号标识和规范名，未知账号也走相同的口令派生。"""
        with self.store.transaction() as db:
            row = db.execute("SELECT id,name,salt,password FROM users WHERE name=?", (name,)).fetchone()
        candidate = password_hash(password, row[2] if row else bytes(SALT_BYTES))
        if not row or not hmac.compare_digest(candidate, row[3]):
            raise Error(401, "用户名或密码不正确")
        return row[0], row[1]

    def _manage(self, action, data, *, name, token):
        """验证密码后进行登录或设备变更，事务内再次检查调用设备的授权。"""
        uid, canonical = self._verify(name, text(data, "password"))
        with self.store.transaction(write=True) as db:
            if action == "login":
                key = self._issue(db, uid, text(data, "device"))
                return dict(id=uid, username=canonical, token=key)
            current = self.store.identity(db, token)
            if current["id"] != uid:
                raise Error(403, "设备与账号不匹配")
            if action == "devices":
                return {"token": self._issue(db, uid, text(data, "device"))}
            other = text(data, "id")
            if action != "revoke" or not DEVICE_ID.fullmatch(other) or other == current["device"]:
                raise Error(400, "请选择其他设备，当前设备请直接退出登录")
            if not db.execute("DELETE FROM devices WHERE uid=? AND id=?", (uid, other)).rowcount:
                raise Error(404, "该设备不存在")
            return {}

    def request(self, action, data, *, ip, token):
        """处理 HTTP 认证及设备请求。限制口令计算并发，避免耗尽服务内存。"""
        if action == "logout":
            with self.store.transaction(write=True) as db:
                current = self.store.identity(db, token)
                db.execute("DELETE FROM devices WHERE id=?", (current["device"],))
                return {}
        self.throttle.consume("ip", ip, IP_ATTEMPTS)
        name = username(data) if action == "login" else self.store.check(token)["username"]
        self.throttle.consume("account", name.lower(), USER_ATTEMPTS)
        if not self.workers.acquire(blocking=False):
            raise Error(429, "登录繁忙，请稍后重试")
        try:
            return self._manage(action, data, name=name, token=token)
        finally:
            self.workers.release()
