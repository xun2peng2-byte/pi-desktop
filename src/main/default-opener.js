"use strict";

const nativeFs = require("node:fs");
const nativePath = require("node:path");
const { execFile: nativeExecFile } = require("node:child_process");

/**
 * 不应被常规设置里的 IDE（如 PyCharm / VS Code）覆盖的文件扩展名：
 * Office 文档、PDF、位图/媒体、压缩包、可执行文件与二进制资源始终跟随操作系统默认应用。
 */
const SYSTEM_DEFAULT_EXTENSIONS = new Set([
  // Office 与常见富文档
  "doc", "docx", "docm", "dot", "dotx",
  "xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx",
  "ppt", "pptx", "pptm", "pot", "potx", "pps", "ppsx",
  "odt", "ods", "odp", "odg", "rtf",
  "wps", "wpt", "et", "ett", "dps", "dpt",
  "pages", "numbers", "key", "epub", "xmind", "vsdx", "one", "pub", "chm",
  // PDF
  "pdf",
  // 图片与设计稿（不含纯文本 .svg）
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif",
  "tif", "tiff", "heic", "heif", "psd", "ai", "eps", "cr2", "nef", "dng",
  // 音视频
  "mp4", "webm", "m4v", "ogv", "mov", "mkv", "avi", "wmv", "flv", "3gp",
  "mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "wma",
  // 压缩包、安装包与常见二进制
  "zip", "7z", "rar", "gz", "tgz", "bz2", "xz", "tar",
  "exe", "dll", "so", "dylib", "bin", "class", "jar",
  "pyc", "o", "a", "lib", "obj", "wasm",
  "ttf", "otf", "woff", "woff2", "eot",
  "sqlite", "sqlite3", "db", "mdb", "accdb",
  "iso", "dmg", "msi", "apk", "ipa", "deb", "rpm", "pkg", "lnk", "url",
]);

const DEFAULT_CACHE_TTL_MS = 60 * 1000;
const EXEC_TIMEOUT_MS = 3000;

const WINDOWS_DEFAULT_APP_PS = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ext = $env:PI_DEFAULT_OPENER_EXT",
  "if (-not $ext) { exit 0 }",
  "function Get-RegVal($path, $name) {",
  "  try {",
  "    $item = Get-ItemProperty -LiteralPath $path -ErrorAction Stop",
  "    $val = $item.$name",
  "    if ($val -is [string] -and $val.Trim()) { return $val.Trim() }",
  "  } catch {}",
  "  return ''",
  "}",
  "$progId = Get-RegVal \"Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\$ext\\UserChoiceLatest\\ProgId\" 'ProgId'",
  "if (-not $progId) { $progId = Get-RegVal \"Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\$ext\\UserChoice\" 'ProgId' }",
  "if (-not $progId) { $progId = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\$ext\" '(default)' }",
  "if (-not $progId) { exit 0 }",
  "$rawAppName = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\$progId\\Application\" 'ApplicationName'",
  "$defVerb = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\$progId\\shell\" '(default)'",
  "$verbs = @()",
  "if ($defVerb) { $verbs += $defVerb }",
  "foreach ($v in @('open', 'edit')) { if ($verbs -notcontains $v) { $verbs += $v } }",
  "$cmdLine = ''",
  "foreach ($v in $verbs) {",
  "  $cmdLine = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\$progId\\shell\\$v\\command\" '(default)'",
  "  if ($cmdLine) { break }",
  "}",
  "$exe = ''",
  "if ($cmdLine) {",
  "  $exp = [Environment]::ExpandEnvironmentVariables($cmdLine.Trim())",
  "  if ($exp.StartsWith('\"')) {",
  "    $idx = $exp.IndexOf('\"', 1)",
  "    if ($idx -gt 1) { $exe = $exp.Substring(1, $idx - 1).Trim() }",
  "  } elseif ($exp -match '^(.+?\\.(?:exe|com|bat|cmd))(?=\\s|$)') {",
  "    $exe = $Matches[1].Trim()",
  "  } else {",
  "    $exe = ($exp -split '\\s+')[0]",
  "  }",
  "}",
  "$name = ''",
  "if ($rawAppName -and -not $rawAppName.StartsWith('@')) { $name = $rawAppName }",
  "if (-not $name -and $exe) {",
  "  $mui = Get-RegVal 'Registry::HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache' ($exe + '.FriendlyAppName')",
  "  if ($mui -and -not $mui.StartsWith('@')) { $name = $mui }",
  "}",
  "if (-not $name -and $exe) {",
  "  $exeName = [System.IO.Path]::GetFileName($exe)",
  "  if ($exeName) {",
  "    $fn = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\Applications\\$exeName\\shell\\open\" 'FriendlyAppName'",
  "    if (-not $fn -or $fn.StartsWith('@')) { $fn = Get-RegVal \"Registry::HKEY_CLASSES_ROOT\\Applications\\$exeName\" 'FriendlyAppName' }",
  "    if ($fn -and -not $fn.StartsWith('@')) { $name = $fn }",
  "  }",
  "}",
  "if (-not $name -and $exe -and (Test-Path -LiteralPath $exe)) {",
  "  try {",
  "    $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe)",
  "    if ($vi.FileDescription -and $vi.FileDescription.Trim()) { $name = $vi.FileDescription.Trim() }",
  "    elseif ($vi.ProductName -and $vi.ProductName.Trim()) { $name = $vi.ProductName.Trim() }",
  "  } catch {}",
  "}",
  "$out = @{ progId = $progId; name = $name; rawAppName = $rawAppName; command = $exe } | ConvertTo-Json -Compress",
  "[Console]::Out.Write($out)",
].join("\n");

