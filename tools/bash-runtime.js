// 内置 Git Bash 运行时：让没有安装 Git for Windows 的机器也能使用 bash 工具。
//
// 选 PortableGit 而不是 MinGit：MinGit 只带 git.exe 需要的工具，实测缺
// chmod / tee / which / sleep / tar / gzip / sha256sum 等，补齐得再拉一个
// 117MB 的 tar.bz2 并按白名单提取（bz2 解压实测超过 5 分钟，放进构建流程
// 不可接受）。PortableGit 单包 59MB、7z 自解压数秒完成，usr/bin 自带 248 个
// 工具，一次到位。
//
// 全程只写入 vendor/bash/，不动注册表、不改系统 PATH。
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");
const { download } = require("./node-runtime");

const ROOT = path.join(__dirname, "..");
const GIT_VERSION = "2.55.0.5";
const RELEASE_TAG = "v2.55.0.windows.5";
const DOWNLOAD_BASE = `https://github.com/git-for-windows/git/releases/download/${RELEASE_TAG}`;

// 发布包文件名与校验和按平台固化。缺哪个平台就明确拒绝，不做无校验下载。
const PORTABLE_PACKAGES = Object.freeze({
  "win32-x64": {
    file: `PortableGit-${GIT_VERSION}-64-bit.7z.exe`,
    sha256: "5aa8a20f6e9abb2c755f0e73c91c687701a46b309ad84a0ca6509380fa4ae290",
    bytes: 58960208,
  },
});

// 非交互 agent shell 用不到的交互式 / GUI / 文档内容，解压后删除。
// 刻意保留 perl（git 的部分子命令依赖）与 git-lfs。
const PRUNE_PATHS = Object.freeze([
  "usr/share/vim",
  "usr/share/mintty",
  "usr/bin/vim.exe",
  "usr/bin/view.exe",
  "usr/bin/rvim.exe",
  "usr/bin/rview.exe",
  "usr/bin/ex.exe",
  "mingw64/share/doc",
  "mingw64/bin/libSkiaSharp.dll",
  "mingw64/bin/av_libglesv2.dll",
  "mingw64/libexec/git-core/scalar.exe",
  "mingw64/libexec/git-core/libSkiaSharp.dll",
  "mingw64/libexec/git-core/av_libglesv2.dll",
]);

function log(message) {
  process.stdout.write(`[bash-runtime] ${message}\n`);
}

function platformDirName() {
  return `${process.platform}-${process.arch}`;
}

function packageFor(platformKey) {
  return PORTABLE_PACKAGES[platformKey] || null;
}

function vendorDir() {
  return path.join(ROOT, "vendor", "bash", platformDirName());
}

function bashPath() {
  // 用 usr/bin/bash.exe（真 bash），不用 bin/bash.exe ——
  // 后者是 40KB 的 launcher，会再拉起一个进程，与持久 shell 的省进程目标冲突。
  return path.join(vendorDir(), "usr", "bin", process.platform === "win32" ? "bash.exe" : "bash");
}

function gitPath() {
  const name = process.platform === "win32" ? "git.exe" : "git";
  return path.join(vendorDir(), "mingw64", "bin", name);
}

