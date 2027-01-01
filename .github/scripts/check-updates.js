"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { assembleDelta, INDEX } = require("../../src/main/update-delta");
const {
  buildPatch,
  depsKey,
  runtimeKey,
  isDesktopRelevantPath,
  classifyBuild,
  buildBaseIndex,
  buildBaseIndexFromDir,
  validateBaseIndex,
  buildFastPatch,
  createZipCrossPlatform,
  extractZipCrossPlatform,
  hashBuffer,
} = require("./delta");
const { generateKeyPairSync } = require("node:crypto");
const {
  nextVersion,
  runtimeRelease,
  findReleaseByTag,
  computeBackfillState,
  isPatchOnlyRelease,
  selectPrunablePatchReleases,
  mergeInstallerMetadata,
  releaseNotes,
  installerFiles,
} = require("./desktop-release");
const { stageAppCode } = require("../../tools/pack");
const { verifyFastPatchBundle } = require("../../tools/package-prune");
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

test("runtimeKey and depsKey return valid SHA-256 digests and classifyBuild routes all 4 modes", () => {
  const rKey = runtimeKey();
  const dKey = depsKey();
  assert.match(rKey, /^[a-f0-9]{64}$/);
  assert.match(dKey, /^[a-f0-9]{64}$/);

  assert.equal(isDesktopRelevantPath("android/app/build.gradle"), false);
  assert.equal(isDesktopRelevantPath("docs/guide.md"), false);
  assert.equal(isDesktopRelevantPath("README.md"), false);
  assert.equal(isDesktopRelevantPath("test/foo.test.js"), false);
  assert.equal(isDesktopRelevantPath(".onedev-buildspec.yml"), false);
  assert.equal(isDesktopRelevantPath("src/main/main.js"), true);
  assert.equal(isDesktopRelevantPath("release-notes.js"), true);

  const base = { runtimeKey: rKey, depsKey: dKey };
  assert.equal(classifyBuild({
    eventName: "push", changedFiles: ["android/README.md", "docs/x.md", "test/a.test.js"],
    baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey,
  }), "skip");
  // 手动触发不跳过
  assert.equal(classifyBuild({
    eventName: "workflow_dispatch", changedFiles: ["README.md"],
    baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey,
  }), "fast-delta");
  // 代码改动走 fast-delta
  assert.equal(classifyBuild({
    eventName: "push", changedFiles: ["src/main/main.js"],
    baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey,
  }), "fast-delta");
  // depsKey 变化或 --full 走 win-delta
  assert.equal(classifyBuild({
    baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: "f".repeat(64),
  }), "win-delta");
  assert.equal(classifyBuild({
    full: true, baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey,
  }), "win-delta");
  // 兼容旧基准（无 depsKey 字段）
  assert.equal(classifyBuild({
    baselineManifest: { runtimeKey: rKey }, currentRuntimeKey: rKey, currentDepsKey: dKey,
    depsChangedVsBaseline: false,
  }), "fast-delta");
  assert.equal(classifyBuild({
    baselineManifest: { runtimeKey: rKey }, currentRuntimeKey: rKey, currentDepsKey: dKey,
    depsChangedVsBaseline: true,
  }), "win-delta");
  // refresh / 缺基准 / runtimeKey 变化 / Electron 升级走 full-baseline
  assert.equal(classifyBuild({ refresh: true, baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey }), "full-baseline");
  assert.equal(classifyBuild({ baselineManifest: null, currentRuntimeKey: rKey, currentDepsKey: dKey }), "full-baseline");
  assert.equal(classifyBuild({ baselineManifest: base, currentRuntimeKey: "0".repeat(64), currentDepsKey: dKey }), "full-baseline");
  assert.equal(classifyBuild({
    baselineManifest: base, currentRuntimeKey: rKey, currentDepsKey: dKey, electronChangedVsBaseline: true,
  }), "full-baseline");
});

