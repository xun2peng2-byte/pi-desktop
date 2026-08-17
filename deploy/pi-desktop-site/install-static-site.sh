#!/usr/bin/env bash
set -Eeuo pipefail

SITE_ROOT=/opt/pi-desktop-site
SOURCE_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

install -d -m 755 "$SITE_ROOT"
cp -a "$SOURCE_ROOT/." "$SITE_ROOT/"
install -m 644 "$SITE_ROOT/pi-desktop-site.service" /etc/systemd/system/pi-desktop-site.service
systemctl daemon-reload
systemctl enable --now pi-desktop-site.service
curl -fsS http://127.0.0.1:16666/healthz
