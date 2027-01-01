"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const { githubCandidate, GITHUB_LATEST, resetGithubUpdateCache } = require("../src/main/github-updates");
const { signManifest } = require("../src/main/update-signature");
const { prepareInPlaceDelta, isRuntimeImpactPath, INDEX } = require("../src/main/update-delta");
const { applyUpdate, UPDATE_EXCLUDES, UPDATE_EXCLUDE_DIRS } = require("../src/main/updater");

const KEYS = crypto.generateKeyPairSync("ed25519");
const LIST_URL = GITHUB_LATEST.replace("/latest", "?per_page=30");
const ASSET_PREFIX = GITHUB_LATEST.replace(/latest$/, "assets/");

function sha256Buf(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  return sha256Buf(fs.readFileSync(file));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function zipDirWindows(srcDir, destZip) {
  const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const entries = fs.readdirSync(srcDir);
  execFileSync(sysTar, ["-a", "-cf", destZip.replace(/\\/g, "/"), "-C", srcDir.replace(/\\/g, "/"), ...entries], {
    windowsHide: true,
  });
}

function makeDeltaManifest(version, overrides = {}) {
  const patchSha = overrides.patchSha || "ab".repeat(32);
  const patchSize = overrides.patchSize || 1234;
  return signManifest({
    version,
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    url: "patch-" + version + ".zip",
    sha256: patchSha,
    size: patchSize,
    notes: "fast patch " + version,
    delta: {
      url: "patch-" + version + ".zip",
      size: patchSize,
      sha256: patchSha,
      base: {
        version: "1.5.38",
        assetId: 900,
        size: 120000,
        sha256: "cd".repeat(32),
      },
    },
    ...overrides.extra,
  }, KEYS.privateKey);
}

test("githubCandidate 使用 ETag/304 零额度复用发布列表，并按 asset.id + updated_at 缓存已验签清单", async () => {
  let currentEtag = 'W/"rev-1"';
  let manifestData = makeDeltaManifest("1.5.48");
  let manifestAsset = { id: 101, name: "latest.json", size: 800, state: "uploaded", updated_at: "2027-01-01T00:00:00Z" };
  let patchAsset = { id: 102, name: "patch-1.5.48.zip", size: 1234, state: "uploaded" };
  let currentReleases = [{ tag_name: "v1.5.48", draft: false, prerelease: false, assets: [manifestAsset, patchAsset] }];
  const calls = [];

  const fetchFn = async (url, opts) => {
    calls.push({ url, ifNoneMatch: opts?.headers?.["If-None-Match"] || null, auth: opts?.headers?.Authorization || null });
    if (url === LIST_URL) {
      if (opts?.headers?.["If-None-Match"] === currentEtag) {
        return new Response(null, { status: 304, headers: { etag: currentEtag } });
      }
      return Response.json(currentReleases, { status: 200, headers: { etag: currentEtag } });
    }
    if (url === ASSET_PREFIX + manifestAsset.id) {
      return Response.json(manifestData, { status: 200 });
    }
    throw new Error("unexpected url: " + url);
  };

  // 第 1 次检查：请求列表 (200) + 拉取 latest.json (200)
  const first = await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(first.manifest.version, "1.5.48");
  assert.equal(first.manifest.packageType, "app-delta");
  assert.equal(first.packageUrl, ASSET_PREFIX + "102");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].ifNoneMatch, null);

  // 第 2 次检查：带 If-None-Match 命中 304，且命中 latest.json 缓存（仅 1 次请求，0 次附件请求）
  const second = await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(second.manifest.version, "1.5.48");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, LIST_URL);
  assert.equal(calls[2].ifNoneMatch, 'W/"rev-1"');

  // 新发布上线：ETag 变化返回 200，且新 asset.id 穿透 manifest 缓存
  currentEtag = 'W/"rev-2"';
  manifestData = makeDeltaManifest("1.5.49");
  manifestAsset = { id: 201, name: "latest.json", size: 805, state: "uploaded", updated_at: "2027-01-01T00:01:00Z" };
  patchAsset = { id: 202, name: "patch-1.5.49.zip", size: 1234, state: "uploaded" };
  currentReleases = [{ tag_name: "v1.5.49", draft: false, prerelease: false, assets: [manifestAsset, patchAsset] }, ...currentReleases];

  const third = await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(third.manifest.version, "1.5.49");
  assert.equal(third.packageUrl, ASSET_PREFIX + "202");
  assert.equal(calls.length, 5);
  assert.equal(calls[3].ifNoneMatch, 'W/"rev-1"');
  assert.equal(calls[4].url, ASSET_PREFIX + "201");

  // 同 tag 同 asset.id 但 updated_at 变化（--clobber 重传）也会穿透缓存重新验签
  currentEtag = 'W/"rev-3"';
  manifestAsset = { ...manifestAsset, updated_at: "2027-01-01T00:02:00Z" };
  currentReleases = [{ ...currentReleases[0], assets: [manifestAsset, patchAsset] }];
  await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(calls.length, 7);
  assert.equal(calls[6].url, ASSET_PREFIX + "201");

  resetGithubUpdateCache(fetchFn);
});

