# pi-desktop 终端集成（PowerShell 5.1 / pwsh 7+）：
# 发射 OSC 133（A 提示符开始、B 输入开始、C 命令执行、D 命令结束+退出码）
# 与 OSC 6973（Cwd、GitBranch、Histfile），支撑 Warp 风格命令块与补全。
if ($global:__piSiLoaded) { return }
$global:__piSiLoaded = $true
$global:__piSiHasPrompted = $false
$global:__piSiRunning = $false
$global:__piSiLastGitBranch = $null
$global:__piSiLastPath = $null
$global:__piSiReportedHist = $false

$global:__piSiEsc = [char]27
$global:__piSiBel = [char]7

# 切为 UTF-8（CP65001），避免 Windows 默认 GBK（CP936）下 agy / claude 等 CLI 输出中文与 Unicode 符号乱码或错位
try {
  $__piUtf8 = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = $__piUtf8
  [Console]::OutputEncoding = $__piUtf8
  $global:OutputEncoding = $__piUtf8
  # 仅在控制台代码页仍非 UTF-8 时才启动 chcp.com，避免每次新开标签多花 50~80ms 进程开销
  if ($env:OS -eq 'Windows_NT' -and ([Console]::OutputEncoding.CodePage -ne 65001) -and [System.IO.File]::Exists("$env:SystemRoot\System32\chcp.com")) {
    & "$env:SystemRoot\System32\chcp.com" 65001 > $null 2>&1
    $global:LASTEXITCODE = 0
  }
} catch { }

