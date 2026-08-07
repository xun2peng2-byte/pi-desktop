#!/usr/bin/env bash
set -Eeuo pipefail

VERSION=${1:-}
INCOMING=${2:-}
CURRENT=/opt/pi-desktop-site
NEXT=/opt/pi-desktop-site.next
PREVIOUS=/opt/pi-desktop-site.previous
LOCK_FILE=/opt/pi-desktop-site.publish.lock
SWITCHED=0

log() {
  printf '[site-deploy] %s\n' "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

rollback_on_exit() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then
    if [ "$SWITCHED" -eq 1 ] && [ -d "$PREVIOUS" ]; then
      log 'Deployment failed after switch; restoring previous release.'
      rm -rf "$CURRENT"
      mv "$PREVIOUS" "$CURRENT"
      (cd "$CURRENT" && docker compose up -d --force-recreate) || true
    fi
    rm -rf "$NEXT"
  fi
  exit "$status"
}
trap rollback_on_exit EXIT

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid version: $VERSION"
[ -n "$INCOMING" ] && [ -d "$INCOMING" ] || fail 'Incoming release directory is missing.'
[ -d "$CURRENT" ] || fail "Current site is missing: $CURRENT"
[ -f "$INCOMING/releases/release.json" ] || fail 'release.json is missing.'
[ -f "$INCOMING/releases/update/latest.json" ] || fail 'latest.json is missing.'
[ -f "$INCOMING/site/index.html" ] || fail 'Site index is missing.'
[ -f "$INCOMING/compose.yaml" ] || fail 'compose.yaml is missing.'
[ -f "$INCOMING/nginx.conf" ] || fail 'nginx.conf is missing.'

exec 9>"$LOCK_FILE"
flock -n 9 || fail 'Another PI Desktop deployment is already running.'

python3 - "$VERSION" "$INCOMING" "$CURRENT" <<'PY'
import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

version = sys.argv[1]
incoming = Path(sys.argv[2])
current = Path(sys.argv[3])
release_root = incoming / "releases"
release = json.loads((release_root / "release.json").read_text("utf-8"))
latest = json.loads((release_root / "update" / "latest.json").read_text("utf-8"))

if release.get("product") != "PI Desktop":
    raise SystemExit("release product must be PI Desktop")
if release.get("version") != version or latest.get("version") != version:
    raise SystemExit("release version mismatch")

semver = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
def version_tuple(value):
    if not isinstance(value, str) or not semver.fullmatch(value):
        raise SystemExit(f"invalid semantic version: {value!r}")
    return tuple(int(part) for part in value.split("."))

current_release_file = current / "releases" / "release.json"
if current_release_file.exists():
    current_release = json.loads(current_release_file.read_text("utf-8"))
    current_version = current_release.get("version")
    if version_tuple(version) <= version_tuple(current_version):
        raise SystemExit(f"new version {version} must be greater than current {current_version}")

def safe_name(value, expected):
    if value != expected or Path(value).name != value:
        raise SystemExit(f"unexpected release filename: {value!r}")
    return value

def digest(file):
    value = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()

def verify_file(file, size, sha256):
    if not file.is_file():
        raise SystemExit(f"release file missing: {file}")
    if file.stat().st_size != size:
        raise SystemExit(f"release size mismatch: {file}")
    if digest(file) != sha256:
        raise SystemExit(f"release SHA-256 mismatch: {file}")

expected = {
    "installer": f"pi-desktop-setup-{version}.exe",
    "portable": f"pi-desktop-portable-{version}-win-x64.zip",
}
downloads = release.get("downloads")
if not isinstance(downloads, list) or {item.get("kind") for item in downloads} != set(expected):
    raise SystemExit("release downloads must contain installer and portable packages")
for item in downloads:
    kind = item["kind"]
    name = safe_name(item.get("filename"), expected[kind])
    if Path(urlparse(item.get("url", "")).path).name != name:
        raise SystemExit(f"download URL mismatch: {name}")
    verify_file(release_root / "downloads" / name, item.get("size"), item.get("sha256"))

update_name = f"app-{version}.zip"
if Path(urlparse(latest.get("url", "")).path).name != update_name:
    raise SystemExit("latest.json update URL mismatch")
update_file = release_root / "update" / update_name
verify_file(update_file, latest.get("size"), latest.get("sha256"))
update = release.get("update") or {}
if update.get("size") != latest.get("size") or update.get("sha256") != latest.get("sha256"):
    raise SystemExit("release and latest update metadata mismatch")

