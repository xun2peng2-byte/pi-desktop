// Build a self-contained PI Desktop package for the current host platform.
// Windows: portable directory/ZIP plus complete app/runtime update package.
// macOS: branded .app/ZIP/DMG plus a complete app-bundle update package.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const PLATFORM_KEY = `${process.platform}-${process.arch}`;
const { bundledRuntimeDir } = require("../src/main/runtime-root");
const {
  BUILD_ONLY_TOOLS, includeAppDependency, includeNodeFile, includePiFile, listDirectoriesNamed,
  prunePackagedBundle, verifyPackagedBundle,
} = require("./package-prune");
const { ARCHIVE_NAME } = require("./runtime-supplement");
const { bundleRenderer } = require("./renderer-bundle");
const { signManifest } = require("../src/main/update-signature");
const { GITHUB_LATEST } = require("../src/main/github-updates");
const { loadUpdateSigningKey } = require("./update-signing-key");
const {
  NATIVE_ROOT,
  nativeUsageParserDir,
  platformDirName,
  verifyNativeUsageParserBundle,
} = require("../src/main/usage-native");

function log(message) {
  process.stdout.write(`[pack] ${message}\n`);
}

function run(command, args, label, environment = process.env) {
  const options = { cwd: ROOT, stdio: "inherit", env: environment };
  const isWindows = process.platform === "win32";
  const isWindowsBatch = isWindows && /\.(?:bat|cmd)$/i.test(command);
  const isWindowsBatchCandidate = isWindows && /\.(?:bat|cmd)(?:$|[\s"'&|<>^])/i.test(command);
  const requiresLocalBatch = /[\\/]/.test(command) || /["\r\n&|<>^;]/.test(command);
  if (isWindowsBatchCandidate && requiresLocalBatch) {
    const resolvedCommand = path.resolve(ROOT, command);
    let stat;
    try { stat = fs.statSync(resolvedCommand); } catch { stat = null; }
    if (!stat?.isFile()) throw new Error("Windows 批处理命令不是文件");
  }
  if (isWindowsBatch) {
    const batchCommand = requiresLocalBatch ? path.resolve(ROOT, command) : command;
    // Keep values out of the /c text; fixed quoted environment tokens avoid a second expansion.
    const env = { ...environment, PI_DESKTOP_BATCH_COMMAND: batchCommand };
    const argumentTokens = args.map((value, index) => {
      const text = String(value);
      if (/["\r\n]/.test(text)) throw new Error("Windows 批处理参数无法安全引用");
      const name = `PI_DESKTOP_BATCH_ARG_${index}`;
      env[name] = text;
      return `"%${name}%"`;
    });
    const commandLine = `""%PI_DESKTOP_BATCH_COMMAND%"${argumentTokens.length ? ` ${argumentTokens.join(" ")}` : ""}"`;
    return finishRun(spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", commandLine], {
      ...options,
      env,
      windowsVerbatimArguments: true,
    }), label);
  }
  const result = spawnSync(command, args, options);
  return finishRun(result, label);
}

function finishRun(result, label) {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label}失败（退出码 ${result.status}）`);
}

function copy(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
}

// 大目录按目录项类型一次遍历。只写实际发布的文件，保留 macOS 的可执行位及相对符号链接。
function copyTree(source, destination, include, prefix = "") {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (!include(relative, entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to, include, relative + "/");
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
}

function sha256(file) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, bytes));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

function electronRuntime(vendorDir) {
  if (process.platform === "win32") return path.join(vendorDir, "electron.exe");
  if (process.platform === "darwin") return path.join(vendorDir, "Electron.app", "Contents", "MacOS", "Electron");
  return path.join(vendorDir, "electron");
}

function ensureElectron(vendorDir) {
  if (fs.existsSync(electronRuntime(vendorDir))) return;
  run(process.execPath, ["tools/prepare-electron.js"], "准备 Electron");
  if (!fs.existsSync(electronRuntime(vendorDir))) throw new Error(`没有 ${PLATFORM_KEY} Electron 运行时`);
}

function includeAsset(relative) {
  return !/^(electron-.*\.zip|pi-runtime-.*\.tar\.gz|editor\/pi-editor\.entry\.js)$/i.test(relative);
}

function removeDevelopmentPublisher(appDir) {
  const lazyPanelsFile = path.join(appDir, "src", "renderer", "lazy-panels.js");
  const lazyPanels = fs.readFileSync(lazyPanelsFile, "utf8");
  fs.writeFileSync(lazyPanelsFile, lazyPanels.replace(/^\s*"site-publish-ui\.js",\r?\n/m, ""));

  for (const relative of [
    "src/main/site-publisher.js",
    "src/renderer/site-publish-ui.js",
    "tools/publish-site.js",
    "tools/publish-targets.js",
    "tools/site-upload.js",
  ]) {
    fs.rmSync(path.join(appDir, relative), { force: true });
  }

  const packageFile = path.join(appDir, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  delete packageJson.scripts?.["publish:site"];
  delete packageJson.scripts?.["publish:android"];
  delete packageJson.scripts?.["publish:update"];
  fs.writeFileSync(packageFile, JSON.stringify(packageJson, null, 2) + "\n");
}

function removeDevelopmentWorkbench(appDir) {
  fs.rmSync(path.join(appDir, "devtools"), { recursive: true, force: true });
  for (const relative of ["src/main/main.js", "src/main/preload.js", "src/main/rpc-client.js", "src/renderer/bootstrap.js"]) {
    const file = path.join(appDir, relative);
    const source = fs.readFileSync(file, "utf8");
    const stripped = source.replace(/^[ \t]*\/\/ DEV_WORKBENCH_BEGIN\r?\n[\s\S]*?^[ \t]*\/\/ DEV_WORKBENCH_END\r?\n/gm, "");
    if (/DEV_WORKBENCH_(?:BEGIN|END)/.test(stripped)) throw new Error(`开发模块边界标记损坏：${relative}`);
    fs.writeFileSync(file, stripped);
  }
  const file = path.join(appDir, "package.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  delete manifest.scripts?.workbench;
  delete manifest.scripts?.["test:devtools"];
  if (manifest.scripts?.lint) manifest.scripts.lint = manifest.scripts.lint.replace(' "devtools/**/*.js"', "");
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

function normalizePackageSymlinks(packageRoot) {
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(path.join(directory, entry.name));
      if (!entry.isSymbolicLink()) continue;
      const file = path.join(directory, entry.name);
      const target = fs.readlinkSync(file);
      if (!path.isAbsolute(target)) continue;
      const marker = `${path.sep}node_modules${path.sep}`;
      const index = target.lastIndexOf(marker);
      const mapped = index >= 0 ? path.join(packageRoot, "node_modules", target.slice(index + marker.length)) : "";
      if (!mapped || !fs.existsSync(mapped)) throw new Error(`包内符号链接指向外部文件：${file} -> ${target}`);
      fs.rmSync(file);
      fs.symlinkSync(path.relative(path.dirname(file), mapped), file);
    }
  };
  visit(packageRoot);
}

function loadEsbuild() {
  if (process.env.PI_ESBUILD_MODULE) return require(process.env.PI_ESBUILD_MODULE);
  try {
    return require("esbuild");
  } catch (error) {
    const fast = path.join(ROOT, ".fast-esbuild", "node_modules", "esbuild");
    if (fs.existsSync(fast)) return require(fast);
    throw error;
  }
}

// Pi 通过自己的加载器提供 SDK 和运行时模块。只合并内置的 TS 工具，
// 保留 JS 辅助模块的相对位置以及侧聊、SSH 助手的独立入口。
function bundleDesktopTools(appDir) {
  const dir = path.join(appDir, "src", "main", "extensions");
  const { outputFiles, metafile } = loadEsbuild().buildSync({
    absWorkingDir: dir, entryPoints: ["desktop.ts"], platform: "node", target: "node22",
    bundle: true, format: "esm", packages: "external", external: ["./*.js", "../*.js"],
    minifyWhitespace: true, minifySyntax: true, write: false, metafile: true,
  });
  fs.writeFileSync(path.join(dir, "desktop.ts"), outputFiles[0].contents);
  for (const name of Object.keys(metafile.inputs)) {
    if (name !== "desktop.ts" && name.endsWith(".ts") && path.basename(name) === name) fs.unlinkSync(path.join(dir, name));
  }
}

function copyAppSources(appDir, { version } = {}) {
  fs.mkdirSync(appDir, { recursive: true });
  copy(path.join(ROOT, "src"), path.join(appDir, "src"));
  copyTree(path.join(ROOT, "assets"), path.join(appDir, "assets"), includeAsset);
  copyTree(path.join(ROOT, "tools"), path.join(appDir, "tools"), (file) => !BUILD_ONLY_TOOLS.includes(file));
  fs.copyFileSync(path.join(ROOT, "release-notes.js"), path.join(appDir, "release-notes.js"));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  if (version) pkg.version = version;
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  return pkg;
}

function finalizeAppSources(appDir) {
  removeDevelopmentPublisher(appDir);
  removeDevelopmentWorkbench(appDir);
  bundleDesktopTools(appDir);
  const bundled = bundleRenderer({ appDir, minify: true });
  log(`渲染层已合并：${bundled.scripts} 个脚本 + ${bundled.styles} 个样式表，删除 ${bundled.removed} 个已合并散文件（${(bundled.removedBytes / 1024).toFixed(0)} KB）`);
  return bundled;
}

/**
 * 平台无关的应用代码暂存：供快速增量发布（如 ubuntu-latest）只打包应用代码与元数据，
 * 不复制 Electron、runtime 或 node_modules，保证与 copyApplication() 产出完全一致。
 */
function stageAppCode(appDir, {
  version,
  platformKey = PLATFORM_KEY,
  manifestUrl = GITHUB_LATEST,
  mirrors = [],
  baseBundleJson = null,
} = {}) {
  const pkg = copyAppSources(appDir, { version });
  finalizeAppSources(appDir);
  if (baseBundleJson) {
    const marker = path.join(appDir, "runtime", "bundle.json");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ ...baseBundleJson, version: pkg.version }, null, 2) + "\n");
  }
  if (manifestUrl) {
    const config = { manifestUrl, ...(mirrors.length ? { mirrors } : {}), platform: platformKey };
    fs.writeFileSync(path.join(appDir, "update.json"), JSON.stringify(config, null, 2) + "\n");
  }
  return pkg;
}

function copyApplication(appDir, { baseRuntime } = {}) {
  log("拷贝应用源码…");
  copyAppSources(appDir);
  if (baseRuntime) {
    copy(baseRuntime, path.join(appDir, "runtime"));
  } else {
    copyTree(path.join(ROOT, "vendor", "pi"), path.join(appDir, "runtime", "pi"), includePiFile);
    normalizePackageSymlinks(path.join(appDir, "runtime", "pi"));
  }
  copyRuntimeDependencies(appDir);
  finalizeAppSources(appDir);
}

// 复用签名基准中的应用运行时，补上独立安装需要的 Electron 外壳。
function buildDeltaTarget(bundleRoot, baseDir) {
  if (PLATFORM_KEY !== "win32-x64" || fs.existsSync(bundleRoot)) throw new Error("增量构建需要全新的 Windows x64 目录");
  ensureElectron(path.join(ROOT, "vendor", "electron"));
  const { appDir } = buildWindowsBundle(bundleRoot);
  fs.mkdirSync(appDir, { recursive: true });
  copyApplication(appDir, { baseRuntime: path.join(baseDir, "runtime") });
  const marker = path.join(appDir, "runtime", "bundle.json");
  const bundle = JSON.parse(fs.readFileSync(marker, "utf8"));
  const currentPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  fs.writeFileSync(marker, JSON.stringify({ ...bundle, version: currentPkg.version }, null, 2) + "\n");
  fs.writeFileSync(path.join(appDir, "update.json"), JSON.stringify({ manifestUrl: GITHUB_LATEST, platform: PLATFORM_KEY }, null, 2) + "\n");
  prunePackagedBundle({ appDir, bundleRoot, filteredCopy: true });
  verifyPackagedBundle({ appDir, bundleRoot });
  const nodeExe = require("./node-runtime").nodeExeAt(path.join(appDir, "runtime", "node"));
  verifyPackagedPiRuntime(appDir, nodeExe, { writeStamp: false });
  finishWindowsBundle(bundleRoot);
}

function copyRuntimeDependencies(appDir) {
  const copied = new Set();
  const copyPackage = (name, searchPaths = [ROOT]) => {
    if (copied.has(name)) return;
    const packageFile = require.resolve(`${name}/package.json`, { paths: searchPaths });
    const packageDir = path.dirname(packageFile);
    const manifest = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    copied.add(name);
    copyTree(packageDir, path.join(appDir, "node_modules", ...name.split("/")), includeAppDependency, name + "/");
    for (const dependency of Object.keys(manifest.dependencies || {})) {
      copyPackage(dependency, [packageDir, ROOT]);
    }
  };
  for (const dependency of Object.keys(PKG.dependencies || {})) copyPackage(dependency);
  log(`已内置 ${copied.size} 个应用运行时依赖`);
}

async function copyNodeRuntime(appDir) {
  log("准备便携 Node 运行时…");
  const runtime = require("./node-runtime");
  await runtime.ensureNode();
  const source = path.join(ROOT, "vendor", "node");
  const destination = path.join(appDir, "runtime", "node");
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, "version.txt"), `v${runtime.resolvedVersion()}\n`);
  copyTree(path.join(source, runtime.platformDirName()), path.join(destination, runtime.platformDirName()), includeNodeFile);
  log(`已内置便携 Node（${runtime.platformDirName()}）`);
  return path.join(destination, path.relative(source, runtime.resolveNodeForSpawn()));
}

async function copySshRuntime(appDir) {
  log("准备 SSH 密码认证运行时…");
  const runtime = require("./ssh-runtime");
  const prepared = await runtime.ensureSshpass();
  if (!prepared.available) throw new Error(`当前平台没有可打包的 sshpass：${prepared.reason}`);
  copy(runtime.vendorDir(), path.join(appDir, "runtime", "ssh", runtime.platformDirName()));
  log(`已内置 sshpass ${prepared.version || ""}（${runtime.platformDirName()}）`);
}

/** 内置 bash 只在 Windows 需要（macOS/Linux 自带 bash），缺失不阻断打包。 */
async function copyBashRuntime(appDir) {
  log("准备内置 bash 运行时…");
  const runtime = require("./bash-runtime");
  const prepared = await runtime.ensureBashRuntime();
  if (!prepared.available) {
    log(`当前平台没有可打包的内置 bash：${prepared.reason}`);
    return;
  }
  const archive = path.join(appDir, "runtime", "git-bash.tar.zst");
  const info = await runtime.archiveBash(runtime.vendorDir(), archive);
  log(`已内置 Git Bash ${prepared.version}（${info.files} 个文件，${(fs.statSync(archive).size / 1048576).toFixed(1)} MiB）`);
  return info;
}

function prepareNativeUsageParser() {
  if (process.env.PI_DESKTOP_SKIP_NATIVE === "1") return;
  const { buildNativeUsageParser } = require("./build-native-usage");
  buildNativeUsageParser({ required: false });
}

function copyNativeUsageParser(appDir) {
  let verified;
  try {
    verified = verifyNativeUsageParserBundle({ appRoot: ROOT });
  } catch (error) {
    log(`Rust 用量解析器未纳入包：${error.message || error}；运行时使用 JavaScript 回退`);
    return false;
  }
  if (!verified.available) {
    log("未找到有效 Rust 用量解析器；运行时使用 JavaScript 回退");
    return false;
  }
  const source = nativeUsageParserDir(ROOT);
  copy(source, path.join(appDir, NATIVE_ROOT, platformDirName()));
  log(`已内置 Rust 用量解析器（${platformDirName()}）`);
  return true;
}

async function populateApp(appDir, manifestUrl, mirrors = []) {
  const piCli = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
  if (!fs.existsSync(piCli)) throw new Error("vendor/pi 不存在；先运行一次 pnpm start");
  fs.mkdirSync(appDir, { recursive: true });
  prepareNativeUsageParser();
  copyApplication(appDir);
  const nodeExe = await copyNodeRuntime(appDir);
  await copySshRuntime(appDir);
  const bash = await copyBashRuntime(appDir);
  copyNativeUsageParser(appDir);
  require("./build-windows-ui").buildWindowsUi(appDir);
  fs.writeFileSync(path.join(appDir, "runtime", "bundle.json"), JSON.stringify({
    schema: 1, version: PKG.version, platform: process.platform, arch: process.arch, bash,
  }, null, 2) + "\n");
  if (manifestUrl) {
    // mirrors：其他发布站点的同平台清单，客户端并行检查、取签名有效且版本最高的一份
    const config = { manifestUrl, ...(mirrors.length ? { mirrors } : {}), platform: PLATFORM_KEY };
    fs.writeFileSync(path.join(appDir, "update.json"), JSON.stringify(config, null, 2) + "\n");
  }
  return nodeExe;
}

function verifyPackagedPiRuntime(appDir, nodeExe, { writeStamp = true } = {}) {
  // 校验拷贝、裁剪后的包，不能借用开发仓库里的依赖或桌面扩展。
  run(nodeExe, ["-e",
    "require(process.argv[1]).validatePiRuntime(process.argv[2], process.execPath, { writeStamp: process.argv[3] !== 'false' })",
    path.join(appDir, "tools", "pi-compatibility.js"), bundledRuntimeDir(appDir, "pi"), String(writeStamp)], "包内 Pi RPC 启动校验");
}

function createRuntimeSupplement(appDir) {
  if (process.platform !== "win32") return;
  // 旧更新器的 /XD vendor 会跳过依赖内部同名目录。首次升级用小型归档补齐，
  // 新更新器精确排除顶层旧目录，不再需要这条兼容路径。
  const runtimeDir = path.join(appDir, "runtime");
  const directories = listDirectoriesNamed(runtimeDir, "vendor");
  const archive = path.join(runtimeDir, ARCHIVE_NAME);
  run(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"),
    ["-czf", archive, "-C", runtimeDir, ...directories.map((dir) => path.relative(runtimeDir, dir))], "打包旧更新器兼容资源");
  const marker = path.join(runtimeDir, "bundle.json");
  const bundle = JSON.parse(fs.readFileSync(marker, "utf8"));
  const nodeRoot = path.join(runtimeDir, "node");
  const nodeDirectories = directories.filter(dir => dir.startsWith(nodeRoot + path.sep))
    .map(dir => path.relative(nodeRoot, dir).split(path.sep).join("/"));
  bundle.supplement = { sha256: sha256(archive), size: fs.statSync(archive).size, nodeDirectories };
  fs.writeFileSync(marker, JSON.stringify(bundle, null, 2) + "\n");
}

function compressWindows(directory, destination, { contentsOnly = false } = {}) {
  fs.rmSync(destination, { force: true });
  // 与兼容归档共用 Windows 自带的 bsdtar。流式写入 ZIP，保留点文件。
  const base = contentsOnly ? directory : path.dirname(directory);
  const entries = contentsOnly ? fs.readdirSync(directory) : [path.basename(directory)];
  run(path.join(process.env.SystemRoot, "System32", "tar.exe"),
    ["-a", "-cf", destination, "-C", base, ...entries], "压缩 ZIP");
}

function buildWindowsBundle(outDir) {
  const vendorDir = path.join(ROOT, "vendor", "electron");
  copy(vendorDir, outDir);
  const appDir = path.join(outDir, "resources", "app");
  return { appDir, executable: path.join(outDir, `${PKG.name}.exe`) };
}

function finishWindowsBundle(outDir) {
  const { Data, NtExecutable, NtExecutableResource, Resource } = require("resedit");
  const source = path.join(outDir, "electron.exe");
  const destination = path.join(outDir, `${PKG.name}.exe`);
  const exe = NtExecutable.from(fs.readFileSync(source));
  const resources = NtExecutableResource.from(exe);

  // Windows 外壳和第三方 Dock 会直接读 EXE 的默认图标和文件描述。
  const icon = Data.IconFile.from(fs.readFileSync(path.join(ROOT, "assets", "icon.ico")));
  const images = icon.icons.map((item) => item.data);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!images.length || !groups.length) throw new Error("缺少 PI 图标或 Electron 默认图标组");
  for (const group of groups) {
    if (group.id === groups[0].id) {
      Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, images);
    }
  }
  for (const version of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const language of version.getAllLanguagesForStringValues()) {
      version.setStringValues(language, {
        FileDescription: "PI Desktop",
        ProductName: "PI Desktop",
        InternalName: PKG.name,
        OriginalFilename: path.basename(destination),
      });
    }
    version.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.writeFileSync(destination, Buffer.from(exe.generate()));
  fs.unlinkSync(source);
  return destination;
}

function createMacBundle(outDir) {
  const mac = require("./macos-package");
  const appPath = path.join(outDir, `${mac.PRODUCT_NAME}.app`);
  copy(path.join(ROOT, "vendor", "electron", "Electron.app"), appPath);
  fs.rmSync(path.join(appPath, "Contents", "Resources", "default_app.asar"), { force: true });
  return { appDir: path.join(appPath, "Contents", "Resources", "app"), appPath, mac };
}

function finishMacBundle(bundle) {
  const iconName = "pi-desktop.icns";
  const iconFile = path.join(bundle.appPath, "Contents", "Resources", iconName);
  bundle.mac.generateIcns(path.join(ROOT, "assets", "icon.png"), iconFile);
  bundle.mac.brandApp(bundle.appPath, { version: PKG.version, iconName });
  bundle.mac.signApp(bundle.appPath, path.join(ROOT, "tools", "installer", "entitlements.mac.plist"));
  bundle.mac.notarizeApp(bundle.appPath);
  return bundle.appPath;
}

function writeManifest(updateDir, manifestUrl, updatePackage, packageType) {
  const baseUrl = manifestUrl.replace(/\/[^/]*$/, "/");
  const manifest = {
    version: PKG.version,
    platform: process.platform,
    arch: process.arch,
    packageType,
    url: baseUrl + path.basename(updatePackage),
    notes: process.env.PI_UPDATE_NOTES || "",
    publishedAt: new Date().toISOString(),
    sha256: sha256(updatePackage),
    size: fs.statSync(updatePackage).size,
  };
  const signed = signManifest(manifest, loadUpdateSigningKey());
  fs.writeFileSync(path.join(updateDir, "latest.json"), JSON.stringify(signed, null, 2) + "\n");
}

function createMacUpdate(appPath, updatePackage, zipPath) {
  const mac = require("./macos-package");
  if (!fs.existsSync(zipPath)) mac.zipApp(appPath, zipPath);
  fs.rmSync(updatePackage, { force: true });
  try {
    fs.linkSync(zipPath, updatePackage);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    fs.copyFileSync(zipPath, updatePackage);
  }
}

async function main() {
  if (!["win32", "darwin"].includes(process.platform)) throw new Error(`暂不支持打包平台 ${process.platform}`);
  const args = process.argv.slice(2);
  const manifestArg = args.find((value) => value.startsWith("--update-url="));
  const manifestUrl = manifestArg ? manifestArg.slice("--update-url=".length) : PKG.updateUrl || "";
  if (args.includes("--update") && !manifestUrl) throw new Error("--update 需要 --update-url=<latest.json 地址>");
  const mirrors = args.filter((value) => value.startsWith("--update-mirror=")).map((value) => value.slice("--update-mirror=".length));

  const vendorDir = path.join(ROOT, "vendor", "electron");
  ensureElectron(vendorDir);
  const releaseDir = process.env.PI_DESKTOP_RELEASE_DIR ? path.resolve(process.env.PI_DESKTOP_RELEASE_DIR) : path.join(ROOT, "release");
  const outName = `${PKG.name}-${PLATFORM_KEY}`;
  const outDir = path.join(releaseDir, outName);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const bundle = process.platform === "darwin" ? createMacBundle(outDir) : buildWindowsBundle(outDir);
  // 普通桌面包接收 GitHub 更新，显式指定的自建渠道优先。
  const defaultUrl = ["win32-x64", "darwin-arm64", "darwin-x64"].includes(PLATFORM_KEY) ? GITHUB_LATEST : "";
  const nodeExe = await populateApp(bundle.appDir, manifestUrl || defaultUrl, mirrors);
  const pruneReport = prunePackagedBundle({
    appDir: bundle.appDir,
    bundleRoot: process.platform === "darwin" ? bundle.appPath : outDir,
    filteredCopy: true,
  });
  createRuntimeSupplement(bundle.appDir);
  verifyPackagedBundle({
    appDir: bundle.appDir,
    bundleRoot: process.platform === "darwin" ? bundle.appPath : outDir,
  });
  verifyPackagedPiRuntime(bundle.appDir, nodeExe);
  log(`已裁剪 ${(pruneReport.removedBytes / 1024 / 1024).toFixed(1)} MiB 非运行时内容`);
  const executable = process.platform === "darwin" ? finishMacBundle(bundle) : finishWindowsBundle(outDir);
  log(`已生成 ${path.relative(ROOT, executable)}`);

  const zipPath = path.join(releaseDir, `${outName}.zip`);
  if (args.includes("--zip") || (process.platform === "darwin" && args.includes("--update"))) {
    if (process.platform === "darwin") bundle.mac.zipApp(bundle.appPath, zipPath);
    else compressWindows(outDir, zipPath);
    log(`已生成 ${path.relative(ROOT, zipPath)}`);
  }

  if (process.platform === "darwin" && args.includes("--dmg")) {
    const installerDir = path.join(releaseDir, "installer");
    fs.mkdirSync(installerDir, { recursive: true });
    const dmg = path.join(installerDir, `pi-desktop-${PKG.version}-mac-${process.arch}.dmg`);
    bundle.mac.createDmg(bundle.appPath, dmg);
    log(`已生成 ${path.relative(ROOT, dmg)}`);
  }

  if (args.includes("--update")) {
    const updateDir = path.join(releaseDir, "update");
    fs.rmSync(updateDir, { recursive: true, force: true });
    fs.mkdirSync(updateDir, { recursive: true });
    const updatePackage = path.join(updateDir, `app-${PKG.version}.zip`);
    if (process.platform === "darwin") createMacUpdate(bundle.appPath, updatePackage, zipPath);
    else compressWindows(bundle.appDir, updatePackage, { contentsOnly: true });
    writeManifest(updateDir, manifestUrl, updatePackage, process.platform === "darwin" ? "app-bundle" : "app-files");
    log(`已生成 ${path.relative(ROOT, path.join(updateDir, "latest.json"))}`);
  }
  log(`完成：${path.relative(ROOT, outDir)}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[pack] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildDeltaTarget,
  stageAppCode,
  finishWindowsBundle,
  bundleDesktopTools,
  copyRuntimeDependencies,
  copyNativeUsageParser,
  prepareNativeUsageParser,
  compressWindows,
  copyTree,
  includeAsset,
  removeDevelopmentPublisher,
  removeDevelopmentWorkbench,
  run,
  verifyPackagedPiRuntime,
};
