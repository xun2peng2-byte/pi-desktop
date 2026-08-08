// 应用自更新，两种模式按运行环境自动切换：
//  - git 模式（开发环境，appPath 本身是 git 仓库根）：
//    git fetch + 比较 HEAD 与 upstream，一键 git pull（工作区脏时先自动 stash，
//    成功后尽量 pop 恢复），完成后由 main.js 调 app.relaunch() 重启。
//  - http 模式（打包后，resources/app 不是 git 仓库）：下载并校验平台更新包；
//    Windows 由辅助 bat 增量覆盖应用文件，macOS 由辅助 shell 原子替换
//    经过代码签名校验的完整 .app，随后重新启动。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const FETCH_TIMEOUT_MS = 20000;
const PULL_TIMEOUT_MS = 120000;

function spawnGit(args, cwd, timeoutMs, useShell) {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      shell: useShell,
      windowsHide: true,
      timeout: timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c.toString()));
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    const done = (code, error) => resolve({ code: code ?? -1, stdout, stderr, error });
    proc.on("error", (err) => done(-1, err));
    proc.on("exit", (code) => done(code));
  });
}

/** 直接 spawn git（git.exe 在 PATH）；ENOENT（如 cmd shim 环境）时回退 shell 模式。 */
async function runGit(args, cwd, timeoutMs = FETCH_TIMEOUT_MS) {
  const r = await spawnGit(args, cwd, timeoutMs, false);
  if (r.code === -1 && r.error && /ENOENT/i.test(String(r.error.message || r.error))) {
    return spawnGit(args, cwd, timeoutMs, true);
  }
  return r;
}

function shortErr(r) {
  const text = (r.stderr || r.stdout || "").trim();
  if (text) return text.split("\n").pop().slice(0, 300);
  return r.error ? String(r.error.message || r.error) : `git 退出码 ${r.code}`;
}

function sameDir(a, b) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** appPath 本身必须是 git 仓库根（git rev-parse 会向上查找，
 *  防止绿色版恰好放在某个仓库目录内时误操作外层仓库） */
async function isGitRepoRoot(appPath) {
  const head = await runGit(["rev-parse", "--verify", "HEAD"], appPath);
  if (head.code !== 0) return false;
  const top = await runGit(["rev-parse", "--show-toplevel"], appPath);
  if (top.code !== 0) return false;
  return sameDir(top.stdout.trim(), appPath);
}

/** 检查更新状态：git 仓库走 git 模式，否则走 http 模式（打包后的绿色版） */
async function checkForUpdates(appPath, opts = {}) {
  if (!(await isGitRepoRoot(appPath))) {
    return checkHttpUpdate(appPath, opts.currentVersion || readPkgVersion(appPath));
  }

  const base = { mode: "git", isRepo: true, behind: 0, ahead: 0, commits: [], branch: "", upstream: "", error: null, detail: null };

  const branch = (await runGit(["branch", "--show-current"], appPath)).stdout.trim();
  base.branch = branch;
  const upRes = await runGit(["rev-parse", "--abbrev-ref", "@{upstream}"], appPath);
  base.upstream = upRes.code === 0 ? upRes.stdout.trim() : "";

  const fetchArgs = base.upstream
    ? ["fetch", ...base.upstream.split("/").slice(0, -1)]
    : ["fetch", "--all", "--prune"];
  const fetch = await runGit(fetchArgs, appPath);
  if (fetch.code !== 0) {
    return { ...base, error: `拉取远端信息失败：${shortErr(fetch)}`, detail: (fetch.stderr || fetch.stdout || "").trim() || null };
  }
  if (!base.upstream) {
    return { ...base, error: "当前分支未设置 upstream", detail: null };
  }

  const behind = parseInt((await runGit(["rev-list", "--count", `HEAD..${base.upstream}`], appPath)).stdout.trim(), 10);
  const ahead = parseInt((await runGit(["rev-list", "--count", `${base.upstream}..HEAD`], appPath)).stdout.trim(), 10);
  base.behind = isFinite(behind) ? behind : 0;
  base.ahead = isFinite(ahead) ? ahead : 0;

  if (base.behind > 0) {
    const log = await runGit(
      ["log", `HEAD..${base.upstream}`, "--pretty=format:%h%x09%an%x09%ar%x09%s", "--max-count=30"],
      appPath
    );
    base.commits = log.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [hash, author, ago, ...rest] = l.split("\t");
        return { hash, author, ago, subject: rest.join("\t") };
      });
  }
  return base;
}

