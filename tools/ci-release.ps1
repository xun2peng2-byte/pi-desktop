[CmdletBinding()]
param(
  [switch]$NoInstaller
)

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

$notes = (& git log -1 --pretty=%B).Trim()
if (-not $notes) {
  $notes = "pi-desktop $tag 发布"
}
$releaseArgs = @("release", "--", "--set-latest", "--notes=$notes")
if ($NoInstaller) {
  $releaseArgs += "--no-installer"
}

Invoke-Checked "pnpm.cmd" $releaseArgs