# 启动时合并 Windows 注册表最新的系统与用户 PATH；若宿主终端已预先合并则跳过重复注册表查询
if ($env:PI_WIN_PATH_MERGED -ne '1') {
  try {
    $sysPath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $usrPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($sysPath -or $usrPath) {
      $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
      $merged = New-Object 'System.Collections.Generic.List[string]'
      foreach ($src in @($env:PATH, $sysPath, $usrPath)) {
        if (-not $src) { continue }
        $expanded = [Environment]::ExpandEnvironmentVariables($src)
        foreach ($entry in ($expanded -split ';')) {
          $trimmed = $entry.Trim().Trim('"')
          if (-not $trimmed) { continue }
          $key = $trimmed.TrimEnd('\', '/')
          if ($key -and $seen.Add($key)) { [void]$merged.Add($trimmed) }
        }
      }
      if ($merged.Count -gt 0) { $env:PATH = ($merged -join ';') }
    }
  } catch { }
}

function global:__piSiGetGitBranch([string]$dir) {
  try {
    $cur = $dir
    for ($depth = 0; $depth -lt 14 -and $cur; $depth++) {
      $dotGit = [System.IO.Path]::Combine($cur, ".git")
      $headFile = $null
      if ([System.IO.Directory]::Exists($dotGit)) {
        $headFile = [System.IO.Path]::Combine($dotGit, "HEAD")
      } elseif ([System.IO.File]::Exists($dotGit)) {
        $gitPtr = [System.Linq.Enumerable]::FirstOrDefault([System.IO.File]::ReadLines($dotGit))
        if ($gitPtr -and $gitPtr -match '^gitdir:\s*(.+)$') {
          $gitDir = $Matches[1].Trim()
          if (-not [System.IO.Path]::IsPathRooted($gitDir)) {
            $gitDir = [System.IO.Path]::Combine($cur, $gitDir)
          }
          $headFile = [System.IO.Path]::Combine($gitDir, "HEAD")
        }
      }
      if ($headFile) {
        if ([System.IO.File]::Exists($headFile)) {
          $head = [System.Linq.Enumerable]::FirstOrDefault([System.IO.File]::ReadLines($headFile))
          if ($head -and $head -match '^ref:\s*refs/heads/(.+)$') { return $Matches[1].Trim() }
          if ($head -and $head.Length -ge 7) { return $head.Substring(0, 7) }
        }
        return ""
      }
      $parent = [System.IO.Path]::GetDirectoryName($cur)
      if (-not $parent -or $parent -eq $cur) { break }
      $cur = $parent
    }
  } catch { }
  return ""
}

$global:__piSiOriginalPrompt = $function:prompt

function global:prompt {
  $lastOk = $?
  $lastNative = $global:LASTEXITCODE
  $exitCode = 0
  if (-not $lastOk) {
    if ($lastNative -is [int] -and $lastNative -ne 0) { $exitCode = $lastNative }
    else { $exitCode = 1 }
  }

  $e = $global:__piSiEsc
  $b = $global:__piSiBel
  $prefix = ""

  if ($global:__piSiHasPrompted) {
    $prefix += "${e}]133;D;${exitCode}${b}"
    if ($env:OS -eq 'Windows_NT') {
      # TUI 异常退出时 ConPTY 和 xterm 都可能还在备用屏。由 shell 输出复位，不能只改前端。
      # ESC 7 保存当前缓冲区的光标，避免已在主屏时 1049l 把提示符拉回旧位置。
      $prefix += "${e}7${e}[?1049l${e}[?1000;1002;1003;1004;1006;1016;2004l${e}[?25h${e}[0m${e}[?2026l"
    }
  }
  $global:__piSiHasPrompted = $true
  $global:__piSiRunning = $false

  $cwd = ""
  try { $cwd = (Get-Location).ProviderPath } catch { }
  if ($cwd -and ($cwd -notmatch '[\x00-\x1f\x7f]')) {
    $prefix += "${e}]6973;Cwd;${cwd}${b}"
    $branch = global:__piSiGetGitBranch $cwd
    if ($branch -ne $global:__piSiLastGitBranch) {
      $global:__piSiLastGitBranch = $branch
      if ($branch -notmatch '[\x00-\x1f\x7f]') {
        $prefix += "${e}]6973;GitBranch;${branch}${b}"
      }
    }
  }

  $curPath = $env:PATH
  if ($curPath -and ($curPath -ne $global:__piSiLastPath) -and ($curPath -notmatch '[\x00-\x1f\x7f]')) {
    $global:__piSiLastPath = $curPath
    $prefix += "${e}]6973;Path;${curPath}${b}"
  }

  if (-not $global:__piSiReportedHist) {
    $global:__piSiReportedHist = $true
    try {
      if (Get-Command Get-PSReadLineOption -ErrorAction SilentlyContinue) {
        $histPath = (Get-PSReadLineOption).HistorySavePath
        if ($histPath -and ($histPath -notmatch '[\x00-\x1f\x7f]')) {
          $prefix += "${e}]6973;Histfile;${histPath}${b}"
        }
      }
    } catch { }
  }

  $promptText = ""
  try {
    if ($global:__piSiOriginalPrompt) {
      $promptText = & $global:__piSiOriginalPrompt
    } else {
      $promptText = "PS $($executionContext.SessionState.Path.CurrentLocation)$('>' * ($nestedPromptLevel + 1)) "
    }
  } catch {
    $promptText = "PS > "
  }

  $global:LASTEXITCODE = $lastNative
  return "${prefix}${e}]133;A${b}${promptText}${e}]133;B${b}"
}

try {
  if (Get-Command PSConsoleHostReadLine -ErrorAction SilentlyContinue) {
    $global:__piSiOriginalReadLine = $function:PSConsoleHostReadLine
    function global:PSConsoleHostReadLine {
      $line = & $global:__piSiOriginalReadLine
      if ($null -ne $line) {
        $global:__piSiRunning = $true
        $e = $global:__piSiEsc
        $b = $global:__piSiBel
        $cmdLine = ($line -replace '[\r\n]+', ' ').Trim()
        if ($cmdLine -and ($cmdLine.Length -le 2048) -and ($cmdLine -notmatch '[\x00-\x1f\x7f]')) {
          [Console]::Write("${e}]6973;Cmd;${cmdLine}${b}")
        }
        [Console]::Write("${e}]133;C${b}")
      }
      return $line
    }
  }
} catch { }

if ($env:PI_TERMINAL_STARTUP_BIN) {
  $__piStartupBin = $env:PI_TERMINAL_STARTUP_BIN
  $__piStartupCmd = if ($env:PI_TERMINAL_STARTUP_CMD) { $env:PI_TERMINAL_STARTUP_CMD } else { "agy" }
  Remove-Item Env:PI_TERMINAL_STARTUP_BIN -ErrorAction SilentlyContinue
  Remove-Item Env:PI_TERMINAL_STARTUP_CMD -ErrorAction SilentlyContinue

  $__piE = $global:__piSiEsc
  $__piB = $global:__piSiBel
  $__piStartCwd = ""
  try { $__piStartCwd = (Get-Location).ProviderPath } catch { }
  $__piStartPrefix = ""
  if ($__piStartCwd -and ($__piStartCwd -notmatch '[\x00-\x1f\x7f]')) {
    $__piStartPrefix += "${__piE}]6973;Cwd;${__piStartCwd}${__piB}"
    $__piStartBranch = global:__piSiGetGitBranch $__piStartCwd
    $global:__piSiLastGitBranch = $__piStartBranch
    if ($__piStartBranch -and ($__piStartBranch -notmatch '[\x00-\x1f\x7f]')) {
      $__piStartPrefix += "${__piE}]6973;GitBranch;${__piStartBranch}${__piB}"
    }
  }
  if ($__piStartupCmd -and ($__piStartupCmd -notmatch '[\x00-\x1f\x7f]')) {
    $__piStartPrefix += "${__piE}]6973;Cmd;${__piStartupCmd}${__piB}"
  }
  $__piStartPrefix += "${__piE}]133;C${__piB}"
  [Console]::Write($__piStartPrefix)
  $global:__piSiHasPrompted = $true
  $global:__piSiRunning = $true
  & $__piStartupBin
}