function extensionOf(target, pathImpl = nativePath) {
  return pathImpl.extname(String(target || "")).slice(1).toLowerCase();
}

function isUtf16Bom(buffer) {
  if (!buffer || buffer.length < 2) return false;
  return (buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff);
}

function looksBinaryBuffer(buffer) {
  if (!buffer || !buffer.length) return false;
  if (isUtf16Bom(buffer)) return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return sample.includes(0);
}

/**
 * 判断目标路径是否应强制使用系统默认应用（不被常规设置里的 IDE 编辑器覆盖）。
 * 目录和文本/代码文件返回 false；Office 文档、PDF、音视频、图片及二进制文件返回 true。
 */
async function shouldUseSystemDefault(target, { fs = nativeFs, path = nativePath } = {}) {
  if (!target || typeof target !== "string") return true;
  let stat = null;
  try {
    stat = await fs.promises.stat(target);
  } catch {
    stat = null;
  }
  if (stat && stat.isDirectory()) return false;

  const ext = extensionOf(target, path);
  if (ext && SYSTEM_DEFAULT_EXTENSIONS.has(ext)) return true;

  if (!stat || !stat.isFile() || stat.size === 0) return false;
  let handle;
  try {
    handle = await fs.promises.open(target, "r");
    const length = Math.min(stat.size, 8192);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return looksBinaryBuffer(buffer.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function execText(execFileImpl, file, args, options = {}) {
  return new Promise((resolve) => {
    try {
      execFileImpl(file, args, { windowsHide: true, encoding: "utf8", maxBuffer: 512 * 1024, ...options }, (err, stdout) => {
        if (err) return resolve("");
        resolve(String(stdout || ""));
      });
    } catch {
      resolve("");
    }
  });
}

function isUsableFriendlyName(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (text.startsWith("@")) return false;
  if (/^\{[0-9a-f-]+\}$/i.test(text)) return false;
  return true;
}

function parseUwpFriendlyName(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/^@\{([^?_]+)_/);
  if (!match) return "";
  const parts = match[1].split(".").filter(Boolean);
  if (!parts.length) return "";
  const filtered = parts.length > 1 && /^microsoft$/i.test(parts[0]) ? parts.slice(1) : parts;
  return filtered.join(" ").trim();
}

function basenameWithoutExt(filePath, pathImpl = nativePath) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  const base = raw.split(/[\\/]/).pop() || pathImpl.basename(raw);
  return base.replace(/\.(?:exe|com|bat|cmd|app)$/i, "").trim();
}

async function readWindowsFileDescription(execFileImpl, exePath, env = process.env) {
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$p = $env:PI_DEFAULT_OPENER_EXE",
    "if ($p -and (Test-Path -LiteralPath $p)) {",
    "  $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($p)",
    "  $d = if ($vi.FileDescription) { $vi.FileDescription.Trim() } else { '' }",
    "  $n = if ($vi.ProductName) { $vi.ProductName.Trim() } else { '' }",
    "  if ($d) { [Console]::Out.Write($d) } elseif ($n) { [Console]::Out.Write($n) }",
    "}",
  ].join("; ");
  const stdout = await execText(
    execFileImpl,
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      timeout: EXEC_TIMEOUT_MS,
      env: { ...env, PI_DEFAULT_OPENER_EXE: exePath },
    },
  );
  const name = stdout.trim();
  return isUsableFriendlyName(name) ? name : "";
}

