"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { bundledRuntimeDir } = require("../src/main/runtime-root");
const { verifyNativeUsageParserBundle } = require("../src/main/usage-native");

function treeBytes(target) {
  let total = 0;
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  for (const name of fs.readdirSync(target)) total += treeBytes(path.join(target, name));
  return total;
}

function removeTarget(target, report) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  report.removedBytes += treeBytes(target);
  report.removedEntries += 1;
  if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
  else fs.unlinkSync(target);
}

function removeMatchingFiles(root, predicate, report) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) removeMatchingFiles(target, predicate, report);
    else if (predicate(target, entry.name)) removeTarget(target, report);
  }
}

function removeNamedDirectories(root, name, report) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(root, entry.name);
    if (entry.name === name) removeTarget(target, report);
    else removeNamedDirectories(target, name, report);
  }
}

function emptyReport() {
  return { removedBytes: 0, removedEntries: 0 };
}

// 这些文件在写入包之前即可排除。只对已发布 JS 的 SDK 剔除原始源码，
// 其余依赖可能直接加载 TS、文档模板或随包的许可文件。
const PI_SOURCE_DIRS = new Set(["node_modules/openai/src", "node_modules/@anthropic-ai/sdk/src"]);
const DECLARATION = /\.d\.(?:ts|mts|cts)$/;
const PACKAGE_DOC = /^(?:readme|changelog|history)\.(?:md|markdown|rst|txt)$/i;
function includePiFile(relative, name) {
  if (relative === "docs" || relative === "examples" || PI_SOURCE_DIRS.has(relative)) return false;
  if (name.endsWith(".map")) return false;
  return !relative.startsWith("node_modules/") || !(DECLARATION.test(name) || PACKAGE_DOC.test(name));
}

function includeNodeFile(_relative, name) {
  return name !== "include" && name !== "share" && name !== "corepack"
    && !name.endsWith(".map") && !/^(?:CHANGELOG|README)\.md$/i.test(name);
}

function includeAppDependency(relative, name) {
  if (relative.startsWith("typescript/")) return relative === "typescript/lib" ||
    /^typescript\/lib\/(?:typescript\.js|lib[.\w-]*\.d\.ts)$/.test(relative) ||
    ["typescript/package.json", "typescript/LICENSE.txt", "typescript/ThirdPartyNoticeText.txt"].includes(relative);
  if (relative === "@xterm/xterm/src" || relative === "@xterm/addon-fit/src") return false;
  if (relative.startsWith("node-pty/prebuilds/") && relative.split("/")[2] !== `${process.platform}-${process.arch}`) return false;
  return !name.endsWith(".pdb") && !name.endsWith(".map") && !DECLARATION.test(name);
}

function pruneRuntimeDependencies(appDir, { platform = process.platform, arch = process.arch } = {}) {
  const report = emptyReport();
  const modules = path.join(appDir, "node_modules");
  const nodePty = path.join(modules, "node-pty");
  const prebuilds = path.join(nodePty, "prebuilds");
  const keepPrebuild = `${platform}-${arch}`;

  if (fs.existsSync(prebuilds)) {
    for (const name of fs.readdirSync(prebuilds)) {
      if (name !== keepPrebuild) removeTarget(path.join(prebuilds, name), report);
    }
  }
  const winptyLicense = path.join(nodePty, "deps", "winpty", "LICENSE");
  if (fs.existsSync(winptyLicense)) {
    const licenseCopy = path.join(nodePty, "THIRD_PARTY_LICENSES", "winpty-LICENSE");
    fs.mkdirSync(path.dirname(licenseCopy), { recursive: true });
    fs.copyFileSync(winptyLicense, licenseCopy);
  }
  for (const name of ["deps", "scripts", "src", "third_party"]) {
    removeTarget(path.join(nodePty, name), report);
  }
  removeTarget(path.join(nodePty, "binding.gyp"), report);
  removeMatchingFiles(modules, (file, name) => name.endsWith(".pdb") || name.endsWith(".map") || (DECLARATION.test(name) && !file.includes("typescript" + path.sep + "lib")), report);
  return report;
}