test("githubCandidate 403 限流保留 ETag、401 清除缓存，并隔离不同凭据状态", async () => {
  let mode = "ok";
  const seen = [];
  const manifestData = makeDeltaManifest("1.5.50");
  const releases = [{
    tag_name: "v1.5.50",
    draft: false,
    prerelease: false,
    assets: [
      { id: 301, name: "latest.json", size: 700, state: "uploaded", updated_at: "2027-01-01T00:00:00Z" },
      { id: 302, name: "patch-1.5.50.zip", size: 1234, state: "uploaded" },
    ],
  }];
  const fetchFn = async (url, opts) => {
    seen.push({ url, etag: opts?.headers?.["If-None-Match"] || null, auth: opts?.headers?.Authorization || null });
    if (url === LIST_URL) {
      if (mode === "ratelimit") return new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      if (mode === "denied") return new Response(null, { status: 401 });
      if (opts?.headers?.["If-None-Match"] === 'W/"k1"') return new Response(null, { status: 304 });
      return Response.json(releases, { status: 200, headers: { etag: 'W/"k1"' } });
    }
    return Response.json(manifestData, { status: 200 });
  };

  await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-A" });
  assert.equal(seen[0].etag, null);

  // 403 限流后保留 ETag，恢复后仍携带 If-None-Match
  mode = "ratelimit";
  await assert.rejects(
    () => githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-A" }),
    /检查次数已用完/
  );
  mode = "ok";
  await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-A" });
  assert.equal(seen[seen.length - 1].etag, 'W/"k1"');

  // 切换 token 不携带旧 token 的 ETag
  await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-B" });
  assert.equal(seen[seen.length - 2].etag, null);
  assert.equal(seen[seen.length - 2].auth, "Bearer tok-B");

  // 401 拒绝访问后清除缓存，下次请求不带旧 ETag
  mode = "denied";
  await assert.rejects(
    () => githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-B" }),
    /拒绝访问/
  );
  mode = "ok";
  await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => "tok-B" });
  assert.equal(seen[seen.length - 2].etag, null);

  // 无缓存时收到意外 304 会自动无条件重试拉取 200
  let surpriseCalls = 0;
  const surpriseFetch = async (url) => {
    if (url === LIST_URL && ++surpriseCalls === 1) return new Response(null, { status: 304 });
    if (url === LIST_URL) return Response.json(releases, { status: 200, headers: { etag: 'W/"retry"' } });
    return Response.json(manifestData, { status: 200 });
  };
  const recovered = await githubCandidate({ fetchFn: surpriseFetch, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(recovered.manifest.version, "1.5.50");
  assert.equal(surpriseCalls, 2);
});

