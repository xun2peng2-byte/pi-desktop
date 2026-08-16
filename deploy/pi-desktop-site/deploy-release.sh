#!/usr/bin/env bash
set -Eeuo pipefail

VERSION=${1:-}
INCOMING=${2:-}
CURRENT=${PI_DESKTOP_SITE_ROOT:-/opt/pi-desktop-site}
NEXT=${CURRENT}.next
PREVIOUS=${CURRENT}.previous
LOCK_FILE=${CURRENT}.publish.lock
SWITCHED=0

log() { printf '[site-deploy] %s\n' "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }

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
[ -f "$INCOMING/site/index.html" ] || fail 'Site index is missing.'
[ -f "$INCOMING/compose.yaml" ] || fail 'compose.yaml is missing.'
[ -f "$INCOMING/nginx.conf" ] || fail 'nginx.conf is missing.'
[ -f "$INCOMING/remote-relay/Dockerfile" ] || fail 'remote relay Dockerfile is missing.'
[ -f "$INCOMING/remote-relay/server.js" ] || fail 'remote relay server is missing.'

exec 9>"$LOCK_FILE"
flock -n 9 || fail 'Another PI Desktop deployment is already running.'

PLATFORM_KEY=$(python3 - "$VERSION" "$INCOMING" "$CURRENT" <<'PY'
import hashlib, json, os, re, sys
from pathlib import Path
from urllib.parse import urlparse

version, incoming_name, current_name = sys.argv[1:]
incoming, current = Path(incoming_name), Path(current_name)
root = incoming / "releases"
release = json.loads((root / "release.json").read_text("utf-8"))
platforms = release.get("platforms") or {}
if release.get("schemaVersion") != 2 or release.get("product") != "PI Desktop" or len(platforms) != 1:
    raise SystemExit("incoming release must contain one schema v2 PI Desktop platform")
key, platform = next(iter(platforms.items()))
allowed = {
    "win32-x64": {"installer": f"pi-desktop-setup-{version}.exe", "portable": f"pi-desktop-portable-{version}-win-x64.zip"},
    "darwin-arm64": {"dmg": f"pi-desktop-{version}-mac-arm64.dmg", "app-zip": f"pi-desktop-{version}-mac-arm64.zip"},
}
if key not in allowed or platform.get("version") != version or release.get("version") != version:
    raise SystemExit(f"invalid platform release: {key} {platform.get('version')}")

def tuple_version(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d+\.\d+\.\d+", value):
        raise SystemExit(f"invalid semantic version: {value!r}")
    return tuple(map(int, value.split(".")))

current_file = current / "releases" / "release.json"
if current_file.exists():
    old = json.loads(current_file.read_text("utf-8"))
    old_platform = (old.get("platforms") or {}).get(key)
    if old.get("schemaVersion") == 1 and key == "win32-x64": old_platform = old
    if old_platform and tuple_version(version) <= tuple_version(old_platform.get("version")):
        raise SystemExit(f"new {key} version {version} must be greater than current {old_platform.get('version')}")

def digest(file):
    value = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""): value.update(chunk)
    return value.hexdigest()

def verify(file, metadata):
    if not file.is_file() or file.stat().st_size != metadata.get("size") or digest(file) != metadata.get("sha256"):
        raise SystemExit(f"release file verification failed: {file}")

downloads = platform.get("downloads") or []
if {item.get("kind") for item in downloads} != set(allowed[key]):
    raise SystemExit(f"unexpected {key} download set")
for item in downloads:
    name = allowed[key][item["kind"]]
    if item.get("filename") != name or Path(urlparse(item.get("url", "")).path).name != name:
        raise SystemExit(f"unexpected release filename: {item.get('filename')}")
    verify(root / "downloads" / name, item)

latest_file = root / "update" / key / "latest.json"
latest = json.loads(latest_file.read_text("utf-8"))
update_name = f"app-{version}.zip"
if latest.get("version") != version or latest.get("platform") + "-" + latest.get("arch") != key:
    raise SystemExit("platform update manifest mismatch")
if Path(urlparse(latest.get("url", "")).path).name != update_name:
    raise SystemExit("platform update URL mismatch")
verify(root / "update" / key / update_name, latest)
if "<h1>PI Desktop</h1>" not in (incoming / "site" / "index.html").read_text("utf-8"):
    raise SystemExit("site product heading mismatch")
print(key)
PY
)
log "Validated incoming PI Desktop $PLATFORM_KEY v$VERSION."

incoming_size=$(du -sk "$INCOMING" | awk '{print $1 * 1024}')
available=$(df -Pk "$(dirname "$CURRENT")" | awk 'NR == 2 {print $4 * 1024}')
required=$((incoming_size + 268435456))
[ "$available" -ge "$required" ] || fail "Insufficient disk space: need $required bytes, have $available bytes."

log 'Creating an independent candidate from the current release.'
rm -rf "$NEXT" "$PREVIOUS"
cp -a "$CURRENT" "$NEXT"
while IFS= read -r -d '' source; do
  relative=${source#"$INCOMING"/}
  case "$relative" in
    releases/release.json|releases/SHA256SUMS.txt) continue ;;
    site/*|releases/*|remote-relay/*|deploy-release.sh|compose.yaml|nginx.conf) ;;
    *) fail "Unexpected archive path: $relative" ;;
  esac
  destination="$NEXT/$relative"
  install -d -m 755 "$(dirname "$destination")"
  rm -f "$destination"
  cp -a "$source" "$destination"
done < <(find "$INCOMING" -type f -print0)
chmod 755 "$NEXT/deploy-release.sh"

python3 - "$NEXT/releases" "$INCOMING/releases/release.json" <<'PY'
import hashlib, json, os, re, sys
from pathlib import Path

root, incoming_file = Path(sys.argv[1]), Path(sys.argv[2])
current = json.loads((root / "release.json").read_text("utf-8"))
incoming = json.loads(incoming_file.read_text("utf-8"))
if current.get("schemaVersion") == 1:
    legacy = {key: current[key] for key in ("platform", "version", "publishedAt", "notes", "downloads", "update")}
    legacy["key"] = "win32-x64"
    platforms = {"win32-x64": legacy}
    legacy_dir = root / "update" / "win32-x64"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_latest = root / "update" / "latest.json"
    legacy_package = root / "update" / f'app-{legacy["version"]}.zip'
    for source in (legacy_latest, legacy_package):
        destination = legacy_dir / source.name
        if source.exists() and not destination.exists(): os.link(source, destination)
else:
    platforms = current.get("platforms") or {}
platforms.update(incoming["platforms"])
primary = max(platforms.values(), key=lambda item: tuple(map(int, item["version"].split("."))))
merged = {
    "schemaVersion": 2, "product": "PI Desktop", "version": primary["version"],
    "publishedAt": primary["publishedAt"], "notes": primary.get("notes", ""), "platforms": platforms,
}
(root / "release.json").write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", "utf-8")
os.chmod(root / "release.json", 0o644)

lines = []
for key, platform in sorted(platforms.items()):
    for item in platform["downloads"]:
        lines.append(f'{item["sha256"]}  downloads/{item["filename"]}')
    latest = json.loads((root / "update" / key / "latest.json").read_text("utf-8"))
    lines.append(f'{latest["sha256"]}  update/{key}/app-{latest["version"]}.zip')
(root / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", "utf-8")
os.chmod(root / "SHA256SUMS.txt", 0o644)
PY

python3 - "$NEXT/releases" "$VERSION" <<'PY'
import re, sys
from pathlib import Path

root, current_version = Path(sys.argv[1]), sys.argv[2]
patterns = {
    root / "downloads": [
        re.compile(r"^pi-desktop-setup-(\d+\.\d+\.\d+)\.exe$"),
        re.compile(r"^pi-desktop-portable-(\d+\.\d+\.\d+)-win-x64\.zip$"),
        re.compile(r"^pi-desktop-(\d+\.\d+\.\d+)-mac-arm64\.(?:dmg|zip)$"),
    ],
    root / "update" / "win32-x64": [re.compile(r"^app-(\d+\.\d+\.\d+)\.zip$")],
    root / "update" / "darwin-arm64": [re.compile(r"^app-(\d+\.\d+\.\d+)\.zip$")],
    root / "update": [re.compile(r"^app-(\d+\.\d+\.\d+)\.zip$")],
}
def version_tuple(value): return tuple(map(int, value.split(".")))
files, versions = [], {current_version}
for directory, matchers in patterns.items():
    if not directory.is_dir(): continue
    for file in directory.iterdir():
        if not file.is_file(): continue
        match = next((item.fullmatch(file.name) for item in matchers if item.fullmatch(file.name)), None)
        if match: versions.add(match.group(1)); files.append((file, match.group(1)))
keep = set(sorted(versions, key=version_tuple, reverse=True)[:3])
removed = [file for file, version in files if version not in keep]
removed_bytes = sum(file.stat().st_size for file in removed)
for file in removed: file.unlink()
print(f"[site-deploy] Release retention kept {', '.join(sorted(keep, key=version_tuple, reverse=True))}; pruned {len(removed)} files ({removed_bytes / 1024 / 1024:.1f} MiB).")
PY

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
  if [ "$state" = healthy ]; then healthy=yes; break; fi
  sleep 1
done
[ "$healthy" = yes ] || fail 'New container did not become healthy.'
curl -fsS http://127.0.0.1/healthz >/dev/null
curl -fsS "http://127.0.0.1/update/$PLATFORM_KEY/latest.json" | grep -Fq "\"version\": \"$VERSION\"" || fail 'Live platform release did not switch versions.'

SWITCHED=0
rm -rf "$PREVIOUS"
trap - EXIT
log "PI_DESKTOP_DEPLOY_OK version=$VERSION"