function prunePiSeed(appDir) {
  const report = emptyReport();
  const piRoot = bundledRuntimeDir(appDir, "pi");
  removeTarget(path.join(piRoot, "docs"), report);
  removeTarget(path.join(piRoot, "examples"), report);
  removeMatchingFiles(piRoot, (_file, name) => name.endsWith(".map"), report);
  // Windows 首次启动按文件逐个扫描：pi 依赖里的类型声明与包文档不参与运行，
  // 却占了 node_modules 里四干多个文件。
  const piModules = path.join(piRoot, "node_modules");
  removeMatchingFiles(piModules, (_file, name) => DECLARATION.test(name) || PACKAGE_DOC.test(name), report);
  return report;
}

function prunePortableNode(appDir) {
  const report = emptyReport();
  const nodeRoot = bundledRuntimeDir(appDir, "node");
  removeNamedDirectories(nodeRoot, "corepack", report);
  removeMatchingFiles(nodeRoot, (_file, name) => name === "corepack", report);
  removeMatchingFiles(nodeRoot, (_file, name) => name.endsWith(".map"), report);
  // 编译头文件（~64 MB）、man/systemtap 文档与 changelog 对运行 pi/npm 无用。
  removeNamedDirectories(nodeRoot, "include", report);
  removeNamedDirectories(nodeRoot, "share", report);
  removeMatchingFiles(nodeRoot, (_file, name) => /^(CHANGELOG|README)\.md$/i.test(name), report);
  return report;
}

function pruneElectronLocales(bundleRoot, { platform = process.platform } = {}) {
  const report = emptyReport();
  const localeRoot =
    platform === "darwin"
      ? path.join(
          bundleRoot,
          "Contents",
          "Frameworks",
          "Electron Framework.framework",
          "Versions",
          "A",
          "Resources"
        )
      : path.join(bundleRoot, "locales");
  if (!fs.existsSync(localeRoot)) return report;

  const keep = platform === "darwin" ? new Set(["en.lproj", "zh_CN.lproj"]) : new Set(["en-US.pak", "zh-CN.pak"]);
  for (const name of fs.readdirSync(localeRoot)) {
    const isLocale = platform === "darwin" ? name.endsWith(".lproj") : name.endsWith(".pak");
    if (isLocale && !keep.has(name)) removeTarget(path.join(localeRoot, name), report);
  }
  return report;
}

function listMatchingFiles(root, predicate, output = []) {
  if (!fs.existsSync(root)) return output;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) listMatchingFiles(target, predicate, output);
    else if (predicate(target, entry.name)) output.push(target);
  }
  return output;
}

function listDirectoriesNamed(root, name, output = []) {
  if (!fs.existsSync(root)) return output;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(root, entry.name);
    if (entry.name === name) output.push(target);
    else listDirectoriesNamed(target, name, output);
  }
  return output;
}

function verifyNoWorkbench(appDir) {
  if (fs.existsSync(path.join(appDir, "devtools"))) throw new Error("生产包仍包含开发者工作台目录");
  for (const relative of ["src/main/main.js", "src/main/preload.js", "src/main/rpc-client.js", "src/renderer/bootstrap.js", "src/renderer/renderer.bundle.js"]) {
    const file = path.join(appDir, relative);
    if (fs.existsSync(file) && /DEV_WORKBENCH_|piDevtools|devworkbench:|[./]devtools\//.test(fs.readFileSync(file, "utf8"))) {
      throw new Error(`生产包仍引用开发者工作台：${relative}`);
    }
  }
  return true;
}