test("双附件 fast-delta 发布（仅 latest.json + patch-*.zip）Windows 直接更新、Mac 自动回退上一含 DMG 版本", async () => {
  const fastManifest = makeDeltaManifest("1.5.52");
  const fullMacDmg = { url: "pi-desktop-mac-arm64.dmg", size: 9000, sha256: "ef".repeat(32) };
  const fullManifest = signManifest({
    version: "1.5.51",
    platform: "win32",
    arch: "x64",
    packageType: "app-files",
    url: "app-1.5.51.zip",
    sha256: "11".repeat(32),
    size: 50000,
    macos: { arm64: fullMacDmg },
  }, KEYS.privateKey);
  const releases = [
    {
      tag_name: "v1.5.52",
      draft: false,
      prerelease: false,
      assets: [
        { id: 520, name: "latest.json", size: 700, state: "uploaded" },
        { id: 521, name: "patch-1.5.52.zip", size: 1234, state: "uploaded" },
      ],
    },
    {
      tag_name: "v1.5.51",
      draft: false,
      prerelease: false,
      assets: [
        { id: 510, name: "latest.json", size: 700, state: "uploaded" },
        { id: 511, name: "app-1.5.51.zip", size: 50000, state: "uploaded" },
        { id: 512, name: fullMacDmg.url, size: fullMacDmg.size, state: "uploaded" },
      ],
    },
  ];
  const manifests = { 520: fastManifest, 510: fullManifest };
  const fetchFn = async (url) => {
    if (url === LIST_URL) return Response.json(releases, { status: 200, headers: { etag: 'W/"dual"' } });
    return Response.json(manifests[url.split("/").pop()], { status: 200 });
  };

  const win = await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "win32", arch: "x64", credential: () => null });
  assert.equal(win.manifest.version, "1.5.52");
  assert.equal(win.manifest.packageType, "app-delta");
  assert.equal(win.packageUrl, ASSET_PREFIX + "521");

  const mac = await githubCandidate({ fetchFn, publicKey: KEYS.publicKey, platform: "darwin", arch: "arm64", credential: () => null });
  assert.equal(mac.manifest.version, "1.5.51");
  assert.equal(mac.manifest.packageType, "mac-dmg");
  assert.equal(mac.packageUrl, ASSET_PREFIX + "512");
});

test("prepareInPlaceDelta 原地校验未变更文件（不复制到暂存区）、识别删除项与 runtimeChanged、保护顶层 vendor", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inplace-delta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, "installed");
  const stage = path.join(root, "stage");

  writeFile(path.join(installed, "package.json"), JSON.stringify({ version: "1.5.38" }));
  writeFile(path.join(installed, "src", "main.js"), "old main");
  writeFile(path.join(installed, "src", "keep.js"), "unchanged main");
  writeFile(path.join(installed, "src", "removed.js"), "obsolete");
  writeFile(path.join(installed, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.38", platform: "win32", arch: "x64" }));
  writeFile(path.join(installed, "runtime", "node", "node.exe"), "node-bin");
  writeFile(path.join(installed, "runtime", "pi", "vendor", "old-dep.js"), "obsolete nested vendor");
  writeFile(path.join(installed, "vendor", "legacy.txt"), "top-level vendor");
  writeFile(path.join(installed, "assets", "electron-v43.2.0-win32-x64.zip"), "dev zip");

  writeFile(path.join(stage, "package.json"), JSON.stringify({ version: "1.5.39" }));
  writeFile(path.join(stage, "src", "main.js"), "new main");
  writeFile(path.join(stage, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.39", platform: "win32", arch: "x64" }));
  const reuse = [
    ["src/keep.js", sha256File(path.join(installed, "src", "keep.js"))],
    ["runtime/node/node.exe", sha256File(path.join(installed, "runtime", "node", "node.exe"))],
  ];
  writeFile(path.join(stage, INDEX), JSON.stringify(reuse));

  let baseCalls = 0;
  const progress = [];
  const plan = await prepareInPlaceDelta(stage, installed, async () => { baseCalls++; return installed; }, {
    excludes: UPDATE_EXCLUDES,
    excludeDirs: UPDATE_EXCLUDE_DIRS,
    onProgress: (done, total) => progress.push([done, total]),
  });

  assert.equal(baseCalls, 0);
  assert.equal(plan.usedBase, false);
  assert.equal(plan.reused, 2);
  assert.equal(plan.repaired, 0);
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]]);
  // 未变更文件未复制到 stage 目录
  assert.equal(fs.existsSync(path.join(stage, "src", "keep.js")), false);
  assert.equal(fs.existsSync(path.join(stage, "runtime", "node", "node.exe")), false);
  assert.equal(fs.existsSync(path.join(stage, INDEX)), false);
  assert.deepEqual(plan.applyFiles, ["package.json", "runtime/bundle.json", "src/main.js"]);
  // 顶层 vendor 与 electron-*.zip 不进入 deleteFiles；嵌套 runtime/pi/vendor/old-dep.js 会进入 deleteFiles 并标记 runtimeChanged
  assert.deepEqual(plan.deleteFiles, ["runtime/pi/vendor/old-dep.js", "src/removed.js"]);
  assert.equal(plan.runtimeChanged, true);

  assert.equal(isRuntimeImpactPath("runtime/bundle.json"), false);
  assert.equal(isRuntimeImpactPath("src/main/updater.js"), false);
  assert.equal(isRuntimeImpactPath("runtime/pi/index.js"), true);
  assert.equal(isRuntimeImpactPath("node_modules/ssh2/index.js"), true);
  assert.equal(isRuntimeImpactPath("tools/pi-runtime-worker.js"), true);
});

