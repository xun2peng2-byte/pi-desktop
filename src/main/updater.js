// 应用自更新，两种模式按运行环境自动切换：
//  - git 模式（开发环境，appPath 本身是 git 仓库根）：
//    git fetch + 比较 HEAD 与 upstream，一键 fetch + merge（工作区脏时先自动 stash，
//    成功后尽量 pop 恢复），完成后由 main.js 调 app.relaunch() 重启。
//  - http 模式（打包后，resources/app 不是 git 仓库）：下载并校验平台更新包；
//    Windows 由独立更新进程覆盖应用文件。Mac 的 GitHub 渠道打开验签后的 DMG，
//    站点渠道由辅助脚本原子替换通过发布者和公证检查的 .app 并重新启动。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

function runCommandAsync(executable, args, options) {
  return new Promise(resolve => {
    execFile(executable, args, { timeout: 60000, ...options }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code || -1 : 0, error, stdout, stderr }));
  });
}
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { UPDATE_PUBLIC_KEY, verifyManifest } = require("./update-signature");
const { GITHUB_LATEST, githubCandidate, downloadGithubAsset } = require("./github-updates");
const { downloadMacInstaller } = require("./mac-installer");
const { prepareInPlaceDelta } = require("./update-delta");
const { shellQuoteArgs } = require("./shell-quote");
const { dependenciesOutOfDate, installDependencies } = require("../../tools/app-deps");
const { nodeExeAt } = require("../../tools/node-runtime");

const FETCH_TIMEOUT_MS = 20000;
const PULL_TIMEOUT_MS = 120000;

