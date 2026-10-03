"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { normalizeBaseUrl, prepareRelease } = require("../deploy/pi-desktop-site/prepare-release");
const { verifyManifest } = require("../src/main/update-signature");

const ROOT = path.join(__dirname, "..");
const TEST_KEYS = crypto.generateKeyPairSync("ed25519");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-site-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

test("download site exposes the release and updater routes", () => {
  const nginx = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "nginx.conf"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "site", "index.html"), "utf8");

  assert.match(nginx, /location = \/api\/v1\/release/);
  assert.match(nginx, /location = \/update\/latest\.json/);
  assert.match(nginx, /location \^~ \/downloads\//);
  assert.match(nginx, /Content-Security-Policy/);
  assert.match(nginx, /location = \/update\/latest\.json \{[\s\S]*?expires -1;/);
  assert.match(nginx, /location \/update\/ \{[\s\S]*?expires max;/);
  assert.match(nginx, /location ~ \^\/update\/\[a-z0-9-\]\+\/latest\\\.json\$/);
  assert.match(html, /<h1>PI Desktop<\/h1>/);
  assert.match(html, /data-download-kind="installer"/);
  assert.match(html, /data-download-kind="portable"/);
  assert.match(html, /data-download-kind="dmg"/);
  assert.match(html, /data-download-kind="app-zip"/);
  assert.match(html, /data-platform-tab="darwin-arm64"/);
  assert.match(html, /data-hero-download-label/);
  assert.match(html, /data-platform-label/);
  assert.match(html, /id="changelog"/);
  assert.match(html, /data-changelog/);
  assert.match(html, /src="release-notes\.js"/);
  assert.match(html, /数据库工作台/);
  assert.doesNotMatch(html, /https?:\/\/(?:unpkg|cdn|cdnjs)/i);
  // 阿里云站点挂在 /pi-desktop/ 下，页面资源与版本接口只能用相对路径
  assert.doesNotMatch(html, /(?:href|src)="\/(?!\/)/);
  const app = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "site", "app.js"), "utf8");
  assert.match(app, /fetch\("api\/v1\/release"/);
});

test("Aliyun download site serves the 1panel-compatible static root behind the Caddy prefix", () => {
  const nginx = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "nginx-download.conf"), "utf8");
  const caddy = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "caddy-download-routes.caddyfile"), "utf8");
  const compose = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "compose.download-site.yaml"), "utf8");
  const { PUBLISH_TARGETS } = require("../tools/publish-targets");
  const aliyun = PUBLISH_TARGETS.find((target) => target.id === "aliyun");
  // 缺失的版本信息必须是 404：发布脚本据此判断首次建站，不能落到页面兜底
  assert.match(nginx, /location = \/api\/v1\/release \{[\s\S]*?try_files \$uri =404;/);
  assert.match(nginx, /location ~ \^\/update\/\(\?:\[a-z0-9-\]\+\/\)\?latest\\\.json\$ \{[\s\S]*?expires -1;/);
  assert.match(nginx, /location ~ \\\.part-\\d\+\$ \{\s*return 404;/);
  assert.doesNotMatch(nginx, /\/index\.html;/);
  assert.match(caddy, /handle_path \/pi-desktop\/\* \{\s*reverse_proxy pi-desktop-download-site:80/);
  assert.match(compose, /container_name: pi-desktop-download-site/);
  assert.match(compose, /\.\/index:\/usr\/share\/nginx\/html:ro/);
  assert.equal(aliyun.baseUrl, "https://routercode.top/pi-desktop");
  assert.equal(aliyun.remoteRoot, "/opt/pi-desktop-site/index");
});

test("release preparation creates compatible immutable manifests", async (t) => {
  const root = temporaryDirectory(t);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const version = "1.5.2";
  const updateBytes = Buffer.from("fake update package");
  const portableBytes = Buffer.from("fake portable package");
  const installerBytes = Buffer.from("fake installer package");

  fs.mkdirSync(path.join(source, "update"), { recursive: true });
  fs.mkdirSync(path.join(source, "installer"), { recursive: true });
  fs.writeFileSync(path.join(source, "update", `app-${version}.zip`), updateBytes);
  fs.writeFileSync(
    path.join(source, "update", "latest.json"),
    JSON.stringify({ version, url: "old/app.zip", notes: "旧说明", publishedAt: "2026-08-05T00:00:00.000Z" }),
  );
  fs.writeFileSync(path.join(source, "pi-desktop-win32-x64.zip"), portableBytes);
  fs.writeFileSync(path.join(source, "installer", `pi-desktop-setup-${version}.exe`), installerBytes);

  const result = await prepareRelease({
    version,
    baseUrl: "http://154.217.241.240/",
    notes: "公开发布",
    sourceRoot: source,
    outputRoot: output,
    platform: "win32",
    arch: "x64",
    signingKey: TEST_KEYS.privateKey,
  });
  const latest = JSON.parse(fs.readFileSync(path.join(output, "update", "win32-x64", "latest.json"), "utf8"));
  const release = JSON.parse(fs.readFileSync(path.join(output, "release.json"), "utf8"));
  const windows = release.platforms["win32-x64"];

  assert.equal(result.baseUrl, "http://154.217.241.240");
  assert.equal(latest.version, version);
  assert.equal(latest.url, `http://154.217.241.240/update/win32-x64/app-${version}.zip`);
  assert.equal(latest.sha256, sha256(updateBytes));
  assert.equal(latest.notes, "公开发布");
  assert.equal(verifyManifest(latest, TEST_KEYS.publicKey), latest);
  assert.equal(release.product, "PI Desktop");
  assert.equal(release.schemaVersion, 2);
  assert.equal(windows.downloads.length, 2);
  assert.equal(windows.downloads[0].kind, "installer");
  assert.equal(windows.downloads[0].sha256, sha256(installerBytes));
  assert.equal(windows.downloads[1].kind, "portable");
  assert.equal(windows.downloads[1].sha256, sha256(portableBytes));
  assert.equal(windows.update.manifestUrl, "http://154.217.241.240/update/win32-x64/latest.json");
  assert.equal(fs.readFileSync(path.join(output, "downloads", `pi-desktop-setup-${version}.exe`), "utf8"), installerBytes.toString());
});

test("update-only release preparation skips full downloads", async (t) => {
  const root = temporaryDirectory(t);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const version = "1.5.3";
  const updateBytes = Buffer.from("fake update package");
  fs.mkdirSync(path.join(source, "update"), { recursive: true });
  fs.writeFileSync(path.join(source, "update", `app-${version}.zip`), updateBytes);
  fs.writeFileSync(
    path.join(source, "update", "latest.json"),
    JSON.stringify({ version, url: "old/app.zip", publishedAt: "2026-08-05T00:00:00.000Z" }),
  );
  const result = await prepareRelease({
    version,
    baseUrl: "http://154.217.241.240/",
    notes: "仅更新包",
    sourceRoot: source,
    outputRoot: output,
    platform: "win32",
    arch: "x64",
    updateOnly: true,
    signingKey: TEST_KEYS.privateKey,
  });
  const release = JSON.parse(fs.readFileSync(path.join(output, "release.json"), "utf8"));
  const windows = release.platforms["win32-x64"];
  assert.equal(result.version, version);
  assert.equal(windows.downloads.length, 0);
  assert.equal(fs.readdirSync(path.join(output, "downloads")).length, 0);
  const latest = JSON.parse(fs.readFileSync(path.join(output, "update", "win32-x64", "latest.json"), "utf8"));
  assert.equal(latest.version, version);
  assert.equal(latest.sha256, sha256(updateBytes));
});

test("release preparation creates macOS DMG and full-app update metadata", async (t) => {
  const root = temporaryDirectory(t);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const version = "1.5.2";
  const updateBytes = Buffer.from("fake mac app update");
  const zipBytes = Buffer.from("fake mac app zip");
  const dmgBytes = Buffer.from("fake dmg");
  fs.mkdirSync(path.join(source, "update"), { recursive: true });
  fs.mkdirSync(path.join(source, "installer"), { recursive: true });
  fs.writeFileSync(path.join(source, "update", `app-${version}.zip`), updateBytes);
  fs.writeFileSync(path.join(source, "update", "latest.json"), JSON.stringify({
    version, platform: "darwin", arch: "arm64", packageType: "app-bundle",
    url: "old/app.zip", publishedAt: "2026-08-05T00:00:00.000Z",
  }));
  fs.writeFileSync(path.join(source, "pi-desktop-darwin-arm64.zip"), zipBytes);
  fs.writeFileSync(path.join(source, "installer", `pi-desktop-${version}-mac-arm64.dmg`), dmgBytes);
  await prepareRelease({
    version, baseUrl: "https://download.example.com", notes: "Mac 发布",
    sourceRoot: source, outputRoot: output, platform: "darwin", arch: "arm64",
    signingKey: TEST_KEYS.privateKey,
  });
  const release = JSON.parse(fs.readFileSync(path.join(output, "release.json"), "utf8"));
  const mac = release.platforms["darwin-arm64"];
  const latest = JSON.parse(fs.readFileSync(path.join(output, "update", "darwin-arm64", "latest.json"), "utf8"));
  assert.equal(mac.downloads[0].kind, "dmg");
  assert.equal(mac.downloads[0].sha256, sha256(dmgBytes));
  assert.equal(mac.downloads[1].kind, "app-zip");
  assert.equal(latest.packageType, "app-bundle");
  assert.equal(latest.url, `https://download.example.com/update/darwin-arm64/app-${version}.zip`);
  assert.equal(latest.sha256, sha256(updateBytes));
  assert.equal(fs.existsSync(path.join(output, "update", "latest.json")), false);
});

test("release base URL accepts only HTTP services", () => {
  assert.equal(normalizeBaseUrl("https://download.example.com/pi/"), "https://download.example.com/pi");
  assert.throws(() => normalizeBaseUrl("file:///tmp/release"), /http/);
});