test("prepareInPlaceDelta 仅改动业务代码时 runtimeChanged 为 false，文件损坏时只拉一次基准包并只提取修复项", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inplace-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, "base");
  const installed = path.join(root, "installed");
  const stage = path.join(root, "stage");

  writeFile(path.join(base, "src", "keep.js"), "good keep");
  writeFile(path.join(base, "runtime", "pi", "cli.js"), "good pi");
  fs.cpSync(base, installed, { recursive: true });
  writeFile(path.join(installed, "runtime", "pi", "cli.js"), "corrupted pi");

  writeFile(path.join(stage, "package.json"), JSON.stringify({ version: "1.5.40" }));
  writeFile(path.join(stage, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.40", platform: "win32", arch: "x64" }));
  writeFile(path.join(stage, INDEX), JSON.stringify([
    ["src/keep.js", sha256File(path.join(base, "src", "keep.js"))],
    ["runtime/pi/cli.js", sha256File(path.join(base, "runtime", "pi", "cli.js"))],
  ]));

  let baseCalls = 0;
  const plan = await prepareInPlaceDelta(stage, installed, async () => { baseCalls++; return base; });

  assert.equal(baseCalls, 1);
  assert.equal(plan.usedBase, true);
  assert.equal(plan.reused, 1);
  assert.equal(plan.repaired, 1);
  assert.equal(plan.runtimeChanged, true);
  assert.deepEqual(plan.applyFiles, ["package.json", "runtime/bundle.json", "runtime/pi/cli.js"]);
  assert.equal(fs.existsSync(path.join(stage, "src", "keep.js")), false);
  assert.equal(fs.readFileSync(path.join(stage, "runtime", "pi", "cli.js"), "utf8"), "good pi");
});

test("prepareInPlaceDelta 拒绝路径穿越、非法摘要与重复路径", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inplace-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, "installed");
  fs.mkdirSync(installed);
  for (const entries of [
    [["../escape.js", "a".repeat(64)]],
    [["C:/abs.js", "a".repeat(64)]],
    [["bad\\sep.js", "a".repeat(64)]],
    [["src/a.js", "A".repeat(64)]],
    [["src/a.js", "a".repeat(64)], ["src/a.js", "a".repeat(64)]],
  ]) {
    const stage = fs.mkdtempSync(path.join(root, "stage-"));
    writeFile(path.join(stage, INDEX), JSON.stringify(entries));
    await assert.rejects(() => prepareInPlaceDelta(stage, installed, async () => installed), /无效|重复/);
  }
});

