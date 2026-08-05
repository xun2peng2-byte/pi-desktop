"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");

function parseArgs(argv) {
  const values = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const index = arg.indexOf("=");
    const key = arg.slice(2, index < 0 ? undefined : index);
    values[key] = index < 0 ? true : arg.slice(index + 1);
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
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new Error(`${label}不存在：${file}`);
  }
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

async function prepareRelease(options) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = String(options.version || packageJson.version || "").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号格式错误：${version}`);

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const sourceRoot = path.resolve(options.sourceRoot || path.join(ROOT, "release"));
  const outputRoot = path.resolve(options.outputRoot || path.join(sourceRoot, "site"));
  const sourceUpdateManifest = path.join(sourceRoot, "update", "latest.json");
  const sourceUpdatePackage = path.join(sourceRoot, "update", `app-${version}.zip`);
  const sourcePortable = path.join(sourceRoot, `${packageJson.name}-${process.platform}-${process.arch}.zip`);
  const sourceInstaller = path.join(sourceRoot, "installer", `pi-desktop-setup-${version}.exe`);

  requireFile(sourceUpdateManifest, "更新清单");
  requireFile(sourceUpdatePackage, "增量更新包");
  requireFile(sourcePortable, "完整绿色包");
  requireFile(sourceInstaller, "一键安装包");

  const originalManifest = JSON.parse(fs.readFileSync(sourceUpdateManifest, "utf8"));
  if (String(originalManifest.version) !== version) {
    throw new Error(`更新清单版本不一致：${originalManifest.version || "未知"} != ${version}`);
  }

  fs.rmSync(outputRoot, { recursive: true, force: true });
  const downloadsDir = path.join(outputRoot, "downloads");
  const updateDir = path.join(outputRoot, "update");
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(updateDir, { recursive: true });

  const installerName = `pi-desktop-setup-${version}.exe`;
  const portableName = `pi-desktop-portable-${version}-win-x64.zip`;
  const updateName = `app-${version}.zip`;
  const installerPath = path.join(downloadsDir, installerName);
  const portablePath = path.join(downloadsDir, portableName);
  const updatePath = path.join(updateDir, updateName);

  linkOrCopy(sourceInstaller, installerPath);
  linkOrCopy(sourcePortable, portablePath);
  linkOrCopy(sourceUpdatePackage, updatePath);

  const [installerSha256, portableSha256, updateSha256] = await Promise.all([
    sha256File(installerPath),
    sha256File(portablePath),
    sha256File(updatePath),
  ]);
  const publishedAt = originalManifest.publishedAt || new Date().toISOString();
  const notes = String(options.notes !== undefined ? options.notes : originalManifest.notes || "").trim();
  const publicUrl = (pathname) => `${baseUrl}${pathname}`;

  const latest = {
    version,
    url: publicUrl(`/update/${updateName}`),
    notes,
    publishedAt,
    sha256: updateSha256,
    size: fs.statSync(updatePath).size,
  };
  fs.writeFileSync(path.join(updateDir, "latest.json"), JSON.stringify(latest, null, 2) + "\n");

  const release = {
    schemaVersion: 1,
    product: "Pi Desktop",
    version,
    platform: "Windows 10 / 11 x64",
    publishedAt,
    notes,
    downloads: [
      {
        kind: "installer",
        label: "Windows 一键安装版",
        filename: installerName,
        url: publicUrl(`/downloads/${installerName}`),
        size: fs.statSync(installerPath).size,
        sha256: installerSha256,
      },
      {
        kind: "portable",
        label: "Windows 绿色版",
        filename: portableName,
        url: publicUrl(`/downloads/${portableName}`),
        size: fs.statSync(portablePath).size,
        sha256: portableSha256,
      },
    ],
    update: {
      manifestUrl: publicUrl("/update/latest.json"),
      packageUrl: latest.url,
      size: latest.size,
      sha256: updateSha256,
    },
  };
  fs.writeFileSync(path.join(outputRoot, "release.json"), JSON.stringify(release, null, 2) + "\n");
  fs.writeFileSync(
    path.join(outputRoot, "SHA256SUMS.txt"),
    [
      `${installerSha256}  downloads/${installerName}`,
      `${portableSha256}  downloads/${portableName}`,
      `${updateSha256}  update/${updateName}`,
      "",
    ].join("\n"),
  );

  return { version, baseUrl, outputRoot, release, latest };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args["base-url"]) {
    throw new Error("用法：node deploy/pi-desktop-site/prepare-release.js --base-url=http://server [--notes=更新说明]");
  }
  const result = await prepareRelease({
    baseUrl: args["base-url"],
    version: args.version,
    notes: args.notes,
    sourceRoot: args["source-root"],
    outputRoot: args["output-root"],
  });
  process.stdout.write(`已准备 Pi Desktop v${result.version} 发布目录：${result.outputRoot}\n`);
  process.stdout.write(`更新清单：${result.baseUrl}/update/latest.json\n`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[prepare-release] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = { normalizeBaseUrl, parseArgs, prepareRelease, sha256File };
