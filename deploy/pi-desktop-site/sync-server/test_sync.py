"""真实回环 HTTP 集成测试，仅写入每个测试独立的临时 SQLite 数据库。"""
import gzip
import http.client
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from accounts import Accounts, USER_ATTEMPTS
from app import MIB, make_server
from database import Database, Error, serialize

CHAT = "/items/chat-" + "a" * 64
PREF = "/items/prefs-active-theme"
CHANGES = "/changes?since=0"
TIMEOUT = 10
POLL_INTERVAL = 0.05


class SyncTest(unittest.TestCase):
    def setUp(self):
        """在临时数据库启动真实服务，为测试账号生成独立随机密码。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.password = secrets.token_urlsafe()
        self.data = dict(username="中文Alice", password=self.password, device="macOS")
        self.start()

    def start(self):
        """启动回环服务，并在用例结束时关闭服务与连接。"""
        self.store = Database(self.root)
        self.accounts = Accounts(self.store)
        self.server = make_server(self.accounts, 0, item_mib=1)
        threading.Thread(target=self.server.serve_forever, args=(POLL_INTERVAL,), daemon=True).start()
        self.addCleanup(self.stop)

    def stop(self):
        """关闭服务和数据库，允许同一用例测试重启。"""
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.store.close()
            self.server = None

    def call(self, path, token="", *, payload=None, status=200, method=None, compress=False, declared=None):
        """发出带可选令牌和 gzip 的请求，验证状态码和响应格式并返回 JSON。"""
        headers = {"Content-Type": "application/json", "Accept-Encoding": "gzip"}
        if declared is not None:
            headers["Content-Length"] = str(declared)
        if token:
            headers["Authorization"] = "Bearer " + token
        raw = serialize(payload) if isinstance(payload, dict) else payload
        if compress:
            headers["Content-Encoding"] = "gzip"
            raw = gzip.compress(raw)
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=TIMEOUT)
        try:
            conn.request(method or ("GET" if payload is None else "POST"), path, raw, headers)
            res = conn.getresponse()
            data = res.read()
            if res.getheader("Content-Encoding") == "gzip":
                data = gzip.decompress(data)
            if status is None:
                return res.status
            self.assertEqual(res.status, status)
            self.assertEqual(res.getheader("Cache-Control"), "no-store")
            result = json.loads(data)
            if status != 200:
                self.assertTrue(result["error"])
            return result
        finally:
            conn.close()

    def put(self, token, *, data, rev=0, status=200, path=CHAT, compress=False):
        """提交一条带基准版本的同步记录，返回服务响应。"""
        body = dict(data=data, rev=rev)
        return self.call(path, token, payload=body, method="PUT", status=status, compress=compress)

    def create_and_login(self, data):
        """模拟管理员本机建号，随后通过 HTTP 登录。"""
        self.accounts.create_user(data)
        return self.call("/login", payload=data)

    def test_cli_only_account_creation(self):
        """仅本机命令能创建用户，CLI 口令可在运行中的服务登录。"""
        self.assertEqual(self.call("/health"), dict(ok=True, registration=False))
        self.call("/register", payload=self.data, status=404)
        self.call("/login", payload=self.data, status=401)
        command = [sys.executable, str(Path(__file__).with_name("app.py")), "create-user", "--generate-password"]
        result = subprocess.run(command, input=self.data["username"] + "\n", check=True, text=True,
                                capture_output=True, timeout=TIMEOUT, env={**os.environ, "PI_SYNC_DATA": str(self.root)})
        password = result.stdout.strip()
        self.assertRegex(password, r"^[A-Za-z0-9_-]{43}$")
        self.assertNotIn(password, result.stderr)
        session = self.call("/login", payload={**self.data, "password": password}, compress=True)
        self.assertEqual(session["username"], self.data["username"])
        self.call("/register", session["token"], payload=self.data, status=404)

    def test_device_permissions(self):
        """额外密钥仅能通过账号密码签发，跨账号撤销、自撤销和撤销后复用失败。"""
        first = self.create_and_login(self.data)
        token = first["token"]
        other = self.create_and_login({**self.data, "username": "用户乙"})["token"]
        self.call("/devices", token, payload=dict(device="Android", password=""), status=401)
        password = dict(password=self.password)
        key = self.call("/devices", token, payload={**password, "device": "Android"})["token"]
        self.assertNotEqual(token, key)
        me = self.call("/me", key)
        self.assertEqual(me["id"], first["id"])
        self.assertEqual(len(me["devices"]), 2)
        device = next(row for row in me["devices"] if row["current"])
        self.assertEqual(device["label"], "Android")
        revoke = {**password, "id": device["id"]}
        self.call("/revoke", other, payload=revoke, status=404)
        self.call("/revoke", key, payload=revoke, status=400)
        self.call("/revoke", token, payload={**revoke, "password": ""}, status=401)
        self.call("/revoke", token, payload=revoke)
        self.call("/me", key, status=401)
        self.put(key, data={}, status=401)
        self.call("/logout", token, payload={})
        self.call(CHANGES, token, status=401)
        self.call("/me", other)
        for file in self.root.glob("sync.sqlite3*"):
            raw = file.read_bytes()
            for secret in (self.password, token, other, key):
                self.assertNotIn(secret.encode(), raw)

    def test_changes_and_persistence(self):
        """同账号对端拉取最新记录，删除后重启仍保留墓碑，其他账号独立计数。"""
        token = self.create_and_login(self.data)["token"]
        second = self.call("/login", payload={**self.data, "device": "Windows"})["token"]
        other = self.create_and_login({**self.data, "username": "用户乙"})["token"]
        self.call(CHAT, token, status=404)
        chat = dict(content="对话" * 1000)
        self.assertEqual(self.put(token, data=chat, compress=True), dict(rev=1))
        self.assertEqual(self.call(CHAT, second), dict(rev=1, data=chat))
        self.assertEqual(self.call(CHANGES, other), dict(seq=0, items=[]))
        self.call(CHAT, other, status=404)
        self.assertEqual(self.put(other, data={}), dict(rev=1))
        self.assertEqual(self.put(second, path=PREF, data=dict(mode="dark")), dict(rev=2))
        self.assertEqual(self.put(second, data=None, rev=1), dict(rev=3))
        self.put(token, data=chat, rev=1, status=409)
        self.stop()
        self.start()
        full = [dict(key=PREF.split("/")[-1], rev=2, deleted=False),
                dict(key=CHAT.split("/")[-1], rev=3, deleted=True)]
        self.assertEqual(self.call(CHANGES, token), dict(seq=3, items=full))
        self.assertEqual(self.call("/changes?since=2", token), dict(seq=3, items=full[1:]))
        self.assertEqual(self.call("/changes?since=3", token), dict(seq=3, items=[]))
        self.call("/changes?since=4", token, status=409)
        self.assertEqual(self.call(CHAT, token), dict(rev=3, data=None))
        self.assertEqual(self.call(CHAT, other), dict(rev=1, data={}))
        self.assertEqual(self.put(second, data=chat, rev=3), dict(rev=4))

    def test_racing_updates(self):
        """两个并发写者使用相同基准时，恰好一个成功，拒绝的写入不增加版本。"""
        a = self.create_and_login(self.data)["token"]
        b = self.call("/login", payload={**self.data, "device": "Windows"})["token"]
        self.put(a, data={})
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(self.put, key, rev=1, data={"n": n}, status=None) for n, key in enumerate((a, b))]
            codes = [job.result() for job in jobs]
        self.assertCountEqual(codes, [200, 409])
        self.assertEqual(self.call(CHAT, b), dict(rev=2, data={"n": codes.index(200)}))

    def test_malformed_requests_and_gzip(self):
        """拒绝越界路径、无效版本和非对象数据，解压限制与请求体限制同时生效。"""
        token = self.create_and_login(self.data)["token"]
        self.call("/items/../users", token, status=400)
        self.call("/items/chat-example", token, status=400)
        self.call("/changes?since=9999999999999999", token, status=400)
        self.put(token, data={}, rev=True, status=400)
        self.put(token, data={}, rev=-1, status=400)
        self.put(token, data=[], status=400)
        self.call(CHAT, token, payload=b'{"rev":0}', method="PUT", status=400)
        self.call(CHAT, token, payload=b'{"rev":0,"data":{"a":NaN}}', method="PUT", status=400)
        large = {"content": "x" * MIB}
        self.put(token, data=large, status=413, compress=True)
        # 仅发送长度头，验证服务端在上传或分配正文之前就拒绝超限请求。
        self.call(CHAT, token, payload=b"", method="PUT", status=413, declared=MIB + 1)
        self.assertEqual(self.call(CHANGES, token), dict(seq=0, items=[]))

    def test_invalid_credentials_and_throttle(self):
        """账号名大小写等价，连续错误密码会触发节流。"""
        self.call("/login", payload={**self.data, "username": "bad/name"}, status=400)
        self.create_and_login(self.data)
        with self.assertRaises(Error) as error:
            self.accounts.create_user({**self.data, "username": "中文ALICE"})
        self.assertEqual(error.exception.status, 409)
        invalid = {**self.data, "password": secrets.token_urlsafe()}
        for _ in range(USER_ATTEMPTS - 1):
            self.call("/login", payload=invalid, status=401)
        self.call("/login", payload=invalid, status=429)


if __name__ == "__main__":
    unittest.main()
