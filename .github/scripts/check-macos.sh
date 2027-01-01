#!/bin/bash
# 验证两种 Mac 架构的实际安装内容、更新渠道和首次启动。
set -euo pipefail

case "$MAC_ARCH" in
  arm64) cpu=arm64 ;;
  x64) cpu=x86_64 ;;
  *) exit 1 ;;
esac
test "$(uname -m)" = "$cpu"
test "$(node -p 'process.arch')" = "$MAC_ARCH"

detach_volume() {
  local target="$1"
  hdiutil detach "$target" 2>/dev/null || {
    sleep 1
    hdiutil detach "$target" 2>/dev/null || hdiutil detach -force "$target"
  }
}

dmg="release/installer/pi-desktop-$RELEASE_VERSION-mac-$MAC_ARCH.dmg"
hdiutil verify "$dmg"
volume="$(mktemp -d "$RUNNER_TEMP/pi-volume.XXXXXX")"
installed="$(mktemp -d "$RUNNER_TEMP/pi-install.XXXXXX")/PI Desktop.app"
hdiutil attach -readonly -nobrowse -mountpoint "$volume" "$dmg"
trap 'detach_volume "$volume"' EXIT
test "$(readlink "$volume/Applications")" = /Applications
ditto "$volume/PI Desktop.app" "$installed"
detach_volume "$volume"
trap - EXIT

contents="$installed/Contents"
app="$contents/Resources/app"
executable="$contents/MacOS/PI Desktop"
test "$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")" = "$RELEASE_VERSION"
test "$(node -p 'require(process.argv[1]).version' "$app/package.json")" = "$RELEASE_VERSION"
test "$(node -p 'require(process.argv[1]).manifestUrl' "$app/update.json")" = "$(node -p 'require("./src/main/github-updates").GITHUB_LATEST')"
test "$(node -p 'require(process.argv[1]).platform' "$app/update.json")" = "darwin-$MAC_ARCH"
test "$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")" = com.cortexkit.pi-desktop
codesign --verify --deep --strict "$installed"
lipo "$executable" -verify_arch "$cpu"
lipo "$app/runtime/ssh/darwin-$MAC_ARCH/sshpass" -verify_arch "$cpu"
test -x "$app/node_modules/node-pty/prebuilds/darwin-$MAC_ARCH/spawn-helper"
node tools/perf-smoke.js "--app=$executable"

mkdir -p release/github
mv "$dmg" "release/github/pi-desktop-mac-$MAC_ARCH.dmg"
