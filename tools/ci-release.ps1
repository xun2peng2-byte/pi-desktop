[CmdletBinding()]
param(
  [switch]$NoInstaller
)

# Windows 发版：直接提到体检中心服务器的 1panel 静态站点。
# 默认整站上传（页面 + 安装包 + 更新包）；-NoInstaller 时只推更新包，安装包保持线上版本。
# 需要提供 SSH 私钥：PI_SITE_SSH_KEY（密钥文件路径）或 PI_SITE_SSH_KEY_PEM（密钥内容，CI 密钥变量）。

$ErrorActionPreference = "Stop"

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command exited with code $LASTEXITCODE"
  }
}

$packagePath = Join-Path $PSScriptRoot "..\package.json"
$package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
$tags = @(& git tag --points-at HEAD 2>$null)
if ($LASTEXITCODE -ne 0) {
  throw "Unable to inspect Git tags for the current commit."
}
$tag = $tags |
  Where-Object { $_ -match '^v?\d+\.\d+\.\d+$' } |
  Select-Object -First 1
if (-not $tag) {
  throw "A release build must run on a semver tag (for example v1.5.3)."
}

$tagVersion = $tag -replace '^v', ''
if ($tagVersion -notmatch '^\d+\.\d+\.\d+$') {
  throw "Tag '$tag' is not a semver release tag."
}
if ($tagVersion -ne [string]$package.version) {
  throw "Tag $tagVersion does not match package.json version $($package.version)."
}

function Import-SecretFile([string]$PathVariable, [string]$PemVariable, [string]$FileName) {
  if ((Get-Item -Path "env:$PathVariable" -ErrorAction SilentlyContinue)) { return }
  $pem = (Get-Item -Path "env:$PemVariable" -ErrorAction SilentlyContinue).Value
  if (-not $pem) {
    throw "请提供 $PathVariable（文件路径）或 $PemVariable（内容）。"
  }
  $path = Join-Path ([System.IO.Path]::GetTempPath()) $FileName
  Set-Content -LiteralPath $path -Value $pem -NoNewline
  Set-Item -Path "env:$PathVariable" -Value $path
}

Import-SecretFile "PI_SITE_SSH_KEY" "PI_SITE_SSH_KEY_PEM" "pi-desktop-release.key"
Import-SecretFile "PI_UPDATE_SIGNING_KEY" "PI_UPDATE_SIGNING_KEY_PEM" "pi-desktop-update-signing.pem"

$notes = (& git log -1 --pretty=%B).Trim()
if (-not $notes) {
  $notes = "pi-desktop $tag 发布"
}
$releaseArgs = @("publish:site", "--", "--notes=$notes")
if ($NoInstaller) {
  $releaseArgs += "--update-only"
}

Invoke-Checked "pnpm.cmd" $releaseArgs