/** 需要前置到子进程 PATH 的目录（相对 vendorDir） */
function pathEntries() {
  return ["usr/bin", "mingw64/bin", "cmd"].map((dir) => path.join(vendorDir(), ...dir.split("/")));
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// PortableGit 的 bin、libexec 和 Perl 目录含相同的程序及 DLL。大文件只存
// 一份，首次展开时恢复全部文件名，不触碰开发目录或已安装的 Git。
async function archiveBash(source, archive) {
  const directories = [];
  const files = [];
  function collect(prefix) {
    for (const entry of fs.readdirSync(path.join(source, prefix), { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (entry.isDirectory()) {
        directories.push(file);
        collect(file + "/");
      } else {
        files.push({ file, size: fs.statSync(path.join(source, file)).size });
      }
    }
  }
  collect("");
  files.sort((a, b) => b.size - a.size);
  const links = [];
  const byHash = new Map();
  const unique = files.filter(({ file, size }, index) => {
    if (size < 65536 || (files[index - 1]?.size !== size && files[index + 1]?.size !== size)) return true;
    const key = sha256(path.join(source, file));
    const original = byHash.get(key);
    if (original) {
      links.push([original, file]);
      return false;
    }
    byHash.set(key, file);
    return true;
  });
  const tar = spawn(path.join(process.env.SystemRoot, "System32", "tar.exe"),
    ["-cf", "-", "-C", source, "--no-recursion", "-T", "-"],
    { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const compressor = zlib.createZstdCompress({ chunkSize: 256 * 1024, params: {
    [zlib.constants.ZSTD_c_compressionLevel]: 4,
    [zlib.constants.ZSTD_c_windowLog]: 23,
  } });
  const hash = crypto.createHash("sha256");
  compressor.on("data", chunk => hash.update(chunk));
  const done = once(tar, "close");
  const manifest = [...directories, ...unique.map(entry => entry.file), ""].join("\n");
  const [[code]] = await Promise.all([done, pipeline([manifest], tar.stdin),
    pipeline(tar.stdout, compressor, fs.createWriteStream(archive))]);
  if (code !== 0) throw new Error(`Git Bash 归档失败（退出码 ${code}）`);
  return { sha256: hash.digest("hex"), files: files.length, version: GIT_VERSION, links };
}

function isReady() {
  return fs.existsSync(bashPath()) && fs.existsSync(gitPath());
}

function prune(runtimeRoot) {
  for (const relative of PRUNE_PATHS) {
    fs.rmSync(path.join(runtimeRoot, ...relative.split("/")), { recursive: true, force: true });
  }
}

/** PortableGit 是 7z 自解压包，`-o<相对目录> -y` 静默解压（已实测）。
 *  cwd 设到父目录、只用相对路径，避开安装路径含空格时 7z 参数解析的不确定性。 */
function extractPortableGit(archivePath, stagingRoot) {
  const result = spawnSync(archivePath, ["-ostage", "-y"], {
    cwd: stagingRoot,
    stdio: "ignore",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`PortableGit 自解压失败（exit ${result.status}）`);
  const stage = path.join(stagingRoot, "stage");
  if (!fs.existsSync(stage)) throw new Error("PortableGit 解压后没有 stage 目录");
  return stage;
}

function verifyArchive(archivePath, spec) {
  const size = fs.statSync(archivePath).size;
  if (size !== spec.bytes) throw new Error(`PortableGit 大小不符：${size} != ${spec.bytes}`);
  const digest = sha256(archivePath);
  if (digest !== spec.sha256) throw new Error(`PortableGit 校验和不符：${digest}`);
}

function writeProvenance(runtimeRoot, spec) {
  const licenses = path.join(runtimeRoot, "usr", "share", "licenses");
  fs.writeFileSync(path.join(runtimeRoot, "SOURCE.json"), `${JSON.stringify({
    project: "git-for-windows/git",
    distribution: "PortableGit",
    version: GIT_VERSION,
    releaseTag: RELEASE_TAG,
    packageUrl: `${DOWNLOAD_BASE}/${spec.file}`,
    packageSha256: spec.sha256,
    packageBytes: spec.bytes,
    bundledBash: "usr/bin/bash.exe",
    bundledGit: "mingw64/bin/git.exe",
    pruned: PRUNE_PATHS,
    licenseTexts: fs.existsSync(licenses) ? "usr/share/licenses" : "见 LICENSE.txt",
    note: "GPL-2.0 / GPL-3.0；源码见 https://github.com/git-for-windows/git",
  }, null, 2)}\n`);
}

async function ensureBashRuntime() {
  const platformKey = platformDirName();
  const spec = packageFor(platformKey);
  if (!spec) {
    return { available: false, reason: `没有适配 ${platformKey} 的内置 bash 运行时` };
  }
  if (isReady()) {
    return { available: true, path: bashPath(), gitPath: gitPath(), version: GIT_VERSION, downloaded: false };
  }

  const parent = path.join(ROOT, "vendor", "bash");
  const stagingRoot = path.join(parent, `.prepare-${process.pid}-${Date.now()}`);
  const archivePath = path.join(stagingRoot, spec.file);
  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  try {
    log(`下载 PortableGit ${GIT_VERSION}（${platformKey}）…`);
    await download(`${DOWNLOAD_BASE}/${spec.file}`, archivePath);
    verifyArchive(archivePath, spec);

    log("解压中…");
    const stage = extractPortableGit(archivePath, stagingRoot);
    prune(stage);
    if (!fs.existsSync(path.join(stage, "usr", "bin", "bash.exe"))) {
      throw new Error("解压结果里没有 usr/bin/bash.exe");
    }
    writeProvenance(stage, spec);

    const destination = vendorDir();
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(stage, destination);
    log(`内置 bash 运行时就绪：${destination}`);
    return { available: true, path: bashPath(), gitPath: gitPath(), version: GIT_VERSION, downloaded: true };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

module.exports = {
  GIT_VERSION,
  archiveBash,
  ensureBashRuntime,
  bashPath,
  gitPath,
  isReady,
  pathEntries,
  platformDirName,
  vendorDir,
};

if (require.main === module) {
  ensureBashRuntime()
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    });
}
