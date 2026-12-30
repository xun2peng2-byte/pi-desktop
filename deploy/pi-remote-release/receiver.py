"""PI Remote only. No shell commands or paths are accepted from CI."""
import base64
import hashlib
import http.server
import json
import os
import re
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import jwt

STATE = Path("/var/lib/pi-remote-release")
WORK = STATE / "work"
SITE = Path("/srv/pi-remote-delivery")
LEGACY = Path("/var/www/pi-desktop")
CERT = "e8b75f0a3b8597f150a78fd41222b82cdc5bb62483d42b198a396bf16a9d1ba9"
PACKAGE = "cn.pidesktop.remote"
REPO = "xun2peng2-byte/pi-desktop"
ISSUER = "https://token.actions.githubusercontent.com"
KEYS = jwt.PyJWKClient(ISSUER + "/.well-known/jwks", timeout=10)
MAX = 32 * 1024**2
SIGNER = ["java", "-Xmx256m", "-jar", "/opt/pi-remote-release/apksigner.jar"]


def require(ok):
    if not ok:
        raise ValueError("Rejected")


def validate(claims):
    expected = {"repository_id": "1484674144", "repository": REPO,
                "repository_owner_id": "237541894", "actor_id": "237541894",
                "event_name": "workflow_dispatch", "ref": "refs/heads/main",
                "workflow_ref": REPO + "/.github/workflows/android-release.yml@refs/heads/main",
                "runner_environment": "github-hosted"}
    require(all(str(claims.get(k)) == v for k, v in expected.items()))
    require(claims["workflow_sha"] == claims["sha"] and re.fullmatch("[0-9a-f]{40}", claims["sha"]))
    require(re.fullmatch("[0-9]{1,20}", claims["run_id"]))
    require(claims.get("job_workflow_ref", claims["workflow_ref"]) == claims["workflow_ref"])


def authenticate(headers):
    mode = headers["X-Release-Mode"]
    digest = headers["X-Release-Digest"]
    require(mode in ("verify", "publish") and re.fullmatch("[a-f0-9]{64}", digest))
    auth = headers["Authorization"]
    require(auth.startswith("Bearer ") and len(auth) < 15000)
    token = auth[7:]
    require(jwt.get_unverified_header(token)["alg"] == "RS256")
    claims = jwt.decode(token, KEYS.get_signing_key_from_jwt(token).key,
                        algorithms=["RS256"], issuer=ISSUER, audience=f"pi-remote:{mode}:{digest}",
                        options={"require": ["exp", "iat", "nbf", "jti"]}, leeway=10)
    validate(claims)
    (WORK / ("used-" + hashlib.sha256(claims["jti"].encode()).hexdigest())).touch(exist_ok=False)
    with urllib.request.urlopen(f"https://api.github.com/repos/{REPO}/commits/main", timeout=15) as r:
        require(json.load(r)["sha"] == claims["sha"])
    return mode, digest, claims


def live():
    active = SITE / "current/pi-desktop/android/latest.json"
    data = json.loads((active if active.exists() else LEGACY / "android/latest.json").read_bytes())
    require(data["packageName"] == PACKAGE and data["signerSha256"] == CERT)
    return data


def identity(apk):
    raw = subprocess.check_output(["aapt", "dump", "badging", apk], timeout=20,
                                  stderr=subprocess.DEVNULL, text=True)
    match = re.match(r"package: name='([^']+)' versionCode='([0-9]+)' versionName='([0-9.]+)'", raw)
    require(match and match[1] == PACKAGE and re.fullmatch(r"[0-9]{1,8}(\.[0-9]{1,8}){2}", match[3]))
    require("\nsdkVersion:'26'\n" in raw and "\napplication-debuggable" not in raw)
    return dict(packageName=PACKAGE, versionCode=int(match[2]), versionName=match[3], minSdk=26)


def check_version(info, current):
    require(current["versionCode"] < info["versionCode"] <= 2100000000)
    require(tuple(map(int, info["versionName"].split("."))) > tuple(map(int, current["versionName"].split("."))))


def check_signed(apk):
    report = subprocess.check_output([*SIGNER, "verify", "--verbose", "--print-certs", apk],
                                     timeout=60, stderr=subprocess.DEVNULL, text=True)
    require(re.findall(r"Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)", report) == [CERT])
    require("Verified using v2 scheme (APK Signature Scheme v2): true" in report)
    require("Verified using v3 scheme (APK Signature Scheme v3): true" in report)