/**
 * 执行更新（按 checkForUpdates 返回的 mode 自动选择路径）：
 *  - git 模式：stash（脏时）→ checkout main → pull --ff-only → stash pop
 *  - http 模式：下载 zip → 解压校验 → 安排辅助脚本在退出后替换文件并重启
 */
async function applyUpdate(appPath, status, opts = {}) {
  if (status && status.mode === "http") return applyHttpUpdate(appPath, status, opts);
  return pullAndUpdate(appPath);
}

/** 解析当前分支的 pull 目标（remote 名 + 分支名）。
 *  pull 必须显式携带这两个参数：裸 git pull 由 branch.<name>.merge 配置挑选合并候选，
 *  该配置异常出现多个值时 FETCH_HEAD 会有多个候选，ff 报
 *  "Cannot fast-forward to multiple branches"；显式单分支则只有一个候选。 */
async function resolvePullTarget(appPath, branch) {
  const remote = (await runGit(["config", `branch.${branch}.remote`], appPath)).stdout.trim() || "origin";
  const mergeRefs = (await runGit(["config", "--get-all", `branch.${branch}.merge`], appPath)).stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("refs/heads/"))
    .map((s) => s.slice("refs/heads/".length));
  // 多值配置（异常）时优先与当前分支同名的 ref，其次第一个，最后回退当前分支名
  const targetBranch = mergeRefs.find((b) => b === branch) || mergeRefs[0] || branch;
  return { remote, branch: targetBranch };
}

/**
 * git 模式更新：工作区脏 → stash → checkout main（若不在 main）→ pull --ff-only → stash pop。
 * @returns {Promise<{ok: boolean, error?: string, detail?: string|null, steps: string[], stashed: boolean, stashRestored?: boolean}>}
 */
async function pullAndUpdate(appPath) {
  const steps = [];
  let stashed = false;

  const dirtyRes = await runGit(["status", "--porcelain"], appPath);
  const dirty = dirtyRes.code === 0 && dirtyRes.stdout.trim().length > 0;

  if (dirty) {
    const stash = await runGit(["stash", "push", "-u", "-m", "pi-desktop auto-update"], appPath);
    if (stash.code !== 0) {
      return { ok: false, error: `暂存本地改动失败：${shortErr(stash)}`, detail: stash.stderr || null, steps, stashed: false };
    }
    // 没有本地改动可存时 stash 也返回 0（输出 "No local changes to save"），检查是否真的产生了 stash
    stashed = !/No local changes to save/i.test(stash.stdout);
    steps.push(stashed ? "已暂存本地改动（git stash）" : "无本地改动需要暂存");
  }

  let headMoved = false;
  const restore = async () => {
    if (headMoved) {
      const back = await runGit(["reset", "--hard", "ORIG_HEAD"], appPath);
      steps.push(back.code === 0 ? "已回退到更新前状态" : "回退失败，请手动检查 git 状态");
    }
    if (stashed) {
      const pop = await runGit(["stash", "pop"], appPath);
      steps.push(pop.code === 0 ? "已恢复本地改动" : "恢复本地改动失败，改动保留在 stash 中（git stash pop 手动恢复）");
    }
  };

  const branch = (await runGit(["branch", "--show-current"], appPath)).stdout.trim();
  if (branch && branch !== "main") {
    const checkout = await runGit(["checkout", "main"], appPath);
    if (checkout.code !== 0) {
      steps.push(`切换 main 分支失败：${shortErr(checkout)}`);
      await restore();
      return { ok: false, error: `切换 main 分支失败：${shortErr(checkout)}`, detail: checkout.stderr || null, steps, stashed };
    }
    steps.push("已切换到 main 分支");
  }

  const curBranch = (await runGit(["branch", "--show-current"], appPath)).stdout.trim() || "main";
  const target = await resolvePullTarget(appPath, curBranch);
  const pull = await runGit(["pull", "--ff-only", target.remote, target.branch], appPath, PULL_TIMEOUT_MS);
  if (pull.code !== 0) {
    steps.push(`更新失败：${shortErr(pull)}`);
    await restore();
    return { ok: false, error: `拉取最新代码失败：${shortErr(pull)}`, detail: (pull.stderr || pull.stdout || "").trim() || null, steps, stashed };
  }
  headMoved = true;
  steps.push("已拉取最新代码");

  let stashRestored;
  if (stashed) {
    const pop = await runGit(["stash", "pop"], appPath);
    stashRestored = pop.code === 0;
    steps.push(
      pop.code === 0
        ? "已恢复本地改动"
        : "恢复本地改动时发生冲突，改动保留在 stash 中（解决后可 git stash pop / git stash drop）"
    );
  }

  return { ok: true, steps, stashed, stashRestored };
}

