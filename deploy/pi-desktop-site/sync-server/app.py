"""PI Desktop 同步 API。只监听本机，HTTPS 和真实来源地址由受信任的反向代理负责。"""
import argparse
import getpass
import gzip
import io
import ipaddress
import json
import logging
import os
import re
import secrets
import threading
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from accounts import Accounts
from database import Database, Error, KEY, serialize

DEFAULT_PORT = 3456
MIB = 1 << 20
DEFAULT_ITEM_MIB = 64
ACCOUNT_BYTES = 4096
REQUEST_TIMEOUT = 120
COMPRESS_AT_BYTES = 1024
COMPRESSION_LEVEL = 5
GENERATED_PASSWORD_BYTES = 32
ACTIONS = frozenset({"/login", "/devices", "/revoke", "/logout"})
CHANGES = re.compile(r"/changes\?since=([0-9]{1,16})")
ITEMS = "/items/"


def unpack(raw, limit):
    """解压时限制输出大小，损坏或截断的压缩包返回客户端错误。"""
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
            result = stream.read(limit + 1)
    except (gzip.BadGzipFile, EOFError, zlib.error):
        raise Error(400, "gzip 数据无效") from None
    if len(result) > limit:
        raise Error(413, "解压后的请求体过大")
    return result


def decode(raw):
    """只解析 UTF-8 JSON 对象，禁止 JSON 扩展中的 NaN 和 Infinity。"""
    def reject(value):
        raise Error(400, "无效的数值")
    data = json.loads(raw.decode("utf-8"), parse_constant=reject)
    if not isinstance(data, dict):
        raise Error(400, "请求必须是 JSON 对象")
    return data


class Handler(BaseHTTPRequestHandler):
    """各路径只接收约定的方法与参数，不在日志中写出请求内容。"""

    protocol_version = "HTTP/1.1"
    timeout = REQUEST_TIMEOUT
    accounts: Accounts
    store: Database
    item_limit: int
    transfer: threading.Lock

    def _body(self, limit):
        """读取长度明确的 JSON 请求，在压缩前后分别检查字节数。"""
        if self.headers.get_content_type() != "application/json":
            raise Error(415, "请使用 application/json")
        lengths = self.headers.get_all("Content-Length", [])
        if "Transfer-Encoding" in self.headers or len(lengths) != 1 or not re.fullmatch("[0-9]+", lengths[0]):
            raise Error(411, "需要唯一的 Content-Length")
        length = int(lengths[0])
        if length > limit:
            raise Error(413, "请求体过大")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise Error(400, "请求体不完整")
        encoding = self.headers.get("Content-Encoding", "identity").lower()
        if encoding not in ("gzip", "identity"):
            raise Error(415, "仅支持 gzip 或未压缩的请求")
        return decode(unpack(raw, limit) if encoding == "gzip" else raw)

    def _token(self):
        """只接受请求头中的 Bearer 设备令牌，不从 URL 或正文读取。"""
        auth = self.headers.get("Authorization", "")
        return auth.removeprefix("Bearer ") if auth.startswith("Bearer ") else ""

    def _route(self):
        """匹配公开接口和账号操作，其余传入要求设备令牌的同步接口。"""
        if self.command == "GET" and self.path == "/health":
            return dict(ok=True, registration=False)
        token = self._token()
        if self.command == "POST" and self.path in ACTIONS:
            ip = ipaddress.ip_address(self.headers.get("X-Real-IP", self.client_address[0]))
            return self.accounts.request(self.path[1:], self._body(ACCOUNT_BYTES), ip=str(ip), token=token)
        if self.command == "GET" and self.path == "/me":
            return self.accounts.me(token)
        match = CHANGES.fullmatch(self.path)
        if self.command == "GET" and match:
            return self.store.changes(token, int(match[1]))
        raise Error(404, "接口不存在或参数无效")

    def _item(self):
        """仅处理严格匹配的条目路径；在接收上传前验证设备。"""
        key = self.path[len(ITEMS):]
        if not KEY.fullmatch(key):
            raise Error(400, "同步条目标识无效")
        token = self._token()
        if self.command == "GET":
            return self.store.get(token, key)
        if self.command != "PUT":
            raise Error(405, "条目只支持 GET 和 PUT")
        self.store.check(token)
        return self.store.put(token, key, body=self._body(self.item_limit))

    def _reply(self, status, result):
        """发送不缓存的 JSON 响应，大响应按客户端声明协商压缩。"""
        body = result if isinstance(result, bytes) else serialize(result)
        encodings = self.headers.get("Accept-Encoding", "").lower().replace(" ", "").split(",")
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if "gzip" in encodings and len(body) >= COMPRESS_AT_BYTES:
            body = gzip.compress(body, compresslevel=COMPRESSION_LEVEL)
            self.send_header("Content-Encoding", "gzip")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _serve(self):
        """大条目串行传输，避免多台设备同时读写大历史造成内存峰值。"""
        try:
            if self.path.startswith(ITEMS):
                with self.transfer:
                    self._reply(200, self._item())
            else:
                self._reply(200, self._route())
        except Error as exc:
            self._fail(exc.status, str(exc))
        except (ValueError, RecursionError, OverflowError):
            self._fail(400, "请求格式无效")
        except (ConnectionError, TimeoutError):
            self.close_connection = True
            logging.warning("同步连接提前断开或超时")
        except Exception:
            logging.exception("同步服务处理失败")
            self._fail(500, "同步服务内部错误，请检查服务器日志")

    def _fail(self, status, message):
        """错误响应关闭连接，防止尚未读取的内容被当作下一条请求。"""
        self.close_connection = True
        self._reply(status, {"error": message})

    do_GET = do_POST = do_PUT = _serve