/** 渲染层散文件按引用删除后的兜底：运行时按路径加载的文件必须都还在。 */
function verifyRendererReferences(appDir, errors) {
  const rendererDir = path.join(appDir, "src", "renderer");
  if (!fs.existsSync(rendererDir)) return;
  const missing = new Set();
  const expect = (file, label) => {
    if (!fs.existsSync(file)) missing.add(`${label} → ${path.relative(appDir, file)}`);
  };
  // 主进程 require("../renderer/x") 与 path.join(__dirname, "..", "renderer", "x.js")
  for (const file of listMatchingFiles(path.join(appDir, "src", "main"), (_file, name) => name.endsWith(".js"))) {
    const text = fs.readFileSync(file, "utf8");
    const label = path.relative(appDir, file);
    for (const match of text.matchAll(/require\("(\.\.\/(?:\.\.\/)*renderer\/[^"]+)"\)/g)) {
      const target = path.resolve(path.dirname(file), match[1]);
      expect(target.endsWith(".js") ? target : `${target}.js`, label);
    }
    for (const match of text.matchAll(/path\.join\(__dirname, "\.\.", "renderer", "([^"]+)"\)/g)) {
      expect(path.join(rendererDir, match[1]), label);
    }
  }
  // 渲染层页面直接引用的本地脚本与样式表
  for (const file of listMatchingFiles(rendererDir, (_file, name) => name.endsWith(".html"))) {
    const html = fs.readFileSync(file, "utf8");
    for (const match of html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)="([^":]+\.(?:js|css))"/g)) {
      expect(path.resolve(path.dirname(file), match[1]), path.relative(appDir, file));
    }
  }
  // bundle 里按文件名懒加载的面板脚本与样式表
  const bundle = path.join(rendererDir, "renderer.bundle.js");
  if (fs.existsSync(bundle)) {
    const text = fs.readFileSync(bundle, "utf8");
    for (const match of text.matchAll(/["'`]((?:\.\.?\/)*[\w-]+\.(?:js|css))["'`]/g)) {
      expect(path.resolve(rendererDir, match[1]), "renderer.bundle.js");
    }
  }
  if (missing.size) errors.push(`渲染层缺少运行时引用的文件：${[...missing].join(", ")}`);
}

function verifyPackagedBundle({ appDir, bundleRoot, platform = process.platform, arch = process.arch }) {
  verifyNoWorkbench(appDir);
  const errors = [];
  verifyRendererReferences(appDir, errors);
  for (const relative of [
    "src/main/site-publisher.js",
    "src/renderer/site-publish-ui.js",
    "tools/publish-site.js",
    "tools/site-upload.js",
  ]) {
    if (fs.existsSync(path.join(appDir, relative))) errors.push(`仍包含开发版发布文件 ${relative}`);
  }
  const rendererBundle = path.join(appDir, "src", "renderer", "renderer.bundle.js");
  if (fs.existsSync(rendererBundle) && fs.readFileSync(rendererBundle, "utf8").includes('"site-publish-ui.js"')) {
    errors.push("渲染层仍引用开发版发布界面");
  }
  const modules = path.join(appDir, "node_modules");
  const nodePty = path.join(modules, "node-pty");
  const expectedPrebuild = path.join(nodePty, "prebuilds", `${platform}-${arch}`);
  const piRoot = bundledRuntimeDir(appDir, "pi");
  if (!fs.existsSync(path.join(piRoot, "dist", "cli.js"))) errors.push("缺少 Pi 只读恢复种子");
  if (!fs.existsSync(path.join(appDir, "tools", "pi-runtime-worker.js"))) errors.push("缺少 Pi 维护 worker");
  const buildTools = BUILD_ONLY_TOOLS.filter((name) => fs.existsSync(path.join(appDir, "tools", name)));
  if (buildTools.length) errors.push(`仍包含构建期脚本：${buildTools.join(", ")}`);
  const sshRuntime = path.join(appDir, "runtime", "ssh", `${platform}-${arch}`);
  for (const executable of platform === "win32" ? ["sshpass.exe", "ssh.exe", "sftp.exe"] : ["sshpass"]) {
    if (!fs.existsSync(path.join(sshRuntime, executable))) errors.push(`缺少 SSH 运行时 ${executable}`);
  }
  if (!fs.existsSync(expectedPrebuild)) errors.push(`缺少 node-pty ${platform}-${arch} 预编译目录`);
  if (!listMatchingFiles(expectedPrebuild, (_file, name) => name.endsWith(".node")).length) {
    errors.push(`node-pty ${platform}-${arch} 没有原生 .node 文件`);
  }

  const prebuildRoot = path.join(nodePty, "prebuilds");
  if (fs.existsSync(prebuildRoot)) {
    const unexpected = fs.readdirSync(prebuildRoot).filter((name) => name !== `${platform}-${arch}`);
    if (unexpected.length) errors.push(`包含非目标 node-pty 架构：${unexpected.join(", ")}`);
  }
  const debugFiles = listMatchingFiles(modules, (_file, name) => name.endsWith(".pdb") || name.endsWith(".map"));
  if (debugFiles.length) errors.push(`运行时依赖仍包含 ${debugFiles.length} 个 PDB/source map`);
  const piExtras = listMatchingFiles(piRoot, (file, name) =>
    !includePiFile(path.relative(piRoot, file).split(path.sep).join("/"), name));
  if (piExtras.length) errors.push(`Pi 种子仍包含 ${piExtras.length} 个开发文件`);
  const portableNodeRoot = bundledRuntimeDir(appDir, "node");
  const nodeMaps = listMatchingFiles(portableNodeRoot, (_file, name) => name.endsWith(".map"));
  if (nodeMaps.length) errors.push(`便携 Node 仍包含 ${nodeMaps.length} 个 source map`);
  const nodeDocs = listMatchingFiles(portableNodeRoot, (_file, name) => /^(CHANGELOG|README)\.md$/i.test(name));
  if (nodeDocs.length) errors.push(`便携 Node 仍包含 ${nodeDocs.length} 个文档文件`);
  for (const name of ["include", "share"]) {
    const found = listDirectoriesNamed(portableNodeRoot, name);
    if (found.length) errors.push(`便携 Node 仍包含 ${name} 目录（${found.length} 个）`);
  }
  if (fs.existsSync(portableNodeRoot)) {
    const corepackPackages = [];
    const collectCorepack = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const target = path.join(directory, entry.name);
        if (entry.name === "corepack") corepackPackages.push(target);
        else collectCorepack(target);
      }
    };
    collectCorepack(portableNodeRoot);
    if (corepackPackages.length) errors.push("便携 Node 仍包含未使用的 Corepack 包");
  }
  if (fs.existsSync(path.join(piRoot, "docs"))) errors.push("Pi 种子仍包含 docs");
  if (fs.existsSync(path.join(piRoot, "examples"))) errors.push("Pi 种子仍包含 examples");

  try {
    verifyNativeUsageParserBundle({ appRoot: appDir, platform, arch });
  } catch (error) {
    errors.push(error.message || String(error));
  }

  const offlineAssets = fs.existsSync(path.join(appDir, "assets"))
    ? fs.readdirSync(path.join(appDir, "assets")).filter((name) => /^pi-runtime-.*\.tar\.gz$/i.test(name))
    : [];
  if (offlineAssets.length) errors.push(`完整包仍包含重复 Pi 离线包：${offlineAssets.join(", ")}`);

  const localeRoot = platform === "darwin"
    ? path.join(bundleRoot, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "A", "Resources")
    : path.join(bundleRoot, "locales");
  if (fs.existsSync(localeRoot)) {
    const allowed = platform === "darwin" ? new Set(["en.lproj", "zh_CN.lproj"]) : new Set(["en-US.pak", "zh-CN.pak"]);
    const extra = fs.readdirSync(localeRoot).filter((name) => {
      const isLocale = platform === "darwin" ? name.endsWith(".lproj") : name.endsWith(".pak");
      return isLocale && !allowed.has(name);
    });
    if (extra.length) errors.push(`仍包含 ${extra.length} 个非目标语言包`);
  }
  if (errors.length) throw new Error(`打包内容校验失败：${errors.join("；")}`);
  return true;
}