test("buildBaseIndex and buildFastPatch preserve runtime/node_modules, match LF/CRLF text parity, and round-trip via assembleDelta", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fast-patch-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 模拟 Windows 基准包（文本文件为 CRLF，含 runtime、node_modules、二进制文件与待删文件）
  const baseDir = path.join(root, "base");
  fs.mkdirSync(path.join(baseDir, "src", "main"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "assets", "terminal-specs"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "runtime", "node"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "node_modules", "pkg"), { recursive: true });

  const crlfText = "line1\r\nline2\r\n";
  const binaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  const baseBundle = { schema: 1, version: "1.5.38", platform: "win32", arch: "x64" };
  fs.writeFileSync(path.join(baseDir, "package.json"), JSON.stringify({ name: "pi-desktop", version: "1.5.38" }));
  fs.writeFileSync(path.join(baseDir, "update.json"), JSON.stringify({ manifestUrl: GITHUB_LATEST, platform: "win32-x64" }));
  fs.writeFileSync(path.join(baseDir, "runtime", "bundle.json"), JSON.stringify(baseBundle));
  fs.writeFileSync(path.join(baseDir, "runtime", "node", "node.exe"), "portable-node-binary");
  fs.writeFileSync(path.join(baseDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\r\n");
  fs.writeFileSync(path.join(baseDir, "assets", "terminal-specs", "git.mjs"), crlfText);
  fs.writeFileSync(path.join(baseDir, "assets", "icon.png"), binaryPng);
  fs.writeFileSync(path.join(baseDir, "src", "main", "unchanged.js"), crlfText);
  fs.writeFileSync(path.join(baseDir, "src", "main", "changed.js"), "old\r\n");
  fs.writeFileSync(path.join(baseDir, "src", "main", "deleted.js"), "gone\r\n");

  const baseZip = path.join(root, "app-1.5.38.zip");
  createZipCrossPlatform(baseDir, baseZip);
  const baseMeta = {
    version: "1.5.38",
    assetId: 969111050,
    size: fs.statSync(baseZip).size,
    sha256: hashBuffer(fs.readFileSync(baseZip)),
  };
  const baseIndex = buildBaseIndex(baseZip, baseMeta);
  assert.equal(validateBaseIndex(baseIndex, baseMeta), true);
  assert.equal(validateBaseIndex(baseIndex, { ...baseMeta, sha256: "0".repeat(64) }), false);
  assert.deepEqual(baseIndex.bundleJson, baseBundle);

  // 模拟在 Linux（LF 行尾）上暂存代码：不含 runtime/node 与 node_modules，deleted.js 已删
  const stageDir = path.join(root, "stage");
  fs.mkdirSync(path.join(stageDir, "src", "main"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "assets", "terminal-specs"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify({ name: "pi-desktop", version: "1.5.48" }));
  fs.writeFileSync(path.join(stageDir, "update.json"), JSON.stringify({ manifestUrl: GITHUB_LATEST, platform: "win32-x64" }));
  fs.writeFileSync(path.join(stageDir, "runtime", "bundle.json"), JSON.stringify({ ...baseBundle, version: "1.5.48" }));
  // LF 版本，应与 Windows 基准的 CRLF 哈希等价命中复用！
  fs.writeFileSync(path.join(stageDir, "assets", "terminal-specs", "git.mjs"), "line1\nline2\n");
  fs.writeFileSync(path.join(stageDir, "src", "main", "unchanged.js"), "line1\nline2\n");
  // 二进制相同则复用，不同则绝不走 EOL 转换
  fs.writeFileSync(path.join(stageDir, "assets", "icon.png"), binaryPng);
  fs.writeFileSync(path.join(stageDir, "src", "main", "changed.js"), "new-feature\n");
  fs.writeFileSync(path.join(stageDir, "src", "main", "added.js"), "brand-new\n");

  const patchDir = path.join(root, "patch");
  const patchZip = path.join(root, "patch-1.5.48.zip");
  const stats = buildFastPatch({ appDir: stageDir, baseIndex, target: patchDir, zipPath: patchZip });
  // 变更文件仅含：package.json、update.json、runtime/bundle.json、changed.js、added.js（共 5 个）
  assert.equal(stats.changed, 5);
  assert.equal(fs.existsSync(path.join(patchDir, "assets", "terminal-specs", "git.mjs")), false);
  assert.equal(fs.existsSync(path.join(patchDir, "src", "main", "unchanged.js")), false);
  assert.equal(fs.existsSync(path.join(patchDir, "assets", "icon.png")), false);
  assert.equal(fs.existsSync(path.join(patchDir, "package.json")), true);
  assert.equal(fs.existsSync(path.join(patchDir, "update.json")), true);
  assert.equal(fs.existsSync(path.join(patchDir, "runtime", "bundle.json")), true);

  // 客户端解压并组装增量包：0 次回退下载、完整还原 runtime/node_modules、删除 deleted.js
  const extracted = path.join(root, "extracted");
  extractZipCrossPlatform(patchZip, extracted);
  let fallbackDownloads = 0;
  await assembleDelta(extracted, baseDir, async () => { fallbackDownloads++; return baseDir; });
  assert.equal(fallbackDownloads, 0);
  assert.equal(fs.existsSync(path.join(extracted, INDEX)), false);
  assert.equal(fs.existsSync(path.join(extracted, "src", "main", "deleted.js")), false);
  assert.equal(fs.readFileSync(path.join(extracted, "runtime", "node", "node.exe"), "utf8"), "portable-node-binary");
  assert.equal(fs.readFileSync(path.join(extracted, "node_modules", "pkg", "index.js"), "utf8"), "module.exports = 1;\r\n");
  assert.equal(fs.readFileSync(path.join(extracted, "assets", "terminal-specs", "git.mjs"), "utf8"), crlfText);
  assert.equal(fs.readFileSync(path.join(extracted, "src", "main", "changed.js"), "utf8"), "new-feature\n");
  assert.equal(fs.readFileSync(path.join(extracted, "src", "main", "added.js"), "utf8"), "brand-new\n");
  assert.equal(JSON.parse(fs.readFileSync(path.join(extracted, "runtime", "bundle.json"), "utf8")).version, "1.5.48");

  // 索引优化版 buildPatch 与非索引版结果一致
  const indexedPatch = path.join(root, "indexed-patch");
  const fullIndex = buildBaseIndexFromDir(baseDir, baseMeta);
  buildPatch(extracted, baseDir, indexedPatch, { baseIndex: fullIndex });
  assert.equal(fs.existsSync(path.join(indexedPatch, "runtime", "node", "node.exe")), false);
  assert.equal(fs.existsSync(path.join(indexedPatch, "src", "main", "changed.js")), true);
});

test("stageAppCode + verifyFastPatchBundle stages production app code cleanly without runtime or electron", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stage-app-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = path.join(root, "app");
  const baseBundle = { schema: 1, version: "1.5.38", platform: "win32", arch: "x64" };
  stageAppCode(staged, {
    version: "9.9.9",
    platformKey: "win32-x64",
    manifestUrl: GITHUB_LATEST,
    baseBundleJson: baseBundle,
  });
  assert.equal(verifyFastPatchBundle(staged, {
    expectedVersion: "9.9.9",
    expectedPlatform: "win32-x64",
    expectedManifestUrl: GITHUB_LATEST,
  }), true);
  assert.equal(fs.existsSync(path.join(staged, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(staged, "runtime", "node")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(staged, "package.json"), "utf8")).version, "9.9.9");
  assert.equal(JSON.parse(fs.readFileSync(path.join(staged, "runtime", "bundle.json"), "utf8")).version, "9.9.9");
  assert.equal(JSON.parse(fs.readFileSync(path.join(staged, "update.json"), "utf8")).platform, "win32-x64");
});

test("delta-only 2-asset GitHub release works with existing Windows clients, skips Mac, and supports installer backfill re-signing", async () => {
  const patchSha = "cd".repeat(32);
  const deltaOnly = signManifest({
    version: "1.5.50",
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    notes: "快速增量更新测试",
    url: "patch-1.5.50.zip",
    size: 123456,
    sha256: patchSha,
    delta: {
      url: "patch-1.5.50.zip",
      size: 123456,
      sha256: patchSha,
      base: { version: "1.5.38", assetId: 969111050, size: 129796644, sha256: "ef".repeat(32) },
    },
  }, privateKey);

  // Batch 1（仅 latest.json + patch-1.5.50.zip）：无 EXE/app.zip/DMG
  assert.deepEqual(installerFiles(deltaOnly), []);
  assert.doesNotMatch(releaseNotes(deltaOnly), /setup-win-x64\.exe|\.dmg/);
  assert.match(releaseNotes(deltaOnly), /快速增量更新/);

  const macDmg = { url: "pi-desktop-mac-arm64.dmg", size: 700, sha256: "aa".repeat(32) };
  const macDmgX64 = { url: "pi-desktop-mac-x64.dmg", size: 680, sha256: "bb".repeat(32) };
  const prevFull = signManifest({
    ...manifest,
    version: "1.5.49",
    url: "app-1.5.49.zip",
    installer: { url: "pi-desktop-setup-win-x64.exe", size: 999, sha256: "ab".repeat(32) },
    macos: { arm64: macDmg, x64: macDmgX64 },
  }, privateKey);

  const manifests = { 101: deltaOnly, 100: prevFull };
  const asset = (id, name, size) => ({ id, name, size, state: "uploaded" });
  const releases = [
    { tag_name: "v1.5.50", assets: [asset(101, "latest.json", 700), asset(201, "patch-1.5.50.zip", 123456)] },
    { tag_name: "v1.5.49", assets: [asset(100, "latest.json", 700), asset(200, "app-1.5.49.zip", 420), asset(202, macDmg.url, 700)] },
  ];
  const fetchFn = async (url) => Response.json(url.includes("?") ? releases : manifests[url.split("/").pop()]);

  // 既有 Windows 客户端立刻命中 v1.5.50 增量包
  const winStatus = await githubCandidate({ platform: "win32", arch: "x64", publicKey, credential: () => null, fetchFn });
  assert.equal(winStatus.manifest.version, "1.5.50");
  assert.equal(winStatus.manifest.packageType, "app-delta");
  assert.equal(winStatus.packageUrl, GITHUB_LATEST.replace(/latest$/, "assets/201"));
  assert.equal(winStatus.base.url, GITHUB_LATEST.replace(/latest$/, "assets/969111050"));

  // 既有 Mac 客户端自动跳过 v1.5.50，停留在含 DMG 的 v1.5.49
  const macStatus = await githubCandidate({ platform: "darwin", arch: "arm64", publicKey, credential: () => null, fetchFn });
  assert.equal(macStatus.manifest.version, "1.5.49");

  // Batch 2 回填 EXE + 双 Mac DMG 并重签（模拟 gh release upload --clobber 产生新的 latest.json asset id）
  const winExe = { url: "pi-desktop-setup-win-x64.exe", size: 888, sha256: "11".repeat(32) };
  const backfilled = signManifest(mergeInstallerMetadata(deltaOnly, { win: winExe, macArm64: macDmg, macX64: macDmgX64 }), privateKey);
  assert.equal(verifyManifest(backfilled, publicKey).installer.size, 888);
  assert.deepEqual(installerFiles(backfilled), [winExe, macDmg, macDmgX64]);
  manifests[102] = backfilled;
  releases[0].assets[0] = asset(102, "latest.json", 900);
  releases[0].assets.push(asset(203, winExe.url, 888), asset(204, macDmg.url, 700), asset(205, macDmgX64.url, 680));
  const macUpdated = await githubCandidate({ platform: "darwin", arch: "arm64", publicKey, credential: () => null, fetchFn });
  assert.equal(macUpdated.manifest.version, "1.5.50");
  assert.equal(macUpdated.packageUrl, GITHUB_LATEST.replace(/latest$/, "assets/204"));
});

test("selectPrunablePatchReleases prunes only superseded patch-only releases and protects baseline, latest, and installers", () => {
  const mk = (ver, assets, extra = {}) => ({
    id: Number(ver.split(".").pop()),
    tag_name: "v" + ver,
    draft: false,
    prerelease: false,
    assets: assets.map((name) => ({ name })),
    ...extra,
  });
  const releases = [
    mk("1.5.55", ["latest.json", "patch-1.5.55.zip"]),
    mk("1.5.54", ["latest.json", "patch-1.5.54.zip"]),
    mk("1.5.53", ["latest.json", "patch-1.5.53.zip", "pi-desktop-mac-arm64.dmg.pending"]), // 正在回填，不可删
    mk("1.5.52", ["latest.json", "patch-1.5.52.zip"]),
    mk("1.5.51", ["latest.json", "patch-1.5.51.zip"]),
    mk("1.5.50", ["latest.json", "patch-1.5.50.zip", "pi-desktop-setup-win-x64.exe"]), // 含安装器，不可删
    mk("1.5.49", ["latest.json", "patch-1.5.49.zip"]), // 应被清理
    mk("1.5.48", ["latest.json", "patch-1.5.48.zip"]), // 应被清理
    mk("1.5.47", ["latest.json", "patch-1.5.47.zip"]), // 若为 latestTag 则保护
    mk("1.5.38", ["latest.json", "app-1.5.38.zip", "pi-desktop-setup-win-x64.exe"]), // 基准，绝不可删
    mk("1.5.37", ["latest.json", "patch-1.5.37.zip"], { draft: true }), // 草稿跳过
  ];
  assert.equal(isPatchOnlyRelease(releases[0]), true);
  assert.equal(isPatchOnlyRelease(releases[2]), false);
  assert.equal(isPatchOnlyRelease(releases[5]), false);
  assert.equal(isPatchOnlyRelease(releases[9]), false);

  const prunable = selectPrunablePatchReleases(releases, { keep: 3, currentTag: "v1.5.55", latestTag: "v1.5.47" });
  assert.deepEqual(prunable.map((r) => r.tag_name), ["v1.5.51", "v1.5.49", "v1.5.48"]);
});

test("prepareBase populates and reuses a PI_BASE_ZIP_CACHE directory without re-downloading", t => {
  const { prepareBase } = require("./delta");
  const prevRefresh = process.env.REFRESH_RUNTIME;
  const prevCache = process.env.PI_BASE_ZIP_CACHE;
  delete process.env.REFRESH_RUNTIME;
  delete process.env.PI_BASE_ZIP_CACHE;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cache-base-test-"));
  t.after(() => {
    if (prevRefresh === undefined) delete process.env.REFRESH_RUNTIME;
    else process.env.REFRESH_RUNTIME = prevRefresh;
    if (prevCache === undefined) delete process.env.PI_BASE_ZIP_CACHE;
    else process.env.PI_BASE_ZIP_CACHE = prevCache;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const srcApp = path.join(root, "src-app");
  fs.mkdirSync(path.join(srcApp, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(srcApp, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.38", platform: "win32", arch: "x64" }));
  const remoteZip = path.join(root, "remote-app-1.5.38.zip");
  createZipCrossPlatform(srcApp, remoteZip);
  const zipSize = fs.statSync(remoteZip).size;
  const zipSha = hashBuffer(fs.readFileSync(remoteZip));

  const baseManifest = signManifest({
    version: "1.5.38", platform: "win32", arch: "x64", packageType: "app-files",
    runtimeKey: runtimeKey(), url: "app-1.5.38.zip", size: zipSize, sha256: zipSha,
  }, privateKey);
  const release = { tag_name: "v1.5.38", assets: [{ id: 42, name: "app-1.5.38.zip", size: zipSize }] };
  const cacheDir = path.join(root, ".base-cache");
  let zipDownloads = 0;
  const fakeGh = (_cmd, _sub, _tag, _pFlag, pattern, _dFlag, destDir) => {
    if (pattern === "latest.json") {
      fs.writeFileSync(path.join(destDir, "latest.json"), JSON.stringify(baseManifest));
    } else if (pattern === "app-1.5.38.zip") {
      zipDownloads++;
      fs.copyFileSync(remoteZip, path.join(destDir, "app-1.5.38.zip"));
    }
  };
  const dir1 = path.join(root, "run1");
  const dir2 = path.join(root, "run2");
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  // 显式开启 refresh 时直接短路返回全量构建，不触发下载
  assert.equal(prepareBase(dir1, release, fakeGh, { cacheZip: cacheDir, publicKey, refresh: true }).refresh, true);
  assert.equal(zipDownloads, 0);
  const plan1 = prepareBase(dir1, release, fakeGh, { cacheZip: cacheDir, publicKey, refresh: false });
  assert.equal(plan1.refresh, false);
  assert.equal(zipDownloads, 1);
  assert.equal(fs.existsSync(path.join(cacheDir, "app-1.5.38.zip")), true);
  // 第二次在全新 releaseDir 命中 .base-cache，不重复下载 124MB 基准包
  const plan2 = prepareBase(dir2, release, fakeGh, { cacheZip: cacheDir, publicKey, refresh: false });
  assert.equal(plan2.refresh, false);
  assert.equal(zipDownloads, 1);
  assert.equal(fs.existsSync(path.join(dir2, "base", "runtime", "bundle.json")), true);
});

test("findReleaseByTag locates draft releases and computeBackfillState checks both assets and signed manifest", () => {
  const releases = [
    { id: 1, tag_name: "v1.5.60", draft: true, assets: [{ name: "pi-desktop-setup-win-x64.exe", size: 100 }] },
    { id: 2, tag_name: "v1.5.59", draft: false, assets: [{ name: "pi-desktop-setup-win-x64.exe", size: 100 }] },
  ];
  assert.equal(findReleaseByTag(releases, "v1.5.60", { preferDraft: true })?.id, 1);
  assert.equal(findReleaseByTag(releases, "v1.5.99", { preferDraft: true }), null);

  // EXE 已上传但上次 publish-installers 失败、latest.json 尚无 installer 字段时，仍必须标记 needWin=true
  const partialRelease = {
    tag_name: "v1.5.59",
    assets: [
      { name: "latest.json" },
      { name: "patch-1.5.59.zip" },
      { name: "pi-desktop-setup-win-x64.exe" },
    ],
  };
  const unsignedWinManifest = { version: "1.5.59" };
  assert.deepEqual(computeBackfillState(partialRelease, unsignedWinManifest), {
    needWin: true,
    needMac: true,
    needed: true,
  });

  // EXE 与 latest.json.installer 均存在，仅缺 Mac
  const winCompleteManifest = { version: "1.5.59", installer: { url: "pi-desktop-setup-win-x64.exe" } };
  assert.deepEqual(computeBackfillState(partialRelease, winCompleteManifest), {
    needWin: false,
    needMac: true,
    needed: true,
  });

  // 全部资产与签名清单均齐备
  const fullRelease = {
    tag_name: "v1.5.59",
    assets: [
      ...partialRelease.assets,
      { name: "pi-desktop-mac-arm64.dmg" },
      { name: "pi-desktop-mac-x64.dmg" },
    ],
  };
  const fullManifest = {
    ...winCompleteManifest,
    macos: {
      arm64: { url: "pi-desktop-mac-arm64.dmg" },
      x64: { url: "pi-desktop-mac-x64.dmg" },
    },
  };
  assert.deepEqual(computeBackfillState(fullRelease, fullManifest), {
    needWin: false,
    needMac: false,
    needed: false,
  });
});

test("partial Mac backfill publishes available Windows + arm64 installers without dead x64 links and allows later x64 merge", async () => {
  const winExe = { url: "pi-desktop-setup-win-x64.exe", size: 888, sha256: "11".repeat(32) };
  const macArm64 = { url: "pi-desktop-mac-arm64.dmg", size: 700, sha256: "aa".repeat(32) };
  const macX64 = { url: "pi-desktop-mac-x64.dmg", size: 680, sha256: "bb".repeat(32) };
  const deltaOnly = signManifest({
    version: "1.5.51",
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    notes: "单架构回填测试",
    url: "patch-1.5.51.zip",
    size: 123456,
    sha256: "cd".repeat(32),
    delta: {
      url: "patch-1.5.51.zip",
      size: 123456,
      sha256: "cd".repeat(32),
      base: { version: "1.5.49", assetId: 981840044, size: 129796644, sha256: "ef".repeat(32) },
    },
  }, privateKey);

  // Strict default still requires both Mac architectures.
  assert.throws(() => mergeInstallerMetadata(deltaOnly, { win: winExe, macArm64 }), /Both macOS/);

  // Partial backfill merges Windows EXE + arm64 DMG cleanly without emitting a broken x64 link.
  const partialMerged = mergeInstallerMetadata(deltaOnly, { win: winExe, macArm64, allowPartialMac: true });
  const partialSigned = signManifest(partialMerged, privateKey);
  assert.deepEqual(installerFiles(partialSigned, { allowPartialMac: true }), [winExe, macArm64]);
  const partialNotes = releaseNotes(partialSigned);
  assert.match(partialNotes, /pi-desktop-setup-win-x64\.exe/);
  assert.match(partialNotes, /pi-desktop-mac-arm64\.dmg/);
  assert.doesNotMatch(partialNotes, /pi-desktop-mac-x64\.dmg/);
  assert.match(partialNotes, /另一 Mac 架构安装包待补充/);

  // darwin-arm64 sees v1.5.51 immediately while darwin-x64 safely falls back to v1.5.49.
  const prevFull = signManifest({
    ...manifest,
    version: "1.5.49",
    url: "app-1.5.49.zip",
    installer: winExe,
    macos: { arm64: macArm64, x64: macX64 },
  }, privateKey);
  const manifests = { 201: partialSigned, 100: prevFull };
  const asset = (id, name, size) => ({ id, name, size, state: "uploaded" });
  const releases = [
    { tag_name: "v1.5.51", assets: [asset(201, "latest.json", 800), asset(202, "patch-1.5.51.zip", 123456), asset(203, winExe.url, 888), asset(204, macArm64.url, 700)] },
    { tag_name: "v1.5.49", assets: [asset(100, "latest.json", 800), asset(101, "app-1.5.49.zip", 420), asset(102, macArm64.url, 700), asset(103, macX64.url, 680)] },
  ];
  const fetchFn = async (url) => Response.json(url.includes("?") ? releases : manifests[url.split("/").pop()]);
  assert.equal((await githubCandidate({ platform: "darwin", arch: "arm64", publicKey, credential: () => null, fetchFn })).manifest.version, "1.5.51");
  assert.equal((await githubCandidate({ platform: "darwin", arch: "x64", publicKey, credential: () => null, fetchFn })).manifest.version, "1.5.49");

  // Follow-up x64-only backfill completes the dual-arch manifest and clears the partial notice.
  const completed = signManifest(mergeInstallerMetadata(partialSigned, { macX64, allowPartialMac: true }), privateKey);
  assert.deepEqual(installerFiles(completed), [winExe, macArm64, macX64]);
  const completedNotes = releaseNotes(completed);
  assert.match(completedNotes, /pi-desktop-mac-arm64\.dmg/);
  assert.match(completedNotes, /pi-desktop-mac-x64\.dmg/);
  assert.doesNotMatch(completedNotes, /待补充/);
});
