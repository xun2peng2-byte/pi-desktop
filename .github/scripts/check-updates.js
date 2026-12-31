"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { assembleDelta, INDEX } = require("../../src/main/update-delta");
const { buildPatch } = require("./delta");
const { generateKeyPairSync } = require("node:crypto");
const { nextVersion, runtimeRelease, releaseNotes, installerFiles } = require("./desktop-release");
const { buildInstaller } = require("../../tools/installer/build");
const { githubCandidate, GITHUB_LATEST, GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { signManifest, verifyManifest, UPDATE_PUBLIC_KEY } = require("../../src/main/update-signature");
const { applyUpdate } = require("../../src/main/updater");
const { UpdateController } = require("../../src/main/update-controller");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const manifest = signManifest({
  version: "1.5.27", platform: "win32", arch: "x64", packageType: "app-files",
  size: 420, url: "app-1.5.27.zip", sha256: "12".repeat(32),
}, privateKey);

function fixture({ data = manifest, tag = "v1.5.27", size = 420, location, code = 200, extraAssets = [] } = {}) {
  const headers = [];
  const release = {
    tag_name: tag,
    assets: [
      { id: 12, name: "latest.json", size: 700, state: "uploaded" },
      { id: 34, name: "app-1.5.27.zip", size, state: "uploaded", url: "https://invalid.example/" },
      ...extraAssets,
    ],
  };
  const options = {
    publicKey, platform: "win32", arch: "x64", credential: () => "fake-auth",
    fetchFn: async (url, opts) => {
      headers.push(opts.headers);
      if (url === GITHUB_LATEST.replace("/latest", "?per_page=30")) return Response.json([release], { status: code });
      if (url === GITHUB_LATEST.replace(/latest$/, "assets/12")) {
        if (location) return new Response(null, { status: 302, headers: { location } });
        return Response.json(data);
      }
      assert.equal(url, location);
      return Response.json(data);
    },
  };
  return { options, headers };
}

test("version is above existing releases even when package.json stays unchanged", () => {
  assert.equal(nextVersion("1.5.27", []), "1.5.27");
  assert.equal(nextVersion("1.5.27", ["v1.5.32", "v1.5.29", "android-v2.1.0"]), "1.5.33");
  assert.equal(nextVersion("1.6.0", ["v1.5.32"]), "1.6.0");
  assert.equal(nextVersion("1.5.27", ["v1.6.15", "v1.7.1"]), "1.7.2");
});

test("installer releases with cumulative patches do not replace the runtime baseline", () => {
  const release = (version, patch = false) => ({
    tag_name: "v" + version,
    assets: [{ name: "app-" + version + ".zip" }, { name: "pi-desktop-setup-win-x64.exe" },
      ...(patch ? [{ name: "patch-" + version + ".zip" }] : [])],
  });
  const baseline = release("1.5.31");
  assert.equal(runtimeRelease([release("1.5.35", true), release("1.5.9"), baseline,
    { ...release("1.5.36"), draft: true }, { ...release("2.0.0"), prerelease: true }]), baseline);
  assert.equal(runtimeRelease([release("1.5.35", true)]), undefined);
});

test("release notes point to the installer for that tag and the updater selects the signed patch", async () => {
  const installer = { url: "pi-desktop-setup-win-x64.exe", size: 999, sha256: "ab".repeat(32) };
  const delta = { url: "patch-1.5.27.zip", size: 100, sha256: "cd".repeat(32),
    base: { assetId: 9, size: 400, sha256: "ef".repeat(32) } };
  const macos = {
    arm64: { ...installer, url: "pi-desktop-mac-arm64.dmg" },
    x64: { ...installer, url: "pi-desktop-mac-x64.dmg" },
  };
  const data = signManifest({ ...manifest, installer, macos, delta, notes: "更新内容" }, privateKey);
  const notes = releaseNotes(data);
  assert.deepEqual(installerFiles(data), [installer, macos.arm64, macos.x64]);
  for (const file of installerFiles(data)) {
    assert.ok(notes.includes("https://github.com/xun2peng2-byte/pi-desktop/releases/download/v1.5.27/" + file.url));
  }
  assert.throws(() => installerFiles({ ...data, macos: { arm64: macos.arm64 } }), /mac-x64/);
  assert.throws(() => installerFiles({ ...data, macos: { ...macos, arm64: macos.x64 } }), /mac-arm64/);
  assert.throws(() => verifyManifest({ ...data, macos: { ...macos, arm64: { ...macos.arm64, size: 1 } } }, publicKey));
  assert.ok(notes.includes(data.notes));
  assert.equal(verifyManifest(data, publicKey).url, manifest.url);
  assert.throws(() => verifyManifest({ ...data, installer: { ...installer, size: 1 } }, publicKey));
  const status = await githubCandidate(fixture({ data, extraAssets: [
    { id: 45, name: installer.url, size: installer.size, state: "uploaded" },
    { id: 46, name: macos.arm64.url, size: macos.arm64.size, state: "uploaded" },
    { id: 47, name: macos.x64.url, size: macos.x64.size, state: "uploaded" },
    { id: 56, name: delta.url, size: delta.size, state: "uploaded" },
  ] }).options);
  assert.equal(status.manifest.packageType, "app-delta");
  assert.equal(status.packageUrl, GITHUB_LATEST.replace(/latest$/, "assets/56"));
  assert.equal(status.base.url, GITHUB_LATEST.replace(/latest$/, "assets/9"));
});

test("installer build rejects a mismatched version and a missing Electron executable before invoking Inno", t => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-installer-test-"));
  t.after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
  const app = path.join(releaseDir, `pi-desktop-${process.platform}-${process.arch}`, "resources", "app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ version: "1.5.35" }));
  assert.throws(() => buildInstaller("1.5.34", "pi-desktop", { releaseDir }), /版本不匹配/);
  assert.throws(() => buildInstaller("1.5.35", "pi-desktop", { releaseDir }), /pi-desktop\.exe/);
});

test("GitHub 200 and CDN 302 return only a stable asset API URL", async () => {
  for (const location of [null, "https://release-assets.githubusercontent.com/a?sig=tmp"]) {
    const { options, headers } = fixture({ location });
    const status = await githubCandidate(options);
    assert.equal(status.packageUrl, GITHUB_LATEST.replace(/latest$/, "assets/34"));
    assert.equal(headers[1].Authorization, "Bearer fake-auth");
    assert.equal(headers[1].Accept, "application/octet-stream");
    assert.equal(headers.length, location ? 3 : 2);
    if (location) assert.equal(headers[2], undefined);
    assert.doesNotMatch(JSON.stringify(status), /fake-auth|sig=tmp/);
  }
});

test("untrusted redirect receives no request", async () => {
  const { options, headers } = fixture({ location: "https://release-assets.githubusercontent.com.example.org/file" });
  await assert.rejects(githubCandidate(options), /重定向/);
  assert.equal(headers.length, 2);
});

test("rejects bad signature, tag, platform, path, size, and wrong key", async () => {
  const signed = (changes) => signManifest({ ...manifest, ...changes }, privateKey);
  for (const bad of [
    { data: { ...manifest, size: 41 } }, { tag: "v2.0.0" }, { size: 41 },
    { data: signed({ arch: "unknown" }) }, { data: signed({ url: "https://bad.example/file.zip" }) },
  ]) await assert.rejects(githubCandidate(fixture(bad).options));
  assert.notEqual(UPDATE_PUBLIC_KEY, GITHUB_PUBLIC_KEY);
  assert.throws(() => verifyManifest(manifest, GITHUB_PUBLIC_KEY));
  assert.throws(() => verifyManifest(manifest));
});

test("private repository login errors have an actionable hint", async () => {
  for (const code of [401, 403, 404]) {
    await assert.rejects(githubCandidate(fixture({ code }).options), /PI_DESKTOP_GITHUB_TOKEN/);
  }
});

test("apply refuses downgrade before touching the filesystem", async () => {
  for (const version of ["1.5.26", "1.5.27"]) {
    const result = await applyUpdate(".", {
      mode: "http", manifestVerified: true, latestVersion: version, url: "https://invalid.example/",
    }, { currentVersion: "1.5.27" });
    assert.equal(result.ok, false);
    assert.match(result.error, /更高版本/);
  }
});

test("cumulative patch rebuilds the target, ignores deleted files and fetches the base at most once", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-delta-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, "base");
  const next = path.join(root, "next");
  fs.mkdirSync(path.join(base, "sub"), { recursive: true });
  fs.writeFileSync(path.join(base, "remove"), "obsolete");
  fs.writeFileSync(path.join(base, "sub", "keep"), "runtime");
  fs.writeFileSync(path.join(base, "keep2"), "unchanged");
  fs.writeFileSync(path.join(base, "change"), "old");
  fs.cpSync(base, next, { recursive: true });
  fs.rmSync(path.join(next, "remove"));
  fs.writeFileSync(path.join(next, "change"), "new");
  fs.writeFileSync(path.join(next, "add"), "added");
  for (const repair of [false, true]) {
    const patch = path.join(root, "patch-" + repair);
    const installed = path.join(root, "installed-" + repair);
    fs.cpSync(base, installed, { recursive: true });
    if (repair) {
      fs.writeFileSync(path.join(installed, "sub", "keep"), "corrupted");
      fs.rmSync(path.join(installed, "keep2"));
    }
    buildPatch(next, base, patch);
    assert.equal(fs.existsSync(path.join(patch, "keep2")), false);
    let downloads = 0;
    const counts = [];
    await assembleDelta(patch, installed, async () => { downloads++; return base; },
      (done, total) => counts.push([done, total]));
    assert.deepEqual(counts, [[0, 2], [1, 2], [2, 2]]);
    assert.equal(downloads, repair ? 1 : 0);
    assert.equal(fs.existsSync(path.join(patch, INDEX)), false);
    assert.equal(fs.existsSync(path.join(patch, "remove")), false);
    for (const f of ["sub/keep", "keep2", "change", "add"]) {
      assert.deepEqual(fs.readFileSync(path.join(patch, f)), fs.readFileSync(path.join(next, f)));
    }
  }
});

