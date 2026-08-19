"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const { signManifest } = require("../../src/main/update-signature");
const { loadUpdateSigningKey } = require("../../tools/update-signing-key");

function parseArgs(argv) {
  const values = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const index = arg.indexOf("=");
    values[arg.slice(2, index < 0 ? undefined : index)] = index < 0 ? true : arg.slice(index + 1);
  }
  return values;
}

function normalizeBaseUrl(value) {
  const url = new URL(String(value || ""));
  if (!/^https?:$/.test(url.protocol)) throw new Error("--base-url 必须是 http 或 https 地址");
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function requireFile(file, label) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`${label}不存在：${file}`);
}

function linkOrCopy(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.rmSync(destination, { force: true });
  try {
    fs.linkSync(source, destination);
  } catch {
    fs.copyFileSync(source, destination);
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function platformDefinition(platform, arch, version, packageName, sourceRoot) {
  const key = `${platform}-${arch}`;
  const updateSource = path.join(sourceRoot, "update", `app-${version}.zip`);
  if (platform === "win32" && arch === "x64") {
    return {
      key, title: "Windows 10 / 11 x64", updateSource,
      downloads: [
        { kind: "installer", label: "Windows 一键安装版", filename: `pi-desktop-setup-${version}.exe`, source: path.join(sourceRoot, "installer", `pi-desktop-setup-${version}.exe`) },
        { kind: "portable", label: "Windows 绿色版", filename: `pi-desktop-portable-${version}-win-x64.zip`, source: path.join(sourceRoot, `${packageName}-${key}.zip`) },
      ],
    };
  }
  if (platform === "darwin" && arch === "arm64") {
    return {
      key, title: "macOS 12+ Apple Silicon", updateSource,
      downloads: [
        { kind: "dmg", label: "macOS DMG 安装版", filename: `pi-desktop-${version}-mac-arm64.dmg`, source: path.join(sourceRoot, "installer", `pi-desktop-${version}-mac-arm64.dmg`) },
        { kind: "app-zip", label: "macOS App 压缩包", filename: `pi-desktop-${version}-mac-arm64.zip`, source: path.join(sourceRoot, `${packageName}-${key}.zip`) },
      ],
    };
  }
  throw new Error(`暂不支持发布平台 ${key}`);
}

async function copyDownloads(definition, downloadsDir, publicUrl) {
  const downloads = [];
  for (const artifact of definition.downloads) {
    requireFile(artifact.source, artifact.label);
    const destination = path.join(downloadsDir, artifact.filename);
    linkOrCopy(artifact.source, destination);
    downloads.push({
      kind: artifact.kind,
      label: artifact.label,
      filename: artifact.filename,
      url: publicUrl(`/downloads/${artifact.filename}`),
      size: fs.statSync(destination).size,
      sha256: await sha256File(destination),
    });
  }
  return downloads;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

async function prepareRelease(options) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = String(options.version || packageJson.version || "").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号格式错误：${version}`);
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const sourceRoot = path.resolve(options.sourceRoot || path.join(ROOT, "release"));
  const outputRoot = path.resolve(options.outputRoot || path.join(sourceRoot, "site"));
  const updateOnly = !!options.updateOnly;
  const definition = platformDefinition(platform, arch, version, packageJson.name, sourceRoot);
  const sourceManifest = path.join(sourceRoot, "update", "latest.json");
  requireFile(sourceManifest, "更新清单");
  requireFile(definition.updateSource, "更新包");
  const original = JSON.parse(fs.readFileSync(sourceManifest, "utf8"));
  if (String(original.version) !== version) throw new Error(`更新清单版本不一致：${original.version || "未知"} != ${version}`);

  fs.rmSync(outputRoot, { recursive: true, force: true });
  const downloadsDir = path.join(outputRoot, "downloads");
  const updateDir = path.join(outputRoot, "update", definition.key);
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(updateDir, { recursive: true });
  const publicUrl = (pathname) => `${baseUrl}${pathname}`;
  const downloads = updateOnly ? [] : await copyDownloads(definition, downloadsDir, publicUrl);
  const updateName = `app-${version}.zip`;
  const updatePath = path.join(updateDir, updateName);
  linkOrCopy(definition.updateSource, updatePath);
  const updateSha256 = await sha256File(updatePath);
  const publishedAt = original.publishedAt || new Date().toISOString();
  const notes = String(options.notes !== undefined ? options.notes : original.notes || "").trim();
  const latest = signManifest({
    ...original, version, platform, arch, notes, publishedAt,
    url: publicUrl(`/update/${definition.key}/${updateName}`),
    sha256: updateSha256,
    size: fs.statSync(updatePath).size,
  }, options.signingKey || loadUpdateSigningKey());
  writeJson(path.join(updateDir, "latest.json"), latest);
  if (definition.key === "win32-x64") {
    linkOrCopy(updatePath, path.join(outputRoot, "update", updateName));
    writeJson(path.join(outputRoot, "update", "latest.json"), latest);
  }

  const platformRelease = {
    key: definition.key,
    platform: definition.title,
    version,
    publishedAt,
    notes,
    downloads,
    update: {
      manifestUrl: publicUrl(`/update/${definition.key}/latest.json`),
      packageUrl: latest.url,
      size: latest.size,
      sha256: latest.sha256,
      packageType: latest.packageType,
    },
  };
  const release = {
    schemaVersion: 2,
    product: "PI Desktop",
    version,
    publishedAt,
    notes,
    platforms: { [definition.key]: platformRelease },
  };
  writeJson(path.join(outputRoot, "release.json"), release);
  const sums = [...downloads.map((item) => `${item.sha256}  downloads/${item.filename}`),
    `${latest.sha256}  update/${definition.key}/${updateName}`, ""];
  fs.writeFileSync(path.join(outputRoot, "SHA256SUMS.txt"), sums.join("\n"));
  return { version, baseUrl, outputRoot, release, latest, platformKey: definition.key };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args["base-url"]) throw new Error("用法：node prepare-release.js --base-url=http://server [--notes=更新说明]");
  const result = await prepareRelease({
    baseUrl: args["base-url"], version: args.version, notes: args.notes,
    sourceRoot: args["source-root"], outputRoot: args["output-root"],
    platform: args.platform, arch: args.arch,
  });
  process.stdout.write(`已准备 PI Desktop v${result.version} ${result.platformKey} 发布目录：${result.outputRoot}\n`);
}

if (require.main === module) main().catch((error) => {
  console.error(`[prepare-release] ${error.message || error}`);
  process.exitCode = 1;
});

module.exports = { normalizeBaseUrl, parseArgs, platformDefinition, prepareRelease, sha256File };