// ---------------------------------------------------------------------------
// http 模式（绿色版）：latest.json 清单 + zip 增量包
//
// 发布侧（node tools/pack.js --update --update-url=<manifestUrl>）产出：
//   release/update/latest.json      { version, url, notes, publishedAt }
//   release/update/app-<ver>.zip    resources/app 内容（排除大二进制，见下）
// 两者上传到同一静态目录即可；url 支持相对路径（相对 latest.json 解析）。
//
// 大体积离线负载不随增量更新分发（只完整安装包带）：
//   assets/electron-*.zip（开发期 Electron 缓存，运行时用不到）
//   assets/pi-runtime-*.tar.gz（pi 离线兜底，保留旧版即可）
// 辅助脚本 robocopy /XF 同名排除，保证 /MIR 不删这些文件。
// ---------------------------------------------------------------------------

const UPDATE_EXCLUDES = ["electron-*.zip", "pi-runtime-*.tar.gz"];
// 不随应用增量包替换的目录（robocopy /XD，不复制也不删除）：
// vendor/ 是内置 pi CLI 等运行时，走 pi 自己的更新通道（关于窗口 → 更新 pi）
const UPDATE_EXCLUDE_DIRS = ["vendor"];

function readPkgVersion(appPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appPath, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 版本号比较：a<b → -1，a==b → 0，a>b → 1（忽略前导 v，按数字段比较） */
function compareVersions(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function httpGet(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https:") ? https : http;
    const req = mod.get(url, { timeout: FETCH_TIMEOUT_MS }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error("重定向次数过多"));
        return resolve(httpGet(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      resolve(res);
    });
    req.on("timeout", () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
  });
}

async function fetchJson(url) {
  const res = await httpGet(url);
  let data = "";
  for await (const chunk of res) data += chunk;
  return JSON.parse(data);
}

function downloadFile(url, dest) {
  return httpGet(url).then(
    (res) =>
      new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
        file.on("error", reject);
        res.on("error", reject);
      })
  );
}

/** 更新服务器地址：环境变量 > resources/app/update.json > package.json updateUrl */
function readUpdateConfig(appPath) {
  if (process.env.PI_DESKTOP_UPDATE_URL) return { manifestUrl: process.env.PI_DESKTOP_UPDATE_URL };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(appPath, "update.json"), "utf8"));
    if (j && j.manifestUrl) return j;
  } catch {
    // ignore
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appPath, "package.json"), "utf8"));
    if (pkg.updateUrl) return { manifestUrl: pkg.updateUrl };
  } catch {
    // ignore
  }
  return null;
}

/** http 模式检查：GET latest.json，与当前版本比较 */
async function checkHttpUpdate(appPath, currentVersion) {
  const base = {
    mode: "http",
    isRepo: false,
    behind: 0,
    ahead: 0,
    commits: [],
    currentVersion: currentVersion || "0.0.0",
    latestVersion: null,
    notes: "",
    url: null,
    manifestUrl: null,
    error: null,
    detail: null,
  };
  const cfg = readUpdateConfig(appPath);
  if (!cfg || !cfg.manifestUrl) {
    return {
      ...base,
      error: "未配置更新服务器地址",
      detail:
        "打包时用 node tools/pack.js --update --update-url=<latest.json 地址> 写入 update.json，" +
        "或设置环境变量 PI_DESKTOP_UPDATE_URL。",
    };
  }
  base.manifestUrl = cfg.manifestUrl;

  let manifest;
  try {
    manifest = await fetchJson(cfg.manifestUrl);
  } catch (err) {
    return { ...base, error: `获取更新信息失败：${err.message}`, detail: cfg.manifestUrl };
  }
  if (!manifest || !manifest.version || !manifest.url) {
    return { ...base, error: "更新清单格式不正确（缺少 version 或 url 字段）" };
  }
  if (manifest.platform && manifest.platform !== process.platform) {
    return { ...base, error: `更新清单平台不匹配：${manifest.platform}`, detail: cfg.manifestUrl };
  }
  if (manifest.arch && manifest.arch !== process.arch) {
    return { ...base, error: `更新清单架构不匹配：${manifest.arch}`, detail: cfg.manifestUrl };
  }
  base.latestVersion = manifest.version;
  base.notes = typeof manifest.notes === "string" ? manifest.notes : "";
  base.url = new URL(manifest.url, cfg.manifestUrl).toString();
  base.sha256 = typeof manifest.sha256 === "string" ? manifest.sha256 : null;
  base.size = Number.isSafeInteger(manifest.size) ? manifest.size : null;
  base.packageType = manifest.packageType || "app-files";
  base.bundleName = manifest.bundleName || "PI Desktop.app";
  if (compareVersions(manifest.version, base.currentVersion) > 0) base.behind = 1;
  return base;
}

