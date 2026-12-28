"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync } = require("node:crypto");
const { nextVersion } = require("./windows-release");
const { githubCandidate, GITHUB_LATEST, GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { signManifest, verifyManifest, UPDATE_PUBLIC_KEY } = require("../../src/main/update-signature");
const { applyUpdate } = require("../../src/main/updater");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const manifest = signManifest({
  version: "1.5.27", platform: process.platform, arch: process.arch, packageType: "app-files",
  size: 420, url: "app-1.5.27.zip", sha256: "12".repeat(32),
}, privateKey);

function fixture({ data = manifest, tag = "v1.5.27", size = 420, location, code = 200 } = {}) {
  const headers = [];
  const release = {
    tag_name: tag,
    assets: [
      { id: 12, name: "latest.json", size: 700, state: "uploaded" },
      { id: 34, name: "app-1.5.27.zip", size, state: "uploaded", url: "https://invalid.example/" },
    ],
  };
  const options = {
    publicKey, credential: () => "fake-auth",
    fetchFn: async (url, opts) => {
      headers.push(opts.headers);
      if (url === GITHUB_LATEST) return Response.json(release, { status: code });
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
