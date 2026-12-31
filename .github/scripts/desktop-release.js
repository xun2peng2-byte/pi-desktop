"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { GITHUB_LATEST, GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { signManifest, verifyManifest } = require("../../src/main/update-signature");
const { prepareBase, buildPatch } = require("./delta");
const { buildInstaller } = require("../../tools/installer/build");

const releaseDir = path.resolve(process.env.PI_DESKTOP_RELEASE_DIR || "release");
const bundleRoot = path.join(releaseDir, "pi-desktop-win32-x64");
const appDir = path.join(bundleRoot, "resources", "app");
const dist = path.join(releaseDir, "github");
const installerName = "pi-desktop-setup-win-x64.exe";
const macInstallers = { arm64: "pi-desktop-mac-arm64.dmg", x64: "pi-desktop-mac-x64.dmg" };
const read = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));
const write = (filename, data) => fs.writeFileSync(filename, JSON.stringify(data, null, 2) + "\n");
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
const planFile = path.join(releaseDir, "plan.json");
const manifestFile = path.join(dist, "latest.json");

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

// 带补丁的发布也提供完整包给旧客户端，累计增量仍以最近一次重新构建运行时的版本为基准。
function runtimeRelease(releases) {
  return releases.filter(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name)
    && r.assets.some(a => a.name === "app-" + r.tag_name.slice(1) + ".zip")
    && !r.assets.some(a => a.name === "patch-" + r.tag_name.slice(1) + ".zip"))
    .sort((a, b) => b.tag_name.localeCompare(a.tag_name, "en", { numeric: true }))[0];
}

function planRelease() {
  const pkg = read("package.json");
  const releases = JSON.parse(gh("api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")).flat();
  const version = nextVersion(pkg.version, releases.map(r => r.tag_name));
  const baseline = runtimeRelease(releases)?.tag_name || "";
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "version=" + version + "\nbaseline=" + baseline + "\n");
  console.log("Building v" + version);
}

function releaseVersion() {
  const version = process.env.RELEASE_VERSION;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version");
  return version;
}

function prepareVersion() {
  const pkg = read("package.json");
  pkg.version = releaseVersion();
  write("package.json", pkg); // 两个平台使用同一个版本号，只改构建机的检出目录。
  if (process.platform === "darwin") return;
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected a Windows x64 or macOS runner");
  fs.mkdirSync(releaseDir, { recursive: true });
  const tag = process.env.RUNTIME_BASELINE;
  const base = tag && JSON.parse(gh("api", "repos/{owner}/{repo}/releases/tags/" + tag));
  const plan = prepareBase(releaseDir, base, gh);
  write(planFile, plan);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "refresh=" + plan.refresh + "\n");
}

function archive() {
  const pkg = read("package.json");
  const plan = read(planFile);
  const base = path.join(releaseDir, "base");
  const { compressWindows, buildDeltaTarget } = require("../../tools/pack");
  if (!plan.refresh) buildDeltaTarget(bundleRoot, base);
  if (read(path.join(appDir, "package.json")).version !== pkg.version ||
      read(path.join(appDir, "update.json")).manifestUrl !== GITHUB_LATEST) throw new Error("Wrong packaged version or channel");
  fs.mkdirSync(dist, { recursive: true });
  compressWindows(appDir, path.join(dist, "app-" + pkg.version + ".zip"), { contentsOnly: true });
  if (!plan.refresh) {
    const patch = path.join(releaseDir, "patch");
    buildPatch(appDir, base, patch);
    compressWindows(patch, path.join(dist, "patch-" + pkg.version + ".zip"), { contentsOnly: true });
  }
}

function installer() {
  const pkg = read("package.json");
  buildInstaller(pkg.version, pkg.name, { releaseDir, output: path.join(dist, installerName) });
}

async function describe(name) {
  const file = path.join(dist, name);
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return { url: name, sha256: hash.digest("hex"), size: fs.statSync(file).size };
}

function writeSigned(manifest) {
  const key = process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM;
  delete process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM;
  if (!key) throw new Error("Missing PI_GITHUB_UPDATE_SIGNING_KEY_PEM");
  write(manifestFile, verifyManifest(signManifest(manifest, key), GITHUB_PUBLIC_KEY));
}

async function sign() {
  const version = releaseVersion();
  const plan = read(planFile);
  const delta = !plan.refresh && { ...await describe("patch-" + version + ".zip"), base: plan.base };
  const notes = execFileSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).trim().slice(0, 1000);
  writeSigned({
    version, platform: "win32", arch: "x64", packageType: "app-files", notes,
    publishedAt: new Date().toISOString(), runtimeKey: plan.key,
    ...await describe("app-" + version + ".zip"),
    installer: await describe(installerName),
    ...(delta ? { delta } : {}),
  });
}