function extractWindowsZip(zipPath, destDir) {
  // 显式用 System32 的 bsdtar（能解 zip），避免 PATH 里的 GNU tar（不支持 zip，且冒号路径被当远程主机）
  // 注意：bsdtar 不支持 GNU 的 --force-local，正斜杠路径可直接解析
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const fwd = (p) => p.replace(/\\/g, "/");
  const tryTar = () =>
    new Promise((resolve, reject) => {
      if (!fs.existsSync(sysTar)) return reject(new Error("无系统 tar"));
      const proc = spawn(sysTar, ["-xf", fwd(zipPath), "-C", fwd(destDir)], { windowsHide: true });
      let stderr = "";
      if (proc.stderr) proc.stderr.on("data", (c) => (stderr += c.toString()));
      proc.on("error", reject);
      proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `tar 退出码 ${code}`))));
    });
  return tryTar().catch(() => extractZipPs(zipPath, destDir));
}

function extractMacZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn("/usr/bin/ditto", ["-x", "-k", zipPath, destDir]);
    let stderr = "";
    proc.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `ditto 退出码 ${code}`)));
  });
}

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyDownloadedPackage(zipPath, status) {
  if (status.size && fs.statSync(zipPath).size !== status.size) throw new Error("更新包大小与清单不一致");
  if (status.sha256 && !/^[a-f0-9]{64}$/i.test(status.sha256)) throw new Error("更新清单 SHA-256 格式错误");
  if (status.sha256 && (await fileSha256(zipPath)) !== status.sha256.toLowerCase()) {
    throw new Error("更新包 SHA-256 校验失败");
  }
}