function spawnGit(args, cwd, timeoutMs, useShell) {
  return new Promise((resolve) => {
    let spawnArgs = args;
    if (useShell) {
      try {
        spawnArgs = shellQuoteArgs(args); // shell 会重新解析参数，必须逐个引用
      } catch (error) {
        resolve({ code: -1, stdout: "", stderr: "", error });
        return;
      }
    }
    const proc = spawn("git", spawnArgs, {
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
    proc.on("close", (code) => done(code));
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
    return checkHttpUpdate(appPath, opts.currentVersion || readPkgVersion(appPath), opts);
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
 *  - git 模式：stash（脏时）→ checkout main → fetch + merge → stash pop
 *  - http 模式：下载 zip → 解压校验 → 安排辅助脚本在退出后替换文件并重启
 */
async function applyUpdate(appPath, status, opts = {}) {
  if (status && status.mode === "http") return applyHttpUpdate(appPath, status, opts);
  return pullAndUpdate(appPath);
}

/** 解析更新目标（remote 名 + 分支名）。
 *  必须显式携带这两个参数：裸 git pull 由 branch.<name>.merge 配置挑选合并候选，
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
 * git 模式更新：工作区脏 → stash → checkout main（若不在 main）→ fetch + merge → stash pop。
 * 合并目标显式写成 <remote>/<branch>（不用 FETCH_HEAD），合并候选恒定唯一。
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
  const remoteRef = `${target.remote}/${target.branch}`;
  const text = (r) => ((r.stdout || "") + (r.stderr || "")).trim();

  const fetched = await runGit(["fetch", target.remote, target.branch], appPath, PULL_TIMEOUT_MS);
  if (fetched.code !== 0) {
    steps.push(`获取远端更新失败：${shortErr(fetched)}`);
    await restore();
    return { ok: false, error: `拉取最新代码失败：${shortErr(fetched)}`, detail: text(fetched) || null, steps, stashed };
  }

  // 合并目标写死为 <remote>/<branch>，不再经过 FETCH_HEAD，合并候选只有一个。
  let merged = await runGit(["merge", "--ff-only", remoteRef], appPath, PULL_TIMEOUT_MS);
  let mergeCommit = false;
  if (merged.code !== 0 && /fast-forward|multiple branches/i.test(text(merged))) {
    // 本地有远端没有的提交（分叉）：像 PyCharm 拉取一样合并，而不是把更新整个拒掉
    merged = await runGit(["merge", "--no-edit", remoteRef], appPath, PULL_TIMEOUT_MS);
    mergeCommit = merged.code === 0;
  }
  if (merged.code !== 0) {
    const detail = text(merged);
    const conflict = /CONFLICT|Automatic merge failed/i.test(detail);
    if (conflict) await runGit(["merge", "--abort"], appPath); // 半合并状态会让运行中的应用文件残缺
    steps.push(`更新失败：${shortErr(merged)}`);
    await restore();
    return {
      ok: false,
      error: conflict ? "本地改动与远端更新冲突，需在项目目录手动合并" : `拉取最新代码失败：${shortErr(merged)}`,
      detail: detail || null,
      steps,
      stashed,
    };
  }
  headMoved = true;
  steps.push(mergeCommit ? "已合并远端更新（生成合并提交）" : "已拉取最新代码");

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

  // 更新只换代码不动 node_modules：新依赖缺一个，重启后的应用就 MODULE_NOT_FOUND 直接崩，
  // 那时只能手动 pnpm install。这里在重启前把依赖同步好。
  const staleReason = dependenciesOutOfDate(appPath);
  if (staleReason) {
    steps.push(`依赖有变化（${staleReason}），正在安装…`);
    const installed = await installDependencies(appPath, { stdio: "pipe" });
    if (!installed.ok) {
      return {
        ok: false,
        error: `代码已更新，但依赖安装失败：${installed.error}`,
        detail: `请在项目目录手动执行：${installed.command}`,
        steps,
        stashed,
        stashRestored,
      };
    }
    steps.push(`已同步依赖（${installed.command}）`);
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
// 开发期 Electron 缓存不随增量更新分发：
//   assets/electron-*.zip（开发期 Electron 缓存，运行时用不到）
// 辅助脚本 robocopy /XF 同名排除，保证 /MIR 不删这些文件。
// ---------------------------------------------------------------------------

const UPDATE_EXCLUDES = ["electron-*.zip"];
// 不随应用增量包替换的目录（robocopy /XD，不复制也不删除）：
// vendor/ 仅保留旧安装遗留文件；新版全部运行时位于 runtime/，随更新完整替换。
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

async function httpGet(url, timeout = FETCH_TIMEOUT_MS) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function fetchJson(url) {
  return (await httpGet(url)).json();
}

function progressReporter(onProgress) {
  let lastPhase;
  let lastTime = 0;
  return (phase, done = 0, total = 0, speed = 0) => {
    if (!onProgress) return;
    const now = Date.now();
    if (phase === lastPhase && done !== total && now - lastTime < 100) return;
    lastPhase = phase;
    lastTime = now;
    onProgress({ phase, done, total, speed });
  };
}

async function downloadFile(status, dest, report, phase = "download") {
  const expectedSize = status.size;
  report(phase, 0, expectedSize);
  const response = status.manifestUrl === GITHUB_LATEST
    ? await downloadGithubAsset(status.url)
    : await httpGet(status.url, 15 * 60 * 1000);
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) !== expectedSize) {
    throw new Error("更新包 Content-Length 与清单不一致");
  }
  let received = 0;
  const start = Date.now();
  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > expectedSize) return callback(new Error("更新包超过清单声明大小"));
      const elapsed = Date.now() - start;
      report(phase, received, expectedSize, elapsed >= 300 ? Math.round(received * 1000 / elapsed) : 0);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limit, fs.createWriteStream(dest));
  } catch (error) {
    fs.rmSync(dest, { force: true });
    throw error;
  }
  if (received !== expectedSize) throw new Error("更新包大小与清单不一致");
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

/** 更新清单地址：主站在前，mirrors 为其他发布站点（去重） */
function updateManifestUrls(cfg) {
  const urls = [cfg.manifestUrl, ...(Array.isArray(cfg.mirrors) ? cfg.mirrors : [])]
    .filter((url) => typeof url === "string" && url.trim());
  return [...new Set(urls)];
}

/** 读取并校验单个站点的更新清单；失败时返回 { error, detail } */
async function readManifestCandidate(manifestUrl, opts) {
  let manifest;
  try {
    if (manifestUrl === GITHUB_LATEST) return await githubCandidate();
    manifest = await fetchJson(manifestUrl);
    verifyManifest(manifest, opts.updatePublicKey || UPDATE_PUBLIC_KEY);
  } catch (err) {
    return { manifestUrl, error: `获取更新信息失败：${err.message}`, detail: manifestUrl };
  }
  if (manifest.platform && manifest.platform !== process.platform) {
    return { manifestUrl, error: `更新清单平台不匹配：${manifest.platform}`, detail: manifestUrl };
  }
  if (manifest.arch && manifest.arch !== process.arch) {
    return { manifestUrl, error: `更新清单架构不匹配：${manifest.arch}`, detail: manifestUrl };
  }
  const packageUrl = new URL(manifest.url, new URL(manifestUrl));
  if (packageUrl.origin !== new URL(manifestUrl).origin) {
    return { manifestUrl, error: "更新包地址与更新清单不同源", detail: packageUrl.toString() };
  }
  return { manifestUrl, manifest, packageUrl: packageUrl.toString(), error: null };
}

/** http 模式检查：并行 GET 各站点 latest.json，取签名有效且版本最高的一份（同版本按配置顺序） */
async function checkHttpUpdate(appPath, currentVersion, opts = {}) {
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

  const candidates = await Promise.all(updateManifestUrls(cfg).map((url) => readManifestCandidate(url, opts)));
  const valid = candidates.filter((candidate) => !candidate.error);
  if (!valid.length) return { ...base, error: candidates[0].error, detail: candidates[0].detail };
  const chosen = valid.reduce((best, candidate) => (
    compareVersions(candidate.manifest.version, best.manifest.version) > 0 ? candidate : best
  ));
  const { manifest } = chosen;
  base.manifestUrl = chosen.manifestUrl;
  base.latestVersion = manifest.version;
  base.notes = typeof manifest.notes === "string" ? manifest.notes : "";
  base.url = chosen.packageUrl;
  base.sha256 = manifest.sha256.toLowerCase();
  base.size = manifest.size;
  base.manifestVerified = true;
  base.packageType = manifest.packageType || "app-files";
  if (chosen.base) base.deltaBase = chosen.base;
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
      proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `tar 退出码 ${code}`))));
    });
  return tryTar().catch(() => extractZipPs(zipPath, destDir));
}

function extractMacZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn("/usr/bin/ditto", ["-x", "-k", zipPath, destDir]);
    let stderr = "";
    proc.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `ditto 退出码 ${code}`)));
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
  if (!status.manifestVerified) throw new Error("更新清单未经签名验证");
  if (!Number.isSafeInteger(status.size) || status.size <= 0) throw new Error("更新清单缺少有效包大小");
  if (fs.statSync(zipPath).size !== status.size) throw new Error("更新包大小与清单不一致");
  if (!/^[a-f0-9]{64}$/i.test(status.sha256 || "")) throw new Error("更新清单 SHA-256 格式错误");
  if ((await fileSha256(zipPath)) !== status.sha256.toLowerCase()) {
    throw new Error("更新包 SHA-256 校验失败");
  }
}

async function saveBaseCache(zipPath, sha256, cacheDir) {
  const safeName = sha256.toLowerCase() + ".zip";
  const tmpFile = path.join(cacheDir, `${sha256.toLowerCase()}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.promises.mkdir(cacheDir, { recursive: true });
    await fs.promises.copyFile(zipPath, tmpFile);
    await fs.promises.rename(tmpFile, path.join(cacheDir, safeName));
    // 仅保留最新基准包缓存，避免旧版 124 MB 基准包持续堆积。
    const entries = await fs.promises.readdir(cacheDir);
    await Promise.all(entries.map((entry) => {
      if (entry === safeName || !/^[a-f0-9]{64}\.zip$/i.test(entry)) return null;
      return fs.promises.rm(path.join(cacheDir, entry), { force: true }).catch(() => {});
    }));
  } catch {
    await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
  }
}

async function extractDeltaBase(status, stagingRoot, steps, report, opts = {}) {
  const base = { ...status.deltaBase, manifestVerified: status.manifestVerified, manifestUrl: GITHUB_LATEST };
  const zip = path.join(stagingRoot, "base.zip");
  const cacheDir = opts.cacheDir || path.join(os.homedir(), ".pi-desktop", "update-cache");
  const cache = path.join(cacheDir, base.sha256.toLowerCase() + ".zip");
  report("cache");
  try {
    await fs.promises.copyFile(cache, zip, fs.constants.COPYFILE_EXCL);
    await verifyDownloadedPackage(zip, base);
    steps.push("已验证本机缓存的基准包");
  } catch {
    await fs.promises.rm(zip, { force: true });
    await downloadFile(base, zip, report, "download-base");
    report("verify-base");
    await verifyDownloadedPackage(zip, base);
    await saveBaseCache(zip, base.sha256, cacheDir);
    steps.push("本地文件不匹配，已下载并验证基准包");
  }
  const root = path.join(stagingRoot, "base");
  report("extract-base");
  await fs.promises.mkdir(root);
  await extractWindowsZip(zip, root);
  return root;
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
    proc.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error("解压失败：" + (stderr.trim() || `退出码 ${code}`).slice(0, 300)))
    );
  });
}

// 让 Electron 以 Node 模式等待主窗口退出。辅助进程确认就绪后才允许重启。
function launcherPid() {
  return process.defaultApp && process.ppid ? process.ppid : process.pid;
}

async function spawnHelper(config, { sync = false } = {}) {
  const root = path.dirname(config.src);
  const script = path.join(root, "apply-update.cjs");
  const configFile = path.join(root, "apply-update.json");
  await fs.promises.copyFile(path.join(__dirname, "windows-update-helper.js"), script, fs.constants.COPYFILE_EXCL);
  await fs.promises.writeFile(
    configFile,
    JSON.stringify({ ...config, excludes: UPDATE_EXCLUDES, excludeDirs: UPDATE_EXCLUDE_DIRS }),
    { flag: "wx" }
  );
  const args = [script, "--config-file", configFile];
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete env.NODE_OPTIONS;
  // cwd 指向 root 上级，避免 Windows 占用 root 目录句柄导致更新后无法清理暂存目录。
  const options = { windowsHide: true, cwd: path.dirname(root), env };
  if (sync) return runCommandAsync(process.execPath, args, { ...options, timeout: 300000, encoding: "utf8" });

  const child = spawn(process.execPath, args, { ...options, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("更新辅助程序启动超时"));
    }, 15000);
    const earlyExit = () => finish(new Error("更新辅助程序未就绪，请检查更新日志"));
    function finish(error) {
      clearTimeout(timer);
      child.removeListener("exit", earlyExit);
      child.stdout.destroy();
      child.unref();
      if (error) reject(error);
      else resolve();
    }
    child.once("error", finish);
    child.once("exit", earlyExit);
    let response = "";
    child.stdout.on("data", (chunk) => {
      response += chunk.toString();
      if (response.includes("ready\n")) finish();
    });
  });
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
    return runCommandAsync("/bin/sh", [scriptPath], {
      timeout: 300000,
      encoding: "utf8",
      env: { ...process.env, PI_UPDATE_SKIP_WAIT: "1", PI_UPDATE_SKIP_LAUNCH: "1" },
    });
  }
  const child = spawn("/bin/sh", [scriptPath], { detached: true, stdio: "ignore" });
  child.unref();
  return child;
}

async function macCodeIdentity(bundle, runCommand) {
  const result = await runCommand("/usr/bin/codesign", ["-d", "--verbose=4", bundle], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`无法读取应用签名身份：${String(result.stderr || "").trim()}`);
  const output = String(result.stderr || result.stdout || "");
  return {
    identifier: /^Identifier=(.+)$/m.exec(output)?.[1]?.trim() || "",
    teamIdentifier: /^TeamIdentifier=([A-Z0-9]+)$/m.exec(output)?.[1] || "",
  };
}

async function validateMacPublisher(installedBundle, updateBundle, runCommand = runCommandAsync) {
  const signature = await runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", updateBundle], { encoding: "utf8" });
  if (signature.status !== 0) throw new Error(`应用代码签名无效：${String(signature.stderr || "").trim()}`);
  const installed = await macCodeIdentity(installedBundle, runCommand);
  const update = await macCodeIdentity(updateBundle, runCommand);
  if (installed.identifier !== "com.cortexkit.pi-desktop" || update.identifier !== installed.identifier) {
    throw new Error("应用 Bundle ID 不匹配");
  }
  if (!installed.teamIdentifier || !update.teamIdentifier) throw new Error("应用签名缺少 TeamIdentifier");
  if (update.teamIdentifier !== installed.teamIdentifier) throw new Error("应用签名发布团队不匹配");
  const assessment = await runCommand("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", updateBundle], { encoding: "utf8" });
  if (assessment.status !== 0) throw new Error(`应用未通过 Gatekeeper/公证校验：${String(assessment.stderr || "").trim()}`);
}

async function validateMacBundle(extractDir, status, installedBundle) {
  const requestedName = status.bundleName || "PI Desktop.app";
  const bundleName = path.basename(requestedName);
  if (!bundleName.endsWith(".app") || bundleName !== requestedName) throw new Error("更新清单应用包名称不合法");
  const bundle = path.join(extractDir, bundleName);
  const packageFile = path.join(bundle, "Contents", "Resources", "app", "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  if (status.latestVersion && compareVersions(pkg.version, status.latestVersion) !== 0) {
    throw new Error(`更新包版本不一致（清单 v${status.latestVersion}，包内 v${pkg.version || "?"}）`);
  }
  await validateMacPublisher(installedBundle, bundle);
  return bundle;
}

async function applyMacHttpUpdate(appPath, status, opts, prepared) {
  const target = opts.bundlePath || macBundlePath(appPath);
  if (!target) return { ok: false, error: "无法确定当前 macOS 应用包路径", detail: appPath, steps: prepared.steps };
  let source;
  try {
    source = await validateMacBundle(prepared.extractDir, status, target);
  } catch (error) {
    return { ok: false, error: `更新包内容异常：${error.message}`, detail: null, steps: prepared.steps };
  }
  prepared.steps.push("完整应用包已解压并校验");
  const scriptPath = path.join(prepared.stagingRoot, "apply-update.sh");
  const pid = String(opts.pid || launcherPid());
  writeMacHelperScript(scriptPath, { source, target, stagingRoot: prepared.stagingRoot, pid });
  const result = await spawnMacHelper(scriptPath, !!opts.syncHelper);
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
async function verifyWindowsRuntime(appPath, expectedVersion) {
  const marker = path.join(appPath, "runtime", "bundle.json");
  if (!fs.existsSync(marker)) return null; // 兼容旧版签名包；正式新版均携带完整运行时。
  const bundle = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (bundle.schema !== 1 || bundle.version !== expectedVersion || bundle.platform !== "win32" || bundle.arch !== process.arch) {
    throw new Error("完整运行时清单与更新版本/平台不匹配");
  }
  const nodeExe = nodeExeAt(path.join(appPath, "runtime", "node"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const checked = await runCommandAsync(nodeExe, [path.join(appPath, "tools", "pi-runtime-worker.js"), "verify-bundle"], {
    cwd: appPath, env, encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  if (checked.error || checked.status !== 0) throw new Error(`包内 Pi/Node 校验失败：${checked.error?.message || checked.stderr || checked.stdout}`);
  return nodeExe;
}

/** 校验原地增量目标版本的 package.json、runtime/bundle.json 与内置 Node 完整性。 */
async function verifyInPlaceDeltaTarget(extractDir, appPath, expectedVersion, plan) {
  const locate = (rel) => (plan.isAppliedFile(rel) ? path.join(extractDir, rel) : path.join(appPath, rel));
  if (!plan.hasTargetFile("package.json")) throw new Error("增量更新缺少 package.json");
  const pkg = JSON.parse(await fs.promises.readFile(locate("package.json"), "utf8"));
  if (compareVersions(pkg.version, expectedVersion) !== 0 || pkg.version !== expectedVersion) {
    throw new Error(`更新包版本不一致（清单 v${expectedVersion}，包内 v${pkg.version || "?"}）`);
  }
  const markerRel = "runtime/bundle.json";
  if (!plan.hasTargetFile(markerRel)) throw new Error("增量更新未生成完整的目标版本");
  const bundle = JSON.parse(await fs.promises.readFile(locate(markerRel), "utf8"));
  if (bundle.schema !== 1 || bundle.version !== expectedVersion || bundle.platform !== "win32" || bundle.arch !== process.arch) {
    throw new Error("完整运行时清单与更新版本/平台不匹配");
  }
  const versionRel = "runtime/node/version.txt";
  const nodeBaseRoot = plan.isAppliedFile(versionRel) ? extractDir : appPath;
  const absNodeExe = nodeExeAt(path.join(nodeBaseRoot, "runtime", "node"));
  const nodeRelative = path.relative(nodeBaseRoot, absNodeExe).split(path.sep).join("/");
  if (!plan.hasTargetFile(nodeRelative) || !fs.existsSync(locate(nodeRelative))) {
    throw new Error("增量更新未生成完整的目标版本");
  }
  if (!plan.hasTargetFile("tools/pi-runtime-worker.js")) {
    throw new Error("增量更新未生成完整的目标版本");
  }
  return nodeRelative;
}

async function applyHttpUpdate(appPath, status, opts = {}) {
  const steps = [];
  const report = progressReporter(opts.onProgress);
  if (!status || !status.url) {
    return { ok: false, error: "缺少更新包下载地址", detail: null, steps, stashed: false };
  }
  if (!status.manifestVerified || compareVersions(status.latestVersion, opts.currentVersion || readPkgVersion(appPath)) <= 0) {
    return { ok: false, error: "没有经过验证的更高版本", detail: null, steps, stashed: false };
  }
  if (status.packageType === "mac-dmg") {
    return downloadMacInstaller(status, opts, { download: downloadFile, verify: verifyDownloadedPackage, report });
  }
  const stagingRoot = opts.stagingRoot || await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-desktop-update-"));
  const extractDir = path.join(stagingRoot, "app");
  if (opts.stagingRoot) await fs.promises.mkdir(stagingRoot, { recursive: true });
  if ((await fs.promises.readdir(stagingRoot)).length) throw new Error("更新暂存目录非空");
  await fs.promises.mkdir(extractDir);

  const zipPath = path.join(stagingRoot, "update.zip");
  try {
    await downloadFile(status, zipPath, report);
    report("verify");
    await verifyDownloadedPackage(zipPath, status);
  } catch (err) {
    return { ok: false, error: `下载更新包失败：${err.message}`, detail: status.url, steps, stashed: false };
  }
  steps.push(`已下载更新包 v${status.latestVersion}`);

  const platform = opts.platform || process.platform;
  let deltaPlan = null;
  try {
    report("extract");
    if (platform === "darwin") await extractMacZip(zipPath, extractDir);
    else await extractWindowsZip(zipPath, extractDir);
    if (status.packageType === "app-delta") {
      if (status.manifestUrl !== GITHUB_LATEST || !status.deltaBase || platform !== "win32") throw new Error("增量更新缺少受信任的基准包");
      let loadingBase = false;
      deltaPlan = await prepareInPlaceDelta(extractDir, appPath, async () => {
        loadingBase = true;
        try { return await extractDeltaBase(status, stagingRoot, steps, report, opts); }
        finally { loadingBase = false; }
      }, {
        excludes: UPDATE_EXCLUDES,
        excludeDirs: UPDATE_EXCLUDE_DIRS,
        onProgress: (done, total) => {
          if (!loadingBase) report("assemble", done, total);
        },
      });
      steps.push(
        "已原地校验并复用 " + deltaPlan.reused + " 个未变更文件" +
        (deltaPlan.repaired ? "，补全 " + deltaPlan.repaired + " 个文件" : "")
      );
    }
  } catch (err) {
    return { ok: false, error: `解压更新包失败：${err.message}`, detail: null, steps, stashed: false };
  }
  report("runtime");
  if (platform === "darwin") {
    return applyMacHttpUpdate(appPath, status, opts, { extractDir, stagingRoot, steps });
  }
  let bundleNode;
  let deltaNodeRelative = null;
  try {
    if (deltaPlan) {
      deltaNodeRelative = await verifyInPlaceDeltaTarget(extractDir, appPath, status.latestVersion, deltaPlan);
    } else {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(extractDir, "package.json"), "utf8"));
      if (status.latestVersion && pkg.version && compareVersions(pkg.version, status.latestVersion) !== 0) {
        return {
          ok: false,
          error: `更新包版本不一致（清单 v${status.latestVersion}，包内 v${pkg.version}）`,
          detail: null,
          steps,
          stashed: false,
        };
      }
      bundleNode = await verifyWindowsRuntime(extractDir, status.latestVersion);
    }
  } catch (error) {
    return { ok: false, error: `更新包内容异常：${error.message}`, detail: null, steps, stashed: false };
  }
  steps.push("更新包已解压并校验");

  report("prepare");
  const exePath = opts.exePath || process.execPath;
  const pid = Number(opts.pid || launcherPid());
  const cleanupRoot = !opts.stagingRoot && !opts.syncHelper;
  const restart = opts.restart !== undefined ? !!opts.restart : !opts.syncHelper;
  const helperConfig = deltaPlan
    ? {
        mode: "inplace-delta",
        src: extractDir,
        dst: appPath,
        exe: exePath,
        pid,
        restart,
        applyFiles: deltaPlan.applyFiles,
        deleteFiles: deltaPlan.deleteFiles,
        nodeRelative: deltaNodeRelative,
        verifyRuntime: deltaPlan.runtimeChanged,
        cleanupRoot,
      }
    : {
        mode: "mirror",
        src: extractDir,
        dst: appPath,
        exe: exePath,
        pid,
        restart,
        nodeRelative: bundleNode ? path.relative(extractDir, bundleNode) : null,
        cleanupRoot,
      };
  const r = await spawnHelper(helperConfig, { sync: !!opts.syncHelper });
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

module.exports = {
  checkForUpdates, pullAndUpdate, applyUpdate, compareVersions, validateMacPublisher,
  UPDATE_EXCLUDES, UPDATE_EXCLUDE_DIRS,
  verifyWindowsRuntime, spawnHelper,
};