def verify(data, run):
    blob = base64.b64decode(data["apk"], validate=True)
    notes = data["notes"]
    require(0 < len(blob) <= MAX and isinstance(notes, str) and len(notes) <= 500)
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        src = Path(tmp) / "unsigned.apk"
        src.write_bytes(blob)
        info = identity(src)
        check_version(info, live())
        stage = Path(tmp) / "stage"
        stage.mkdir()
        dest = stage / "signed.apk"
        ident = STATE / "identity"
        subprocess.run([*SIGNER, "sign", "--ks", ident / "remote.p12", "--ks-pass", "stdin",
                        "--v4-signing-enabled", "false", "--out", dest, src],
                       input=(ident / "password").read_bytes() + b"\n", timeout=60, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        check_signed(dest)
        require(identity(dest) == info and dest.stat().st_size <= MAX)
        info.update(size=dest.stat().st_size, sha256=hashlib.sha256(dest.read_bytes()).hexdigest(),
                    signerSha256=CERT, notes=notes)
        (stage / "latest.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n")
        (stage / "commit").write_text(data["commit"])
        stage.rename(WORK / run)
    return info


def page(template, name, info):
    html, count = re.subn(r"pi-remote-android-[0-9.]+\.apk", name, template)
    require(count >= 2 and '../downloads/' + name in html and name + ".sha256" in html and CERT in html)
    size = (info["size"] + 1023) // 1024
    html, count = re.subn(r'<p class="version">.*?</p>',
        f'<p class="version">v{info["versionName"]} <span>·</span> Android 8.0+ <span>·</span> {size} KB</p>', html)
    require(count == 1)
    html, count = re.subn(r'(<code id="apk-sha256">)[0-9a-f]{64}</code>',
                          r"\g<1>" + info["sha256"] + "</code>", html)
    require(count == 1)
    return html.encode()


def activate(stage, info, run):
    name = "pi-remote-android-" + info["versionName"] + ".apk"
    apk = (stage / "signed.apk").read_bytes()
    require(len(apk) == info["size"] and hashlib.sha256(apk).hexdigest() == info["sha256"])
    check_version(info, live())
    require(not (LEGACY / "downloads" / name).exists())
    html = page((LEGACY / "android/index.html").read_text(), name, info)
    target = SITE / ("release-" + run)
    current = SITE / "current"
    # Every version directory contains all previously published APKs as hard links.
    with tempfile.TemporaryDirectory(dir=SITE) as tmp:
        root = Path(tmp) / "publish"
        android = root / "pi-desktop/android"
        downloads = root / "pi-desktop/downloads"
        android.mkdir(parents=True)
        downloads.mkdir()
        for folder in [root, root / "pi-desktop", android, downloads]:
            folder.chmod(0o755)
        for old in (current / "pi-desktop/downloads").glob("pi-remote-android-*"):
            (downloads / old.name).hardlink_to(old)
        for dest, content in [(downloads / name, apk),
                              (downloads / (name + ".sha256"), (info["sha256"] + "  " + name + "\n").encode()),
                              (android / "latest.json", (stage / "latest.json").read_bytes()),
                              (android / "index.html", html)]:
            with dest.open("xb") as f:
                f.write(content)
            require(dest.read_bytes() == content)
            dest.chmod(0o644)
        root.rename(target)
        link = Path(tmp) / "next"
        link.symlink_to(target)
        link.replace(current)


def handle(body, mode, claims):
    data = json.loads(body)
    require(data["mode"] == mode and data["commit"] == claims["sha"])
    if mode == "verify":
        run = claims["run_id"]
        info = verify(data, run)
    else:
        run = data["verified_run"]
        require(re.fullmatch("[0-9]{1,20}", run))
        stage = WORK / run
        require((stage / "commit").read_text() == claims["sha"])
        info = json.loads((stage / "latest.json").read_bytes())
        check_signed(stage / "signed.apk")
        require(identity(stage / "signed.apk").items() <= info.items() and info["signerSha256"] == CERT)
        activate(stage, info, run)
    return dict(verified_run=run, commit=claims["sha"], published=mode == "publish",
                file="pi-remote-android-" + info["versionName"] + ".apk",
                **{k: info[k] for k in ("versionName", "versionCode", "sha256", "size", "signerSha256")})


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(60)
        try:
            require(self.path == "/pi-desktop/_android-release" and not self.headers.get("Transfer-Encoding"))
            size = int(self.headers["Content-Length"])
            require(0 < size < 44 * 1024**2)
            mode, digest, claims = authenticate(self.headers)
            body = self.rfile.read(size)
            require(len(body) == size and hashlib.sha256(body).hexdigest() == digest)
            result = handle(body, mode, claims)
            print(json.dumps(result), flush=True)
            response = json.dumps(result).encode()
            self.send_response(200)
        except Exception as error:
            print("Rejected", type(error).__name__, "line", last_line(error.__traceback__), flush=True)
            response = b'{"error":"request rejected"}'
            self.send_response(403)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


def last_line(trace):
    while trace.tb_next is not None:
        trace = trace.tb_next
    return trace.tb_lineno


if __name__ == "__main__":
    os.umask(0o077)
    http.server.HTTPServer(("127.0.0.1", 3468), Handler).serve_forever()