test("端到端 applyUpdate：纯代码增量跳过 verify-bundle，文件损坏回退下载并持久化 update-cache", { skip: process.platform !== "win32" }, async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-e2e-delta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const appDir = path.join(root, "app");
  const cacheDir = path.join(root, "update-cache");
  const baseTree = path.join(root, "base-tree");
  const nodeRel = `runtime/node/win-${process.arch}/node-v24.11.0-win-${process.arch}/node.exe`;

  // 构建基准版本树（v1.5.38）
  writeFile(path.join(baseTree, "package.json"), JSON.stringify({ version: "1.5.38" }));
  writeFile(path.join(baseTree, "update.json"), JSON.stringify({ manifestUrl: GITHUB_LATEST, platform: `win32-${process.arch}` }));
  writeFile(path.join(baseTree, "src", "app.js"), "v38");
  writeFile(path.join(baseTree, "src", "stale.js"), "delete in v39");
  writeFile(path.join(baseTree, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.38", platform: "win32", arch: process.arch }));
  writeFile(path.join(baseTree, "runtime", "node", "version.txt"), "v24.11.0\n");
  writeFile(path.join(baseTree, "runtime", "pi", "cli.js"), "pi-ok");
  // 若被调用则输出标记并正常退出；第一轮纯代码更新不应触发它！
  writeFile(path.join(baseTree, "tools", "pi-runtime-worker.js"), "require('fs').appendFileSync(require('path').join(__dirname,'../verify.log'),'ran\\n');");
  fs.mkdirSync(path.dirname(path.join(baseTree, nodeRel)), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(baseTree, nodeRel));

  const baseZip = path.join(root, "app-1.5.38.zip");
  zipDirWindows(baseTree, baseZip);
  const baseBuf = fs.readFileSync(baseZip);
  const baseSha = sha256Buf(baseBuf);

  // 安装初始版本
  fs.cpSync(baseTree, appDir, { recursive: true });
  writeFile(path.join(appDir, "vendor", "legacy.txt"), "keep-me");

  // 构造纯代码补丁 v1.5.39（删除 src/stale.js，修改 src/app.js，更新 package.json 与 runtime/bundle.json）
  const patch39Dir = path.join(root, "patch39");
  writeFile(path.join(patch39Dir, "package.json"), JSON.stringify({ version: "1.5.39" }));
  writeFile(path.join(patch39Dir, "src", "app.js"), "v39");
  writeFile(path.join(patch39Dir, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.39", platform: "win32", arch: process.arch }));
  const reuseFiles = [
    "update.json",
    "runtime/node/version.txt",
    nodeRel,
    "runtime/pi/cli.js",
    "tools/pi-runtime-worker.js",
  ].map((rel) => [rel, sha256File(path.join(baseTree, rel))]);
  writeFile(path.join(patch39Dir, INDEX), JSON.stringify(reuseFiles));
  const patch39Zip = path.join(root, "patch-1.5.39.zip");
  zipDirWindows(patch39Dir, patch39Zip);
  const patch39Buf = fs.readFileSync(patch39Zip);

  let patch40Buf;
  let patch41Buf;
  const downloads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    downloads.push(url);
    if (url === ASSET_PREFIX + "701") return new Response(patch39Buf, { status: 200, headers: { "content-length": String(patch39Buf.length) } });
    if (url === ASSET_PREFIX + "702") return new Response(patch40Buf, { status: 200, headers: { "content-length": String(patch40Buf.length) } });
    if (url === ASSET_PREFIX + "703") return new Response(patch41Buf, { status: 200, headers: { "content-length": String(patch41Buf.length) } });
    if (url === ASSET_PREFIX + "900") return new Response(baseBuf, { status: 200, headers: { "content-length": String(baseBuf.length) } });
    throw new Error("unexpected fetch: " + url);
  });

  // 1) 纯代码增量升级 v1.5.38 -> v1.5.39：不下载基准包，不执行 verify-bundle
  const res1 = await applyUpdate(appDir, {
    mode: "http",
    manifestUrl: GITHUB_LATEST,
    manifestVerified: true,
    packageType: "app-delta",
    latestVersion: "1.5.39",
    url: ASSET_PREFIX + "701",
    size: patch39Buf.length,
    sha256: sha256Buf(patch39Buf),
    deltaBase: { url: ASSET_PREFIX + "900", size: baseBuf.length, sha256: baseSha },
  }, { currentVersion: "1.5.38", platform: "win32", syncHelper: true, pid: 999999, cacheDir });

  assert.equal(res1.ok, true, res1.error);
  assert.equal(JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")).version, "1.5.39");
  assert.equal(fs.readFileSync(path.join(appDir, "src", "app.js"), "utf8"), "v39");
  assert.equal(fs.existsSync(path.join(appDir, "src", "stale.js")), false);
  assert.equal(fs.readFileSync(path.join(appDir, "vendor", "legacy.txt"), "utf8"), "keep-me");
  assert.equal(fs.existsSync(path.join(appDir, "verify.log")), false, "纯代码增量不应运行 verify-bundle");
  assert.deepEqual(downloads, [ASSET_PREFIX + "701"]);

  // 2) 人为破坏本地 runtime/pi/cli.js 后升级到 v1.5.40：触发一次基准包下载、持久化到 cacheDir、修复文件并仅运行一次 verify-bundle
  writeFile(path.join(appDir, "runtime", "pi", "cli.js"), "CORRUPTED");
  writeFile(path.join(cacheDir, "0".repeat(64) + ".zip"), "stale-cache");
  const patch40Dir = path.join(root, "patch40");
  writeFile(path.join(patch40Dir, "package.json"), JSON.stringify({ version: "1.5.40" }));
  writeFile(path.join(patch40Dir, "src", "app.js"), "v40");
  writeFile(path.join(patch40Dir, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.40", platform: "win32", arch: process.arch }));
  writeFile(path.join(patch40Dir, INDEX), JSON.stringify(reuseFiles));
  const patch40Zip = path.join(root, "patch-1.5.40.zip");
  zipDirWindows(patch40Dir, patch40Zip);
  patch40Buf = fs.readFileSync(patch40Zip);

  const res2 = await applyUpdate(appDir, {
    mode: "http",
    manifestUrl: GITHUB_LATEST,
    manifestVerified: true,
    packageType: "app-delta",
    latestVersion: "1.5.40",
    url: ASSET_PREFIX + "702",
    size: patch40Buf.length,
    sha256: sha256Buf(patch40Buf),
    deltaBase: { url: ASSET_PREFIX + "900", size: baseBuf.length, sha256: baseSha },
  }, { currentVersion: "1.5.39", platform: "win32", syncHelper: true, pid: 999999, cacheDir });

  assert.equal(res2.ok, true, res2.error);
  assert.equal(fs.readFileSync(path.join(appDir, "runtime", "pi", "cli.js"), "utf8"), "pi-ok");
  assert.equal(fs.readFileSync(path.join(appDir, "verify.log"), "utf8").trim().split("\n").length, 1, "修复运行时后应仅执行一次 verify-bundle");
  assert.equal(fs.existsSync(path.join(cacheDir, baseSha + ".zip")), true, "基准包应已写入 update-cache");
  assert.equal(fs.existsSync(path.join(cacheDir, "0".repeat(64) + ".zip")), false, "过期基准缓存应被清理");
  assert.deepEqual(downloads, [ASSET_PREFIX + "701", ASSET_PREFIX + "702", ASSET_PREFIX + "900"]);

  // 3) 再次损坏 runtime/pi/cli.js 并升级到 v1.5.41：应直接命中 update-cache，不再重复下载基准包
  writeFile(path.join(appDir, "runtime", "pi", "cli.js"), "CORRUPTED-2");
  const patch41Dir = path.join(root, "patch41");
  writeFile(path.join(patch41Dir, "package.json"), JSON.stringify({ version: "1.5.41" }));
  writeFile(path.join(patch41Dir, "src", "app.js"), "v41");
  writeFile(path.join(patch41Dir, "runtime", "bundle.json"), JSON.stringify({ schema: 1, version: "1.5.41", platform: "win32", arch: process.arch }));
  writeFile(path.join(patch41Dir, INDEX), JSON.stringify(reuseFiles));
  const patch41Zip = path.join(root, "patch-1.5.41.zip");
  zipDirWindows(patch41Dir, patch41Zip);
  patch41Buf = fs.readFileSync(patch41Zip);

  const res3 = await applyUpdate(appDir, {
    mode: "http",
    manifestUrl: GITHUB_LATEST,
    manifestVerified: true,
    packageType: "app-delta",
    latestVersion: "1.5.41",
    url: ASSET_PREFIX + "703",
    size: patch41Buf.length,
    sha256: sha256Buf(patch41Buf),
    deltaBase: { url: ASSET_PREFIX + "900", size: baseBuf.length, sha256: baseSha },
  }, { currentVersion: "1.5.40", platform: "win32", syncHelper: true, pid: 999999, cacheDir });

  assert.equal(res3.ok, true, res3.error);
  assert.equal(fs.readFileSync(path.join(appDir, "runtime", "pi", "cli.js"), "utf8"), "pi-ok");
  assert.ok(res3.steps.some((step) => step.includes("本机缓存的基准包")));
  assert.deepEqual(downloads, [ASSET_PREFIX + "701", ASSET_PREFIX + "702", ASSET_PREFIX + "900", ASSET_PREFIX + "703"]);
});