/** 平台无关的快速增量包静态校验（用于不携带完整 runtime/node_modules 的快路径）。 */
function verifyFastPatchBundle(appDir, {
  expectedVersion,
  expectedPlatform = "win32-x64",
  expectedManifestUrl,
} = {}) {
  verifyNoWorkbench(appDir);
  const errors = [];
  verifyRendererReferences(appDir, errors);
  for (const relative of [
    "src/main/site-publisher.js",
    "src/renderer/site-publish-ui.js",
    "tools/publish-site.js",
    "tools/site-upload.js",
  ]) {
    if (fs.existsSync(path.join(appDir, relative))) errors.push(`仍包含开发版发布文件 ${relative}`);
  }
  const rendererBundle = path.join(appDir, "src", "renderer", "renderer.bundle.js");
  if (!fs.existsSync(rendererBundle)) errors.push("缺少合并后的 renderer.bundle.js");
  else if (fs.readFileSync(rendererBundle, "utf8").includes('"site-publish-ui.js"')) {
    errors.push("渲染层仍引用开发版发布界面");
  }
  if (!fs.existsSync(path.join(appDir, "tools", "pi-runtime-worker.js"))) errors.push("缺少 Pi 维护 worker");
  const buildTools = BUILD_ONLY_TOOLS.filter((name) => fs.existsSync(path.join(appDir, "tools", name)));
  if (buildTools.length) errors.push(`仍包含构建期脚本：${buildTools.join(", ")}`);
  const assetsDir = path.join(appDir, "assets");
  if (fs.existsSync(assetsDir)) {
    const forbiddenAssets = fs.readdirSync(assetsDir).filter((name) => /^(?:pi-runtime-.*\.tar\.gz|electron-.*\.zip)$/i.test(name));
    if (forbiddenAssets.length) errors.push(`包含不应分发的开发资产：${forbiddenAssets.join(", ")}`);
  }
  const pkgPath = path.join(appDir, "package.json");
  if (!fs.existsSync(pkgPath)) errors.push("缺少 package.json");
  else if (expectedVersion) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (pkg.version !== expectedVersion) errors.push(`package.json 版本不匹配：${pkg.version} != ${expectedVersion}`);
  }
  const updatePath = path.join(appDir, "update.json");
  if (!fs.existsSync(updatePath)) errors.push("缺少 update.json");
  else {
    const cfg = JSON.parse(fs.readFileSync(updatePath, "utf8"));
    if (expectedManifestUrl && cfg.manifestUrl !== expectedManifestUrl) errors.push("update.json 更新渠道不匹配");
    if (expectedPlatform && cfg.platform !== expectedPlatform) errors.push(`update.json 平台不匹配：${cfg.platform}`);
  }
  const bundlePath = path.join(appDir, "runtime", "bundle.json");
  if (!fs.existsSync(bundlePath)) errors.push("缺少 runtime/bundle.json");
  else {
    const bundle = JSON.parse(fs.readFileSync(bundlePath, "utf8"));
    const [plat, arch] = expectedPlatform.split("-");
    if (bundle.schema !== 1 || bundle.platform !== plat || bundle.arch !== arch) {
      errors.push("runtime/bundle.json 平台或 schema 不匹配");
    }
    if (expectedVersion && bundle.version !== expectedVersion) {
      errors.push(`runtime/bundle.json 版本不匹配：${bundle.version} != ${expectedVersion}`);
    }
  }
  if (errors.length) throw new Error(`快速增量包校验失败：${errors.join("；")}`);
  return true;
}