test("download IPC reports actual bytes and stops on hash failure, including on retry", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-download-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let downloads = 0;
  t.mock.method(globalThis, "fetch", async () => {
    downloads++;
    return new Response(new ReadableStream({
      async start(controller) {
        await new Promise(resolve => setTimeout(resolve, 130));
        controller.enqueue(new Uint8Array(23));
        controller.enqueue(new Uint8Array(77));
        controller.close();
      },
    }));
  });
  const messages = [];
  const controller = new UpdateController({
    app: { getAppPath: () => root, getVersion: () => "1.0.0" },
    updater: { applyUpdate: (app, status, opts) => applyUpdate(app, status, {
      ...opts, stagingRoot: fs.mkdtempSync(path.join(root, "stage-")),
    }) },
    sendToRenderer(channel, event) {
      assert.equal(channel, "git:updateProgress");
      messages.push([event.phase, event.done, event.total]);
    },
  });
  controller.status = { mode: "http", manifestVerified: true, url: "https://example.invalid/app.zip",
    latestVersion: "1.1.0", size: 100, sha256: "b".repeat(64) };
  for (let attempt = 1; attempt <= 2; attempt++) {
    messages.length = 0;
    const [a, b] = await Promise.all([controller.apply(), controller.apply()]);
    assert.equal(downloads, attempt);
    assert.deepEqual(a, b);
    assert.match(a.error, /SHA-256/);
    assert.deepEqual(messages, [
      ["download", 0, 100], ["download", 23, 100], ["download", 100, 100], ["verify", 0, 0],
    ]);
  }
});