html = (incoming / "site" / "index.html").read_text("utf-8")
if "<h1>PI Desktop</h1>" not in html:
    raise SystemExit("site product heading mismatch")
print(f"validated PI Desktop v{version}")
PY

incoming_size=$(du -sb "$INCOMING" | awk '{print $1}')
available=$(df --output=avail -B1 /opt | tail -1 | tr -d ' ')
required=$((incoming_size + 268435456))
[ "$available" -ge "$required" ] || fail "Insufficient disk space: need $required bytes, have $available bytes."

log 'Creating hard-linked candidate from the current release.'
rm -rf "$NEXT" "$PREVIOUS"
cp -al "$CURRENT" "$NEXT"
while IFS= read -r -d '' source; do
  relative=${source#"$INCOMING"/}
  case "$relative" in
    site/*|releases/*|deploy-release.sh|compose.yaml|nginx.conf) ;;
    *) fail "Unexpected archive path: $relative" ;;
  esac
  destination="$NEXT/$relative"
  install -d -m 755 "$(dirname "$destination")"
  rm -f "$destination"
  cp -a "$source" "$destination"
done < <(find "$INCOMING" -type f -print0)
chmod 755 "$NEXT/deploy-release.sh"

python3 - "$NEXT/releases" "$VERSION" <<'PY'
import re
import sys
from pathlib import Path

release_root = Path(sys.argv[1])
current_version = sys.argv[2]
patterns = {
    release_root / "downloads": (
        re.compile(r"^pi-desktop-setup-(\d+\.\d+\.\d+)\.exe$"),
        re.compile(r"^pi-desktop-portable-(\d+\.\d+\.\d+)-win-x64\.zip$"),
    ),
    release_root / "update": (
        re.compile(r"^app-(\d+\.\d+\.\d+)\.zip$"),
    ),
}

def version_tuple(value):
    return tuple(int(part) for part in value.split("."))

files = []
versions = {current_version}
for directory, matchers in patterns.items():
    if not directory.is_dir():
        continue
    for file in directory.iterdir():
        if not file.is_file():
            continue
        match = next((matcher.fullmatch(file.name) for matcher in matchers if matcher.fullmatch(file.name)), None)
        if match:
            version = match.group(1)
            versions.add(version)
            files.append((file, version))

keep = set(sorted(versions, key=version_tuple, reverse=True)[:3])
removed_files = 0
removed_bytes = 0
for file, version in files:
    if version in keep:
        continue
    removed_bytes += file.stat().st_size
    file.unlink()
    removed_files += 1

print(
    f"[site-deploy] Release retention kept {', '.join(sorted(keep, key=version_tuple, reverse=True))}; "
    f"pruned {removed_files} files ({removed_bytes / 1024 / 1024:.1f} MiB)."
)
PY

[ -f "$NEXT/releases/downloads/pi-desktop-setup-$VERSION.exe" ]
[ -f "$NEXT/releases/downloads/pi-desktop-portable-$VERSION-win-x64.zip" ]
[ -f "$NEXT/releases/update/app-$VERSION.zip" ]
(cd "$NEXT" && docker compose config >/dev/null)
docker run --rm \
  -v "$NEXT/nginx.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v "$NEXT/site:/usr/share/nginx/html:ro" \
  -v "$NEXT/releases:/srv/pi-desktop/releases:ro" \
  xiaoixaoword-nginx:latest nginx -t

log 'Candidate validated; switching the live directory.'
mv "$CURRENT" "$PREVIOUS"
SWITCHED=1
mv "$NEXT" "$CURRENT"
(cd "$CURRENT" && docker compose up -d --force-recreate)

healthy=no
for _ in $(seq 1 45); do
  state=$(docker inspect pi-desktop-download-site --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' 2>/dev/null || true)
  if [ "$state" = healthy ]; then
    healthy=yes
    break
  fi
  sleep 1
done
[ "$healthy" = yes ] || fail 'New container did not become healthy.'
curl -fsS http://127.0.0.1/healthz >/dev/null
live_release=$(curl -fsS http://127.0.0.1/api/v1/release)
grep -Fq "\"version\": \"$VERSION\"" <<<"$live_release" || fail 'Live release API did not switch versions.'

SWITCHED=0
rm -rf "$PREVIOUS"
trap - EXIT
log "PI_DESKTOP_DEPLOY_OK version=$VERSION"