async function resolveWindowsDefaultApp(ext, { execFile = nativeExecFile, path = nativePath, env = process.env } = {}) {
  if (!ext) return { name: "", command: "" };
  const dotExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  const stdout = await execText(
    execFile,
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DEFAULT_APP_PS],
    {
      timeout: EXEC_TIMEOUT_MS,
      env: { ...env, PI_DEFAULT_OPENER_EXT: dotExt },
    },
  );
  if (!stdout.trim()) return { name: "", command: "" };
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { name: "", command: "" };
  }
  const command = String(parsed.command || "").trim();
  let name = isUsableFriendlyName(parsed.name) ? String(parsed.name).trim() : "";
  if (!name && parsed.rawAppName) name = parseUwpFriendlyName(parsed.rawAppName);
  if (!name && command) name = basenameWithoutExt(command, path);
  return { name, command };
}

async function resolveMacDefaultApp(target, { execFile = nativeExecFile, env = process.env } = {}) {
  const script = [
    'ObjC.import("AppKit");',
    'var p = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("PI_DEFAULT_OPENER_PATH"));',
    'var u = p ? $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(p)) : null;',
    'u ? ObjC.unwrap(u.lastPathComponent) : "";',
  ].join(" ");
  const stdout = await execText(execFile, "/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
    timeout: EXEC_TIMEOUT_MS,
    env: { ...env, PI_DEFAULT_OPENER_PATH: target },
  });
  const appBundle = stdout.trim();
  const name = appBundle.replace(/\.app$/i, "").trim();
  return { name, command: appBundle };
}

async function resolveLinuxDefaultApp(target, { execFile = nativeExecFile, fs = nativeFs, path = nativePath, env = process.env } = {}) {
  const mime = (await execText(execFile, "xdg-mime", ["query", "filetype", target], { timeout: EXEC_TIMEOUT_MS })).trim();
  if (!mime) return { name: "", command: "" };
  const desktopFile = (await execText(execFile, "xdg-mime", ["query", "default", mime], { timeout: EXEC_TIMEOUT_MS })).trim();
  if (!desktopFile) return { name: "", command: "" };
  const home = env.HOME || "";
  const searchDirs = [
    home ? path.join(home, ".local/share/applications") : "",
    "/usr/local/share/applications",
    "/usr/share/applications",
  ].filter(Boolean);
  for (const dir of searchDirs) {
    const full = path.join(dir, desktopFile);
    try {
      const content = await fs.promises.readFile(full, "utf8");
      const match = content.match(/^Name=(.+)$/m);
      if (match && match[1].trim()) return { name: match[1].trim(), command: desktopFile };
    } catch { /* ignore */ }
  }
  return { name: desktopFile.replace(/\.desktop$/i, ""), command: desktopFile };
}

