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
const read = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));
const write = (filename, data) => fs.writeFileSync(filename, JSON.stringify(data, null, 2) + "\n");
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
const planFile = path.join(releaseDir, "plan.json");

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

function prepareVersion() {
  const pkg = read("package.json");
  const releases = JSON.parse(gh("api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")).flat();
  pkg.version = nextVersion(pkg.version, releases.map(r => r.tag_name));
  fs.mkdirSync(releaseDir, { recursive: true });
  const plan = prepareBase(releaseDir, runtimeRelease(releases), gh);
  write(planFile, plan);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "refresh=" + plan.refresh + "\n");
  write("package.json", pkg); // 仅修改本次 runner 的检出目录，不回推 main。
  console.log("Building v" + pkg.version);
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

async function sign() {
  const version = read("package.json").version;
  const plan = read(planFile);
  const key = process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM;
  delete process.env.PI_GITHUB_UPDATE_SIGNING_KEY_PEM;
  if (!key) throw new Error("Missing PI_GITHUB_UPDATE_SIGNING_KEY_PEM");
  const delta = !plan.refresh && { ...await describe("patch-" + version + ".zip"), base: plan.base };
  const notes = execFileSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).trim().slice(0, 1000);
  const manifest = signManifest({
    version, platform: "win32", arch: "x64", packageType: "app-files", notes,
    publishedAt: new Date().toISOString(), runtimeKey: plan.key,
    ...await describe("app-" + version + ".zip"),
    installer: await describe(installerName),
    ...(delta ? { delta } : {}),
  }, key);
  verifyManifest(manifest, GITHUB_PUBLIC_KEY);
  write(path.join(dist, "latest.json"), manifest);
}

function releaseNotes(manifest) {
  const url = "https://github.com/xun2peng2-byte/pi-desktop/releases/download/v" + manifest.version + "/" + installerName;
  return [
    "**[下载 Windows x64 安装包（.exe）](" + url + ")**",
    "双击打开，点击「安装」即可，无需另装 Node.js 或 Pi。已安装的用户也可以在「关于」中检查更新。",
    manifest.notes,
    "`app-*.zip`、`patch-*.zip` 和 `latest.json` 供客户端自动更新使用。`Source code` 是源码。",
  ].join("\n\n");
}

async function publish() {
  const sha = process.env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha) || process.env.GITHUB_REF !== "refs/heads/main") throw new Error("Only main can release");
  const latestCommit = () => gh("api", "repos/{owner}/{repo}/commits/main", "--jq", ".sha");
  if (latestCommit() !== sha) return console.log("Skipping superseded commit");
  const file = path.join(dist, "latest.json");
  const manifest = verifyManifest(read(file), GITHUB_PUBLIC_KEY);
  const setup = await describe(installerName);
  if (manifest.installer?.url !== installerName || manifest.installer.size !== setup.size ||
      manifest.installer.sha256 !== setup.sha256) throw new Error("Installer checksum mismatch");
  const tag = "v" + manifest.version;
  // 全部附件上传到草稿后再一并公开。
  gh("release", "create", tag, "--target", sha, "--title", "PI Desktop " + tag,
    "--notes=" + releaseNotes(manifest), "--draft", path.join(dist, installerName), file, path.join(dist, manifest.url),
    ...(manifest.delta ? [path.join(dist, manifest.delta.url)] : []));
  if (latestCommit() !== sha) return console.log("Newer push found, keeping this build as a draft");
  console.log(gh("release", "edit", tag, "--draft=false", "--latest=true"));
}

if (require.main === module) {
  const action = { version: prepareVersion, archive, installer, sign, publish }[process.argv[2]];
  if (!action || process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected a Windows x64 release step");
  Promise.resolve().then(action).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { nextVersion, runtimeRelease, releaseNotes };
