"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { GITHUB_LATEST, GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { signManifest, verifyManifest } = require("../../src/main/update-signature");
const {
  runtimeKey,
  depsKey,
  classifyBuild,
  prepareBase,
  buildPatch,
  buildBaseIndex,
  buildBaseIndexFromDir,
  validateBaseIndex,
  buildFastPatch,
  hashFile,
} = require("./delta");
const { buildInstaller } = require("../../tools/installer/build");

const releaseDir = path.resolve(process.env.PI_DESKTOP_RELEASE_DIR || "release");
const bundleRoot = path.join(releaseDir, "pi-desktop-win32-x64");
const appDir = path.join(bundleRoot, "resources", "app");
const dist = path.join(releaseDir, "github");
const installerName = "pi-desktop-setup-win-x64.exe";
const macInstallers = { arm64: "pi-desktop-mac-arm64.dmg", x64: "pi-desktop-mac-x64.dmg" };
const SHA256_RE = /^[a-f0-9]{64}$/i;
const read = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));
const write = (filename, data) => {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(data, null, 2) + "\n");
};
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
const planFile = path.join(releaseDir, "plan.json");
const manifestFile = path.join(dist, "latest.json");

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      flags[arg.slice(2)] = argv[++i];
    } else {
      flags[arg.slice(2)] = "true";
    }
  }
  return flags;
}

function asBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value).toLowerCase() === "true" || value === "1";
}

