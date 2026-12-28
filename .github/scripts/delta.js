"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { INDEX } = require("../../src/main/update-delta");
const { GITHUB_PUBLIC_KEY } = require("../../src/main/github-updates");
const { verifyManifest } = require("../../src/main/update-signature");

const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// 这些构建输入发生变化时，重新生成完整的运行时基准。
function runtimeKey() {
  const files = execFileSync("git", ["ls-files", "-s", "--", "native", "tools/pi-*", "tools/node-runtime.js",
    "tools/bash-runtime.js", "tools/ssh-runtime.js", "tools/build-native-usage.js", "tools/build-windows-ui.js",
    "tools/package-prune.js", "tools/runtime-supplement.js", "tools/pack.js", "src/main/usage-native.js"]);
  return crypto.createHash("sha256").update(files).digest("hex");
}

function prepareBase(dir, release, github) {
  const key = runtimeKey();
  const full = { key, refresh: true };
  if (!release || process.env.REFRESH_RUNTIME === "true") return full;
  const tag = release.tag_name;
  const get = (name) => {
    github("release", "download", tag, "--pattern", name, "--dir", dir);
    return path.join(dir, name);
  };
  const m = verifyManifest(JSON.parse(fs.readFileSync(get("latest.json"), "utf8")), GITHUB_PUBLIC_KEY);
  if (m.platform !== "win32" || m.arch !== "x64" || m.packageType !== "app-files" ||
    tag !== "v" + m.version || m.url !== "app-" + m.version + ".zip") throw new Error("Invalid GitHub base release");
  // 仅首次迁移使用已验证的 v1.5.27。保留一个完整桥接包供旧更新器升级。
  const bridge = m.version === "1.5.27" && m.sha256 === "0782142218059b3b3c9c32c676374048e50208c2c14fa76eadd511b89529c48f";
  if (!bridge && key !== m.runtimeKey) return full;
  const asset = release.assets.find(a => a.name === m.url);
  if (!Number.isSafeInteger(asset?.id)) throw new Error("Missing base asset");
  const zip = get(m.url);
  if (fs.statSync(zip).size !== m.size || hash(zip) !== m.sha256) throw new Error("GitHub base checksum mismatch");
  const dest = path.join(dir, "base");
  fs.mkdirSync(dest);
  execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", zip.replaceAll("\\", "/"), "-C", dest.replaceAll("\\", "/")]);
  return { key, bridge, refresh: false, base: { version: m.version, assetId: asset.id, sha256: m.sha256, size: m.size } };
}

function buildPatch(source, base, target) {
  const files = [];
  let changed = 0;
  fs.mkdirSync(target);
  function visit(prefix) {
    for (const entry of fs.readdirSync(path.join(source, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        visit(name + "/");
        continue;
      }
      if (!entry.isFile()) throw new Error("Unsupported entry: " + name);
      const src = path.join(source, name);
      const prev = path.join(base, name);
      const digest = hash(src);
      if (fs.statSync(prev, { throwIfNoEntry: false })?.isFile() && hash(prev) === digest) {
        files.push([name, digest]);
      } else {
        const dest = path.join(target, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        changed++;
      }
    }
  }
  visit("");
  fs.writeFileSync(path.join(target, INDEX), JSON.stringify(files));
  console.log("Patch: " + changed + " changed, " + files.length + " reusable files");
}

module.exports = { prepareBase, runtimeKey, buildPatch };