function extractZipPs(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const q = (p) => `'${p.replace(/'/g, "''")}'`;
    const proc = spawn(
      "powershell",
      ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(destDir)} -Force`],
      { windowsHide: true }
    );
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", reject);
    proc.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("解压失败：" + (stderr.trim() || `退出码 ${code}`).slice(0, 300)))
    );
  });
}

/** 辅助脚本：等主进程退出 → robocopy 覆盖 app 目录 → 重新启动 exe。
 *  参数直接焈进脚本（自包含），避免 cmd /c 嵌套引号经 libuv 转义后的解析问题。
 *  /MIR 镜像替换；/XF 排除大二进制（不复制也不删除，保留安装包自带的旧文件）。
 *  注意：
 *  - 等待主进程退出用 PowerShell 轮询——detached（无控制台）的 cmd 里 cmd 管道会挂起，
 *    tasklist | findstr 的管道写法不可用（已实测复现）。
 *  - 替换前再次 taskkill 目标 PID：Electron 应用退出后 GUI 子进程可能滞留并锁文件。 */
function writeHelperScript(scriptPath, { src, dst, exe, pid }) {
  const excludes = UPDATE_EXCLUDES.map((p) => `"${p}"`).join(" ");
  const excludeDirs = UPDATE_EXCLUDE_DIRS.map((p) => `"${p}"`).join(" ");
  const bat = [
    "@echo off",
    "setlocal",
    `set "SRC=${src}"`,
    `set "DST=${dst}"`,
    `set "EXE=${exe}"`,
    `set "TARGETPID=${pid}"`,
    'powershell -NoProfile -Command "while (Get-Process -Id %TARGETPID% -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }" <nul',
    "taskkill /F /PID %TARGETPID% >nul 2>&1",
    `robocopy "%SRC%" "%DST%" /MIR /XF ${excludes} /XD ${excludeDirs} /NFL /NDL /NJH /NJS /NP /R:2 /W:1 >nul`,
    "if errorlevel 8 exit /b 1",
    'start "" /b "%EXE%"',
    "endlocal",
    "",
  ].join("\r\n");
  fs.writeFileSync(scriptPath, bat);
}

/** 启动器 PID（供辅助脚本等待/清理）：打包后是 exe 自身；开发模式是 electron 父进程 */
function launcherPid() {
  return process.defaultApp && process.ppid ? process.ppid : process.pid;
}

function spawnHelper(scriptPath, { sync = false } = {}) {
  if (sync) {
    return spawnSync("cmd.exe", ["/c", scriptPath], { windowsHide: true, timeout: 300000, encoding: "utf8" });
  }
  const child = spawn("cmd.exe", ["/c", scriptPath], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return child;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function macBundlePath(appPath) {
  let current = path.resolve(appPath);
  while (current !== path.dirname(current)) {
    if (current.endsWith(".app")) return current;
    current = path.dirname(current);
  }
  return null;
}

function writeMacHelperScript(scriptPath, options) {
  const { source, target, stagingRoot, pid } = options;
  const replacement = `${target}.update-${pid}`;
  const backup = `${target}.backup-${pid}`;
  const lines = [
    "#!/bin/sh", "set -eu",
    `SOURCE=${shellQuote(source)}`, `TARGET=${shellQuote(target)}`,
    `REPLACEMENT=${shellQuote(replacement)}`, `BACKUP=${shellQuote(backup)}`,
    `STAGING=${shellQuote(stagingRoot)}`, `TARGET_PID=${shellQuote(pid)}`,
    'if [ "${PI_UPDATE_SKIP_WAIT:-0}" != 1 ]; then while kill -0 "$TARGET_PID" 2>/dev/null; do sleep 0.5; done; fi',
    'rm -rf "$REPLACEMENT" "$BACKUP"',
    '/usr/bin/ditto "$SOURCE" "$REPLACEMENT"',
    'mv "$TARGET" "$BACKUP"',
    'if mv "$REPLACEMENT" "$TARGET"; then rm -rf "$BACKUP" "$STAGING"; else mv "$BACKUP" "$TARGET"; exit 1; fi',
    'if [ "${PI_UPDATE_SKIP_LAUNCH:-0}" != 1 ]; then /usr/bin/open "$TARGET"; fi',
  ];
  fs.writeFileSync(scriptPath, lines.join("\n") + "\n", { mode: 0o700 });
}

function spawnMacHelper(scriptPath, sync) {
  if (sync) {
    return spawnSync("/bin/sh", [scriptPath], {
      timeout: 300000,
      encoding: "utf8",
      env: { ...process.env, PI_UPDATE_SKIP_WAIT: "1", PI_UPDATE_SKIP_LAUNCH: "1" },
    });
  }
  const child = spawn("/bin/sh", [scriptPath], { detached: true, stdio: "ignore" });
  child.unref();
  return child;
}

function validateMacBundle(extractDir, status) {
  const requestedName = status.bundleName || "PI Desktop.app";
  const bundleName = path.basename(requestedName);
  if (!bundleName.endsWith(".app") || bundleName !== requestedName) throw new Error("更新清单应用包名称不合法");
  const bundle = path.join(extractDir, bundleName);
  const packageFile = path.join(bundle, "Contents", "Resources", "app", "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  if (status.latestVersion && compareVersions(pkg.version, status.latestVersion) !== 0) {
    throw new Error(`更新包版本不一致（清单 v${status.latestVersion}，包内 v${pkg.version || "?"}）`);
  }
  const signature = spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { encoding: "utf8" });
  if (signature.status !== 0) throw new Error(`应用代码签名无效：${String(signature.stderr || "").trim()}`);
  const identity = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", bundle], { encoding: "utf8" });
  if (!/Identifier=com\.cortexkit\.pi-desktop(?:\s|$)/.test(String(identity.stderr || identity.stdout || ""))) {
    throw new Error("应用 Bundle ID 不匹配");
  }
  return bundle;
}

async function applyMacHttpUpdate(appPath, status, opts, prepared) {
  const target = opts.bundlePath || macBundlePath(appPath);
  if (!target) return { ok: false, error: "无法确定当前 macOS 应用包路径", detail: appPath, steps: prepared.steps };
  let source;
  try {
    source = validateMacBundle(prepared.extractDir, status);
  } catch (error) {
    return { ok: false, error: `更新包内容异常：${error.message}`, detail: null, steps: prepared.steps };
  }
  prepared.steps.push("完整应用包已解压并校验");
  const scriptPath = path.join(prepared.stagingRoot, "apply-update.sh");
  const pid = String(opts.pid || launcherPid());
  writeMacHelperScript(scriptPath, { source, target, stagingRoot: prepared.stagingRoot, pid });
  const result = spawnMacHelper(scriptPath, !!opts.syncHelper);
  if (opts.syncHelper && (!result || result.status !== 0)) {
    const detail = result ? String(result.stderr || result.stdout || "").trim() : null;
    return { ok: false, error: `应用替换失败（辅助脚本退出码 ${result?.status ?? "?"}）`, detail, steps: prepared.steps };
  }
  prepared.steps.push(opts.syncHelper ? "应用包已替换" : "已安排退出后替换应用包并重新启动");
  return { ok: true, http: true, platform: "darwin", steps: prepared.steps, stashed: false, stagingRoot: prepared.stagingRoot };
}

/**
 * http 模式更新：下载 → 解压 → 校验 → 安排辅助脚本。
 * 返回后由 main.js 退出进程（不 relaunch），辅助脚本完成替换并拉起新实例。
 */
async function applyHttpUpdate(appPath, status, opts = {}) {
  const steps = [];
  if (!status || !status.url) {
    return { ok: false, error: "缺少更新包下载地址", detail: null, steps, stashed: false };
  }
  const stagingRoot = opts.stagingRoot || path.join(os.tmpdir(), `pi-desktop-update-${Date.now()}`);
  const extractDir = path.join(stagingRoot, "app");
  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const zipPath = path.join(stagingRoot, "update.zip");
  try {
    await downloadFile(status.url, zipPath);
    await verifyDownloadedPackage(zipPath, status);
  } catch (err) {
    return { ok: false, error: `下载更新包失败：${err.message}`, detail: status.url, steps, stashed: false };
  }
  steps.push(`已下载更新包 v${status.latestVersion}`);

  const platform = opts.platform || process.platform;
  try {
    if (platform === "darwin") await extractMacZip(zipPath, extractDir);
    else await extractWindowsZip(zipPath, extractDir);
  } catch (err) {
    return { ok: false, error: `解压更新包失败：${err.message}`, detail: null, steps, stashed: false };
  }
  if (platform === "darwin") {
    return applyMacHttpUpdate(appPath, status, opts, { extractDir, stagingRoot, steps });
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(extractDir, "package.json"), "utf8"));
    if (status.latestVersion && pkg.version && compareVersions(pkg.version, status.latestVersion) !== 0) {
      return {
        ok: false,
        error: `更新包版本不一致（清单 v${status.latestVersion}，包内 v${pkg.version}）`,
        detail: null,
        steps,
        stashed: false,
      };
    }
  } catch {
    return { ok: false, error: "更新包内容异常（缺少 package.json）", detail: null, steps, stashed: false };
  }
  steps.push("更新包已解压并校验");

  const scriptPath = path.join(stagingRoot, "apply-update.bat");
  const exePath = opts.exePath || process.execPath;
  const pid = String(opts.pid || launcherPid());
  writeHelperScript(scriptPath, { src: extractDir, dst: appPath, exe: exePath, pid });
  const r = spawnHelper(scriptPath, { sync: !!opts.syncHelper });
  if (opts.syncHelper) {
    const okCopy = r && r.status === 0 && verifyApplied(appPath, status.latestVersion);
    if (!okCopy) {
      return {
        ok: false,
        error: `文件替换失败（辅助脚本退出码 ${r ? r.status : "?"}）`,
        detail: r ? (r.stderr || r.stdout || "").trim() || null : null,
        steps,
        stashed: false,
      };
    }
    steps.push("文件已替换");
  } else {
    steps.push("已安排后台替换：应用退出后自动覆盖文件并重新启动");
  }

  return { ok: true, http: true, steps, stashed: false, stagingRoot };
}

/** 校验替换结果：目标目录的 package.json 版本应等于新版本 */
function verifyApplied(appPath, expectedVersion) {
  if (!expectedVersion) return true;
  const v = readPkgVersion(appPath);
  return compareVersions(v, expectedVersion) === 0;
}

module.exports = { checkForUpdates, pullAndUpdate, applyUpdate, compareVersions, UPDATE_EXCLUDES, UPDATE_EXCLUDE_DIRS };