test("invalid reuse index never traverses outside staging or accepts a wrong baseline", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-delta-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ["../bad", "C:/bad", "bad\\file", "missing"]) {
    fs.writeFileSync(path.join(root, INDEX), JSON.stringify([[file, "a".repeat(64)]]));
    await assert.rejects(assembleDelta(root, root, async () => root), /路径无效|基准包/);
  }
});

test("两种 Mac 均按签名选择本机 DMG，公开发布不带凭据也不使用 Windows 增量", async () => {
  const macos = {
    arm64: { url: "pi-desktop-mac-arm64.dmg", size: 730, sha256: "af".repeat(32) },
    x64: { url: "pi-desktop-mac-x64.dmg", size: 715, sha256: "7a".repeat(32) },
  };
  const data = signManifest({ ...manifest, macos, delta: { url: "patch-1.5.27.zip" } }, privateKey);
  for (const [arch, item] of Object.entries(macos)) {
    const extraAssets = [{ id: 50, name: item.url, size: item.size, state: "uploaded" }];
    const { options, headers } = fixture({ data, extraAssets });
    const status = await githubCandidate({ ...options, platform: "darwin", arch, credential: () => null });
    assert.equal(status.manifest.packageType, "mac-dmg");
    assert.equal(status.manifest.arch, arch);
    assert.equal(status.manifest.sha256, item.sha256);
    assert.equal(status.manifest.size, item.size);
    assert.equal(status.manifest.url, item.url);
    assert.equal(status.base, undefined);
    assert.equal(status.packageUrl, GITHUB_LATEST.replace(/latest$/, "assets/50"));
    assert.ok(headers.every(h => !("Authorization" in h)));
  }
});