def make_server(accounts, port, *, item_mib=DEFAULT_ITEM_MIB):
    """创建仅绑定 IPv4 回环地址的 HTTP 服务，端口为零时由系统分配。"""
    if item_mib <= 0:
        raise ValueError("PI_SYNC_ITEM_MIB 必须是正整数")
    handler = type("BoundHandler", (Handler,), {
        "accounts": accounts, "store": accounts.store,
        "item_limit": item_mib * MIB, "transfer": threading.Lock(),
    })
    return ThreadingHTTPServer(("127.0.0.1", port), handler)


def manage(accounts, command, *, generate_password):
    """本机交互创建账号或签发密钥，不从命令行参数读取密码。"""
    if generate_password:
        # 便于经 SSH 将初始口令直接存入本机私密文件，标准输出不混入提示。
        password = secrets.token_urlsafe(GENERATED_PASSWORD_BYTES)
        accounts.create_user(dict(username=input(), password=password))
        print(password)
        return
    name = input("账号名：")
    password = getpass.getpass("账号密码：")
    data = dict(username=name, password=password)
    if command == "create-user":
        if password != getpass.getpass("再输入一次密码："):
            raise Error(400, "两次密码不一致")
        accounts.create_user(data)
        print("账号已创建")
        return
    request = {**data, "device": input("设备名称：")}
    result = accounts.request("login", request, ip="127.0.0.1", token="")
    print("设备密钥（只显示一次）", result["token"])


def main():
    """读取运行环境，启动服务或执行单次本地管理命令。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", nargs="?", default="serve", choices=("serve", "create-user", "create-key"))
    parser.add_argument("--generate-password", action="store_true", help="创建账号时生成随机密码，标准输入读取账号名")
    options = parser.parse_args()
    if options.generate_password and options.command != "create-user":
        parser.error("--generate-password 仅供 create-user 使用")
    os.umask(0o077)
    store = Database(Path(os.environ["PI_SYNC_DATA"]))
    try:
        accounts = Accounts(store)
        if options.command != "serve":
            return manage(accounts, options.command, generate_password=options.generate_password)
        port = int(os.getenv("PI_SYNC_PORT", DEFAULT_PORT))
        maximum = int(os.getenv("PI_SYNC_ITEM_MIB", DEFAULT_ITEM_MIB))
        with make_server(accounts, port, item_mib=maximum) as server:
            print(f"PI Desktop 同步服务已启动 http://127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    except Error as exc:
        parser.error(str(exc))
    finally:
        store.close()


if __name__ == "__main__":
    main()