function writeOutputs(outPath, values) {
  const target = outPath || process.env.GITHUB_OUTPUT;
  if (!target) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v === undefined || v === null ? "" : String(v)}`);
  fs.appendFileSync(target, lines.join("\n") + "\n");
}

function compareTagDesc(a, b) {
  return b.tag_name.localeCompare(a.tag_name, "en", { numeric: true });
}

function nextVersion(minimum, tags) {
  if (!/^\d+\.\d+\.\d+$/.test(minimum)) throw new Error("Invalid package version");
  let [major, minor, patch] = minimum.split(".").map(Number);
  for (const tag of tags) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) continue;
    const [a, b, c] = tag.slice(1).split(".").map(Number);
    if (a > major || (a === major && (b > minor || (b === minor && c >= patch)))) {
      [major, minor, patch] = [a, b, c + 1];
    }
  }
  if (![major, minor, patch].every(Number.isSafeInteger)) throw new Error("Version overflow");
  return [major, minor, patch].join(".");
}

// 带补丁的发布不替换基准；累计增量仍以最近一次重新构建运行时的完整版本为基准。
function runtimeRelease(releases) {
  return releases.filter(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name)
    && r.assets.some(a => a.name === "app-" + r.tag_name.slice(1) + ".zip")
    && !r.assets.some(a => a.name === "patch-" + r.tag_name.slice(1) + ".zip"))
    .sort(compareTagDesc)[0];
}

function isPatchOnlyRelease(release) {
  if (!release || release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name || "")) return false;
  const ver = release.tag_name.slice(1);
  const names = new Set((release.assets || []).map((a) => a.name));
  if (!names.has("patch-" + ver + ".zip")) return false;
  if (names.has("app-" + ver + ".zip")) return false;
  if (names.has(installerName)) return false;
  if ([...names].some((n) => n.endsWith(".dmg") || n.endsWith(".dmg.pending"))) return false;
  return true;
}

/**
 * 选择可安全清理的旧纯补丁发布，防止超过客户端 ?per_page=30 窗口把 Mac DMG 挤出首页。
 * 绝不删除：当前发布、最新正式版（latestTag）、基准发布、或含 EXE/DMG/app-*.zip 的发布。
 */
function selectPrunablePatchReleases(releases, { keep = 5, currentTag = "", latestTag = "" } = {}) {
  const baseline = runtimeRelease(releases);
  const protectedTags = new Set([currentTag, latestTag, baseline?.tag_name].filter(Boolean));
  const candidates = releases
    .filter((r) => isPatchOnlyRelease(r) && !protectedTags.has(r.tag_name))
    .sort(compareTagDesc);
  const keepOthers = currentTag && releases.some((r) => r.tag_name === currentTag && isPatchOnlyRelease(r))
    ? Math.max(0, keep - 1)
    : Math.max(0, keep);
  return candidates.slice(keepOthers);
}

function listAllReleases(github = gh) {
  return JSON.parse(github("api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")).flat();
}

/** 按标签查找发布（支持草稿发布：GitHub REST GET /releases/tags/<tag> 对草稿返回 404）。 */
function findReleaseByTag(releases, tag, { preferDraft = false } = {}) {
  const matches = releases.filter((r) => r.tag_name === tag);
  if (!matches.length) return null;
  if (preferDraft) return matches.find((r) => r.draft) || matches[0];
  return matches.find((r) => !r.draft) || matches[0];
}

function resolveReleaseCommitSha(release, github = gh) {
  if (!release) return "";
  if (/^[a-f0-9]{40}$/i.test(release.target_commitish || "")) return release.target_commitish;
  try {
    const ref = JSON.parse(github("api", "repos/{owner}/{repo}/git/ref/tags/" + release.tag_name));
    if (ref?.object?.type === "commit" && /^[a-f0-9]{40}$/i.test(ref.object.sha)) return ref.object.sha;
    if (ref?.object?.type === "tag") {
      const tagObj = JSON.parse(github("api", "repos/{owner}/{repo}/git/tags/" + ref.object.sha));
      if (/^[a-f0-9]{40}$/i.test(tagObj?.object?.sha)) return tagObj.object.sha;
    }
  } catch {
    // Fall back to empty sha.
  }
  return "";
}

function fetchCompareFiles(baseSha, headSha, github = gh) {
  if (!baseSha || !headSha || baseSha === headSha) return null;
  try {
    const data = JSON.parse(github("api", `repos/{owner}/{repo}/compare/${baseSha}...${headSha}`));
    if (!Array.isArray(data.files) || data.files.length >= 250) return null;
    return data.files.map((f) => f.filename);
  } catch {
    return null;
  }
}

function fetchRemoteJsonFile(filePath, ref, github = gh) {
  try {
    const raw = github("api", `repos/{owner}/{repo}/contents/${filePath}?ref=${ref}`, "--jq", ".content");
    return JSON.parse(Buffer.from(raw.replace(/\s+/g, ""), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function canonicalJsonKeys(obj) {
  if (!obj || typeof obj !== "object") return "{}";
  return JSON.stringify(Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]])));
}

function readReleaseManifest(tag, github = gh) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rel-manifest-"));
  try {
    github("release", "download", tag, "--pattern", "latest.json", "--dir", temp);
    return verifyManifest(read(path.join(temp, "latest.json")), GITHUB_PUBLIC_KEY);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function planRelease(flags = {}) {
  const pkg = read("package.json");
  const releases = listAllReleases();
  const version = nextVersion(pkg.version, releases.map(r => r.tag_name));
  const tag = "v" + version;
  const base = runtimeRelease(releases);
  const baseline = base?.tag_name || "";
  const baselineSha = resolveReleaseCommitSha(base);
  const headSha = process.env.GITHUB_SHA || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const currentRuntimeKey = runtimeKey();
  const currentDepsKey = depsKey();
  const esbuildVersion = String(pkg.devDependencies?.esbuild || "").replace(/^[~^]/, "");
  const refreshFlag = asBool(flags.refresh ?? process.env.REFRESH_RUNTIME, false);
  const fullFlag = asBool(flags.full ?? process.env.FULL_RELEASE, false);

  let baselineManifest = null;
  let baseAsset = null;
  let baseIndexAsset = null;
  if (base) {
    const baseVer = baseline.slice(1);
    baseAsset = base.assets.find((a) => a.name === "app-" + baseVer + ".zip") || null;
    baseIndexAsset = base.assets.find((a) => a.name === "base-index-" + baseVer + ".json") || null;
    try {
      baselineManifest = readReleaseManifest(baseline);
    } catch (error) {
      console.warn("Could not verify baseline manifest for " + baseline + ": " + error.message);
      baselineManifest = null;
    }
  }

  // 与上一个正式发布比对改动文件（支持 fetch-depth: 1，无需完整 git 历史）
  const latestPublished = releases
    .filter((r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
    .sort(compareTagDesc)[0];
  const prevSha = resolveReleaseCommitSha(latestPublished);
  const changedFiles = fetchCompareFiles(prevSha, headSha);

  // 零迁移兼容：对尚未写入 depsKey 的旧基准（如 v1.5.38），用 GitHub Compare/Contents API 比对依赖与 Electron 版本
  let depsChangedVsBaseline = false;
  let electronChangedVsBaseline = false;
  const currentElectron = String(pkg.devDependencies?.electron || "").replace(/^[~^]/, "");
  if (baselineManifest && baselineManifest.runtimeKey === currentRuntimeKey && !refreshFlag) {
    if (baselineManifest.electronVersion) {
      electronChangedVsBaseline = baselineManifest.electronVersion !== currentElectron;
    }
    if (!baselineManifest.depsKey) {
      const baseFiles = fetchCompareFiles(baselineSha, headSha);
      const basePkg = baselineSha ? fetchRemoteJsonFile("package.json", baselineSha) : null;
      if (basePkg) {
        const baseElectron = String(basePkg.devDependencies?.electron || "").replace(/^[~^]/, "");
        electronChangedVsBaseline = baseElectron !== currentElectron;
        if (canonicalJsonKeys(basePkg.dependencies) !== canonicalJsonKeys(pkg.dependencies)) {
          depsChangedVsBaseline = true;
        }
      } else {
        depsChangedVsBaseline = true;
      }
      if (!baseFiles) {
        depsChangedVsBaseline = true;
      } else if (baseFiles.some((f) => f === "pnpm-lock.yaml" || f === "assets/icon.ico" || f.startsWith("tools/installer/"))) {
        depsChangedVsBaseline = true;
      }
    }
  }

  const mode = classifyBuild({
    refresh: refreshFlag,
    full: fullFlag,
    eventName: process.env.GITHUB_EVENT_NAME || "push",
    changedFiles,
    baselineManifest,
    currentRuntimeKey,
    currentDepsKey,
    depsChangedVsBaseline,
    electronChangedVsBaseline,
  });

  const outputs = {
    mode,
    version,
    tag,
    refresh: String(mode === "full-baseline"),
    baseline,
    baseline_sha: baselineSha,
    base_asset_id: baseAsset?.id ?? "",
    base_sha256: baselineManifest?.sha256 || "",
    base_size: baselineManifest?.size ?? baseAsset?.size ?? "",
    base_index_asset_id: baseIndexAsset?.id ?? "",
    esbuild_version: esbuildVersion,
    runtime_key: currentRuntimeKey,
    deps_key: currentDepsKey,
  };
  writeOutputs(flags.out, outputs);
  console.log(`Plan: mode=${mode} version=${tag} baseline=${baseline || "none"}`);
}

function releaseVersion(explicit) {
  const version = String(explicit || process.env.RELEASE_VERSION || "").replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version: " + version);
  return version;
}

function deleteStaleDrafts(tag, github = gh) {
  const releases = listAllReleases(github);
  for (const stale of releases.filter((r) => r.draft && r.tag_name === tag)) {
    github("api", "--method", "DELETE", "repos/{owner}/{repo}/releases/" + stale.id);
  }
}

function createDraft(flags = {}) {
  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha || "") || process.env.GITHUB_REF !== "refs/heads/main") {
    throw new Error("Only main can create release drafts");
  }
  const version = releaseVersion(flags.version);
  const tag = "v" + version;
  deleteStaleDrafts(tag);
  gh("release", "create", tag, "--target", sha, "--title", "PI Desktop " + tag,
    "--notes", `Building PI Desktop ${tag}...`, "--draft");
  console.log("Created draft release " + tag);
}

function ensureBaseIndex(flags = {}) {
  const baselineArg = String(flags.baseline || process.env.RUNTIME_BASELINE || "");
  if (!baselineArg) throw new Error("Missing --baseline");
  const tag = baselineArg.startsWith("v") ? baselineArg : "v" + baselineArg;
  const ver = tag.slice(1);
  const indexFile = path.resolve(flags["index-file"] || path.join(releaseDir, `base-index-${ver}.json`));
  const expectedBase = {
    version: ver,
    assetId: flags["base-asset-id"] ? Number(flags["base-asset-id"]) : null,
    sha256: String(flags["base-sha256"] || ""),
    size: flags["base-size"] ? Number(flags["base-size"]) : 0,
  };
  if (!SHA256_RE.test(expectedBase.sha256) || !Number.isSafeInteger(expectedBase.size) || expectedBase.size <= 0) {
    throw new Error("Invalid --base-sha256 or --base-size");
  }

  if (fs.existsSync(indexFile)) {
    try {
      const cached = read(indexFile);
      if (validateBaseIndex(cached, expectedBase)) {
        if (expectedBase.assetId && cached.base.assetId !== expectedBase.assetId) {
          cached.base.assetId = expectedBase.assetId;
          write(indexFile, cached);
        }
        console.log("Baseline index cache hit: " + indexFile);
        return cached;
      }
    } catch {
      // Cache corrupt; rebuild below.
    }
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ensure-index-"));
  try {
    if (flags["base-index-asset-id"]) {
      try {
        const assetName = `base-index-${ver}.json`;
        gh("release", "download", tag, "--pattern", assetName, "--dir", temp);
        const downloaded = read(path.join(temp, assetName));
        if (validateBaseIndex(downloaded, { ...expectedBase, assetId: null })) {
          downloaded.base.assetId = expectedBase.assetId;
          write(indexFile, downloaded);
          console.log("Downloaded prebuilt baseline index from " + tag);
          return downloaded;
        }
      } catch (error) {
        console.warn("Prebuilt baseline index unavailable, falling back to app zip: " + error.message);
      }
    }
    const zipName = `app-${ver}.zip`;
    gh("release", "download", tag, "--pattern", zipName, "--dir", temp);
    const zipPath = path.join(temp, zipName);
    if (fs.statSync(zipPath).size !== expectedBase.size || hashFile(zipPath) !== expectedBase.sha256) {
      throw new Error("Downloaded baseline zip checksum mismatch");
    }
    const index = buildBaseIndex(zipPath, expectedBase);
    write(indexFile, index);
    console.log(`Built baseline index (${Object.keys(index.files).length} files) -> ${indexFile}`);
    return index;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function checkStagedSyntax(stageAppDir) {
  const dirs = [path.join(stageAppDir, "src", "main"), path.join(stageAppDir, "tools")];
  let checked = 0;
  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (entry.name.endsWith(".js")) {
        const source = fs.readFileSync(full, "utf8").replace(/^#!.*\r?\n/, "\n");
        // V8 语法编译校验：与 node --check 等价，无需为 200+ 文件逐个起子进程。
        new vm.Script(source, { filename: full });
        checked++;
      } else if (entry.name.endsWith(".mjs")) {
        execFileSync(process.execPath, ["--check", full], { windowsHide: true, stdio: "pipe" });
        checked++;
      }
    }
  }
  for (const dir of dirs) visit(dir);
  console.log(`Syntax check OK (${checked} JS/MJS files)`);
}

function runFastStaticChecks(stageAppDir, version) {
  const { verifyFastPatchBundle } = require("../../tools/package-prune");
  verifyFastPatchBundle(stageAppDir, {
    expectedVersion: version,
    expectedPlatform: "win32-x64",
    expectedManifestUrl: GITHUB_LATEST,
  });
  checkStagedSyntax(stageAppDir);
  execFileSync(process.execPath, [path.resolve("tools/check-extensions.js")], { windowsHide: true, stdio: "inherit" });
  let hasTypescript = false;
  try {
    require.resolve("typescript");
    hasTypescript = true;
  } catch {
    // 零 node_modules 的快路径仅安装 esbuild；完整 ipc-contract 仍由 Windows checks 强制执行。
  }
  if (hasTypescript) {
    execFileSync(process.execPath, [path.resolve("tools/ipc-contract.js"), "--check"], { windowsHide: true, stdio: "inherit" });
  } else {
    console.log("Skipping ipc-contract.js --check (typescript not installed in zero-node_modules fast-path)");
  }
}

function prepareVersion() {
  const pkg = read("package.json");
  pkg.version = releaseVersion();
  write("package.json", pkg); // 两个平台使用同一个版本号，只改构建机的检出目录。
  if (process.platform === "darwin") return;
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected a Windows x64 or macOS runner");
  fs.mkdirSync(releaseDir, { recursive: true });
  const buildMode = process.env.BUILD_MODE || "";
  const tag = process.env.RUNTIME_BASELINE;
  const base = tag && JSON.parse(gh("api", "repos/{owner}/{repo}/releases/tags/" + tag));
  if (buildMode === "installer-only" && !base) throw new Error("installer-only requires RUNTIME_BASELINE");
  const plan = prepareBase(releaseDir, base, gh);
  if (buildMode === "installer-only" && plan.refresh) {
    throw new Error("installer-only cannot refresh runtime baseline");
  }
  write(planFile, plan);
  writeOutputs(process.env.GITHUB_OUTPUT, { refresh: plan.refresh });
}

function archive(flags = {}) {
  const pkg = read("package.json");
  const plan = read(planFile);
  const buildMode = flags.mode || process.env.BUILD_MODE || (plan.refresh ? "full-baseline" : "legacy-delta");
  const base = path.join(releaseDir, "base");
  const { compressWindows, buildDeltaTarget } = require("../../tools/pack");
  if (!plan.refresh) buildDeltaTarget(bundleRoot, base);
  if (read(path.join(appDir, "package.json")).version !== pkg.version ||
      read(path.join(appDir, "update.json")).manifestUrl !== GITHUB_LATEST) throw new Error("Wrong packaged version or channel");
  fs.mkdirSync(dist, { recursive: true });
  if (buildMode === "installer-only") {
    console.log("installer-only mode: skipped app-*.zip and patch-*.zip");
    return;
  }
  if (plan.refresh || buildMode === "full-baseline" || buildMode === "legacy-delta") {
    const appZip = path.join(dist, "app-" + pkg.version + ".zip");
    compressWindows(appDir, appZip, { contentsOnly: true });
    if (plan.refresh || buildMode === "full-baseline") {
      const appSha = hashFile(appZip);
      const appSize = fs.statSync(appZip).size;
      const index = buildBaseIndexFromDir(appDir, {
        version: pkg.version,
        assetId: null,
        size: appSize,
        sha256: appSha,
      });
      write(path.join(dist, "base-index-" + pkg.version + ".json"), index);
      console.log(`Generated base-index-${pkg.version}.json (${Object.keys(index.files).length} files)`);
    }
  }
  if (!plan.refresh) {
    const patch = path.join(releaseDir, "patch");
    let precomputedIndex = null;
    const indexPath = flags["index-file"] || process.env.PI_BASE_INDEX_FILE;
    if (indexPath && fs.existsSync(indexPath)) {
      try {
        const candidate = read(indexPath);
        if (validateBaseIndex(candidate, plan.base)) precomputedIndex = candidate;
      } catch {
        // Fall back to directory hashing.
      }
    }
    buildPatch(appDir, base, patch, { baseIndex: precomputedIndex });
    compressWindows(patch, path.join(dist, "patch-" + pkg.version + ".zip"), { contentsOnly: true });
  }
}

function installer() {
  const pkg = read("package.json");
  buildInstaller(pkg.version, pkg.name, { releaseDir, output: path.join(dist, installerName) });
}

async function installerOnly(flags = {}) {
  const version = releaseVersion(flags.version);
  const pkg = read("package.json");
  if (pkg.version !== version) {
    pkg.version = version;
    write("package.json", pkg);
  }
  if (!fs.existsSync(bundleRoot)) {
    const base = path.join(releaseDir, "base");
    if (!fs.existsSync(base)) {
      const tag = flags.baseline || process.env.RUNTIME_BASELINE;
      if (!tag) throw new Error("Missing base directory and RUNTIME_BASELINE");
      fs.mkdirSync(releaseDir, { recursive: true });
      const rel = JSON.parse(gh("api", "repos/{owner}/{repo}/releases/tags/" + tag));
      const plan = prepareBase(releaseDir, rel, gh);
      if (plan.refresh) throw new Error("installer-only cannot run when runtime baseline changed");
      write(planFile, plan);
    }
    const { buildDeltaTarget } = require("../../tools/pack");
    buildDeltaTarget(bundleRoot, base);
  }
  const output = path.join(dist, installerName);
  buildInstaller(version, pkg.name, { releaseDir, output });
  const desc = await describeFile(output);
  writeOutputs(flags.out, {
    exe_path: output,
    exe_size: desc.size,
    exe_sha256: desc.sha256,
  });
  console.log(`Built installer-only ${output} (${desc.size} bytes)`);
}

async function describeFile(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return { url: path.basename(file), sha256: hash.digest("hex"), size: fs.statSync(file).size };
}

async function describe(name) {
  return describeFile(path.join(dist, name));
}

function getSigningKey({ allowEphemeral = false } = {}) {
  const key = process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM || process.env.UPDATE_SIGNING_PRIVATE_KEY;
  delete process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM;
  delete process.env.UPDATE_SIGNING_PRIVATE_KEY;
  if (key) return { privateKey: key, publicKey: GITHUB_PUBLIC_KEY };
  if (allowEphemeral) {
    const pair = crypto.generateKeyPairSync("ed25519");
    return { privateKey: pair.privateKey, publicKey: pair.publicKey };
  }
  throw new Error("Missing PI_GITHUB_UPDATE_SIGNING_KEY_PEM");
}

function writeSigned(manifest, { targetFile = manifestFile, allowEphemeral = false } = {}) {
  const { privateKey, publicKey } = getSigningKey({ allowEphemeral });
  const signed = verifyManifest(signManifest(manifest, privateKey), publicKey);
  write(targetFile, signed);
  return signed;
}

function latestCommitOnMain() {
  return gh("api", "repos/{owner}/{repo}/commits/main", "--jq", ".sha");
}

function latestNotes() {
  return execFileSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).trim().slice(0, 1000);
}

async function fastRelease(flags = {}) {
  const version = releaseVersion(flags.version);
  const tag = "v" + version;
  const dryRun = asBool(flags["dry-run"], false);
  const pruneKeep = Math.max(1, Number(flags["prune-keep"] ?? 5) || 5);
  const indexFile = path.resolve(flags["index-file"] || path.join(releaseDir, "base-index.json"));
  const outRoot = path.resolve(flags["out-dir"] || path.join(releaseDir, "fast-" + version));
  const baseIndex = read(indexFile);
  if (!validateBaseIndex(baseIndex)) throw new Error("Invalid baseline index file: " + indexFile);
  if (!Number.isSafeInteger(baseIndex.base?.assetId) || baseIndex.base.assetId < 1) {
    throw new Error("Baseline index missing valid base.assetId");
  }

  const stageApp = path.join(outRoot, "app");
  const patchDir = path.join(outRoot, "patch");
  const outDist = path.join(outRoot, "github");
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outDist, { recursive: true });

  const { stageAppCode } = require("../../tools/pack");
  stageAppCode(stageApp, {
    version,
    platformKey: "win32-x64",
    manifestUrl: GITHUB_LATEST,
    baseBundleJson: baseIndex.bundleJson,
  });
  runFastStaticChecks(stageApp, version);

  const patchName = `patch-${version}.zip`;
  const patchZip = path.join(outDist, patchName);
  buildFastPatch({ appDir: stageApp, baseIndex, target: patchDir, zipPath: patchZip });
  const patchDesc = await describeFile(patchZip);

  const pkg = read("package.json");
  const manifestObj = {
    version,
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    notes: latestNotes(),
    publishedAt: new Date().toISOString(),
    runtimeKey: runtimeKey(),
    depsKey: depsKey(),
    electronVersion: String(pkg.devDependencies?.electron || "").replace(/^[~^]/, ""),
    // 顶层字段指向 patch 以满足签名校验；客户端见 delta 字段时直接按 app-delta 下载 patch。
    url: patchDesc.url,
    sha256: patchDesc.sha256,
    size: patchDesc.size,
    delta: {
      ...patchDesc,
      base: baseIndex.base,
    },
  };
  const outManifest = path.join(outDist, "latest.json");
  const signed = writeSigned(manifestObj, { targetFile: outManifest, allowEphemeral: dryRun });

  if (dryRun) {
    writeOutputs(flags.out, {
      published: "false",
      tag,
      patch_size: patchDesc.size,
      patch_sha256: patchDesc.sha256,
    });
    console.log(`[dry-run] Ready ${tag}: ${patchName} (${patchDesc.size} bytes)`);
    return { manifest: signed, patchZip, manifestFile: outManifest };
  }

  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha || "") || process.env.GITHUB_REF !== "refs/heads/main") {
    throw new Error("Only main can release");
  }
  if (latestCommitOnMain() !== sha) {
    writeOutputs(flags.out, { published: "false", tag, patch_size: patchDesc.size, patch_sha256: patchDesc.sha256 });
    return console.log("Skipping superseded commit");
  }

  deleteStaleDrafts(tag);
  gh("release", "create", tag, "--target", sha, "--title", "PI Desktop " + tag,
    "--notes=" + releaseNotes(signed), "--draft", outManifest, patchZip);
  if (latestCommitOnMain() !== sha) {
    writeOutputs(flags.out, { published: "false", tag, patch_size: patchDesc.size, patch_sha256: patchDesc.sha256 });
    return console.log("Newer push found, keeping fast-release as draft");
  }
  console.log(gh("release", "edit", tag, "--draft=false", "--latest=false"));

  // 清理过期纯补丁发布，防止超过客户端 ?per_page=30 窗口影响 Mac 更新发现。
  try {
    const allReleases = listAllReleases();
    let latestTag = "";
    try { latestTag = gh("api", "repos/{owner}/{repo}/releases/latest", "--jq", ".tag_name"); } catch { /* none */ }
    const prunable = selectPrunablePatchReleases(allReleases, { keep: pruneKeep, currentTag: tag, latestTag });
    for (const old of prunable) {
      gh("api", "--method", "DELETE", "repos/{owner}/{repo}/releases/" + old.id);
      console.log("Pruned superseded patch-only release " + old.tag_name);
    }
  } catch (error) {
    console.warn("Non-fatal error pruning old patch releases: " + error.message);
  }

  writeOutputs(flags.out, {
    published: "true",
    tag,
    patch_size: patchDesc.size,
    patch_sha256: patchDesc.sha256,
  });
}

async function sign() {
  const version = releaseVersion();
  const plan = read(planFile);
  const pkg = read("package.json");
  const delta = !plan.refresh && { ...await describe("patch-" + version + ".zip"), base: plan.base };
  const appPath = path.join(dist, "app-" + version + ".zip");
  const primary = fs.existsSync(appPath) ? await describe("app-" + version + ".zip") : { url: delta.url, sha256: delta.sha256, size: delta.size };
  writeSigned({
    version, platform: "win32", arch: "x64", packageType: "app-files", notes: latestNotes(),
    publishedAt: new Date().toISOString(), runtimeKey: plan.key,
    depsKey: plan.depsKey || depsKey(),
    electronVersion: String(pkg.devDependencies?.electron || "").replace(/^[~^]/, ""),
    ...primary,
    installer: await describe(installerName),
    ...(delta ? { delta } : {}),
  });
}

async function uploadWindows(flags = {}) {
  const tag = flags.tag || ("v" + releaseVersion(flags.version));
  const version = tag.slice(1);
  const mode = flags.mode || process.env.BUILD_MODE || "win-delta";
  const files = [];
  const outputs = {};

  const exeFile = path.join(dist, installerName);
  if (fs.existsSync(exeFile)) {
    const d = await describeFile(exeFile);
    files.push(exeFile);
    outputs.exe_size = d.size;
    outputs.exe_sha256 = d.sha256;
  } else {
    throw new Error("Missing Windows installer: " + exeFile);
  }

  if (mode !== "installer-only") {
    const patchFile = path.join(dist, `patch-${version}.zip`);
    if (fs.existsSync(patchFile)) {
      const d = await describeFile(patchFile);
      files.push(patchFile);
      outputs.patch_size = d.size;
      outputs.patch_sha256 = d.sha256;
    }
    const appFile = path.join(dist, `app-${version}.zip`);
    if (fs.existsSync(appFile)) {
      const d = await describeFile(appFile);
      files.push(appFile);
      outputs.app_size = d.size;
      outputs.app_sha256 = d.sha256;
    }
    const baseIndexFile = path.join(dist, `base-index-${version}.json`);
    if (fs.existsSync(baseIndexFile)) files.push(baseIndexFile);
  }

  gh("release", "upload", tag, "--clobber", ...files);
  if (fs.existsSync(planFile)) {
    const plan = read(planFile);
    outputs.runtime_key = plan.key || "";
    outputs.deps_key = plan.depsKey || depsKey();
    outputs.refresh = String(!!plan.refresh);
    if (plan.base) {
      outputs.base_version = plan.base.version || "";
      outputs.base_asset_id = plan.base.assetId || "";
      outputs.base_sha256 = plan.base.sha256 || "";
      outputs.base_size = plan.base.size || "";
    }
  }
  writeOutputs(flags.out, outputs);
  console.log(`Uploaded ${files.length} Windows assets to ${tag}`);
}

async function uploadMac(flags = {}) {
  const tag = flags.tag || ("v" + releaseVersion(flags.version));
  const arch = flags.arch || process.env.MAC_ARCH;
  if (!macInstallers[arch]) throw new Error("Invalid Mac arch: " + arch);
  const dmgPath = path.join(dist, macInstallers[arch]);
  if (!fs.existsSync(dmgPath)) throw new Error("Missing Mac DMG: " + dmgPath);
  const desc = await describeFile(dmgPath);
  // 先以 .pending 文件名上传，避免另一个架构尚未完成前 Mac 客户端看到缺失签名的 .dmg；
  // publish-installers 先传新版 latest.json 再通过 GitHub API 原子改名为最终 .dmg。
  const pendingPath = dmgPath + ".pending";
  fs.rmSync(pendingPath, { force: true });
  try {
    try { fs.linkSync(dmgPath, pendingPath); }
    catch { fs.copyFileSync(dmgPath, pendingPath); }
    gh("release", "upload", tag, "--clobber", pendingPath);
  } finally {
    fs.rmSync(pendingPath, { force: true });
  }
  if (flags["meta-file"]) {
    write(path.resolve(flags["meta-file"]), { arch, ...desc });
  }
  writeOutputs(flags.out, { size: desc.size, sha256: desc.sha256 });
  console.log(`Uploaded ${path.basename(pendingPath)} (${desc.size} bytes) to ${tag}`);
}

async function publishWindows(flags = {}) {
  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha || "") || process.env.GITHUB_REF !== "refs/heads/main") {
    throw new Error("Only main can release");
  }
  if (latestCommitOnMain() !== sha) {
    writeOutputs(flags.out, { published: "false" });
    return console.log("Skipping superseded commit");
  }
  const tag = flags.tag || ("v" + releaseVersion(flags.version));
  const version = tag.slice(1);
  const mode = flags.mode || (flags["patch-size"] ? "win-delta" : "full-baseline");
  const exeSize = Number(flags["exe-size"]);
  const exeSha = String(flags["exe-sha256"] || "");
  if (!Number.isSafeInteger(exeSize) || exeSize <= 0 || !SHA256_RE.test(exeSha)) {
    throw new Error("Invalid --exe-size or --exe-sha256");
  }

  const installerMeta = { url: installerName, size: exeSize, sha256: exeSha };
  let primary;
  let delta = null;
  if (mode === "full-baseline") {
    const appSize = Number(flags["app-size"]);
    const appSha = String(flags["app-sha256"] || "");
    if (!Number.isSafeInteger(appSize) || appSize <= 0 || !SHA256_RE.test(appSha)) {
      throw new Error("Invalid --app-size or --app-sha256");
    }
    primary = { url: `app-${version}.zip`, size: appSize, sha256: appSha };
  } else {
    const patchSize = Number(flags["patch-size"]);
    const patchSha = String(flags["patch-sha256"] || "");
    const baseAssetId = Number(flags["base-asset-id"]);
    const baseSize = Number(flags["base-size"]);
    const baseSha = String(flags["base-sha256"] || "");
    const baseVersion = String(flags["base-version"] || "").replace(/^v/, "");
    if (!Number.isSafeInteger(patchSize) || patchSize <= 0 || !SHA256_RE.test(patchSha)) {
      throw new Error("Invalid --patch-size or --patch-sha256");
    }
    if (!Number.isSafeInteger(baseAssetId) || baseAssetId < 1 || !Number.isSafeInteger(baseSize) || baseSize <= 0 || !SHA256_RE.test(baseSha)) {
      throw new Error("Invalid delta base metadata");
    }
    primary = { url: `patch-${version}.zip`, size: patchSize, sha256: patchSha };
    delta = {
      ...primary,
      base: { version: baseVersion, assetId: baseAssetId, size: baseSize, sha256: baseSha },
    };
  }

  // 校验远端草稿附件已完整上传后再签发清单（草稿发布不能用 /releases/tags/<tag>，否则 404）。
  const rel = findReleaseByTag(listAllReleases(), tag, { preferDraft: true });
  if (!rel) throw new Error("Draft release not found for " + tag);
  for (const expected of [installerMeta, primary]) {
    const remote = (rel.assets || []).find((a) => a.name === expected.url);
    if (!remote || remote.size !== expected.size) {
      throw new Error(`Remote release asset mismatch for ${expected.url} on ${tag}`);
    }
  }

  const pkg = read("package.json");
  const manifestObj = {
    version,
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    notes: latestNotes(),
    publishedAt: new Date().toISOString(),
    runtimeKey: flags["runtime-key"] || runtimeKey(),
    depsKey: flags["deps-key"] || depsKey(),
    electronVersion: String(pkg.devDependencies?.electron || "").replace(/^[~^]/, ""),
    ...primary,
    installer: installerMeta,
    ...(delta ? { delta } : {}),
  };

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pub-win-"));
  try {
    const file = path.join(temp, "latest.json");
    const signed = writeSigned(manifestObj, { targetFile: file });
    gh("release", "upload", tag, "--clobber", file);
    if (latestCommitOnMain() !== sha) {
      writeOutputs(flags.out, { published: "false" });
      return console.log("Newer push found, keeping draft unpublished");
    }
    console.log(gh("release", "edit", tag, "--notes=" + releaseNotes(signed), "--draft=false", "--latest=false"));
    writeOutputs(flags.out, { published: "true" });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function computeBackfillState(release, releaseManifest) {
  const names = new Set((release?.assets || []).map((a) => a.name));
  const hasWinManifest = !!(releaseManifest?.installer?.url === installerName);
  const hasMacArm64Manifest = !!(releaseManifest?.macos?.arm64?.url === macInstallers.arm64);
  const hasMacX64Manifest = !!(releaseManifest?.macos?.x64?.url === macInstallers.x64);
  const needWin = !names.has(installerName) || !hasWinManifest;
  const needMac = !names.has(macInstallers.arm64) || !names.has(macInstallers.x64) || !hasMacArm64Manifest || !hasMacX64Manifest;
  return { needWin, needMac, needed: needWin || needMac };
}

function checkBackfill(flags = {}) {
  const releases = listAllReleases();
  const sha = flags.sha || "";
  const explicitTag = flags.tag || "";
  let release = null;
  if (explicitTag) {
    const norm = explicitTag.startsWith("v") ? explicitTag : "v" + explicitTag;
    release = releases.find((r) => !r.draft && !r.prerelease && r.tag_name === norm) || null;
  } else if (sha) {
    release = releases
      .filter((r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name) && resolveReleaseCommitSha(r) === sha)
      .sort(compareTagDesc)[0] || null;
  }
  if (!release) {
    writeOutputs(flags.out, { needed: "false", need_win: "false", need_mac: "false" });
    console.log("check-backfill: no published release found for target");
    return;
  }
  let releaseManifest = null;
  try {
    releaseManifest = readReleaseManifest(release.tag_name);
  } catch (error) {
    console.warn("Could not read release manifest for " + release.tag_name + ": " + error.message);
  }
  const { needWin, needMac, needed } = computeBackfillState(release, releaseManifest);
  const names = new Set((release?.assets || []).map((a) => a.name));
  const needMacArm64 = !names.has(macInstallers.arm64) || !(releaseManifest?.macos?.arm64?.url === macInstallers.arm64);
  const needMacX64 = !names.has(macInstallers.x64) || !(releaseManifest?.macos?.x64?.url === macInstallers.x64);
  const base = runtimeRelease(releases);
  const baseline = base?.tag_name || "";
  const baseVer = baseline ? baseline.slice(1) : "";
  const baseAsset = base?.assets.find((a) => a.name === "app-" + baseVer + ".zip") || null;
  const baseIndexAsset = base?.assets.find((a) => a.name === "base-index-" + baseVer + ".json") || null;
  let baseManifest = null;
  if (base && needed) {
    try { baseManifest = readReleaseManifest(baseline); } catch { /* ignore */ }
  }
  const outputs = {
    needed: String(needed),
    tag: release.tag_name,
    version: release.tag_name.slice(1),
    need_win: String(needWin),
    need_mac: String(needMac),
    need_mac_arm64: String(needMacArm64),
    need_mac_x64: String(needMacX64),
    baseline,
    base_asset_id: baseAsset?.id ?? "",
    base_sha256: baseManifest?.sha256 || "",
    base_size: baseManifest?.size ?? baseAsset?.size ?? "",
    base_index_asset_id: baseIndexAsset?.id ?? "",
  };
  writeOutputs(flags.out, outputs);
  console.log(`check-backfill ${release.tag_name}: needed=${needed} need_win=${needWin} need_mac_arm64=${needMacArm64} need_mac_x64=${needMacX64}`);
}

function validateFileEntry(entry, expectedUrl) {
  if (!entry || entry.url !== expectedUrl) throw new Error("Invalid installer url: " + expectedUrl);
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || !SHA256_RE.test(entry.sha256 || "")) {
    throw new Error("Invalid installer metadata for " + expectedUrl);
  }
  return { url: expectedUrl, size: entry.size, sha256: entry.sha256.toLowerCase() };
}

function mergeInstallerMetadata(manifest, { win, macArm64, macX64, allowPartialMac = false } = {}) {
  const next = { ...manifest };
  if (win) next.installer = validateFileEntry(win, installerName);
  if (macArm64 || macX64) {
    const mergedMac = { ...(manifest.macos || {}) };
    if (macArm64) mergedMac.arm64 = validateFileEntry(macArm64, macInstallers.arm64);
    if (macX64) mergedMac.x64 = validateFileEntry(macX64, macInstallers.x64);
    if (!allowPartialMac && (!mergedMac.arm64 || !mergedMac.x64)) {
      throw new Error("Both macOS arm64 and x64 installers are required");
    }
    next.macos = mergedMac;
  }
  return next;
}

async function publishInstallers(flags = {}) {
  const tag = flags.tag;
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Invalid --tag: " + tag);
  const meta = { win: null, macArm64: null, macX64: null };
  if (flags["win-size"] && flags["win-sha256"]) {
    meta.win = { url: installerName, size: Number(flags["win-size"]), sha256: flags["win-sha256"] };
  }
  if (flags["mac-arm64-size"] && flags["mac-arm64-sha256"]) {
    meta.macArm64 = { url: macInstallers.arm64, size: Number(flags["mac-arm64-size"]), sha256: flags["mac-arm64-sha256"] };
  }
  if (flags["mac-x64-size"] && flags["mac-x64-sha256"]) {
    meta.macX64 = { url: macInstallers.x64, size: Number(flags["mac-x64-size"]), sha256: flags["mac-x64-sha256"] };
  }
  if (flags["meta-dir"] && fs.existsSync(flags["meta-dir"])) {
    for (const file of fs.readdirSync(flags["meta-dir"])) {
      if (!/^mac-meta-(?:arm64|x64)\.json$/.test(file)) continue;
      const item = read(path.join(flags["meta-dir"], file));
      if (item.arch === "arm64" && !meta.macArm64) meta.macArm64 = item;
      if (item.arch === "x64" && !meta.macX64) meta.macX64 = item;
    }
  }
  if (!meta.win && !meta.macArm64 && !meta.macX64) {
    throw new Error("No installer metadata provided to publish-installers");
  }

  const current = readReleaseManifest(tag);
  if ("v" + current.version !== tag) throw new Error("Published manifest version mismatch");
  const allowPartialMac = asBool(flags["allow-partial-mac"], false);
  const merged = mergeInstallerMetadata(current, { ...meta, allowPartialMac });

  // 确认远端附件完整且大小一致（Mac DMG 允许处于 .pending 暂存态）后再发布新清单。
  const rel = JSON.parse(gh("api", "repos/{owner}/{repo}/releases/tags/" + tag));
  const assets = rel.assets || [];
  const pendingRenames = [];
  for (const expected of installerFiles(merged, { allowPartialMac })) {
    const pendingAsset = expected.url.endsWith(".dmg")
      ? assets.find((a) => a.name === expected.url + ".pending")
      : null;
    const finalAsset = assets.find((a) => a.name === expected.url);
    const chosen = pendingAsset || finalAsset;
    if (!chosen || chosen.size !== expected.size) {
      throw new Error(`Remote installer mismatch for ${expected.url} on ${tag}`);
    }
    if (pendingAsset) {
      pendingRenames.push({ pendingId: pendingAsset.id, existingFinalId: finalAsset?.id || null, name: expected.url });
    }
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pub-inst-"));
  try {
    const file = path.join(temp, "latest.json");
    const signed = writeSigned(merged, { targetFile: file });
    // 1) 先更新签名清单，再把 .dmg.pending 原子改名为最终 .dmg，确保 0ms 竞态窗口。
    gh("release", "upload", tag, "--clobber", file);
    for (const rename of pendingRenames) {
      if (rename.existingFinalId) {
        gh("api", "--method", "DELETE", "repos/{owner}/{repo}/releases/assets/" + rename.existingFinalId);
      }
      gh("api", "--method", "PATCH", "repos/{owner}/{repo}/releases/assets/" + rename.pendingId, "-f", "name=" + rename.name);
      console.log(`Activated ${rename.name} on ${tag}`);
    }

    const hasAll = !!(signed.installer && signed.macos?.arm64 && signed.macos?.x64);
    let promote = flags["promote-latest"] !== undefined ? asBool(flags["promote-latest"]) : hasAll;
    if (promote) {
      // 防止延迟完成的旧版回填把 /releases/latest 倒退回比当前 latest 更老的版本。
      try {
        const currentLatest = gh("api", "repos/{owner}/{repo}/releases/latest", "--jq", ".tag_name");
        if (/^v\d+\.\d+\.\d+$/.test(currentLatest) && currentLatest.localeCompare(tag, "en", { numeric: true }) > 0) {
          promote = false;
          console.log(`Keeping newer latest release ${currentLatest} (skipping --latest=true for ${tag})`);
        }
      } catch {
        // No latest release yet.
      }
    }
    const editArgs = ["release", "edit", tag, "--notes=" + releaseNotes(signed)];
    if (promote) editArgs.push("--latest=true");
    console.log(gh(...editArgs));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** 第二批（保留兼容旧调用）：在已公开的 Windows 清单上补充两个 Mac 安装包并重新签名。 */
async function signMac() {
  const manifest = verifyManifest(read(manifestFile), GITHUB_PUBLIC_KEY);
  if (manifest.version !== releaseVersion()) throw new Error("Published manifest version mismatch");
  writeSigned({ ...manifest, macos: {
    arm64: await describe(macInstallers.arm64),
    x64: await describe(macInstallers.x64),
  } });
}

function releaseNotes(manifest) {
  const base = "https://github.com/xun2peng2-byte/pi-desktop/releases/download/v" + manifest.version + "/";
  const links = [];
  if (manifest.installer) links.push("**[Windows x64（EXE）](" + base + installerName + ")**");
  if (manifest.macos?.arm64) links.push("**[Mac · Apple 芯片（DMG）](" + base + macInstallers.arm64 + ")**");
  if (manifest.macos?.x64) links.push("**[Mac · Intel（DMG）](" + base + macInstallers.x64 + ")**");
  const hasAnyMac = !!(manifest.macos?.arm64 || manifest.macos?.x64);
  const hasAllMac = !!(manifest.macos?.arm64 && manifest.macos?.x64);
  const macSuffix = !hasAnyMac
    ? " · Mac 版正在构建，完成后会补充到本页"
    : !hasAllMac
      ? " · 另一 Mac 架构安装包待补充"
      : "";
  const headline = links.length
    ? links.join(" · ") + macSuffix
    : "Windows 快速增量更新已发布；完整安装包（EXE / Mac DMG）正在后台构建，完成后会自动补充到本页。";
  return [
    headline,
    "Windows 双击后点「安装」。Mac 打开 DMG，将 PI Desktop 拖到「应用程序」。均已内置 Node.js 和 Pi。",
    "Mac 版使用临时签名，未经 Apple 公证，首次打开可能被系统拦截。请先确认下载来源，参阅 [Apple 说明](https://support.apple.com/zh-cn/102445)。",
    manifest.notes,
    "`app-*.zip`、`patch-*.zip` 和 `latest.json` 供客户端自动更新使用。`Source code` 是源码。",
  ].join("\n\n");
}

function installerFiles(manifest, { allowPartialMac = false } = {}) {
  const { installer, macos } = manifest;
  const files = [];
  if (installer) {
    if (installer.url !== installerName) throw new Error("Missing installer: " + installerName);
    files.push(installer);
  }
  if (macos) {
    if (allowPartialMac) {
      if (macos.arm64) {
        if (macos.arm64.url !== macInstallers.arm64) throw new Error("Missing installer: " + macInstallers.arm64);
        files.push(macos.arm64);
      }
      if (macos.x64) {
        if (macos.x64.url !== macInstallers.x64) throw new Error("Missing installer: " + macInstallers.x64);
        files.push(macos.x64);
      }
      if (!macos.arm64 && !macos.x64) throw new Error("Missing macOS installers");
    } else {
      if (macos.arm64?.url !== macInstallers.arm64) throw new Error("Missing installer: " + macInstallers.arm64);
      if (macos.x64?.url !== macInstallers.x64) throw new Error("Missing installer: " + macInstallers.x64);
      files.push(macos.arm64, macos.x64);
    }
  }
  return files;
}

async function checkFiles(files) {
  for (const expected of files) {
    const file = await describe(expected.url);
    if (file.size !== expected.size || file.sha256 !== expected.sha256) throw new Error("Installer checksum mismatch: " + expected.url);
  }
}

/** 第一批（保留兼容旧调用）：公开 Windows 版。Latest 留给 Mac 补齐后再切换，避免固定下载链接失效。 */
async function publish() {
  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha || "") || process.env.GITHUB_REF !== "refs/heads/main") throw new Error("Only main can release");
  if (latestCommitOnMain() !== sha) return console.log("Skipping superseded commit");
  const manifest = verifyManifest(read(manifestFile), GITHUB_PUBLIC_KEY);
  const installers = installerFiles(manifest);
  await checkFiles(installers);
  const tag = "v" + manifest.version;
  deleteStaleDrafts(tag);
  const assets = [...installers.map((item) => path.join(dist, item.url)), manifestFile];
  if (fs.existsSync(path.join(dist, manifest.url))) assets.push(path.join(dist, manifest.url));
  if (manifest.delta && manifest.delta.url !== manifest.url) assets.push(path.join(dist, manifest.delta.url));
  const baseIndexPath = path.join(dist, `base-index-${manifest.version}.json`);
  if (!manifest.delta && fs.existsSync(baseIndexPath)) assets.push(baseIndexPath);
  gh("release", "create", tag, "--target", sha, "--title", "PI Desktop " + tag,
    "--notes=" + releaseNotes(manifest), "--draft", ...assets);
  if (latestCommitOnMain() !== sha) return console.log("Newer push found, keeping this build as a draft");
  console.log(gh("release", "edit", tag, "--draft=false", "--latest=false"));
  writeOutputs(process.env.GITHUB_OUTPUT, { published: "true" });
}

/** 先传安装包再换清单，客户端不会读到指向缺失附件的清单。 */
async function publishMac() {
  const manifest = verifyManifest(read(manifestFile), GITHUB_PUBLIC_KEY);
  const macOnly = installerFiles(manifest).filter((item) => item.url !== installerName);
  if (macOnly.length !== 2) throw new Error("Missing Mac installers");
  await checkFiles(macOnly);
  const tag = "v" + manifest.version;
  gh("release", "upload", tag, "--clobber", ...macOnly.map(item => path.join(dist, item.url)));
  gh("release", "upload", tag, "--clobber", manifestFile);
  console.log(gh("release", "edit", tag, "--notes=" + releaseNotes(manifest), "--latest=true"));
}

if (require.main === module) {
  const subcommand = process.argv[2];
  const flags = parseFlags(process.argv.slice(3));
  const actions = {
    plan: () => planRelease(flags),
    "create-draft": () => createDraft(flags),
    "ensure-base-index": () => ensureBaseIndex(flags),
    "fast-release": () => fastRelease(flags),
    version: () => prepareVersion(flags),
    archive: () => archive(flags),
    installer: () => installer(flags),
    "installer-only": () => installerOnly(flags),
    "upload-windows": () => uploadWindows(flags),
    "upload-mac": () => uploadMac(flags),
    "publish-windows": () => publishWindows(flags),
    "check-backfill": () => checkBackfill(flags),
    "publish-installers": () => publishInstallers(flags),
    sign: () => sign(flags),
    publish: () => publish(flags),
    "sign-mac": () => signMac(flags),
    "publish-mac": () => publishMac(flags),
  };
  const action = actions[subcommand];
  if (!action) throw new Error("Unknown release step: " + subcommand);
  Promise.resolve().then(action).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  nextVersion,
  runtimeRelease,
  findReleaseByTag,
  computeBackfillState,
  isPatchOnlyRelease,
  selectPrunablePatchReleases,
  mergeInstallerMetadata,
  releaseNotes,
  installerFiles,
  parseFlags,
};