test("Windows 先发布时 Windows 立即更新，Mac 停留在上一个含 Mac 包的版本", async () => {
  const installer = { url: "pi-desktop-setup-win-x64.exe", size: 9, sha256: "ab".repeat(32) };
  const dmg = { url: "pi-desktop-mac-arm64.dmg", size: 7, sha256: "cd".repeat(32) };
  const make = (version, macos) => signManifest({ ...manifest, version, url: "app-" + version + ".zip", installer,
    ...(macos ? { macos } : {}) }, privateKey);
  const manifests = { 1: make("1.5.27", { arm64: dmg }), 2: make("1.5.28") };
  const asset = (id, name, size) => ({ id, name, size, state: "uploaded" });
  const releases = [
    { tag_name: "v1.5.28", assets: [asset(2, "latest.json", 700), asset(20, "app-1.5.28.zip", 420)] },
    { tag_name: "v1.5.27", assets: [asset(1, "latest.json", 700), asset(10, "app-1.5.27.zip", 420), asset(11, dmg.url, 7)] },
  ];
  const fetchFn = async url => Response.json(url.includes("?") ? releases : manifests[url.split("/").pop()]);
  const check = (platform, arch) => githubCandidate({ platform, arch, publicKey, credential: () => null, fetchFn });
  assert.equal((await check("win32", "x64")).manifest.version, "1.5.28");
  assert.equal((await check("darwin", "arm64")).manifest.version, "1.5.27");
  assert.deepEqual(installerFiles(manifests[2]), [installer]);
  assert.doesNotMatch(releaseNotes(manifests[2]), /\.dmg/);
});

test("Mac 拒绝缺少、被篡改、架构错误或大小不符的安装包", async () => {
  const item = { url: "pi-desktop-mac-arm64.dmg", size: 700, sha256: "cd".repeat(32) };
  const signed = change => signManifest({ ...manifest, macos: { arm64: { ...item, ...change } } }, privateKey);
  const extraAssets = [{ id: 91, name: item.url, size: item.size, state: "uploaded" }];
  const select = data => githubCandidate({ ...fixture({ data, extraAssets }).options, platform: "darwin", arch: "arm64" });
  await assert.rejects(select(manifest), /缺少/);
  await assert.rejects(select({ ...signed({}), macos: {} }), /签名无效/);
  await assert.rejects(select(signed({ size: 699 })), /大小/);
  await assert.rejects(select(signed({ sha256: "" })), /摘要/);
  await assert.rejects(select(signed({ url: "pi-desktop-mac-x64.dmg" })), /缺少/);
});

test("Windows checks a public signed release without Git or a token", async t => {
  const { options, headers } = fixture();
  const original = process.env.PI_DESKTOP_GITHUB_TOKEN;
  delete process.env.PI_DESKTOP_GITHUB_TOKEN;
  t.after(() => { if (original !== undefined) process.env.PI_DESKTOP_GITHUB_TOKEN = original; });
  const status = await githubCandidate({ ...options, credential: undefined });
  assert.equal(status.manifest.version, "1.5.27");
  assert.ok(headers.every(header => !("Authorization" in header)));
});
