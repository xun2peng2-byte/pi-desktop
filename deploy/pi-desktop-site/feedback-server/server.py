#!/usr/bin/env python3
"""Lightweight feedback & feature-request backend for PI Desktop (stdlib only)."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from collections import defaultdict, deque
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("FEEDBACK_HOST", "127.0.0.1")
PORT = int(os.environ.get("FEEDBACK_PORT", "3310"))
DATA_DIR = Path(os.environ.get("FEEDBACK_DATA_DIR", "/var/lib/pi-desktop-feedback"))
ADMIN_TOKEN_FILE = Path(os.environ.get("FEEDBACK_ADMIN_TOKEN_FILE", "/etc/pi-desktop-feedback/admin-token"))
PUBLIC_PREFIX = os.environ.get("FEEDBACK_PUBLIC_PREFIX", "/pi-desktop").rstrip("/")
BASE_DIR = Path(__file__).resolve().parent
ADMIN_HTML_PATH = BASE_DIR / "admin.html"

MAX_BODY_BYTES = 20 * 1024 * 1024  # 20 MB total request body
MAX_ATTACHMENTS = 4
MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024  # 4 MB per image
RATE_LIMIT_MINUTE = 10
RATE_LIMIT_HOUR = 40

VALID_TYPES = {"bug", "feature"}
VALID_STATUSES = {"open", "planned", "in_progress", "resolved", "closed"}
MIME_TO_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
EXT_TO_MIME = {v: k for k, v in MIME_TO_EXT.items()}
DATA_URL_RE = re.compile(r"^data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$")
CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,80}$")
ITEM_ID_RE = re.compile(r"^FB-\d{8}-[A-F0-9]{6}$")
ATTACHMENT_NAME_RE = re.compile(r"^[a-f0-9]{32}\.(?:png|jpg|webp|gif)$")

DB_LOCK = threading.Lock()
RATE_LOCK = threading.Lock()
RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)
IP_SALT = secrets.token_hex(16)


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def get_admin_token() -> str:
    env_token = os.environ.get("FEEDBACK_ADMIN_TOKEN", "").strip()
    if env_token:
        return env_token
    if ADMIN_TOKEN_FILE.is_file():
        return ADMIN_TOKEN_FILE.read_text(encoding="utf-8").strip()
    return ""


def get_uploads_dir() -> Path:
    return DATA_DIR / "uploads"


def get_db_path() -> Path:
    return DATA_DIR / "feedback.db"


def init_storage() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    get_uploads_dir().mkdir(parents=True, exist_ok=True)
    with DB_LOCK:
        conn = sqlite3.connect(get_db_path())
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS feedback_items (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL,
                    contact TEXT NOT NULL DEFAULT '',
                    client_id TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'open',
                    reply TEXT NOT NULL DEFAULT '',
                    environment_json TEXT NOT NULL DEFAULT '{}',
                    attachments_json TEXT NOT NULL DEFAULT '[]',
                    ip_hash TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_feedback_client_created ON feedback_items (client_id, created_at DESC)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback_items (created_at DESC)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_items (status)")
            conn.commit()
        finally:
            conn.close()


def db_connect() -> sqlite3.Connection:
    conn = sqlite3.connect(get_db_path(), timeout=15.0)
    conn.row_factory = sqlite3.Row
    return conn


def detect_image_mime(raw: bytes) -> str | None:
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def check_rate_limit(client_ip: str) -> bool:
    now = time.monotonic()
    with RATE_LOCK:
        bucket = RATE_BUCKETS[client_ip]
        while bucket and now - bucket[0] > 3600:
            bucket.popleft()
        if len(bucket) >= RATE_LIMIT_HOUR:
            return False
        recent_minute = sum(1 for ts in bucket if now - ts <= 60)
        if recent_minute >= RATE_LIMIT_MINUTE:
            return False
        bucket.append(now)
        return True


def sanitize_environment(value: object) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    allowed_keys = (
        "appVersion",
        "electron",
        "node",
        "chrome",
        "platform",
        "arch",
        "osRelease",
        "piVersion",
        "piSource",
    )
    cleaned: dict[str, str] = {}
    for key in allowed_keys:
        raw = value.get(key)
        if raw is None:
            continue
        text = str(raw).strip()
        if text:
            cleaned[key] = text[:160]
    return cleaned


def save_attachments(raw_list: object) -> list[dict[str, object]]:
    if raw_list is None:
        return []
    if not isinstance(raw_list, list):
        raise ValueError("attachments 必须是数组")
    if len(raw_list) > MAX_ATTACHMENTS:
        raise ValueError(f"最多上传 {MAX_ATTACHMENTS} 张截图")

    saved: list[dict[str, object]] = []
    uploads_dir = get_uploads_dir()
    written_files: list[Path] = []
    try:
        for index, item in enumerate(raw_list):
            if not isinstance(item, dict):
                raise ValueError(f"第 {index + 1} 张附件格式无效")
            data_url = str(item.get("dataUrl") or "").strip()
            match = DATA_URL_RE.match(data_url)
            if not match:
                raise ValueError(f"第 {index + 1} 张图片格式不受支持（仅支持 PNG/JPG/WEBP/GIF）")
            declared_mime = match.group(1)
            try:
                raw = base64.b64decode(match.group(2), validate=True)
            except Exception as exc:
                raise ValueError(f"第 {index + 1} 张图片编码无效") from exc
            if not raw or len(raw) > MAX_ATTACHMENT_BYTES:
                raise ValueError(f"第 {index + 1} 张图片超过 4MB 大小限制")
            detected_mime = detect_image_mime(raw)
            if detected_mime != declared_mime:
                raise ValueError(f"第 {index + 1} 张图片内容与格式不匹配")
            ext = MIME_TO_EXT[detected_mime]
            filename = f"{secrets.token_hex(16)}{ext}"
            target = uploads_dir / filename
            target.write_bytes(raw)
            written_files.append(target)
            display_name = str(item.get("name") or f"screenshot-{index + 1}{ext}").strip()[:120]
            saved.append(
                {
                    "file": filename,
                    "name": display_name,
                    "mimeType": detected_mime,
                    "size": len(raw),
                }
            )
    except Exception:
        for file_path in written_files:
            file_path.unlink(missing_ok=True)
        raise
    return saved


def attachment_public_url(filename: str) -> str:
    return f"{PUBLIC_PREFIX}/api/v1/feedback/attachments/{filename}"


def serialize_row(row: sqlite3.Row, *, include_admin_fields: bool = False) -> dict[str, object]:
    try:
        env = json.loads(row["environment_json"] or "{}")
    except json.JSONDecodeError:
        env = {}
    try:
        attachments_raw = json.loads(row["attachments_json"] or "[]")
    except json.JSONDecodeError:
        attachments_raw = []
    attachments = []
    for entry in attachments_raw:
        if not isinstance(entry, dict) or not entry.get("file"):
            continue
        attachments.append(
            {
                "file": entry["file"],
                "name": entry.get("name") or entry["file"],
                "mimeType": entry.get("mimeType") or "image/png",
                "size": int(entry.get("size") or 0),
                "url": attachment_public_url(str(entry["file"])),
            }
        )
    result: dict[str, object] = {
        "id": row["id"],
        "type": row["type"],
        "title": row["title"],
        "description": row["description"],
        "contact": row["contact"],
        "status": row["status"],
        "reply": row["reply"],
        "environment": env,
        "attachments": attachments,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    if include_admin_fields:
        result["clientId"] = row["client_id"]
        result["ipHash"] = row["ip_hash"]
    return result


def generate_item_id() -> str:
    day = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d")
    return f"FB-{day}-{secrets.token_hex(3).upper()}"


class FeedbackHandler(BaseHTTPRequestHandler):
    server_version = "PiDesktopFeedback/1.0"

    def log_message(self, format: str, *args: object) -> None:
        # Keep systemd journal concise and free of sensitive payload contents.
        msg = format % args
        print(f"[feedback] {self.client_ip()} {msg}", flush=True)

    def client_ip(self) -> str:
        forwarded = self.headers.get("X-Real-IP") or self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
        return forwarded or (self.client_address[0] if self.client_address else "unknown")

    def send_json(self, status: int, payload: dict[str, object]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, status: int, content_type: str, body: bytes, cache_control: str = "no-store") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self) -> dict[str, object]:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            raise ValueError("缺少请求体")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("无效的 Content-Length") from exc
        if length <= 0 or length > MAX_BODY_BYTES:
            raise ValueError("请求体大小超出限制（上限 20MB）")
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError("请求体不是有效的 JSON") from exc
        if not isinstance(parsed, dict):
            raise ValueError("请求体必须是 JSON 对象")
        return parsed

    def require_admin(self) -> bool:
        expected = get_admin_token()
        if not expected:
            self.send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"ok": False, "error": "服务端未配置管理令牌"})
            return False
        auth = self.headers.get("Authorization", "").strip()
        provided = ""
        if auth.lower().startswith("bearer "):
            provided = auth[7:].strip()
        if not provided or not hmac.compare_digest(provided, expected):
            self.send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "管理令牌无效或已过期"})
            return False
        return True

    def normalized_path(self) -> tuple[str, dict[str, list[str]]]:
        parsed = urlparse(self.path)
        path = parsed.path
        if PUBLIC_PREFIX and path.startswith(PUBLIC_PREFIX + "/"):
            path = path[len(PUBLIC_PREFIX):]
        elif path == PUBLIC_PREFIX:
            path = "/"
        return path, parse_qs(parsed.query)

    def do_GET(self) -> None:
        path, query = self.normalized_path()

        if path in ("/api/v1/feedback/health", "/healthz"):
            self.send_json(HTTPStatus.OK, {"ok": True, "service": "pi-desktop-feedback", "time": utc_now_iso()})
            return

        if path in ("/feedback-admin", "/feedback-admin/"):
            if not ADMIN_HTML_PATH.is_file():
                self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "管理页面不存在"})
                return
            html = ADMIN_HTML_PATH.read_bytes()
            self.send_bytes(HTTPStatus.OK, "text/html; charset=utf-8", html)
            return

        if path == "/api/v1/feedback/mine":
            client_id = (query.get("clientId") or [""])[0].strip()
            if not CLIENT_ID_RE.match(client_id):
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "无效的 clientId"})
                return
            with DB_LOCK:
                conn = db_connect()
                try:
                    rows = conn.execute(
                        "SELECT * FROM feedback_items WHERE client_id = ? ORDER BY created_at DESC LIMIT 50",
                        (client_id,),
                    ).fetchall()
                finally:
                    conn.close()
            items = [serialize_row(row) for row in rows]
            self.send_json(HTTPStatus.OK, {"ok": True, "items": items})
            return

        if path.startswith("/api/v1/feedback/attachments/"):
            filename = path.rsplit("/", 1)[-1]
            if not ATTACHMENT_NAME_RE.match(filename):
                self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "附件不存在"})
                return
            target = (get_uploads_dir() / filename).resolve()
            uploads_root = get_uploads_dir().resolve()
            if uploads_root not in target.parents or not target.is_file():
                self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "附件不存在"})
                return
            mime = EXT_TO_MIME.get(target.suffix.lower(), "application/octet-stream")
            self.send_bytes(HTTPStatus.OK, mime, target.read_bytes(), cache_control="public, max-age=604800, immutable")
            return

        if path == "/api/v1/feedback/admin/items":
            if not self.require_admin():
                return
            item_type = (query.get("type") or [""])[0].strip()
            status = (query.get("status") or [""])[0].strip()
            search = (query.get("q") or [""])[0].strip()
            try:
                limit = min(max(int((query.get("limit") or ["100"])[0]), 1), 200)
                offset = max(int((query.get("offset") or ["0"])[0]), 0)
            except ValueError:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "分页参数无效"})
                return

            clauses: list[str] = []
            params: list[object] = []
            if item_type in VALID_TYPES:
                clauses.append("type = ?")
                params.append(item_type)
            if status in VALID_STATUSES:
                clauses.append("status = ?")
                params.append(status)
            if search:
                like = f"%{search}%"
                clauses.append("(id LIKE ? OR title LIKE ? OR description LIKE ? OR contact LIKE ?)")
                params.extend([like, like, like, like])
            where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

            with DB_LOCK:
                conn = db_connect()
                try:
                    rows = conn.execute(
                        f"SELECT * FROM feedback_items {where_sql} ORDER BY created_at DESC LIMIT ? OFFSET ?",
                        [*params, limit, offset],
                    ).fetchall()
                    total = conn.execute(f"SELECT COUNT(*) FROM feedback_items {where_sql}", params).fetchone()[0]
                    stats_rows = conn.execute(
                        "SELECT type, status, COUNT(*) AS cnt FROM feedback_items GROUP BY type, status"
                    ).fetchall()
                finally:
                    conn.close()

            summary = {"total": 0, "open": 0, "bug": 0, "feature": 0}
            for stat in stats_rows:
                cnt = int(stat["cnt"])
                summary["total"] += cnt
                if stat["status"] == "open":
                    summary["open"] += cnt
                if stat["type"] == "bug":
                    summary["bug"] += cnt
                elif stat["type"] == "feature":
                    summary["feature"] += cnt

            self.send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "total": total,
                    "summary": summary,
                    "items": [serialize_row(row, include_admin_fields=True) for row in rows],
                },
            )
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "接口不存在"})

    def do_POST(self) -> None:
        path, _ = self.normalized_path()
        if path != "/api/v1/feedback":
            self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "接口不存在"})
            return

        ip = self.client_ip()
        if not check_rate_limit(ip):
            self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {"ok": False, "error": "提交过于频繁，请稍后再试"})
            return

        try:
            body = self.read_json_body()
            item_type = str(body.get("type") or "").strip().lower()
            if item_type not in VALID_TYPES:
                raise ValueError("反馈类型必须是 bug 或 feature")
            title = str(body.get("title") or "").strip()
            if len(title) < 2 or len(title) > 120:
                raise ValueError("标题长度需在 2 到 120 个字符之间")
            description = str(body.get("description") or "").strip()
            if len(description) < 5 or len(description) > 5000:
                raise ValueError("详细描述需在 5 到 5000 个字符之间")
            contact = str(body.get("contact") or "").strip()[:120]
            client_id = str(body.get("clientId") or "").strip()
            if client_id and not CLIENT_ID_RE.match(client_id):
                raise ValueError("客户端标识格式无效")
            environment = sanitize_environment(body.get("environment"))
            attachments = save_attachments(body.get("attachments"))
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        now = utc_now_iso()
        item_id = generate_item_id()
        ip_hash = hashlib.sha256(f"{IP_SALT}:{ip}".encode("utf-8")).hexdigest()[:16]

        with DB_LOCK:
            conn = db_connect()
            try:
                conn.execute(
                    """
                    INSERT INTO feedback_items
                    (id, type, title, description, contact, client_id, status, reply, environment_json, attachments_json, ip_hash, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'open', '', ?, ?, ?, ?, ?)
                    """,
                    (
                        item_id,
                        item_type,
                        title,
                        description,
                        contact,
                        client_id,
                        json.dumps(environment, ensure_ascii=False),
                        json.dumps(attachments, ensure_ascii=False),
                        ip_hash,
                        now,
                        now,
                    ),
                )
                conn.commit()
                row = conn.execute("SELECT * FROM feedback_items WHERE id = ?", (item_id,)).fetchone()
            finally:
                conn.close()

        self.send_json(HTTPStatus.CREATED, {"ok": True, "item": serialize_row(row)})

    def do_PATCH(self) -> None:
        path, _ = self.normalized_path()
        prefix = "/api/v1/feedback/admin/items/"
        if not path.startswith(prefix):
            self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "接口不存在"})
            return
        if not self.require_admin():
            return

        item_id = path[len(prefix):].strip()
        if not ITEM_ID_RE.match(item_id):
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "无效的反馈编号"})
            return

        try:
            body = self.read_json_body()
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        updates: list[str] = []
        params: list[object] = []
        if "status" in body:
            status = str(body.get("status") or "").strip()
            if status not in VALID_STATUSES:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "无效的状态值"})
                return
            updates.append("status = ?")
            params.append(status)
        if "reply" in body:
            reply = str(body.get("reply") or "").strip()[:3000]
            updates.append("reply = ?")
            params.append(reply)
        if not updates:
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "未提供需要更新的字段"})
            return

        updates.append("updated_at = ?")
        params.append(utc_now_iso())
        params.append(item_id)

        with DB_LOCK:
            conn = db_connect()
            try:
                cur = conn.execute(f"UPDATE feedback_items SET {', '.join(updates)} WHERE id = ?", params)
                if cur.rowcount == 0:
                    self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "反馈记录不存在"})
                    return
                conn.commit()
                row = conn.execute("SELECT * FROM feedback_items WHERE id = ?", (item_id,)).fetchone()
            finally:
                conn.close()

        self.send_json(HTTPStatus.OK, {"ok": True, "item": serialize_row(row, include_admin_fields=True)})

    def do_DELETE(self) -> None:
        path, _ = self.normalized_path()
        prefix = "/api/v1/feedback/admin/items/"
        if not path.startswith(prefix):
            self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "接口不存在"})
            return
        if not self.require_admin():
            return

        item_id = path[len(prefix):].strip()
        if not ITEM_ID_RE.match(item_id):
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "无效的反馈编号"})
            return

        attachments_to_remove: list[str] = []
        with DB_LOCK:
            conn = db_connect()
            try:
                row = conn.execute("SELECT attachments_json FROM feedback_items WHERE id = ?", (item_id,)).fetchone()
                if row is None:
                    self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "反馈记录不存在"})
                    return
                try:
                    attachments = json.loads(row["attachments_json"] or "[]")
                    attachments_to_remove = [str(a["file"]) for a in attachments if isinstance(a, dict) and a.get("file")]
                except json.JSONDecodeError:
                    attachments_to_remove = []
                conn.execute("DELETE FROM feedback_items WHERE id = ?", (item_id,))
                conn.commit()
            finally:
                conn.close()

        uploads_dir = get_uploads_dir()
        for filename in attachments_to_remove:
            if ATTACHMENT_NAME_RE.match(filename):
                (uploads_dir / filename).unlink(missing_ok=True)

        self.send_json(HTTPStatus.OK, {"ok": True, "deleted": item_id})


def create_server(host: str = HOST, port: int = PORT) -> ThreadingHTTPServer:
    init_storage()
    return ThreadingHTTPServer((host, port), FeedbackHandler)


def main() -> None:
    server = create_server(HOST, PORT)
    print(f"[feedback] listening on http://{HOST}:{PORT} (data={DATA_DIR})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