function createSystemDefaultAppCache(ttlMs = DEFAULT_CACHE_TTL_MS) {
  const store = new Map();
  const inflight = new Map();
  return {
    get(key) {
      const hit = store.get(key);
      if (!hit) return null;
      if (Date.now() >= hit.expiresAt) {
        store.delete(key);
        return null;
      }
      return hit.value;
    },
    set(key, value) {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    inflight,
    clear() {
      store.clear();
      inflight.clear();
    },
  };
}

async function resolveSystemDefaultApp(target, options = {}) {
  const {
    platform = process.platform,
    fs = nativeFs,
    path = nativePath,
    execFile = nativeExecFile,
    env = process.env,
    cache = null,
  } = options;

  let isDir = false;
  try {
    isDir = (await fs.promises.stat(target)).isDirectory();
  } catch {
    isDir = false;
  }
  if (isDir) {
    const name = platform === "win32" ? "文件资源管理器" : platform === "darwin" ? "访达" : "文件管理器";
    return { name, command: "" };
  }

  const ext = extensionOf(target, path);
  const cacheKey = platform === "win32" ? `win:${ext || "__none__"}` : `${platform}:${ext || target}`;
  if (cache) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    if (cache.inflight.has(cacheKey)) return cache.inflight.get(cacheKey);
  }

  const run = (async () => {
    try {
      if (platform === "win32") return await resolveWindowsDefaultApp(ext, { execFile, path, env });
      if (platform === "darwin") return await resolveMacDefaultApp(target, { execFile, env });
      return await resolveLinuxDefaultApp(target, { execFile, fs, path, env });
    } catch {
      return { name: "", command: "" };
    }
  })();

  if (cache) cache.inflight.set(cacheKey, run);
  try {
    const result = await run;
    if (cache) cache.set(cacheKey, result);
    return result;
  } finally {
    if (cache && cache.inflight.get(cacheKey) === run) cache.inflight.delete(cacheKey);
  }
}

async function resolveCustomAppDisplayName(command, { platform = process.platform, fs = nativeFs, path = nativePath, execFile = nativeExecFile, env = process.env } = {}) {
  if (!command) return "";
  if (platform === "win32" && fs && typeof fs.existsSync === "function" && fs.existsSync(command)) {
    const desc = await readWindowsFileDescription(execFile, command, env);
    if (desc) return desc;
  }
  return basenameWithoutExt(command, path);
}

/**
 * 统一决策某个路径的默认打开方式，同时提供执行信息（mode / command）与展示信息（appName / source / forcedSystem）。
 * openDefaultPath 与前端提示共用此结果，确保“界面提示的应用”和“实际启动的应用”完全一致。
 */
async function describeDefaultOpener(target, options = {}) {
  const {
    settings = { defaultFileOpener: "system", customFileOpener: "" },
    detectProjectOpeners = async () => [],
    platform = process.platform,
    fs = nativeFs,
    path = nativePath,
    execFile = nativeExecFile,
    env = process.env,
    cache = null,
    includeSystemAppName = true,
  } = options;

  const openerSetting = settings && typeof settings.defaultFileOpener === "string"
    ? settings.defaultFileOpener.trim()
    : "system";

  const hasAppOverride = Boolean(openerSetting && openerSetting !== "system");
  const forceSystem = hasAppOverride ? await shouldUseSystemDefault(target, { fs, path }) : false;

  if (!hasAppOverride || forceSystem) {
    const sys = includeSystemAppName
      ? await resolveSystemDefaultApp(target, { platform, fs, path, execFile, env, cache })
      : { name: "", command: "" };
    return {
      mode: "system",
      appName: sys.name || "",
      command: sys.command || "",
      source: "system",
      forcedSystem: forceSystem,
    };
  }

  if (openerSetting === "custom") {
    const command = String(settings.customFileOpener || "").trim();
    const available = Boolean(command && fs.existsSync(command));
    const appName = includeSystemAppName
      ? await resolveCustomAppDisplayName(command, { platform, fs, path, execFile, env })
      : basenameWithoutExt(command, path);
    return {
      mode: "custom",
      appName,
      command,
      available,
      source: "settings",
      forcedSystem: false,
    };
  }

  const ideList = await detectProjectOpeners(false);
  const matched = (ideList || []).find((item) => item.id === openerSetting && item.group === "ide");
  const command = matched ? matched.bin : "";
  const available = Boolean(command && fs.existsSync(command));
  return {
    mode: "ide",
    appName: matched ? matched.label : openerSetting,
    command,
    available,
    source: "settings",
    forcedSystem: false,
  };
}

module.exports = {
  SYSTEM_DEFAULT_EXTENSIONS,
  shouldUseSystemDefault,
  parseUwpFriendlyName,
  resolveWindowsDefaultApp,
  resolveSystemDefaultApp,
  createSystemDefaultAppCache,
  describeDefaultOpener,
};