// tools/ 里只在仓库内跑的构建/发布/探测脚本。运行时用到的（node-runtime、pi-runtime-worker、
// pi-compatibility、pi-runtime-patches、app-deps 及其依赖）不在此列。用黑名单而不是白名单：
// 新增的运行时脚本默认随包，最坏是多带几 KB，而不会让包内缺文件。
const BUILD_ONLY_TOOLS = [
  "bash-runtime.js",
  "build-editor.js",
  "build-native-usage.js",
  "build-windows-ui.js",
  "build-terminal-specs.js",
  "check-extensions.js",
  "ci-release.ps1",
  "contract-probes",
  "installer",
  "macos-package.js",
  "make-icon.js",
  "pack.js",
  "package-prune.js",
  "perf-benchmark.js",
  "perf-smoke.js",
  "pi-experimental-probe.mjs",
  "pi-offline-asset.js",
  "pi-performance-probe.js",
  "prepare-electron.js",
  "publish-android.js",
  "release.config.example.json",
  "release.config.json",
  "release.js",
  "renderer-bundle.js",
  "ssh-runtime.js",
  "start.js",
  "sync-remote-assets.js",
  "update-signing-key.js",
];

function pruneBuildTools(appDir) {
  const report = emptyReport();
  for (const name of BUILD_ONLY_TOOLS) removeTarget(path.join(appDir, "tools", name), report);
  return report;
}

function prunePackagedBundle({ appDir, bundleRoot, platform = process.platform, arch = process.arch, filteredCopy = false }) {
  const reports = [
    ...filteredCopy ? [] : [pruneBuildTools(appDir), prunePiSeed(appDir), prunePortableNode(appDir)],
    pruneRuntimeDependencies(appDir, { platform, arch }),
    pruneElectronLocales(bundleRoot, { platform }),
  ];
  return reports.reduce(
    (total, report) => ({
      removedBytes: total.removedBytes + report.removedBytes,
      removedEntries: total.removedEntries + report.removedEntries,
    }),
    emptyReport()
  );
}

module.exports = {
  BUILD_ONLY_TOOLS,
  includeAppDependency,
  includeNodeFile,
  includePiFile,
  listDirectoriesNamed,
  listMatchingFiles,
  pruneElectronLocales,
  pruneBuildTools,
  prunePackagedBundle,
  prunePiSeed,
  prunePortableNode,
  pruneRuntimeDependencies,
  treeBytes,
  verifyFastPatchBundle,
  verifyPackagedBundle,
  verifyNoWorkbench,
  verifyRendererReferences,
};