/** 第二批：在已公开的 Windows 清单上补充两个 Mac 安装包并重新签名。 */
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
  return [
    "**[Windows x64（EXE）](" + base + installerName + ")**" + (manifest.macos ? " · " +
      "**[Mac · Apple 芯片（DMG）](" + base + macInstallers.arm64 + ")** · " +
      "**[Mac · Intel（DMG）](" + base + macInstallers.x64 + ")**" : " · Mac 版正在构建，完成后会补充到本页"),
    "Windows 双击后点「安装」。Mac 打开 DMG，将 PI Desktop 拖到「应用程序」。均已内置 Node.js 和 Pi。",
    "Mac 版使用临时签名，未经 Apple 公证，首次打开可能被系统拦截。请先确认下载来源，参阅 [Apple 说明](https://support.apple.com/zh-cn/102445)。",
    manifest.notes,
    "`app-*.zip`、`patch-*.zip` 和 `latest.json` 供客户端自动更新使用。`Source code` 是源码。",
  ].join("\n\n");
}

function installerFiles(manifest) {
  const { installer, macos } = manifest;
  const files = [installer, ...(macos ? [macos.arm64, macos.x64] : [])];
  for (const [index, name] of [installerName, macInstallers.arm64, macInstallers.x64].slice(0, files.length).entries()) {
    if (files[index]?.url !== name) throw new Error("Missing installer: " + name);
  }
  return files;
}

async function checkFiles(files) {
  for (const expected of files) {
    const file = await describe(expected.url);
    if (file.size !== expected.size || file.sha256 !== expected.sha256) throw new Error("Installer checksum mismatch: " + expected.url);
  }
}

/** 第一批：公开 Windows 版。Latest 留给 Mac 补齐后再切换，避免固定下载链接失效。 */
async function publish() {
  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha) || process.env.GITHUB_REF !== "refs/heads/main") throw new Error("Only main can release");
  const latestCommit = () => gh("api", "repos/{owner}/{repo}/commits/main", "--jq", ".sha");
  if (latestCommit() !== sha) return console.log("Skipping superseded commit");
  const manifest = verifyManifest(read(manifestFile), GITHUB_PUBLIC_KEY);
  const installers = installerFiles(manifest);
  await checkFiles(installers);
  const tag = "v" + manifest.version;
  // 上传途中被新推送取消的构建会留下同版本的残缺草稿，先删除，避免误公开。
  const releases = JSON.parse(gh("api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")).flat();
  for (const stale of releases.filter(r => r.draft && r.tag_name === tag)) {
    gh("api", "--method", "DELETE", "repos/{owner}/{repo}/releases/" + stale.id);
  }
  // 全部附件上传到草稿后再一并公开。
  gh("release", "create", tag, "--target", sha, "--title", "PI Desktop " + tag,
    "--notes=" + releaseNotes(manifest), "--draft", ...installers.map(item => path.join(dist, item.url)),
    manifestFile, path.join(dist, manifest.url),
    ...(manifest.delta ? [path.join(dist, manifest.delta.url)] : []));
  if (latestCommit() !== sha) return console.log("Newer push found, keeping this build as a draft");
  console.log(gh("release", "edit", tag, "--draft=false", "--latest=false"));
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "published=true\n");
}

/** 先传安装包再换清单，客户端不会读到指向缺失附件的清单。 */
async function publishMac() {
  const manifest = verifyManifest(read(manifestFile), GITHUB_PUBLIC_KEY);
  const [, ...installers] = installerFiles(manifest);
  if (!installers.length) throw new Error("Missing Mac installers");
  await checkFiles(installers);
  const tag = "v" + manifest.version;
  gh("release", "upload", tag, "--clobber", ...installers.map(item => path.join(dist, item.url)));
  gh("release", "upload", tag, "--clobber", manifestFile);
  console.log(gh("release", "edit", tag, "--notes=" + releaseNotes(manifest), "--latest=true"));
}

if (require.main === module) {
  const action = { plan: planRelease, version: prepareVersion, archive, installer, sign, publish,
    "sign-mac": signMac, "publish-mac": publishMac }[process.argv[2]];
  if (!action) throw new Error("Unknown release step");
  Promise.resolve().then(action).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { nextVersion, runtimeRelease, releaseNotes, installerFiles };
